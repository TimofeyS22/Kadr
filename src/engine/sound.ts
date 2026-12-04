// Sound decoding that survives the browser refusing a track (v1.3.1).
// Chromium's AudioDecoder.isConfigSupported() does not look at the track's description, so a track can pass
// canDecode() and still fail in configure() ("Unsupported configuration…"): the owner's captions died on it.
// Every sound is decoded with WebCodecs first; when the browser refuses, the rest of it is decoded by the
// browser's own media stack (decodeAudioData) in short windows, so memory stays bounded on a phone.
import type { EncodedPacket, EncodedPacketSink, InputAudioTrack, Input, WrappedAudioBuffer } from 'mediabunny';
import { loadMediabunny } from './mediabunny';

export interface SoundBuffer extends WrappedAudioBuffer {
  /** Part of a native preview window with its own admission limit; schedule it without per-buffer pacing. */
  previewWindow?: true;
}

export interface PreviewAudio {
  signal: AbortSignal;
  waitForSource(time: number): Promise<void>;
}

export interface SoundSink {
  buffers(start?: number, end?: number, nativeWindowSeconds?: number, signal?: AbortSignal): AsyncGenerator<SoundBuffer, void, unknown>;
}

/** One forward decoder for a clip's adjacent mix windows. A fresh AAC seek can re-anchor PCM to jittered PTS (V-153). */
export class ContinuousSoundSink implements SoundSink {
  private source?: ReturnType<SoundSink['buffers']>;
  private held?: WrappedAudioBuffer;
  private closed = false;
  private readonly abort = new AbortController();

  constructor(private readonly sink: SoundSink, private readonly end: number, private readonly nativeWindowSeconds?: number) {}

  async *buffers(start = 0, end = this.end): AsyncGenerator<WrappedAudioBuffer, void, unknown> {
    if (this.closed) return;
    const source = (this.source ??= this.sink.buffers(start, this.end, this.nativeWindowSeconds, this.abort.signal));
    try {
      while (!this.closed) {
        if (!this.held) {
          const next = await source.next();
          if (this.closed || next.done) return;
          this.held = next.value;
        }
        const part = this.held;
        if (part.timestamp >= end) return;
        const tail = part.timestamp + part.buffer.duration;
        if (tail <= end) this.held = undefined;
        yield part;
        if (tail >= end) return;
      }
    } finally {
      if (end >= this.end) this.close();
    }
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
    this.held = undefined;
    const source = this.source;
    this.source = undefined;
    // A decoder's pending next() can hold return(). Export cancellation must be able to dispose its media pool.
    void source?.return().catch(() => undefined);
  }
}

/** Stopped from outside, not refused by the browser. A disposed input (the person left the project) would fail natively too. */
const isAbort = (e: unknown) => ['AbortError', 'InputDisposedError'].includes((e as Error | undefined)?.name ?? '');

/** Tracks whose WebCodecs decoder failed: decoded natively from then on (per opened file). */
const refused = new WeakSet<InputAudioTrack>();

/** Encoded window decoded at once: long enough to keep remuxing cheap, short enough for a phone's memory. */
const NATIVE_AUDIO_WINDOW_S = 10;
/** Packets before the window, so the decoder's overlap is warm at the window start. */
const PREROLL_S = 0.1;
/** Size of the buffers handed out (one AudioBufferSourceNode each in the preview). */
const SLICE_S = 2;
/** Pause before a sound that decoded with neither decoder is tried again. */
const RETRY_MS = 1000;

function sliceBuffer(source: AudioBuffer, from: number, to: number, leading = 0): AudioBuffer {
  const part = new AudioBuffer({ length: to - from + leading, numberOfChannels: source.numberOfChannels, sampleRate: source.sampleRate });
  for (let c = 0; c < source.numberOfChannels; c++) part.copyToChannel(source.getChannelData(c).subarray(from, to), c, leading);
  return part;
}

