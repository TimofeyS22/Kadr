// GigaAM v3 (Sber, MIT) speech recognition, the model-independent part (v1.4): log-mel features exactly as the
// model was trained on, and greedy CTC decoding into timed words. Mirrors onnx-asr's GigaamPreprocessorNumpy
// ('gigaam_v3') and _AsrWithCtcDecoding, which are the reference the unit tests compare with.
import { SPEECH_WORD_SLACK } from './captions';
import type { CaptionWord } from './types';

export const GIGAAM_SR = 16000;
const N_FFT = 320, HOP = 160, MELS = 64, BINS = N_FFT / 2 + 1;
const FFT_GROUPS = 5, FFT_STEPS = N_FFT / FFT_GROUPS;
/** Seconds per model output frame: 10 ms hop × subsampling 4. */
export const GIGAAM_FRAME_S = (HOP / GIGAAM_SR) * 4;

/** Rounds to bfloat16 (nearest, ties to even): the reference Hann window and mel bank are stored that way. */
function bf16(x: number): number {
  const f = new Float32Array([x]), u = new Uint32Array(f.buffer);
  u[0] = ((u[0] + 0x7fff + ((u[0] >>> 16) & 1)) >>> 16) << 16;
  return f[0];
}

let tables: {
  window: Float32Array; mel: Float32Array; cos: Float64Array; sin: Float64Array; reversed: Uint8Array;
} | null = null;
function getTables() {
  if (tables) return tables;
  const window = Float32Array.from({ length: N_FFT }, (_, i) => bf16(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT)));
  // HTK mel scale, 0–8 kHz, no normalization (torchaudio melscale_fbanks), laid out [bin][mel].
  const hz2mel = (f: number) => 2595 * Math.log10(1 + f / 700), mel2hz = (m: number) => 700 * (10 ** (m / 2595) - 1);
  const fp = Array.from({ length: MELS + 2 }, (_, i) => mel2hz((hz2mel(GIGAAM_SR / 2) * i) / (MELS + 1)));
  const mel = new Float32Array(BINS * MELS);
  for (let k = 0; k < BINS; k++) {
    const f = (k * (GIGAAM_SR / 2)) / (BINS - 1);
    for (let m = 0; m < MELS; m++) {
      const down = (f - fp[m]) / (fp[m + 1] - fp[m]), up = (fp[m + 2] - f) / (fp[m + 2] - fp[m + 1]);
      mel[k * MELS + m] = bf16(Math.max(0, Math.min(down, up)));
    }
  }
  const angle = (k: number) => (-2 * Math.PI * k) / N_FFT;
  const cos = Float64Array.from({ length: N_FFT }, (_, k) => Math.cos(angle(k)));
  const sin = Float64Array.from({ length: N_FFT }, (_, k) => Math.sin(angle(k)));
  // A 64-point radix-2 FFT starts with its six input bits in reverse order.
  const reversed = Uint8Array.from({ length: FFT_STEPS }, (_, i) => {
    let order = 0;
    for (let bit = FFT_STEPS; bit > 1; bit >>= 1, i >>= 1) order = (order << 1) | (i & 1);
    return order;
  });
  return (tables = { window, mel, cos, sin, reversed });
}

/** 320-point real spectrum as five 64-point FFTs of samples at indices 5j+r, followed by a five-term sum. */
function powerSpectrum(
  audio: Float32Array, start: number, power: Float64Array, real: Float64Array, imag: Float64Array,
  { window, cos, sin, reversed }: ReturnType<typeof getTables>,
): void {
  for (let group = 0; group < FFT_GROUPS; group++) {
    const base = group * FFT_STEPS;
    for (let i = 0; i < FFT_STEPS; i++) {
      const n = FFT_GROUPS * reversed[i] + group;
      real[base + i] = audio[start + n] * window[n];
      imag[base + i] = 0;
    }
    for (let size = 2; size <= FFT_STEPS; size <<= 1) {
      const half = size / 2, step = N_FFT / size;
      for (let block = base; block < base + FFT_STEPS; block += size) {
        for (let i = 0; i < half; i++) {
          const left = block + i, right = left + half, k = i * step;
          const re = real[right] * cos[k] - imag[right] * sin[k];
          const im = real[right] * sin[k] + imag[right] * cos[k];
          real[right] = real[left] - re;
          imag[right] = imag[left] - im;
          real[left] += re;
          imag[left] += im;
        }
      }
    }
  }
  for (let k = 0; k < BINS; k++) {
    let re = 0, im = 0;
    for (let group = 0, index = k % FFT_STEPS; group < FFT_GROUPS; group++, index += FFT_STEPS) {
      const w = (k * group) % N_FFT;
      re += real[index] * cos[w] - imag[index] * sin[w];
      im += real[index] * sin[w] + imag[index] * cos[w];
    }
    power[k] = re * re + im * im;
  }
}

