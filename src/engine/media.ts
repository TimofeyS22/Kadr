// Media access on top of Mediabunny/WebCodecs: probing, per-clip decoding streams, thumbnails, waveforms.
import type {
  EncodedPacketSink, VideoSampleSink,
  Input, InputAudioTrack, InputTrack, InputVideoTrack, VideoSample,
} from 'mediabunny';
import { loadMediabunny } from './mediabunny';
import { openInput } from './source';
import { correctPixels, decodedAs709, hdrForFrame, hdrTransfer, sdMatrix, type HdrFrame, type HdrTrack } from './hdr';
import type { Asset, AssetKind, Project } from '../core/types';
import { isSound, needsSoundJob } from '../core/timeline';
import { mark } from '../lib/perf';
import { letGo } from '../lib/canvas';
import thumbBootstrap from './thumbs.bootstrap.js?raw';
import thumbScript from './thumbs.worker.ts?worker&url';
import type { ThumbIn, ThumbJob, ThumbPost, ThumbReply } from './thumbs.worker';
import { getBlob, getPeaks, openReader, putPeaks } from '../storage/db';
import type { ChunkedMedia, StoredMedia } from '../storage/chunks';
import { MediaMissing, isStorageError } from '../storage/reader';
import { ResilientSink, playableAudioTrack, type PreviewAudio, type SoundSink } from './sound';
import { within } from '../lib/limits';
import { IOS } from '../lib/device';
import { PLAIN_CONFIG, cannotDecode, tooSmall } from '../core/decodeRefusal';

/** Error with a user-facing English message (a translation key); `vars` fill its {placeholders}. */
export class MediaError extends Error {
  constructor(message: string, readonly vars?: Record<string, string | number>) { super(message); this.name = 'MediaError'; }
}