function regularAacClock(packets: EncodedPacket[], rate: number): boolean {
  const full = Math.round(packets[0].duration * rate);
  let next = Math.round(packets[0].timestamp * rate);
  return packets.every((packet, index) => {
    const start = Math.round(packet.timestamp * rate);
    const length = Math.round(packet.duration * rate);
    const continuous = start === next;
    next = start + length;
    return continuous && length > 0 && (index === packets.length - 1 ? length <= full : length === full);
  });
}

/** Decodes a track through decodeAudioData: its packets, window by window, are copied (not re-encoded) into a small file. */
export class NativeSink {
  private packets?: EncodedPacketSink;
  /** Index into CONTAINERS of the container this browser decodes for this codec (found on first use). */
  private container = -1;

  constructor(private track: InputAudioTrack) {}

  async *buffers(start = 0, end = Infinity, windowSeconds = NATIVE_AUDIO_WINDOW_S, preview?: PreviewAudio): AsyncGenerator<SoundBuffer, void, unknown> {
    const signal = preview?.signal;
    signal?.throwIfAborted();
    end = Math.min(end, await this.track.computeDuration());
    for (let w0 = start, n = 0; w0 < end; w0 += windowSeconds, n++) {
      // The current and next windows are scheduled whole. Before opening a third, let the oldest finish.
      if (preview && n >= 2) await preview.waitForSource(w0 - windowSeconds);
      signal?.throwIfAborted();
      const w1 = Math.min(end, w0 + windowSeconds);
      const got = await this.decode(w0 - PREROLL_S, w1, signal);
      signal?.throwIfAborted();
      if (!got) {
        if (preview) throw new Error('Empty native audio window');
        continue;
      }
      const { buffer: whole, timestamp, first } = got;
      const sr = whole.sampleRate;
      const from = Math.max(w0, preview ? first : timestamp);
      const lost = Math.max(0, Math.round((timestamp - from) * sr));
      if (preview && (lost > Math.round(PREROLL_S * sr) || Math.round((w1 - timestamp) * sr) > whole.length || timestamp >= w1)) {
        throw new Error('Incomplete native audio window');
      }
      for (let t = from; t < w1 - 1e-6; t += SLICE_S) {
        signal?.throwIfAborted();
        const i0 = Math.max(0, Math.round((t - timestamp) * sr));
        const i1 = Math.min(whole.length, Math.round((Math.min(w1, t + SLICE_S) - timestamp) * sr));
        if (i1 <= i0) break;
        const leading = t === from ? lost : 0;
        const buffer = sliceBuffer(whole, i0, i1, leading);
        if (leading && signal) await this.restoreLead(buffer, t, leading, signal);
        yield { buffer, timestamp: leading ? t : timestamp + i0 / sr, duration: buffer.duration, previewWindow: preview ? true : undefined };
      }
    }
  }

  /** Refills only the short prefix that decodeAudioData trimmed, using the same real samples as export. */
  private async restoreLead(out: AudioBuffer, start: number, frames: number, signal: AbortSignal): Promise<void> {
    const { AudioBufferSink } = await loadMediabunny();
    signal.throwIfAborted();
    const rate = out.sampleRate;
    const first = Math.round(start * rate);
    const end = (first + frames) / rate;
    let filled = 0;
    for await (const { buffer, timestamp } of new AudioBufferSink(this.track).buffers(Math.max(0, start - PREROLL_S), end)) {
      signal.throwIfAborted();
      const offset = Math.round(timestamp * rate) - first;
      if (offset > filled || buffer.sampleRate !== rate || buffer.numberOfChannels !== out.numberOfChannels) break;
      const skip = filled - offset;
      const count = Math.min(frames - filled, buffer.length - skip);
      if (count <= 0) continue;
      for (let c = 0; c < out.numberOfChannels; c++) out.copyToChannel(buffer.getChannelData(c).subarray(skip, skip + count), c, filled);
      filled += count;
      if (filled === frames) return;
    }
    throw new Error('Incomplete native audio prefix');
  }