/** Log-mel features of 16 kHz mono audio: [64 × frames] (mel-major, as the model takes them), no centering. */
export function gigaamFeatures(audio: Float32Array): { data: Float32Array; frames: number } {
  const tables = getTables();
  const { mel } = tables;
  const frames = Math.max(0, Math.floor((audio.length - N_FFT) / HOP) + 1);
  const data = new Float32Array(MELS * frames);
  const real = new Float64Array(N_FFT), imag = new Float64Array(N_FFT), power = new Float64Array(BINS);
  for (let t = 0; t < frames; t++) {
    powerSpectrum(audio, t * HOP, power, real, imag, tables);
    for (let m = 0; m < MELS; m++) {
      let e = 0;
      for (let k = 0; k < BINS; k++) e += power[k] * mel[k * MELS + m];
      data[m * frames + t] = Math.log(Math.min(1e9, Math.max(1e-9, e)));
    }
  }
  return { data, frames };
}

export interface CtcVocab { tokens: string[]; blank: number }

/** The model's vocab file: "<token> <id>" per line; "▁" starts a word; the blank is "<blk>" (else one past the end). */
export function parseCtcVocab(text: string): CtcVocab {
  const tokens: string[] = [];
  let blank = -1;
  for (const line of text.split('\n')) {
    const i = line.lastIndexOf(' ');
    if (i <= 0) continue;
    const token = line.slice(0, i), id = Number(line.slice(i + 1));
    tokens[id] = token;
    if (token === '<blk>') blank = id;
  }
  return { tokens, blank: blank >= 0 ? blank : tokens.length };
}

export interface CtcResult {
  /** Words in seconds from the start of the audio: from the first frame of a word to one frame past its last. */
  words: CaptionWord[];
  /** Mean probability of the emitted tokens' frames (1 = sure); low on speech in another language. */
  confidence: number;
  /** Letters and digits recognized: next to the confidence, tells speech the model understood from noise. */
  chars: number;
  /** Arithmetic mean of non-blank frame posteriors within each word, computed for gap recovery only. */
  wordPosteriors?: number[];
}

const hasText = (s: string) => /[\p{L}\p{N}]/u.test(s);

/** Greedy CTC over log-probabilities [frames × classes]: repeats collapse, blanks separate. `frameS`: seconds per frame. */
export function ctcDecode(
  logProbs: Float32Array, frames: number, classes: number, vocab: CtcVocab, frameS = GIGAAM_FRAME_S, scoreWords = false,
): CtcResult {
  const words: CaptionWord[] = [];
  const posteriors = scoreWords ? new Float32Array(frames).fill(-1) : null;
  let cur: CaptionWord | null = null;
  let prev = vocab.blank, sum = 0, emitted = 0, chars = 0;
  const finish = () => {
    if (!cur) return;
    // A word of punctuation only (a lone "▁" before a comma) belongs to the word before it.
    if (!hasText(cur.text) && words.length) { const last = words[words.length - 1]; last.text += cur.text; last.t1 = cur.t1; }
    else if (cur.text) words.push(cur);
    cur = null;
  };
  for (let t = 0; t < frames; t++) {
    let best = 0, bv = -Infinity;
    for (let c = 0, o = t * classes; c < classes; c++) if (logProbs[o + c] > bv) { bv = logProbs[o + c]; best = c; }
    if (best !== vocab.blank) {
      if (posteriors) posteriors[t] = Math.exp(bv);
      sum += bv; emitted++;
      if (best !== prev) {
        const token = vocab.tokens[best] ?? '';
        const piece = token.replace(/^▁/, '');
        chars += piece.replace(/[^\p{L}\p{N}]/gu, '').length;
        if (token.startsWith('▁') || !cur) { finish(); cur = { t0: t * frameS, t1: (t + 1) * frameS, text: piece }; }
        else { cur.text += piece; cur.t1 = (t + 1) * frameS; }
      } else if (cur) cur.t1 = (t + 1) * frameS;
    }
    prev = best;
  }
  finish();
  const result: CtcResult = { words, confidence: emitted ? Math.exp(sum / emitted) : 0, chars };
  if (posteriors) {
    result.wordPosteriors = words.map(({ t0, t1 }) => {
      let total = 0, count = 0;
      for (let t = Math.round(t0 / frameS); t < Math.round(t1 / frameS); t++) {
        if (posteriors[t] >= 0) { total += posteriors[t]; count++; }
      }
      return count ? total / count : 0;
    });
  }
  return result;
}

