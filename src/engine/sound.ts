// Sound decoding that survives the browser refusing a track (v1.3.1).
// Chromium's AudioDecoder.isConfigSupported() does not look at the track's description, so a track can pass
// canDecode() and still fail in configure() ("Unsupported configuration…"): the owner's captions died on it.
// Every sound is decoded with WebCodecs first; when the browser refuses, the rest of it is decoded by the
// browser's own media stack (decodeAudioData) in short windows, so memory stays bounded on a phone.
import type { EncodedPacket, EncodedPacketSink, InputAudioTrack, Input, WrappedAudioBuffer } from 'mediabunny';
import { loadMediabunny } from './mediabunny';

export interface SoundSink {
  buffers(start?: number, end?: number, nativeWindowSeconds?: number): AsyncGenerator<WrappedAudioBuffer, void, unknown>;
}

/** One forward decoder for a clip's adjacent mix windows. A fresh AAC seek can re-anchor PCM to jittered PTS (V-153). */
export class ContinuousSoundSink implements SoundSink {
  private source?: ReturnType<SoundSink['buffers']>;
  private held?: WrappedAudioBuffer;
  private closed = false;

  constructor(private readonly sink: SoundSink, private readonly end: number, private readonly nativeWindowSeconds?: number) {}

  async *buffers(start = 0, end = this.end): AsyncGenerator<WrappedAudioBuffer, void, unknown> {
    if (this.closed) return;
    const source = (this.source ??= this.sink.buffers(start, this.end, this.nativeWindowSeconds));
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
export const NATIVE_AUDIO_WINDOW_S = 10;
/** Packets before the window, so the decoder's overlap is warm at the window start. */
const PREROLL_S = 0.1;
/** Size of the buffers handed out (one AudioBufferSourceNode each in the preview). */
const SLICE_S = 2;
/** Pause before a sound that decoded with neither decoder is tried again. */
const RETRY_MS = 1000;

/** Decodes a track through decodeAudioData: its packets, window by window, are copied (not re-encoded) into a small file. */
export class NativeSink implements SoundSink {
  private packets?: EncodedPacketSink;
  /** Index into CONTAINERS of the container this browser decodes for this codec (found on first use). */
  private container = -1;

  constructor(private track: InputAudioTrack) {}

  async *buffers(start = 0, end = Infinity, windowSeconds = NATIVE_AUDIO_WINDOW_S, signal?: AbortSignal): AsyncGenerator<WrappedAudioBuffer, void, unknown> {
    signal?.throwIfAborted();
    end = Math.min(end, await this.track.computeDuration());
    for (let w0 = start; w0 < end; w0 += windowSeconds) {
      const w1 = Math.min(end, w0 + windowSeconds);
      const got = await this.decode(w0 - PREROLL_S, w1, signal);
      signal?.throwIfAborted();
      if (!got) continue;
      const { buffer: whole, timestamp } = got;
      const sr = whole.sampleRate;
      for (let t = Math.max(w0, timestamp); t < w1 - 1e-6; t += SLICE_S) {
        signal?.throwIfAborted();
        const i0 = Math.round((t - timestamp) * sr);
        const i1 = Math.min(whole.length, Math.round((Math.min(w1, t + SLICE_S) - timestamp) * sr));
        if (i1 <= i0) break;
        const buffer = new AudioBuffer({ length: i1 - i0, numberOfChannels: whole.numberOfChannels, sampleRate: sr });
        for (let c = 0; c < whole.numberOfChannels; c++) buffer.copyToChannel(whole.getChannelData(c).subarray(i0, i1), c);
        yield { buffer, timestamp: timestamp + i0 / sr, duration: (i1 - i0) / sr };
      }
    }
  }

  /** The sound from t0 to t1 and the source time of its first sample, or null when nothing decodes. */
  private async decode(t0: number, t1: number, signal?: AbortSignal): Promise<{ buffer: AudioBuffer; timestamp: number } | null> {
    signal?.throwIfAborted();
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
    const base = list[0].timestamp;
    const expected = list[list.length - 1].timestamp + list[list.length - 1].duration - base;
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
        return { buffer, timestamp: base + Math.max(0, expected - buffer.duration) };
      } catch (e) {
        if (signal?.aborted) throw e;
        lastError = e;
      }
    }
    throw lastError ?? new Error(`No container for ${codec}`);
  }
}

/** WebCodecs first by default, with a native fallback. Primed preview can prefer a single native window. */
export class ResilientSink implements SoundSink {
  constructor(private track: InputAudioTrack, private previewBatch?: AbortSignal) {}

  async *buffers(start = 0, end = Infinity, nativeWindowSeconds?: number): AsyncGenerator<WrappedAudioBuffer, void, unknown> {
    if (this.previewBatch) {
      let played = false;
      try {
        for await (const buffer of new NativeSink(this.track).buffers(start, end, nativeWindowSeconds, this.previewBatch)) {
          played = true;
          yield buffer;
        }
        if (played || refused.has(this.track)) return;
      } catch (e) {
        this.previewBatch.throwIfAborted();
        if (played || isAbort(e) || refused.has(this.track)) throw e;
      }
      this.previewBatch.throwIfAborted();
    }
    let from = start;
    if (!refused.has(this.track)) {
      try {
        const { AudioBufferSink } = await loadMediabunny();
        for await (const b of new AudioBufferSink(this.track).buffers(start, end)) {
          yield b;
          from = b.timestamp + b.duration;
        }
        return;
      } catch (e) {
        if (isAbort(e)) throw e;
        refused.add(this.track);
        if (this.previewBatch) throw e; // Native decoding was already tried.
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