  /** The decoded window, its anchored start time and the first authored packet's timestamp. */
  private async decode(t0: number, t1: number, signal?: AbortSignal): Promise<{ buffer: AudioBuffer; timestamp: number; first: number } | null> {
    const list: EncodedPacket[] = [];
    const packets = (this.packets ??= new (await loadMediabunny()).EncodedPacketSink(this.track));
    let p = (await packets.getPacket(t0)) ?? (await packets.getFirstPacket());
    while (p && p.timestamp < t1) {
      signal?.throwIfAborted();
      if (p.timestamp + p.duration > t0) list.push(p);
      p = await packets.getNextPacket(p);
    }
    if (!list.length) return null;
    const codec = await this.track.getCodec();
    const decoderConfig = await this.track.getDecoderConfig();
    if (!codec || !decoderConfig) return null;
    const rate = decoderConfig.sampleRate;
    const base = list[0].timestamp;
    let tail = list[list.length - 1];
    if (signal && codec === 'aac') {
      const short = Math.round(tail.duration * rate) < Math.round(list[0].duration * rate);
      // A remux decoder can collapse irregular timing. Only the real end of the file can shorten a frame.
      if (!regularAacClock(list, rate) || (short && p)) throw new Error('Irregular AAC packet clock');
      // Keep the full encoded frame in the remux. buffers() clips playback to the real end of the track.
      if (short) tail = list[list.length - 1] = tail.clone({ duration: list[0].duration });
    }
    const expected = tail.timestamp + tail.duration - base;
    const ctx = new OfflineAudioContext(1, 1, decoderConfig.sampleRate);
    const { CONTAINERS, packetsAsFile } = await import('./soundFile'); // only for a track the browser refused
    const tries = this.container >= 0 ? [this.container] : CONTAINERS.map((_, i) => i);
    let lastError: unknown = null;
    for (const i of tries) {
      const format = CONTAINERS[i]();
      if (!format.getSupportedAudioCodecs().includes(codec)) continue;
      try {
        signal?.throwIfAborted();
        const file = await packetsAsFile(format, codec, decoderConfig, list, base);
        signal?.throwIfAborted();
        const buffer = await ctx.decodeAudioData(file);
        signal?.throwIfAborted();
        this.container = i;
        // A decoder that trims its priming returns less than the packets hold: the cut is at the start.
        return { buffer, timestamp: base + Math.max(0, expected - buffer.duration), first: base };
      } catch (e) {
        if (signal?.aborted) throw e;
        lastError = e;
      }
    }
    throw lastError ?? new Error(`No container for ${codec}`);
  }
}

/** WebCodecs first by default, with a native fallback. Preview can prefer bounded native windows. */
export class ResilientSink implements SoundSink {
  constructor(private track: InputAudioTrack, private preview?: PreviewAudio, private assetId?: string) {}

  private packetClock(signal?: AbortSignal) {
    return typeof AudioDecoder === 'undefined' || refused.has(this.track) ? null : this.loadPacketClock(signal);
  }

  private async loadPacketClock(signal?: AbortSignal) {
    if (await this.track.getCodec() !== 'aac') return null;
    const { inspectAacClock, authoredAacBuffers } = await import('./aacPacketClock');
    const clock = await inspectAacClock(this.track, signal, this.assetId);
    return clock ? { clock, authoredAacBuffers } : null;
  }

  async usesAuthoredClock(signal?: AbortSignal): Promise<boolean> {
    return !!(await this.packetClock(signal));
  }