export interface Probe {
  kind: AssetKind; duration: number; width: number; height: number; hasAudio: boolean; codec?: string;
  /** A video whose sound is there but does not decode in this browser: why (it is added without sound). */
  soundError?: string;
  /** A file cut short: the length its index promises (`duration` is what is really there). */
  promised?: number;
  /** Video: frames a second (see `frameRate`); absent when the file does not say. */
  fps?: number;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Restarts of a failed video decoder before the error is shown (`VideoStream.readSafe`). */
const DECODE_RETRIES = 2;
/**
 * How long one step of the decoder may stay silent. A far seek decodes a whole group of pictures before its first
 * frame, so this is generous; a decoder that says nothing for this long never will (audit V-257).
 */
const DECODER_MS = 15_000;
/** Forward jumps longer than this, while scrubbing, show the nearest keyframe first. */
const SCRUB_GAP = 0.3;
/** A scrub's keyframe decoder is let go once the finger has rested this long: a phone has few decoders to spare. */
const KEYS_IDLE_MS = 1500;
/** The browser's own words go to the error's details (`vars.error`), not into the sentence. */
export const DECODER_FAILED = 'The video decoder of this device stopped. Close other apps, or restart the browser, and try again.';

/** What a file holds: a picked file, or a stored one read through the door (a camera take, docs/19 ADR-М5). */
export async function probe(
  file: StoredMedia,
  prepareAudioOnly?: (input: Input, track: InputAudioTrack, duration: number) => Promise<void>,
): Promise<Probe> {
  if (file instanceof Blob && file.type.startsWith('image/')) {
    const bmp = await createImageBitmap(file).catch(() => { throw new MediaError('This image format is not supported'); });
    const r: Probe = { kind: 'image', duration: 0, width: bmp.width, height: bmp.height, hasAudio: false };
    bmp.close();
    return r;
  }
  const input = await openInput(file);
  try {
    if (!(await input.canRead())) throw new MediaError('Unsupported file format');
    const video = await input.getPrimaryVideoTrack();
    if (video) {
      // Why a video does not go in, said truthfully (core/decodeRefusal.ts, S-1-8, S-1-9).
      const width = await video.getDisplayWidth(), height = await video.getDisplayHeight();
      const small = tooSmall(width, height);
      if (small) throw new MediaError(small.message, small.vars);
      if (!(await video.canDecode())) {
        const codec = (await video.getCodec()) ?? '?';
        const plain = PLAIN_CONFIG[codec];
        const codecWorks = !!plain && typeof VideoDecoder === 'function'
          && await VideoDecoder.isConfigSupported({ codec: plain, codedWidth: 1280, codedHeight: 720 }).then((r) => !!r.supported, () => false);
        const r = cannotDecode({ codec, width, height, codecWorks, ios: IOS });
        throw new MediaError(r.message, r.vars);
      }
    }
    let why = '';
    const audio = await playableAudioTrack(input, (reason) => { why = reason; });
    const hasAudio = !!audio;
    // A sound track that is there but does not decode says why (QA: "no playable audio" hid a decoder refusal).
    if (!video && !hasAudio && why) throw new MediaError('The sound of this file cannot be decoded in this browser', { error: why });
    if (!video && !hasAudio) throw new MediaError('No playable video or audio found');
    const promised = await input.computeDuration();
    if (!(promised > 0)) throw new MediaError('The file has no duration');
    // A check, not a condition for opening: a file it cannot read to the end keeps the length its index gives.
    const duration = await readableEnd((video ?? audio)!, promised).catch((e: unknown) => { console.warn('Could not check where the data of this file ends', e); return promised; });
    if (!(duration > 0)) throw new MediaError('This file is cut short: there is no video or sound in it.');
    const fps = video ? await frameRate(video) : undefined;
    if (!video && audio && duration === promised) await prepareAudioOnly?.(input, audio, duration);
    return {
      kind: video ? 'video' : 'audio',
      duration,
      width: video ? await video.getDisplayWidth() : 0,
      height: video ? await video.getDisplayHeight() : 0,
      hasAudio,
      ...(video ? { codec: (await video.getCodec()) ?? undefined } : {}),
      ...(video && !hasAudio && why ? { soundError: why } : {}),
      ...(promised - duration > CUT_SHORT_S ? { promised } : {}),
      ...(fps ? { fps } : {}),
    };
  } finally {
    input.dispose();
  }
}

/**
 * Frames a second of a video, for the export to keep (audit V-216). The header's number is not trusted: the rate comes
 * from the timestamps of the first 256 packets, read from the index, nothing is decoded. A constant rate is found even
 * with frames missing. A variable one (screen recordings, a phone in low light) has no single number: it counts as
 * the rate most of those frames follow each other at, the median. The average would put a recording that is 60 fps
 * while something moves and nearly still otherwise at 30, and every second frame of the motion would go.
 * A file that changes its rate after those first seconds is still judged by them.
 */
async function frameRate(video: InputVideoTrack): Promise<number | undefined> {
  // A check, not a condition for opening: a file that does not say is exported at 30 fps, as every file was before.
  const m = await video.computeFrameRateMetrics().catch((e: unknown) => { console.warn('Could not measure the frame rate of this file', e); return null; });
  // One frame has no rate (the library then answers with the time base).
  if (!m || m.probedPacketCount < 2 || !(m.bestGuessFrameRate > 0) || !Number.isFinite(m.bestGuessFrameRate)) return undefined;
  return Math.round(m.bestGuessFrameRate * 100) / 100;
}

/** Less than this missing at the end is not worth a word: the last frames of an ordinary file can lie past its data. */
const CUT_SHORT_S = 0.5;

/**
 * How far a track's data really goes. The index of a file cut short (an interrupted copy or download) still promises the
 * whole length: the clip got that length, the picture froze on the last frame there was and the export said "Ready" (audit
 * V-168). A packet whose bytes are missing is known to the index and comes back empty; data lie in file order, so the
 * edge between what is there and what is not is found by halving.
 */
async function readableEnd(track: InputTrack, promised: number): Promise<number> {
  const sink = new (await loadMediabunny()).EncodedPacketSink(track);
  if (await sink.getPacket(promised) || !await sink.getPacket(promised, { metadataOnly: true })) return promised;
  const first = await sink.getFirstPacket();
  if (!first) return 0;
  let lo = first.timestamp, hi = promised, end = first.timestamp + first.duration;
  while (hi - lo > 0.02) {
    const mid = (lo + hi) / 2;
    const packet = await sink.getPacket(mid);
    if (packet) { lo = mid; end = packet.timestamp + packet.duration; } else hi = mid;
  }
  return end;
}

function fitSize(w: number, h: number, maxDim: number): [number, number] {
  const s = Math.min(1, maxDim / Math.max(w, h));
  return [Math.max(2, Math.round((w * s) / 2) * 2), Math.max(2, Math.round((h * s) / 2) * 2)];
}

/** Scales a bitmap down to `maxDim` on its long side (closing the original); smaller ones pass through. */
async function fitBitmap(bmp: ImageBitmap, maxDim: number): Promise<ImageBitmap> {
  if (Math.max(bmp.width, bmp.height) <= maxDim) return bmp;
  const [w, h] = fitSize(bmp.width, bmp.height, maxDim);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return c.transferToImageBitmap();
}

/**
 * Sequential frame reader for one clip. Forward reads reuse the running decoder; backward or far
 * jumps restart it at the nearest keyframe. Calls are serialized, so concurrent callers are safe.
 */
/** A decoded frame ready to draw: a canvas in display orientation, reused by the stream. */
export interface StreamFrame {
  canvas: HTMLCanvasElement; timestamp: number; /** false: a keyframe shown while scrubbing */ exact: boolean;
  /** Decoded with the BT.709 matrix though the video is BT.601 (hdr.ts, decodedAs709). */ as601?: boolean;
  /** The HDR signal the canvas still holds (the compositor turns it into SDR). */ hdr?: HdrFrame;
}

/** How a decoder frame turns upright: degrees clockwise, then a mirror (Mediabunny's rotation and flip). */
export interface Turn { rotation: 0 | 90 | 180 | 270; flip: boolean }

/**
 * A frame to draw on the GPU (preview and export). An exact frame is the decoder's own `VideoFrame` with its `turn`:
 * WebGL takes it as it is, and the compositor turns it upright at `width`×`height`. Drawn through a 2D canvas instead,
 * WebKit copied every canvas back through the CPU into WebGL, ~11 ms per 1080p layer and ~28 ms per 4K one: an overlay
 * made an iPhone export 3× slower (2026-10-30). A keyframe while scrubbing, and a frame too big for a texture, still come
 * as an upright canvas. The decoder frame stays open until the stream reads on: draw it before the clip's next read.
 */
export interface Picture { image: HTMLCanvasElement | VideoFrame; width: number; height: number; turn?: Turn; timestamp: number; exact: boolean; hdr?: HdrFrame; as601?: boolean }

type Answer = <T>(work: Promise<T>, drop: (late: T) => void) => Promise<T>;

/**
 * One decoder for the keyframes a scrub shows, kept from step to step (audit V-248). `VideoSampleSink.getSample` made,
 * configured and closed a decoder for every step: 20–60 ms of each on WebKit (2026-11-16). Here each step asks
 * Mediabunny's `samplesAtTimestamps` for the keyframe's time and then for a time before the track: that one has no
 * packet, so Mediabunny flushes the decoder and gives the keyframe out at once, and the decoder waits for the next step.
 * The decoding is Mediabunny's, the same as getSample's: rotation, colour space and the browsers' workarounds stay.
 * Mediabunny closes the decoder when the times end (`close`) or the decoder fails.
 */
class KeyDecoder {
  private times: number[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  private readonly out: AsyncGenerator<VideoSample | null, void, unknown>;

  constructor(sink: VideoSampleSink) { this.out = sink.samplesAtTimestamps(this.feed()); }

  /** False once the decoder has stopped: a new one is made for the next step. */
  get alive(): boolean { return !this.ended; }

  private async *feed(): AsyncGenerator<number, void, unknown> {
    for (;;) {
      const t = this.times.shift();
      if (t !== undefined) yield t;
      else if (this.ended) return;
      else await new Promise<void>((r) => { this.wake = r; });
    }
  }

  private ask(...t: number[]): void {
    this.times.push(...t);
    this.wake?.();
    this.wake = null;
  }

  /** The frame starting at or before `t` (a keyframe's time: one decode); null if there is none. */
  async at(t: number, answer: Answer): Promise<VideoSample | null> {
    const drop = (late: IteratorResult<VideoSample | null>) => { if (!late.done) late.value?.close(); };
    this.ask(t, Number.NEGATIVE_INFINITY);
    const got = await answer(this.out.next(), drop);
    if (got.done) { this.close(); return null; }
    try {
      drop(await answer(this.out.next(), drop)); // the time before the track: no frame, only the flush
    } catch (e) {
      got.value?.close();
      throw e;
    }
    return got.value;
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.times.length = 0;
    void this.out.return(undefined).catch(() => undefined);
    this.ask();
  }
}

/**
 * Sequential per-clip decoding (docs/04, H4). Frames the preview skips are closed without being drawn: only the
 * frame actually shown is converted to a canvas. Converting every decoded frame used to take ~90% of the main
 * thread during playback and made long projects play at ~1 fps.
 */
class VideoStream {
  lastUsed = 0;
  private it: AsyncGenerator<VideoSample, void, unknown> | null = null;
  private cur: VideoSample | null = null;
  private nxt: VideoSample | null = null;
  /**
   * The newest timestamp `pull` has handed out since the stream last sought. A decoder can hand a frame after a later one
   * (iOS 26.0–26.3, audit V-105; Mediabunny puts back a frame one place late, not two): shown, it would step the picture
   * back, a jerk in the preview and in the file. Such a frame is let go and the picture holds the one before instead.
   */
  private pulled = -Infinity;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  // Two canvases alternate so a frame being uploaded is never overwritten by the next one. Made on first use: frames
  // that go to the GPU as they are never need them.
  private canvases: HTMLCanvasElement[] | null = null;
  private flip = 0;
  private shown: StreamFrame | null = null;
  /** The decoder frame handed out last: a copy of the sample's, so it stays valid if Mediabunny closes the sample. */
  private out: { sample: VideoSample; frame: VideoFrame; picture: Picture } | null = null;
  /** The decoder of a scrub's keyframes, while the finger moves (V-248). */
  private keys: KeyDecoder | null = null;
  private keysIdle: ReturnType<typeof setTimeout> | undefined;
  /** The last read showed a scrub's keyframe: the next one is its exact frame, still part of the scrub. */
  private afterKey = false;
  /** The time of the last read: the same frame drawn again is neither a scrub step nor playing. */
  private lastT = Number.NaN;
  /**
   * Where a decoder failed, up to the next keyframe: those frames are decoded one at a time, by a decoder that stops at each
   * (`keyframe`), and a fresh one starts at the keyframe. A decoder runs ahead of what is shown: one that failed crossing
   * into the next group of pictures — the iPhone's VP9 decoder where the frame size changes (V-232) — failed again from
   * the same keyframe at every retry, and the export stopped with «decoder stopped».
   */
  private split: { from: number; at: number } | null = null;
  private abandon!: (e: Error) => void;
  /** Rejects when the stream is closed: whoever waits for a silent decoder is let go at once. */
  private readonly closing = new Promise<never>((_, reject) => { this.abandon = reject; });

