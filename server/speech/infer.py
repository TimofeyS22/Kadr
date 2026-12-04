"""GigaAM v3 int8 inference, isolated from the HTTP event loop."""
from functools import lru_cache
import json
import os
from pathlib import Path
import socket
import sys

import numpy as np

from prewarm import receive_upload
from wav import SAMPLE_RATE, validate_wav

FFT = 320
HOP = 160
MELS = 64
FRAME_SECONDS = HOP * 4 / SAMPLE_RATE
MAX_WINDOW = 20 * SAMPLE_RATE


def bf16(values):
    bits = np.asarray(values, dtype=np.float32).view(np.uint32)
    return ((bits + 0x7fff + ((bits >> 16) & 1)) & 0xffff0000).view(np.float32)


@lru_cache(maxsize=1)
def feature_tables():
    window = bf16(0.5 - 0.5 * np.cos(2 * np.pi * np.arange(FFT) / FFT))
    mel_limit = 2595 * np.log10(1 + SAMPLE_RATE / 2 / 700)
    points = 700 * (10 ** (np.linspace(0, mel_limit, MELS + 2) / 2595) - 1)
    frequencies = np.linspace(0, SAMPLE_RATE / 2, FFT // 2 + 1)[:, None]
    left = (frequencies - points[:-2]) / (points[1:-1] - points[:-2])
    right = (points[2:] - frequencies) / (points[2:] - points[1:-1])
    return window.astype(np.float64), bf16(np.maximum(0, np.minimum(left, right))).astype(np.float64)


def features(audio):
    if len(audio) < FFT:
        return np.empty((MELS, 0), dtype=np.float32)
    window, mel = feature_tables()
    frames = np.lib.stride_tricks.sliding_window_view(audio, FFT)[::HOP]
    spectrum = np.fft.rfft(frames * window)
    power = spectrum.real ** 2 + spectrum.imag ** 2
    return np.ascontiguousarray(np.log(np.clip(power @ mel, 1e-9, 1e9)).T, dtype=np.float32)


def parse_vocab(text):
    tokens = {}
    for line in text.splitlines():
        token, separator, index = line.rpartition(" ")
        if separator and token:
            tokens[int(index)] = token
    blank = next((i for i, token in tokens.items() if token == "<blk>"), max(tokens) + 1)
    return tokens, blank


def ctc_words(log_probs, vocab):
    tokens, blank = vocab
    words = []
    current = None
    previous = blank

    def finish():
        if current and current["text"]:
            if words and not any(char.isalnum() for char in current["text"]):
                words[-1]["text"] += current["text"]
                words[-1]["t1"] = current["t1"]
            else:
                words.append(current)

    for t, index in enumerate(np.argmax(log_probs, axis=1)):
        if index != blank:
            end = (t + 1) * FRAME_SECONDS
            if index != previous:
                token = tokens.get(index, "")
                if current is None or token.startswith("▁"):
                    finish()
                    current = {"text": token.removeprefix("▁"), "t0": t * FRAME_SECONDS, "t1": end}
                else:
                    current["text"] += token
            current["t1"] = end
        previous = index
    finish()
    return words


VAD_FRAME = 512
VAD_CONTEXT = 64


def speech_probabilities(audio, vad):
    count = (len(audio) + VAD_FRAME - 1) // VAD_FRAME
    probabilities = np.empty(count, dtype=np.float32)
    state = np.zeros((2, 1, 128), dtype=np.float32)
    buffer = np.zeros((1, VAD_FRAME + VAD_CONTEXT), dtype=np.float32)
    rate = np.asarray(SAMPLE_RATE, dtype=np.int64)
    for i in range(count):
        buffer[0, :VAD_CONTEXT] = buffer[0, -VAD_CONTEXT:]
        chunk = audio[i * VAD_FRAME:(i + 1) * VAD_FRAME]
        buffer[0, VAD_CONTEXT:VAD_CONTEXT + len(chunk)] = chunk
        if len(chunk) < VAD_FRAME:
            buffer[0, VAD_CONTEXT + len(chunk):] = 0
        peak, state = vad.run(["output", "stateN"], {"input": buffer, "sr": rate, "state": state})
        probabilities[i] = peak.flat[0]
    return probabilities


def vad_segments(probabilities, duration=None):
    """The editor's GigaAM VAD thresholds, hysteresis, and padding (in samples)."""
    if duration is None:
        duration = len(probabilities) * VAD_FRAME
    merged = []
    start = None
    for i, probability in enumerate(np.append(probabilities, np.float32(0))):
        if start is None and probability >= 0.25:
            start = i * VAD_FRAME
        elif start is not None and float(probability) < 0.15:
            end = min(duration, i * VAD_FRAME)
            if merged and start - merged[-1][1] < 1.5 * SAMPLE_RATE:
                merged[-1][1] = end
            else:
                merged.append([start, end])
            start = None
    pad = int(0.8 * SAMPLE_RATE)
    return [(max(0, a - pad), min(duration, b + pad))
            for a, b in merged if b - a >= 0.25 * SAMPLE_RATE]


def split_window(audio, start, stop):
    """Split at the lowest-energy 40 ms boundary in the final two seconds."""
    boundary = SAMPLE_RATE // 25
    while stop - start > MAX_WINDOW:
        # Leave at least one second of context for the final word.
        end = min(start + MAX_WINDOW, stop - SAMPLE_RATE)
        first = end - 2 * SAMPLE_RATE
        # The energy band is centered on the proposed cut, including samples after it.
        region = audio[first - boundary // 2:end + boundary // 2]
        bands = np.lib.stride_tricks.sliding_window_view(region, boundary)[::boundary]
        energy = (bands ** 2).mean(axis=1)
        end = first + boundary * (len(energy) - 1 - int(np.argmin(energy[::-1])))
        yield start, end
        start = end
    yield start, stop


def windows(audio, segments):
    grouped = []
    for start, stop in segments:
        if grouped and stop - grouped[-1][0] <= MAX_WINDOW:
            grouped[-1][1] = stop
        elif grouped and start < grouped[-1][1]:
            # Padding can overlap across distinct speech sections.
            grouped[-1][1] = stop
        else:
            grouped.append([start, stop])
    for start, stop in grouped:
        yield from split_window(audio, start, stop)


def align_to_speech(audio, words, segments):
    """Keep words near speech and offset plausible CTC lag to the measured onset."""
    def inside(word, start, stop, slack=0):
        middle = (word["t0"] + word["t1"]) / 2
        return start / SAMPLE_RATE - slack <= middle <= stop / SAMPLE_RATE + slack

    words = [word for word in words if any(inside(word, a, b, 0.3) for a, b in segments)]
    hop = SAMPLE_RATE // 100
    for start, stop in segments:
        in_segment = [word for word in words if inside(word, start, stop)]
        if not in_segment:
            continue
        count = (stop - start) // hop
        frames = audio[start:start + count * hop].reshape(count, hop)
        rms = np.sqrt((frames ** 2).mean(axis=1))
        above = np.flatnonzero(rms > max(0.01, rms.max() * 0.15))
        onset = (start + (int(above[0]) * hop if len(above) else 0)) / SAMPLE_RATE
        lag = in_segment[0]["t0"] - onset
        if 0.04 < lag < 0.6:
            for word in in_segment:
                word["t0"] = max(start / SAMPLE_RATE, word["t0"] - lag)
                word["t1"] = min(len(audio) / SAMPLE_RATE, max(word["t0"] + 0.05, word["t1"] - lag))
    return words


def create_session(path, threads=2):
    import onnxruntime as ort

    config = ort.SessionOptions()
    config.intra_op_num_threads = threads
    config.inter_op_num_threads = 1
    config.enable_cpu_mem_arena = False
    config.log_severity_level = 3
    return ort.InferenceSession(path, config, providers=["CPUExecutionProvider"])


def recognize_window(audio, start, end, session):
    samples = audio[start:end]
    if not np.any(samples):
        return None
    data = features(samples)
    if not data.shape[1]:
        return None
    log_probs, = session.run(["log_probs"], {
        "features": data[None, :, :],
        "feature_lengths": np.array([data.shape[1]], dtype=np.int64),
    })
    return log_probs[0]


def place_word(word, offset, start, end):
    word["t0"] = min(end, max(start, word["t0"] + offset))
    word["t1"] = min(end, max(word["t0"] + 0.05, word["t1"] + offset))
    return word["t1"] > word["t0"]


def recover_speech_gaps(audio, session, vocab, segments, words):
    """Recover coherent speech in bounded holes bracketed by detected speech."""
    recovered = []
    intervals = []
    context = SAMPLE_RATE // 2
    # Cap the total extra input even for a long clip with many gaps.
    budget = min(len(audio) // 5, MAX_WINDOW)
    for (_, start), (end, _) in zip(segments, segments[1:]):
        if not SAMPLE_RATE <= end - start <= 5 * SAMPLE_RATE:
            continue
        size = end - start + 2 * context
        if size > budget:
            continue
        start_seconds, end_seconds = start / SAMPLE_RATE, end / SAMPLE_RATE
        if any(word["t0"] < end_seconds and word["t1"] > start_seconds for word in words):
            continue
        budget -= size
        offset = (start - context) / SAMPLE_RATE
        log_probs = recognize_window(audio, start - context, end + context, session)
        if log_probs is None:
            continue
        labels = np.argmax(log_probs, axis=1)
        posteriors = np.exp(log_probs[np.arange(len(labels)), labels])
        candidates = []
        confidences = []
        for word in ctc_words(log_probs, vocab):
            middle = offset + (word["t0"] + word["t1"]) / 2
            # The right margin can contain delayed punctuation for a word begun in the gap.
            if middle <= start_seconds or offset + word["t0"] >= end_seconds:
                continue
            first = round(word["t0"] / FRAME_SECONDS)
            last = round(word["t1"] / FRAME_SECONDS)
            token_probs = posteriors[first:last][labels[first:last] != vocab[1]]
            if len(token_probs) and any(char.isalnum() for char in word["text"]) and place_word(
                word, offset, start_seconds, end_seconds
            ):
                candidates.append(word)
                confidences.append(float(token_probs.mean()))
        if len(candidates) >= 3 and min(confidences) >= 0.8 and np.mean(confidences) >= 0.9:
            recovered.extend(candidates)
            intervals.append([candidates[0]["t0"], candidates[-1]["t1"]])
    return recovered, intervals


def transcribe(source, session, vocab, vad):
    frames = validate_wav(source)
    audio = np.frombuffer(source.read(frames * 2), dtype="<i2").astype(np.float32) / 32768
    words = []
    segments = vad_segments(speech_probabilities(audio, vad), len(audio))
    for start, end in windows(audio, segments):
        log_probs = recognize_window(audio, start, end, session)
        if log_probs is None:
            continue
        offset, limit = start / SAMPLE_RATE, end / SAMPLE_RATE
        words.extend(word for word in ctc_words(log_probs, vocab) if place_word(word, offset, offset, limit))
    words = align_to_speech(audio, words, segments)
    recovered, intervals = recover_speech_gaps(audio, session, vocab, segments, words)
    speech = [[a / SAMPLE_RATE, b / SAMPLE_RATE] for a, b in segments]
    if recovered:
        words = sorted(words + recovered, key=lambda word: word["t0"])
        speech = sorted(speech + intervals)
    return {"words": words, "language": "russian", "speech": speech}


def load_models():
    vocab = parse_vocab(Path(os.environ["SPEECH_VOCAB"]).read_text(encoding="utf-8"))
    session = create_session(os.environ["SPEECH_MODEL"])
    vad = create_session(os.environ["SPEECH_VAD"], threads=1)
    return session, vocab, vad


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--prewarm":
        with socket.socket(fileno=int(sys.argv[2])) as control:
            models = load_models()
            source = receive_upload(control)
        if source is not None:
            with source:
                print(json.dumps(transcribe(source, *models), ensure_ascii=False))
    else:
        print(json.dumps(transcribe(sys.stdin.buffer, *load_models()), ensure_ascii=False))


if __name__ == "__main__":
    main()