export type GigaamGapWord = CaptionWord & { posterior: number };
const GAP_CONTEXT = GIGAAM_SR / 2;
const MAX_GAP = 5 * GIGAAM_SR;
export const MAX_GIGAAM_GAP_INPUT = MAX_GAP + 2 * GAP_CONTEXT;

/** Recheck uncovered gaps between VAD intervals, using the same acceptance thresholds as server GigaAM. */
export async function recoverGigaamGaps(
  audio: Float32Array, parts: [number, number][], speech: [number, number][], words: CaptionWord[],
  recognize: (audio: Float32Array<ArrayBuffer>) => Promise<GigaamGapWord[] | null>, signal: AbortSignal,
): Promise<{ words: CaptionWord[]; speech: [number, number][] }> {
  const recovered: CaptionWord[] = [];
  const intervals: [number, number][] = [];
  const selectedSamples = parts.reduce((sum, [a, b]) => sum + Math.round((b - a) * GIGAAM_SR), 0);
  let budget = Math.min(Math.floor(selectedSamples / 5), 20 * GIGAAM_SR);
  let part = 0;
  for (let i = 1; i < speech.length && budget >= GIGAAM_SR; i++) {
    signal.throwIfAborted();
    const gapStart = speech[i - 1][1], gapEnd = speech[i][0];
    const gapSize = Math.round((gapEnd - gapStart) * GIGAAM_SR);
    if (gapSize < GIGAAM_SR || gapSize > MAX_GAP) continue;
    while (part < parts.length && parts[part][1] <= gapStart) part++;
    const range = parts[part];
    if (!range || gapStart <= range[0] || gapEnd >= range[1]) continue;
    // VAD slack can retain a neighboring word whose timestamp extends into the gap.
    let from = gapStart, to = gapEnd;
    for (const word of words) {
      if (word.t0 >= gapEnd || word.t1 <= gapStart) continue;
      const middle = (word.t0 + word.t1) / 2;
      if (word.t0 <= gapStart || middle <= gapStart + SPEECH_WORD_SLACK) from = Math.max(from, word.t1);
      else if (word.t1 >= gapEnd || middle >= gapEnd - SPEECH_WORD_SLACK) to = Math.min(to, word.t0);
      else { from = to; break; }
    }
    const first = Math.round(from * GIGAAM_SR), last = Math.round(to * GIGAAM_SR);
    if (last - first < GIGAAM_SR) continue;
    const start = Math.max(Math.ceil(range[0] * GIGAAM_SR), first - GAP_CONTEXT);
    const end = Math.min(audio.length, Math.floor(range[1] * GIGAAM_SR), last + GAP_CONTEXT);
    if (end - start > budget) continue;
    budget -= end - start;
    const retry = await recognize(audio.slice(start, end));
    signal.throwIfAborted();
    if (!retry) break; // an optional retry failed; keep the primary result
    const offset = start / GIGAAM_SR;
    const phrase: CaptionWord[] = [];
    let total = 0, lowest = 1;
    for (const word of retry) {
      const start = offset + word.t0, end = offset + word.t1;
      // The right context may contain punctuation belonging to a word that began inside the gap.
      const middle = (start + end) / 2;
      if (middle <= from || start >= to || (from > gapStart && start < from) ||
        (to < gapEnd && middle >= to) || !hasText(word.text)) continue;
      const t0 = Math.max(from, start), t1 = Math.min(to, Math.max(t0 + 0.05, end));
      if (!(t1 > t0)) continue;
      phrase.push({ text: word.text, t0, t1 });
      lowest = Math.min(lowest, word.posterior);
      total += word.posterior;
    }
    if (phrase.length >= 3 && lowest >= 0.8 && total / phrase.length >= 0.9) {
      recovered.push(...phrase);
      intervals.push([phrase[0].t0, phrase[phrase.length - 1].t1]);
    }
  }
  return recovered.length ? {
    words: [...words, ...recovered].sort((a, b) => a.t0 - b.t0),
    speech: [...speech, ...intervals].sort((a, b) => a[0] - b[0]),
  } : { words, speech };
}