  async *buffers(start = 0, end = Infinity, nativeWindowSeconds?: number, signal = this.preview?.signal): AsyncGenerator<SoundBuffer, void, unknown> {
    const checking = this.packetClock(signal);
    if (checking) {
      const authored = await checking;
      if (authored) {
        yield* authored.authoredAacBuffers(this.track, authored.clock, start, end, this.preview, signal, nativeWindowSeconds);
        return;
      }
    }
    let from = start;
    if (this.preview && !refused.has(this.track)) {
      try {
        for await (const part of new NativeSink(this.track).buffers(start, end, nativeWindowSeconds, this.preview)) {
          from = part.timestamp + part.duration;
          yield part;
        }
        if (from > start || refused.has(this.track)) return;
      } catch (e) {
        this.preview.signal.throwIfAborted();
        if (isAbort(e) || refused.has(this.track)) throw e;
      }
      this.preview.signal.throwIfAborted();
    }
    const resume = from;
    // A native window can fail after earlier windows were delivered. Warm WebCodecs at the seam and drop the overlap.
    const seek = resume > start ? Math.max(0, resume - PREROLL_S) : resume;
    if (!refused.has(this.track)) {
      try {
        const { AudioBufferSink } = await loadMediabunny();
        for await (const b of new AudioBufferSink(this.track).buffers(seek, end)) {
          signal?.throwIfAborted();
          const skipped = resume > start ? Math.max(0, Math.round((resume - b.timestamp) * b.buffer.sampleRate)) : 0;
          if (skipped >= b.buffer.length) continue;
          if (skipped) {
            const buffer = sliceBuffer(b.buffer, skipped, b.buffer.length);
            yield { buffer, timestamp: b.timestamp + skipped / buffer.sampleRate, duration: buffer.duration };
          } else yield b;
          from = b.timestamp + b.duration;
        }
        return;
      } catch (e) {
        if (isAbort(e)) throw e;
        refused.add(this.track);
        if (this.preview) throw e; // Native decoding was already tried.
        console.warn('The browser refused to decode this sound with WebCodecs; decoding it natively', e);
      }
    }
    yield* new NativeSink(this.track).buffers(from, end, nativeWindowSeconds);
  }
}

async function decodesFirst(sink: { buffers(): ReturnType<SoundSink['buffers']> }, how: string, onFail?: (reason: string) => void): Promise<boolean | 'closed'> {
  try {
    for await (const b of sink.buffers()) { void b; return true; }
  } catch (e) {
    // The file was let go while its sound was asked about (its pool was disposed): not a refusal. It was logged as one,
    // 124 times in the release candidate's full run on WebKit (Q-2), and its track was marked refused.
    if (isAbort(e)) return 'closed';
    // Refused at configure or decode time: logged, and handed to the caller so the message can say why.
    console.warn(`An audio track does not decode with ${how}`, e);
    onFail?.(`${how}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return false;
}

/**
 * The audio track this browser can really decode. iPhone 16+ videos carry a 4-channel spatial (APAC) track next to
 * the stereo AAC one, in either order and with one of them disabled. So: enabled tracks first, then stereo or mono,
 * then file order — and the first one whose first packet actually decodes, with WebCodecs or, failing that, natively.
 */
export async function playableAudioTrack(input: Input, onFail?: (reason: string) => void): Promise<InputAudioTrack | null> {
  const ranked = await input.getAudioTracks({
    sortBy: async (t) => [(await t.getDisposition()).default === false ? 1 : 0, (await t.getNumberOfChannels()) > 2 ? 1 : 0],
  });
  const { AudioBufferSink } = await loadMediabunny();
  for (let attempt = 0; attempt < 2 && ranked.length; attempt++) {
    // A decoder can fail for a moment and work a moment later: in a loaded QA run both of WebKit's refused the same
    // file together ("decoding failed"), and a video was added without its sound for good. So once more, after a pause.
    if (attempt) await new Promise((r) => setTimeout(r, RETRY_MS));
    for (const track of ranked) {
      if (!attempt && refused.has(track)) continue;
      const ok = await decodesFirst(new AudioBufferSink(track), 'WebCodecs', onFail);
      if (ok === 'closed') return null; // nobody is listening any more
      if (ok) { refused.delete(track); return track; }
      refused.add(track);
    }
    for (const track of ranked) {
      const ok = await decodesFirst(new NativeSink(track), 'decodeAudioData', onFail);
      if (ok === 'closed') return null;
      if (ok) return track;
    }
  }
  return null;
}