  constructor(
    readonly assetId: string,
    private sink: VideoSampleSink, private packets: EncodedPacketSink, private width: number, private height: number,
    /** Asks the pool to close the other streams nobody is drawing: a phone has few hardware decoders. */
    private starved?: () => void,
    private hdr?: HdrTrack,
    /** The track says BT.601: frames labelled bt709 were decoded with the wrong matrix. */
    private sd = false,
  ) { this.closing.catch(() => undefined); }

  /** A decoder's answer, or an error if it stays silent; `drop` closes what arrives after nobody is waiting. */
  private answer<T>(work: Promise<T>, drop: (late: T) => void): Promise<T> {
    let gone = false;
    void work.then((v) => { if (gone || this.closed) drop(v); }, () => undefined);
    const wait = (): Promise<T> => within(Promise.race([work, this.closing]), DECODER_MS, () => {
      // A page in the background may simply be paused: that is not a decoder gone silent.
      if (typeof document !== 'undefined' && document.hidden) return wait();
      gone = true;
      throw new Error('The decoder stopped answering');
    });
    return wait();
  }

  /** `frameMax`: an exact frame at most this big on its long side comes as the decoder's frame (0: always a canvas). */
  frameAt(t: number, fast = false, frameMax = 0): Promise<Picture | null> {
    const run = this.queue.then(async () => {
      // A scrub's keyframe decoder stays while a finger scrubs, its steps and the exact frame after each, and goes once the
      // finger has rested KEYS_IDLE_MS after that frame: an exact frame can take seconds. A read of another time (playing)
      // lets it go at once; the same frame drawn again (the screen changed around it) changes nothing.
      const scrub = fast || this.afterKey;
      const again = !scrub && t === this.lastT;
      this.afterKey = false;
      this.lastT = t;
      if (scrub) clearTimeout(this.keysIdle);
      else if (!again) this.dropKeys();
      try {
        return await this.readSafe(t, fast, frameMax);
      } finally {
        if (scrub) this.restKeys();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The next decoded sample; null once the stream is closed (a sample that arrives late is closed, not kept). */
  private async pull(): Promise<VideoSample | null> {
    const it = this.it;
    if (!it || this.closed) return null;
    for (;;) {
      const r = await this.answer(it.next(), (late) => { if (!late.done) late.value.close(); });
      if (r.done) return null;
      if (this.closed || it !== this.it) { r.value.close(); return null; }
      if (r.value.timestamp < this.pulled - 1e-6) { r.value.close(); continue; } // out of order: never drawn (V-105)
      this.pulled = r.value.timestamp;
      return r.value;
    }
  }

  /** Stops the running decoder and forgets its samples; the next read seeks afresh. */
  private async reset(): Promise<void> {
    const it = this.it;
    this.it = null;
    this.pulled = -Infinity;
    this.drop();
    // A generator waiting on a silent decoder would not return until it answers.
    if (it) await within(it.return().catch(() => undefined), 1000, () => undefined);
  }

  /**
   * A decoder can stop under us. A sample is closed when the browser reclaims a phone's hardware decoder or Mediabunny's
   * iterator closes a clip's last frame ("VideoSample is closed"); the decoder itself fails when the system takes it
   * back — WebKit's "Decoder failure" (EncodingError) after the app was in the background, under memory pressure or
   * with too many videos decoding at once, Chromium's "Codec reclaimed". Either way the stream was dead until a reload:
   * the preview showed the error on every frame (v1.6, the owner). Now decoding restarts from the keyframe: at once,
   * then after the pool frees the decoders nobody is drawing (`starved`) and a pause. A decoder that fails a third
   * time is a file this device cannot decode, said in words a person can act on.
   */
  private async readSafe(t: number, fast: boolean, frameMax: number): Promise<Picture | null> {
    let first: unknown;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.read(t, fast, frameMax);
      } catch (e) {
        if (this.closed) return null;
        if ((e as Error)?.name === 'AbortError') throw e;
        // The file's bytes could not be read even with a new lease: a new decoder would read the same nothing, and the
        // person would be told the decoder stopped (S-1-13). It goes up as what it is.
        if (isStorageError(e)) throw e;
        first ??= e;
        console.warn(`Video decoding failed (attempt ${attempt + 1}), restarting the decoder`, e);
        // The scrub's keyframe decoder goes too: a phone that took one decoder back has none to spare for an idle one.
        this.dropKeys();
        await this.reset();
        if (attempt === 0) { const at = await this.keyAfter(t); this.split = at === null ? null : { from: t, at }; }
        if (attempt >= DECODE_RETRIES) throw new MediaError(DECODER_FAILED, { error: errorText(first) });
        if (attempt > 0) {
          this.starved?.();
          await new Promise((r) => setTimeout(r, 250 * attempt));
          if (this.closed) return null;
        }
      }
    }
  }

  private drop(): void {
    this.cur?.close();
    this.nxt?.close();
    this.cur = this.nxt = null;
    this.out?.frame.close();
    this.out = null;
  }

  private canvasPicture(f: StreamFrame): Picture {
    return { image: f.canvas, width: f.canvas.width, height: f.canvas.height, timestamp: f.timestamp, exact: f.exact, hdr: f.hdr, as601: f.as601 };
  }

  private show(s: VideoSample, exact: boolean, frameMax: number): Picture {
    // A frame of another shape than the track's (the size changes inside the file) is fitted only on the canvas path; the
    // frame path would stretch it over the slot, on WebKit alone (audit V-232).
    const hdr = hdrForFrame(this.hdr, s.colorSpace.matrix);
    const sameShape = Math.abs(s.displayWidth * this.height - s.displayHeight * this.width) <= 0.02 * s.displayHeight * this.width;
    // A scrub's keyframe goes the same way as an exact frame: through a 2D canvas WebKit copied every step on the CPU into
    // WebGL, and a 1080p step missed 100 ms (SW-A-16). The frame is a copy, so it outlives the sample closed after it.
    if (sameShape && Math.max(s.codedWidth, s.codedHeight) <= frameMax) {
      if (this.out?.sample !== s) {
        this.out?.frame.close();
        const frame = s.toVideoFrame();
        this.out = { sample: s, frame, picture: { image: frame, width: this.width, height: this.height, turn: { rotation: s.rotation, flip: s.flip }, timestamp: s.timestamp, exact, hdr, as601: decodedAs709(this.sd, s.colorSpace.matrix) } };
      }
      this.shown = null; // a scrub that finds no keyframe must not bring back an older canvas
      return { ...this.out.picture, exact };
    }
    if (this.shown?.timestamp !== s.timestamp || this.shown.exact !== exact) {
      this.canvases ??= [0, 1].map(() => Object.assign(document.createElement('canvas'), { width: this.width, height: this.height }));
      const canvas = this.canvases[(this.flip ^= 1)];
      const ctx = canvas.getContext('2d')!;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      s.drawWithFit(ctx, { fit: 'contain' }); // applies the rotation of phone videos
      this.shown = { canvas, timestamp: s.timestamp, exact, hdr, as601: decodedAs709(this.sd, s.colorSpace.matrix) };
    }
    return this.canvasPicture(this.shown);
  }

  private async read(t: number, fast: boolean, frameMax: number): Promise<Picture | null> {
    if (this.closed) return null;
    const cur = this.cur;
    const far = !this.it || !cur || t < cur.timestamp - 1e-4 || t > cur.timestamp + 2.5;
    // While a finger scrubs, even a short jump forward is a keyframe now: decoding up to the exact frame took seconds on
    // files with few keyframes (audit V-173). The exact frame follows once the finger rests.
    if (fast && (far || t > cur.timestamp + SCRUB_GAP)) {
      // Scrubbing: show the nearest keyframe right away (one decode); the exact frame follows when asked.
      const key = await this.answer(this.packets.getKeyPacket(t), () => undefined);
      this.afterKey = true;
      const s = await this.keyframe(key?.timestamp ?? t);
      if (!s || this.closed) { s?.close(); return this.out ? { ...this.out.picture, exact: false } : this.shown && this.canvasPicture(this.shown); }
      const f = this.show(s, false, frameMax);
      s.close();
      return f;
    }
    if (this.split && t >= this.split.at - 1e-6) this.split = null; // past it: a fresh decoder from its keyframe
    if (this.split && t >= this.split.from - 1e-6) {
      const s = await this.keyframe(t); // the frame at t, decoded up to it and no further
      if (!s || this.closed) { s?.close(); return null; }
      const f = this.show(s, true, frameMax);
      s.close();
      return f;
    }
    if (far) {
      await this.reset();
      if (this.closed) return null;
      this.it = this.sink.samples(t);
      this.cur = await this.pull();
      this.nxt = this.cur ? await this.pull() : null;
    }
    while (this.nxt && this.nxt.timestamp <= t + 1e-4) {
      this.cur?.close(); // skipped: never drawn
      this.cur = this.nxt;
      this.nxt = null;
      this.nxt = await this.pull();
    }
    const c = this.cur;
    if (!c || this.closed) return null;
    return this.show(c, true, frameMax);
  }

  /** The time of the first keyframe after `t`, or null (none, or the index cannot say). */
  private async keyAfter(t: number): Promise<number | null> {
    try {
      const p = await this.answer(this.packets.getPacket(t), () => undefined);
      const k = p && (await this.answer(this.packets.getNextKeyPacket(p), () => undefined));
      return k && k.timestamp > t + 1e-6 ? k.timestamp : null;
    } catch {
      return null; // without a keyframe to stop at, a retry starts over as before
    }
  }

  /** A keyframe through the scrub's decoder, made at the first step and let go once the finger rests or it fails. */
  private async keyframe(t: number): Promise<VideoSample | null> {
    const keys = (this.keys ??= new KeyDecoder(this.sink));
    try {
      return await keys.at(t, (work, drop) => this.answer(work, drop));
    } catch (e) {
      keys.close(); // failed or silent: the next try makes a new decoder, as getSample did every time
      throw e;
    } finally {
      if (this.keys === keys && !keys.alive) this.keys = null;
    }
  }

  /** The finger rests from now: the keyframe decoder goes if no scrub step comes within KEYS_IDLE_MS. */
  private restKeys(): void {
    clearTimeout(this.keysIdle);
    if (this.keys?.alive) this.keysIdle = setTimeout(() => this.dropKeys(), KEYS_IDLE_MS);
  }

  private dropKeys(): void {
    clearTimeout(this.keysIdle);
    this.keys?.close();
    this.keys = null;
  }

  close(): void {
    this.closed = true;
    this.abandon(new Error('The stream was closed'));
    this.dropKeys();
    void this.reset();
    // Its two canvases go with it, not with the next garbage collection (audit V-169).
    this.canvases?.forEach(letGo);
    this.canvases = null;
    this.shown = null;
  }
}

interface Handle { input: Input; video: InputVideoTrack | null; hdr?: HdrTrack; sd: boolean; audio: () => Promise<InputAudioTrack | null> }
/** A photo the pool holds; `bitmap` once it is decoded. */
interface Photo { loading: Promise<ImageBitmap>; bitmap: ImageBitmap | null; used: number }
/** Decoded photos a pool keeps: dozens at preview size, a handful at 4K. */
const IMAGE_BUDGET = 192 * 1024 * 1024;

/** Owns decoders for one consumer (preview or export). Dispose when done. */
export class MediaPool {
  private handles = new Map<string, Promise<Handle>>();
  private images = new Map<string, Photo>();
  private streams = new Map<string, VideoStream>();
  private opening = new Map<string, Promise<VideoStream | null>>();
  private disposed = false;

  constructor(private maxDim: number) {}

  private handle(assetId: string): Promise<Handle> {
    let h = this.handles.get(assetId);
    if (!h) {
      h = (async () => {
        // Read by the asset's id through the door, which replaces a Blob that stops reading (docs/19, S-1-13). Not a
        // whole Blob: in a private tab that is the file put together in memory (audit V-253).
        const media = await openReader(assetId);
        if (!media) throw new MediaError('Media file is missing from this device');
        const input = await openInput(media);
        try {
          const video = await input.getPrimaryVideoTrack();
          // Which sound track plays is found by decoding its first packet: asked when the sound is wanted, not before the
          // first picture of a clip (a scrub into a clip not opened yet waited for it, audit V-248). A check that failed
          // is made again when asked again, as the whole handle was before.
          let audio: Promise<InputAudioTrack | null> | null = null;
          const sound = () => (audio ??= playableAudioTrack(input).catch((e: unknown) => { audio = null; throw e; }));
          return { input, video, hdr: video ? await hdrTransfer(video) : undefined, sd: !!video && await sdMatrix(video), audio: sound };
        } catch (e) {
          input.dispose(); // a file that does not open is asked for again: no try leaves its input behind
          throw e;
        }
      })();
      h.catch(() => this.handles.delete(assetId));
      this.handles.set(assetId, h);
    }
    return h;
  }

  /**
   * A photo at most `maxDim` on its long side (v1.4.3). The pool keeps every image of the project, and a 12 MP iPhone
   * photo is 48.8 MB decoded: ten of them took ~0.5 GB in the preview alone, as much again while exporting.
   */
  image(assetId: string): Promise<ImageBitmap> {
    let photo = this.images.get(assetId);
    if (!photo) {
      const made: Photo = { bitmap: null, used: 0, loading: getBlob(assetId).then(async (b) => {
        if (!b) throw new MediaError('Image is missing from this device');
        return (made.bitmap = await fitBitmap(await createImageBitmap(b), this.maxDim));
      }) };
      photo = made;
      made.loading.catch(() => this.images.delete(assetId));
      this.images.set(assetId, made);
    }
    photo.used = performance.now();
    return photo.loading;
  }

  /**
   * Lets go of photos, oldest first, until the rest fit in `budget` bytes; the ones in `keep` (on screen) stay. A photo
   * is one decode away from coming back, and a slideshow in 4K held every picture to the end (audit V-190).
   */
  trimImages(keep: Set<string>, budget = IMAGE_BUDGET): void {
    const size = (b: ImageBitmap) => b.width * b.height * 4;
    let total = 0;
    for (const x of this.images.values()) if (x.bitmap) total += size(x.bitmap);
    if (total <= budget) return;
    for (const [id, x] of [...this.images].sort((a, b) => a[1].used - b[1].used)) {
      if (total <= budget) return;
      if (!x.bitmap || keep.has(id)) continue;
      total -= size(x.bitmap);
      x.bitmap.close();
      this.images.delete(id);
    }
  }

  /** The clip at `t` as an upright canvas: pixels to read (a still, finding a person). */
  async frame(clipId: string, assetId: string, t: number, fast = false): Promise<StreamFrame | null> {
    const p = await this.picture(clipId, assetId, t, fast);
    return p && { canvas: p.image as HTMLCanvasElement, timestamp: p.timestamp, exact: p.exact, as601: p.as601, hdr: p.hdr }; // frameMax 0: a canvas
  }

  /** The clip at `t` to draw on the GPU; `frameMax` as in `VideoStream.frameAt` (the compositor's `frameMax`). */
  async picture(clipId: string, assetId: string, t: number, fast = false, frameMax = 0): Promise<Picture | null> {
    let s: VideoStream | null | undefined = this.streams.get(clipId);
    if (s && s.assetId !== assetId) { // the clip now shows another file ("Reverse"): audit V-198
      s.close();
      this.streams.delete(clipId);
      s = null;
    }
    const fresh = !s;
    s ??= await this.open(clipId, assetId);
    if (!s) return null;
    s.lastUsed = performance.now();
    const picture = await s.frameAt(t, fast, frameMax);
    // The sound check runs once the clip has shown its first picture, so that Play does not wait for it either. Only on
    // the file the pool still holds: a picture that comes after the project was left must not open the file again.
    if (fresh) void this.handles.get(assetId)?.then((h) => h.audio()).catch(() => undefined);
    return picture;
  }

  /** One stream per clip, however many callers ask at once: each extra one held a decoder nobody closed (audit V-160). */
  private open(clipId: string, assetId: string): Promise<VideoStream | null> {
    const key = `${clipId}|${assetId}`;
    let o = this.opening.get(key);
    if (!o) {
      o = (async () => {
        const h = await this.handle(assetId);
        if (!h.video) return null;
        const [width, height] = fitSize(await h.video.getDisplayWidth(), await h.video.getDisplayHeight(), this.maxDim);
        const { EncodedPacketSink, VideoSampleSink } = await loadMediabunny();
        if (this.disposed) return null;
        const s = new VideoStream(assetId, new VideoSampleSink(h.video), new EncodedPacketSink(h.video), width, height, () => this.sweep(new Set([clipId]), 300), h.hdr, h.sd);
        s.lastUsed = performance.now();
        this.streams.get(clipId)?.close();
        this.streams.set(clipId, s);
        return s;
      })().finally(() => this.opening.delete(key));
      this.opening.set(key, o);
    }
    return o;
  }

  async audioSink(assetId: string, preview?: PreviewAudio): Promise<SoundSink | null> {
    const track = await (await this.handle(assetId)).audio();
    if (!track) return null;
    // Prefer bounded native preview windows for the AAC track we picked, regardless of its container or MIME.
    const nativePreview = preview && await track.getCodec() === 'aac' ? preview : undefined;
    return new ResilientSink(track, nativePreview, assetId);
  }

  async hasAuthoredAudioClock(assetId: string, signal?: AbortSignal): Promise<boolean> {
    const track = await (await this.handle(assetId)).audio();
    return !!track && new ResilientSink(track, undefined, assetId).usesAuthoredClock(signal);
  }

  /** Closes decoders of clips that were not used recently (hardware decoders are scarce on phones). */
  sweep(keep: Set<string>, idleMs = 1500): void {
    const now = performance.now();
    for (const [id, s] of this.streams) {
      if (!keep.has(id) && now - s.lastUsed > idleMs) { s.close(); this.streams.delete(id); }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.release();
  }

  /** Lets go of every file, decoder and picture: the project was left. The pool opens them again when asked. */
  release(): void {
    for (const s of this.streams.values()) s.close();
    this.streams.clear();
    for (const h of this.handles.values()) h.then((x) => x.input.dispose(), () => undefined);
    this.handles.clear();
    for (const i of this.images.values()) i.loading.then((b) => b.close(), () => undefined);
    this.images.clear();
  }
}

// ---- Timeline visuals (cached per asset for the session) ----

export interface Thumb { t: number; bmp: ImageBitmap }
class ThumbWorkerFailure extends Error {}
const thumbCache = new Map<string, Promise<Thumb[]>>();
/** One clip's thumbnails get this long (a decoder that hangs in the worker must not hold them forever, docs/12 G2). */
const THUMBS_MS = 60_000;
let thumbGeneration = 0;

/** The project just left owns both its bitmaps and the worker's pending reads. */
export function forgetThumbs(): void {
  thumbGeneration++;
  if (thumbWorker) stopThumbWorker(thumbWorker, new Error('The thumbnail project was closed'));
  for (const p of thumbCache.values()) void p.then(closeThumbs, () => undefined);
  thumbCache.clear();
}

let thumbWorker: Worker | null | undefined;
// The bootstrap URL belongs to the pending startup. Jobs stay queued until it reports the decoder is ready.
let thumbBootstrapURL: string | undefined;
let nextJob = 0;
const waiting = new Map<number, { post: ThumbPost; out: Thumb[]; media: ChunkedMedia; failed?: unknown; resolve: (t: Thumb[]) => void; reject: (e: unknown) => void }>();
type ThumbStarted = { started: true } | { started: false; error: string };

// WebKit can cancel the worker script before pagehide. If the person cancels leaving, the film strip can still recover.
let leavingDuringThumbStartup: Promise<void> | null = null;
function onLeaveDuringThumbStartup(): void {
  leavingDuringThumbStartup ??= new Promise((resolve) => setTimeout(() => {
    leavingDuringThumbStartup = null;
    resolve();
  }, 2000));
}

function closeThumbs(list: Thumb[]): void {
  for (const thumb of list) thumb.bmp.close();
}

function releaseThumbBootstrap(): void {
  if (thumbBootstrapURL !== undefined) URL.revokeObjectURL(thumbBootstrapURL);
  thumbBootstrapURL = undefined;
}

function stopThumbWorker(wk: Worker, error: Error): void {
  window.removeEventListener('beforeunload', onLeaveDuringThumbStartup);
  wk.onmessage = null;
  wk.onerror = null;
  wk.terminate();
  releaseThumbBootstrap();
  thumbWorker = undefined;
  for (const job of waiting.values()) {
    closeThumbs(job.out);
    job.reject(error);
  }
  waiting.clear();
}

/** The shared thumbnail worker, or null where workers can't decode (then thumbnails render on this thread). */
function worker(): Worker | null {
  if (thumbWorker !== undefined) return thumbWorker;
  try {
    if (typeof OffscreenCanvas === 'undefined' || typeof VideoDecoder === 'undefined') throw new Error('no worker decoding');
    // A native worker entry request can report a WebKit page error even with a worker error handler.
    // Load the decoder inside the worker so the denied request reaches the existing fallback as a rejection.
    thumbBootstrapURL = URL.createObjectURL(new Blob([thumbBootstrap], { type: 'text/javascript' }));
    const wk = (thumbWorker = new Worker(thumbBootstrapURL, { type: 'module', name: 'thumbs.worker' }));
    window.addEventListener('beforeunload', onLeaveDuringThumbStartup);
    const answer = (m: ThumbIn, transfer: Transferable[] = []) => {
      if (thumbWorker === wk) wk.postMessage(m, transfer);
    };
    const fail = (error: string) => {
      if (thumbWorker !== wk) return;
      stopThumbWorker(wk, new ThumbWorkerFailure(error));
      thumbWorker = null;
    };
    wk.onmessage = (e: MessageEvent<ThumbReply | ThumbStarted>) => {
      const r = e.data;
      if ('started' in r) {
        if (thumbWorker !== wk) return;
        window.removeEventListener('beforeunload', onLeaveDuringThumbStartup);
        releaseThumbBootstrap();
        if (!r.started) { fail(r.error); return; }
        for (const { post } of waiting.values()) answer({ job: post });
        return;
      }
      const w = waiting.get(r.id);
      if ('read' in r) {
        // The worker reads the job's file through this thread's door: bytes cross, a Blob never does (docs/19 H8).
        if (!w) { answer({ read: r.read, error: 'The thumbnail job is gone' }); return; }
        // A storage error is kept here: the worker hands back only words, and the strip's next try depends on the kind.
        w.media.read(r.start, r.end).then((b) => answer({ read: r.read, bytes: b.buffer }, [b.buffer]), (err: unknown) => { if (isStorageError(err)) w.failed ??= err; answer({ read: r.read, error: String(err) }); });
        return;
      }
      if (!w) {
        if ('bmp' in r) r.bmp.close();
        return;
      }
      if ('bmp' in r) { w.out.push({ t: r.t, bmp: r.bmp }); return; }
      waiting.delete(r.id);
      if (r.error) {
        closeThumbs(w.out);
        w.reject(w.failed ?? new Error(r.error));
      } else w.resolve(w.out);
    };
    wk.onerror = () => fail('thumbnail worker failed');
    wk.postMessage(new URL(thumbScript, document.baseURI).href);
  } catch {
    if (thumbWorker) stopThumbWorker(thumbWorker, new ThumbWorkerFailure('thumbnail worker startup failed'));
    else releaseThumbBootstrap();
    thumbWorker = null;
  }
  return thumbWorker;
}

async function renderThumbsHere(job: ThumbJob, generation: number): Promise<Thumb[]> {
  const { renderThumbs } = await import('./thumbs.worker');
  if (generation !== thumbGeneration) return [];
  const frames: Thumb[] = [];
  try {
    await renderThumbs(job, (t, bmp) => frames.push({ t, bmp }), document.createElement('canvas'));
    return frames;
  } catch (error) {
    closeThumbs(frames);
    throw error;
  }
}

/**
 * Pauses before a film strip or a waveform is made again after its file did not read (S-1-13-1). On the iPhone a take's
 * record stayed unreadable for 10 and 19.6 s in 2 of 60 runs, past the 7.8 s a read waits for a new lease, and the
 * strip that gave up then stayed empty while the take played. A file that is gone is not asked for again.
 */
export const AGAIN_MS = [15_000, 45_000];
async function again<T>(make: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await make();
    } catch (e) {
      if (!isStorageError(e) || e instanceof MediaMissing || i >= AGAIN_MS.length) throw e;
      await new Promise((r) => setTimeout(r, AGAIN_MS[i]));
    }
  }
}

export function thumbnails(assetId: string, duration: number, height = 96): Promise<Thumb[]> {
  let p = thumbCache.get(assetId);
  if (!p) {
    const generation = thumbGeneration;
    p = again(async () => {
      if (generation !== thumbGeneration) return [];
      // By the asset's id through the door, on this thread: a Blob that stops reading is replaced (S-1-13).
      const media = await openReader(assetId);
      if (!media || generation !== thumbGeneration) return [];
      if (media.type.startsWith('image/')) {
        const blob = await getBlob(assetId); // a photo is decoded from a whole Blob
        if (!blob) return [];
        // Resize options are not supported everywhere (older Safari); fall back to full size.
        const bmp = await createImageBitmap(blob, { resizeHeight: height, resizeQuality: 'medium' }).catch(() => createImageBitmap(blob));
        return [{ t: 0, bmp }];
      }
      const job: ThumbJob = { id: ++nextJob, media, duration, height, count: Math.min(40, Math.max(2, Math.ceil(duration / 1.5))) };
      // The worker decodes; the bytes it asks for are read here, so a file kept in chunks shares this thread's two-chunk
      // cache and is not cached twice (audit V-253).
      const w = worker();
      const post: ThumbPost = { id: job.id, size: media.size, type: media.type, duration, height, count: job.count };
      const out = w
        ? await within(new Promise<Thumb[]>((resolve, reject) => {
          waiting.set(job.id, { post, out: [], media, resolve, reject });
          if (thumbBootstrapURL === undefined) w.postMessage({ job: post } satisfies ThumbIn);
        }), THUMBS_MS, () => {
          // A decoder in the worker hung: the worker goes (with what it holds), the strip retries on its next showing.
          const error = new Error('thumbnails took too long');
          if (thumbWorker === w) stopThumbWorker(w, error);
          throw error;
        }).catch(async (error: unknown) => {
          if (!(error instanceof ThumbWorkerFailure)) throw error;
          if (leavingDuringThumbStartup) await leavingDuringThumbStartup;
          // Retry the current strip once. A project that closed has already released its media.
          return generation === thumbGeneration ? renderThumbsHere(job, generation) : [];
        })
        : await renderThumbsHere(job, generation);
      if (generation === thumbGeneration) mark(`thumbs:${assetId}`);
      return out;
    });
    p.catch(() => { if (thumbCache.get(assetId) === p) thumbCache.delete(assetId); });
    thumbCache.set(assetId, p);
  }
  return p;
}

export const PEAKS_PER_SEC = 50;
const peakCache = new Map<string, Promise<Float32Array>>();

const couldContainAac = (mime: string) => !mime || mime === 'application/octet-stream' || /(?:mp4|m4[av]|quicktime|aac)/i.test(mime);

/** Identifies the clock for a source before its derived audio is selected or regenerated. */
export async function inspectSourceAudioClock(asset: Asset, signal?: AbortSignal): Promise<Asset['audioClock']> {
  if (!asset.hasAudio || !couldContainAac(asset.mime) || typeof AudioDecoder === 'undefined') return undefined;
  signal?.throwIfAborted();
  const media = await openReader(asset.id);
  if (!media) return undefined;
  const input = await openInput(media);
  try {
    const tracks = await input.getAudioTracks();
    const authored = (track: InputAudioTrack) => new ResilientSink(track, undefined, asset.id).usesAuthoredClock(signal);
    for (const track of tracks) {
      if (!await authored(track)) continue;
      if (tracks.length === 1) return 'authored-aac';
      const selected = await playableAudioTrack(input);
      return selected && await authored(selected) ? 'authored-aac' : undefined;
    }
    return undefined;
  } finally {
    input.dispose();
  }
}

/** An old attachment stays representative until its original is verified to use authored timing. */
export async function versionProjectAudioClocks(p: Project, signal: AbortSignal): Promise<Project> {
  const ids = new Set(p.tracks.flatMap(({ clips }) => clips.filter(isSound)
    .filter((clip) => clip.audioAssetId && needsSoundJob(p, clip)).map(({ assetId }) => assetId)));
  let assets = p.assets;
  for (const id of ids) {
    signal.throwIfAborted();
    const source = p.assets[id];
    if (source.audioClock) continue;
    try {
      const audioClock = await inspectSourceAudioClock(source, signal);
      signal.throwIfAborted();
      if (audioClock) {
        if (assets === p.assets) assets = { ...assets };
        assets[id] = { ...source, audioClock };
      }
    } catch (error) {
      signal.throwIfAborted();
      console.warn('Could not inspect the clock of stored audio', error);
    }
  }
  return assets === p.assets ? p : { ...p, assets };
}

export function waveform(assetId: string): Promise<Float32Array> {
  let p = peakCache.get(assetId);
  if (!p) {
    p = again(async () => {
      const stored = await getPeaks(assetId);
      if (stored && typeof AudioDecoder === 'undefined') return stored;
      // Read right after an import, as a camera take's pieces go (S-1-13): through the door that replaces a dead Blob.
      const media = await openReader(assetId);
      if (!media) return stored ?? new Float32Array();
      if (stored && !couldContainAac(media.type)) return stored;
      const input = await openInput(media);
      try {
        if (stored) {
          const tracks = await input.getAudioTracks();
          if (tracks.length === 1 && !await new ResilientSink(tracks[0], undefined, assetId).usesAuthoredClock()) return stored;
        }
        const audio = await playableAudioTrack(input);
        if (!audio) return stored ?? new Float32Array();
        const sink = new ResilientSink(audio, undefined, assetId);
        const authored = await sink.usesAuthoredClock();
        if (stored && !authored) return stored;
        const duration = await input.computeDuration();
        const peaks = new Float32Array(Math.ceil(duration * PEAKS_PER_SEC) + 1);
        for await (const { buffer, timestamp } of sink.buffers()) {
          const data = buffer.getChannelData(0);
          const step = buffer.sampleRate / PEAKS_PER_SEC;
          for (let i = 0; i < data.length; i++) {
            const bin = Math.floor(timestamp * PEAKS_PER_SEC + i / step);
            const v = Math.abs(data[i]);
            if (bin < peaks.length && v > peaks[bin]) peaks[bin] = v;
          }
        }
        // The persisted peaks are still read by older versions and browsers unable to verify authored timing.
        if (!authored) await putPeaks(assetId, peaks);
        mark(`wave:${assetId}`);
        return peaks;
      } finally {
        input.dispose();
      }
    });
    p.catch(() => peakCache.delete(assetId));
    peakCache.set(assetId, p);
  }
  return p;
}

/** Full-resolution still of a video asset at source time `t`, as JPEG (for freeze frames). */
export async function captureFrame(assetId: string, t: number): Promise<Blob> {
  const pool = new MediaPool(4096);
  try {
    const f = await pool.frame('__capture', assetId, t);
    if (!f) throw new MediaError('Could not read this frame');
    const c = document.createElement('canvas');
    c.width = f.canvas.width;
    c.height = f.canvas.height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(f.canvas, 0, 0);
    // The canvas holds what the decoder gave: an HDR signal or a BT.601 video decoded as BT.709 is put right here, as
    // the compositor does for the video itself, or a freeze frame would not match the clip it comes from.
    if (f.hdr || f.as601) {
      const image = ctx.getImageData(0, 0, c.width, c.height);
      correctPixels(image.data, f);
      ctx.putImageData(image, 0, 0);
    }
    try {
      return await new Promise<Blob>((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new MediaError('Could not encode the frame'))), 'image/jpeg', 0.92));
    } finally {
      letGo(c); // a full-size frame: not left to the collector (audit V-169)
    }
  } finally {
    pool.dispose();
  }
}
