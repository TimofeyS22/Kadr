// Export: renders every frame through the same buildFrame → Compositor path as the preview,
// mixes audio in sample-aligned windows, and muxes with Mediabunny (MP4 H.264/AAC when available).
import {
  AudioBufferSource, CanvasSource, EncodedVideoPacketSource, Mp4OutputFormat, Output, QUALITY_HIGH, QUALITY_VERY_HIGH,
  StreamTarget, WebMOutputFormat, canEncodeVideo, getFirstEncodableAudioCodec, getFirstEncodableVideoCodec,
  type Quality, type StreamTargetChunk,
} from 'mediabunny';
import { ExportBlobTarget, MemoryTarget } from './memTarget';
import { compactExportMp4 } from './compactExportMp4';
import { soundQuality } from './soundBitrate';
import { diskFile } from './opfs';
import { abandon } from './abandon';
import { encoderDelay } from './encoderDelay';
import { letGo } from '../lib/canvas';
import { Limiter, limitedGain } from '../core/dsp';
import { WholeFrames, encoderPieces } from './wholeFrames';
import { buildFrame, clipActiveOnFrame } from '../core/frame';
import { withoutGuides } from '../core/music';
import { avcBaseline } from '../core/avc';
import { AudioWindowMix, soundEntries } from './audio';
import { clipEnd, mainTrack, projectDuration } from '../core/timeline';
import type { Project } from '../core/types';
import { Compositor, GPU_LOST, slotOf } from './compositor';
import { MediaError, MediaPool } from './media';
import { resolveDrawables } from './render';
import { warmFaces } from './faces';
import { warmSegmenter } from './segment';
import { TextRasterizer } from './text';
import { matchStreamRange } from './videoRange';
import { OriginalAvcMismatch, tryOriginalAvc, type OriginalAvc } from './originalAvc';
import { MAX_GIF_S, gifDelayMs, gifSize, outputSize, type Resolution, GIF_FPS } from './exportSizes';
export type { Resolution } from './exportSizes';
import { filmFrames } from '../core/exportProgress';
import { within } from '../lib/limits';
import { track } from '../lib/telemetry';

export interface ExportOptions {
  resolution: Resolution; fps: number; quality: 'standard' | 'high';
  /** Normalize the mix to -14 LUFS with a -1 dBFS limiter (default on). */
  loudness?: boolean;
  /** Opt in to copying long original video in a desktop browser context. */
  allowLongOriginalAvc?: boolean;
}
/**
 * A few frames of the file as it is made, for the sheet to show between its two marks (DESIGN.md, Progress): picture
 * `slot` of `frames`, spread over the film (core/exportProgress), handed over right after it is drawn, before the next one is.
 * Copying `frames` pictures costs the export nothing it would notice.
 */
export interface Film { frames: number; take(picture: HTMLCanvasElement, slot: number): void }

export interface ExportResult {
  blob: Blob; fileName: string; seconds: number;
  /** The file's name in the origin-private file system, where the export streamed it: a reload finds it there (SW-A-15). */
  disk?: string;
  /** Whether to trim the reservation padding again when restoring the streamed file. */
  compactedMp4?: boolean;
  /** The project has sound, but this browser encodes none: the file is silent, and the person is told. */
  noSound?: boolean;
}

const SAMPLE_RATE = 48000;
const AUDIO_WINDOW_S = 2;
const LOUDNESS_WINDOW_S = 10;
/** More than either encoder makes: AAC 47 packets a second, Opus 50. */
const AUDIO_PACKETS_PER_S = 60;

export const PLATFORM_LUFS = -14;
/**
 * «Even loudness» holds the true peak here, dBTP, measured between the samples (8× oversampled). At −1 dBFS of samples
 * the AAC encoder lifted live speech under music to −0.8 in the file, on WebKit and the iPhone (Q-31, L5). The peak bar
 * comes before the loudness goal (AES TD1004, EBU R128 for lossy streams): a sound whose loudness lives in its peaks
 * (clicks, hard percussion) comes out under −14 LUFS rather than squashed to reach it; speech, whose rare peaks the
 * limiter shaves without costing loudness, reaches it.
 */
const PLATFORM_CEILING_DBTP = -1.5;

const fileBase = (p: Project) => p.name.replace(/[^\p{L}\p{N}\-_ ]/gu, '').trim() || 'kadr';

/** Renders frames of a project into its own canvas through the preview's buildFrame → Compositor path. */
class FrameRenderer {
  readonly canvas = document.createElement('canvas');
  readonly pool: MediaPool;
  /** Frames where a video on screen gave no picture: black in the file, however "Ready" the screen says it is. */
  unread = 0;
  private readonly compositor: Compositor;
  private readonly text = new TextRasterizer();
  constructor(private readonly p: Project, readonly width: number, readonly height: number) {
    this.canvas.width = width;
    this.canvas.height = height;
    this.compositor = new Compositor(this.canvas, true);
    this.pool = new MediaPool(Math.max(width, height));
  }
  async draw(t: number): Promise<void> {
    const at = Math.min(t, Math.max(0, projectDuration(this.p) - 1e-3));
    const desc = buildFrame(this.p, at);
    const sources = await resolveDrawables(desc, this.pool, this.text, this.width, this.height, false, this.compositor.frameMax);
    this.check();
    for (const l of desc.layers) if (l.source.kind === 'video' && !sources.has(slotOf(l) ?? '')) this.unread++;
    this.compositor.draw(desc, sources);
    this.check();
    // The export only goes forward: a clip it has passed is never drawn again. Its decoder and frames lived to the end,
    // one decoder per clip (31 clips, 31 decoders and ~5 GB on a Mac), more than a phone has (audit V-171).
    this.pool.sweep(this.liveAt(at), 0);
    this.pool.trimImages(new Set(desc.layers.flatMap((l) => (l.source.kind === 'image' ? [l.source.assetId] : []))));
  }
  /** Video clips on screen at `t` or starting within half a second (opened ahead, as the preview does). */
  private liveAt(t: number): Set<string> {
    const keep = new Set<string>();
    for (const tr of this.p.tracks) for (const c of tr.clips) if (c.kind === 'video' && c.start <= t + 0.5 && clipEnd(c) > t - 0.05) keep.add(c.id);
    return keep;
  }
  /**
   * A lost WebGL context draws nothing, and a restored one has lost its textures: frames would be empty or wrong
   * (docs/12 §1.3 item 12). The export fails and says why instead.
   */
  check(): void {
    // A refused decoder frame left a layer out of this frame: the export starts again, its videos through canvases.
    if (this.compositor.everLost || this.compositor.isLost() || this.compositor.framesFailed) throw new MediaError(GPU_LOST);
  }
  /**
   * The encoder could not take the frame from the canvas: was it the context that went? WebKit says only «Canvas has
   * no frame» (InvalidStateError) for a canvas whose WebGL context is lost, and the loss of a GPU process reaches the page
   * a moment after the call failed: on an iPhone 15 a 4K export ended «Something went wrong» there instead of starting
   * again, as a lost context does (SW-L-2, V-190).
   */
  async lostWith(e: unknown): Promise<boolean> {
    if (this.compositor.everLost || this.compositor.isLost()) return true;
    if (!(e instanceof DOMException) || e.name !== 'InvalidStateError') return false;
    if (/canvas has no frame/i.test(e.message)) return true;
    await new Promise((r) => setTimeout(r, 200));
    return this.compositor.everLost || this.compositor.isLost();
  }
  /** Everything the export drew with goes back at once: textures deleted, the canvas made 0×0, the context let go. */
  dispose(): void {
    this.pool.dispose();
    this.compositor.dispose(true);
    this.text.dispose();
  }
}

/** The project mix in sample-exact windows, optionally loudness-normalized for social platforms. */
class MixStream {
  readonly total: number;
  private done = 0;
  private limiter: Limiter | null = null;
  private readonly frames = new WholeFrames(2);
  private readonly windows: AudioWindowMix;
  private analysis?: AudioWindowMix;
  private disposed = false;
  /** `skip`: samples to drop at the start, where the encoder puts its priming (see engine/encoderDelay). */
  constructor(private readonly p: Project, private readonly pool: MediaPool, duration: number, private readonly signal: AbortSignal, private skip = 0) {
    this.total = Math.round(duration * SAMPLE_RATE);
    this.windows = new AudioWindowMix(p, pool, SAMPLE_RATE, signal, AUDIO_WINDOW_S);
  }

  dispose(): void {
    this.disposed = true;
    this.windows.dispose();
    this.analysis?.dispose();
  }

  /** The buffer without the samples still owed to the encoder's priming. */
  private trim(b: AudioBuffer): AudioBuffer | null {
    if (!this.skip) return b;
    const k = Math.min(this.skip, b.length);
    this.skip -= k;
    if (k === b.length) return null;
    const res = new AudioBuffer({ length: b.length - k, numberOfChannels: b.numberOfChannels, sampleRate: b.sampleRate });
    for (let c = 0; c < b.numberOfChannels; c++) res.copyToChannel(b.getChannelData(c).subarray(k) as Float32Array<ArrayBuffer>, c);
    return res;
  }
  get finished(): boolean { return this.done >= this.total; }
  get progress(): number { return this.total ? this.done / this.total : 1; }
  due(untilS: number): boolean { return !this.finished && this.done < untilS * SAMPLE_RATE; }

  /**
   * Pre-pass: measures integrated loudness (BS.1770-4) and sets the gain for -14 LUFS as the file comes out of the
   * limiter (SW-D-5). A mix the limiter leaves alone is rendered once; one it would hold down is rendered again, up to
   * three times more, through the limiter.
   */
  async normalize(onProgress: (f: number) => void): Promise<void> {
    let passes = 0;
    const pass = async (each: (chans: Float32Array[]) => void) => {
      if (this.disposed) throw new DOMException('Export cancelled', 'AbortError');
      passes++;
      const analysis = this.analysis = new AudioWindowMix(this.p, this.pool, SAMPLE_RATE, this.signal, LOUDNESS_WINDOW_S);
      try {
        for (let i = 0; i < this.total; i += LOUDNESS_WINDOW_S * SAMPLE_RATE) {
          const j = Math.min(this.total, i + LOUDNESS_WINDOW_S * SAMPLE_RATE);
          const b = await analysis.render(i / SAMPLE_RATE, j / SAMPLE_RATE);
          each([b.getChannelData(0), b.getChannelData(1)]);
          onProgress(Math.min(1, (passes - 1 + j / this.total) / passes));
          await yieldToUi();
        }
      } finally {
        analysis.dispose();
        this.analysis = undefined;
      }
    };
    const gain = await limitedGain(pass, 2, SAMPLE_RATE, PLATFORM_LUFS, 12, PLATFORM_CEILING_DBTP, undefined, true);
    this.limiter = new Limiter(2, SAMPLE_RATE, gain, PLATFORM_CEILING_DBTP, undefined, undefined, true);
  }

  /**
   * Next pieces of the mix for the encoder, in whole codec frames (SW-A-14): WebKit's encoder stamps the packets of each
   * piece from the piece's start, and 2 s windows (93.75 AAC frames) left a short packet at every seam, the sound up to
   * 19 ms off its stamps. None while less than a grain is held (or the limiter holds a window back); the last read
   * carries the tail.
   */
  async read(): Promise<AudioBuffer[]> {
    const b = await this.mixed();
    const out = [b ? this.frames.push([b.getChannelData(0), b.getChannelData(1)]) : null, this.finished ? this.frames.flush() : null];
    return out.flatMap((piece) => (piece ? [...encoderPieces(piece)] : [])).map((part) => {
      const res = new AudioBuffer({ length: part[0].length, numberOfChannels: 2, sampleRate: SAMPLE_RATE });
      part.forEach((c, i) => res.copyToChannel(c as Float32Array<ArrayBuffer>, i));
      return res;
    });
  }

  /** The next window of the mix, levelled and without the priming; null for a window the limiter holds back. */
  private async mixed(): Promise<AudioBuffer | null> {
    const next = Math.min(this.total, this.done + AUDIO_WINDOW_S * SAMPLE_RATE);
    const buf = await this.windows.render(this.done / SAMPLE_RATE, next / SAMPLE_RATE);
    this.done = next;
    if (!this.limiter) return this.trim(buf);
    let out = this.limiter.process([buf.getChannelData(0), buf.getChannelData(1)]);
    if (this.finished) {
      const tail = this.limiter.flush();
      out = out.map((c, i) => { const x = new Float32Array(c.length + tail[i].length); x.set(c); x.set(tail[i], c.length); return x; });
    }
    if (!out[0].length) return null;
    const res = new AudioBuffer({ length: out[0].length, numberOfChannels: 2, sampleRate: SAMPLE_RATE });
    out.forEach((c, i) => res.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    return this.trim(res);
  }
}

// MessageChannel instead of setTimeout: timers are throttled to ~1/s in background tabs, messages are not.
const yieldToUi = () => new Promise<void>((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });

type Target = { target: StreamTarget; result: () => Promise<{ blob: Blob; disk?: string }>; drop?: () => void };
type DiskProgress = { pendingSince: number | null; finishedAt: number };

/** The browser gets this long to say which codecs it can encode (docs/12 G2): a query that never answers is a failure. */
const CAPS_MS = 10_000;
const noAnswer = (): never => { throw new MediaError('This device did not say whether it can encode video. Restart the browser and try again.'); };

/** The file system gets this long to open the export file; then the export goes to memory (QA, docs/11 §1.6). */
const OPFS_MS = 5000;

/** No frame got through the encoder for this long while Kadr was on screen: it is stuck (the iOS Simulator's H.264
 * encoder stops after a few frames, docs/12) and the export says so instead of standing at the same percent forever. */
const STALL_MS = 20_000;
/** The storage deadline for a pending write, close, or getFile (see the 16 MiB write limit in modelStore.ts). */
const DISK_STALL_MS = 30_000;
/** An export that failed gets this long to close its encoders before they are dropped. */
const ABANDON_MS = 5000;

/**
 * The muxer can wait on writer.ready or writer.close after the last frame, and the finished file still has to be
 * opened. A pending file operation has its own deadline. Time in the background does not count, and Cancel rejects
 * either wait at once.
 */
function stallGuard(signal: AbortSignal, disk: DiskProgress) {
  let last = performance.now();
  let visibleSince = last;
  let stalled: 'encoder' | 'disk' | null = null;
  let fail!: (e: Error) => void;
  const stop = new Promise<never>((_, reject) => { fail = reject; });
  stop.catch(() => undefined);
  const visibility = () => { visibleSince = performance.now(); };
  const cancel = () => fail(new DOMException('Export cancelled', 'AbortError'));
  signal.addEventListener('abort', cancel);
  document.addEventListener('visibilitychange', visibility);
  const timer = setInterval(() => {
    if (document.hidden) return visibility();
    if (stalled) return;
    const waitingForDisk = disk.pendingSince !== null;
    const since = Math.max(visibleSince, disk.pendingSince ?? Math.max(last, disk.finishedAt));
    if (performance.now() - since <= (waitingForDisk ? DISK_STALL_MS : STALL_MS)) return;
    stalled = waitingForDisk ? 'disk' : 'encoder';
    fail(new MediaError(waitingForDisk
      ? 'the browser’s storage does not answer'
      : 'The video encoder of this device stopped responding. Try a lower resolution or frame rate.'));
  }, 1000);
  return {
    tick() { last = performance.now(); },
    race: <T>(work: Promise<T>): Promise<T> => Promise.race([work, stop]),
    get stalled() { return stalled; },
    stop() { clearInterval(timer); signal.removeEventListener('abort', cancel); document.removeEventListener('visibilitychange', visibility); },
  };
}

/**
 * Closes the WebCodecs encoders inside mediabunny's sources. A stuck one never finishes its flush, and mediabunny has
 * no public way to force it once closing has begun; closing it rejects the flush, which lets the frames and the file go.
 */
function closeEncoders(...sources: unknown[]) {
  for (const s of sources) {
    const encoder = (s as { _encoder?: { encoder?: VideoEncoder | AudioEncoder | null } } | null)?._encoder?.encoder;
    if (encoder && encoder.state !== 'closed') {
      try { encoder.close(); } catch { /* closing already */ }
    }
  }
}

/** Warm the shared models before allocating export resources. Cancel stops this export's wait. */
async function warmModels(p: Project, signal: AbortSignal) {
  signal.throwIfAborted();
  const clips = p.tracks.flatMap((t) => t.clips);
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => { cancel = () => reject(signal.reason); });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.race([
      Promise.all([ // a failure shows per frame, as in the preview (render.ts)
        clips.some((c) => 'removeBg' in c && c.removeBg) ? warmSegmenter().catch(() => undefined) : undefined,
        clips.some((c) => 'privacy' in c && c.privacy?.faces) ? warmFaces().catch(() => undefined) : undefined,
      ]),
      aborted,
    ]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** The export file in the origin-private file system, or null where it cannot be had. */
async function openStream(ext: string, type: string, progress: DiskProgress): Promise<Target | null> {
  const disk = await diskFile('export', ext);
  if (!disk) return null; // OPFS unavailable (private mode, old browser)
  const writer = disk.writable.getWriter();
  let interrupt: (() => void) | undefined;
  const track = async <T>(work: () => Promise<T>) => {
    progress.pendingSince = performance.now();
    try {
      return await new Promise<T>((resolve, reject) => {
        interrupt = () => reject(new DOMException('Export cancelled', 'AbortError'));
        void work().then(resolve, reject);
      });
    } finally {
      progress.pendingSince = null;
      progress.finishedAt = performance.now();
      interrupt = undefined;
    }
  };
  const abort = (reason?: unknown) => {
    const stopped = writer.abort(reason);
    writer.releaseLock();
    return stopped;
  };
  const writable = new WritableStream<StreamTargetChunk>({
    write: (chunk) => track(() => writer.write(chunk)),
    close: () => track(() => writer.close()).finally(() => writer.releaseLock()),
    abort,
  });
  return {
    target: new StreamTarget(writable, { chunked: true }),
    result: async () => { const file = await track(disk.file); return { blob: new Blob([file], { type }), disk: file.name }; },
    // A native abort can wait behind an in-flight write and getFile has no abort API. Release our wait separately.
    drop: () => { interrupt?.(); void abort().catch(() => undefined); },
  };
}

/**
 * Streams the file into the origin-private file system when possible, so long exports don't have to fit
 * in memory; falls back to chunked Blob storage (older Safari has no createWritable). A file system that does not
 * answer must not hold the export at 0%: after OPFS_MS the export goes to memory, and a stream that opens later is
 * let go so it holds no lock.
 */
async function openTarget(ext: string, type: string, progress: DiskProgress): Promise<Target> {
  const stream = openStream(ext, type, progress);
  let timer = 0;
  const late = new Promise<null>((resolve) => { timer = self.setTimeout(() => resolve(null), OPFS_MS); });
  const got = await Promise.race([stream, late]).finally(() => clearTimeout(timer));
  if (got) return got;
  void stream.then((s) => s?.drop?.());
  const target = new ExportBlobTarget();
  return { target, result: async () => ({ blob: target.blob(type) }), drop: () => target.drop() };
}

/** A GPU reset during the export gets this many fresh starts; a device that keeps losing it is told so. */
const GPU_RETRIES = 1;
const UNREADABLE = 'Most of this video could not be read: the file may be damaged or cut short. Try exporting it again from the app that made it.';
const gpuLost = (e: unknown) => e instanceof MediaError && e.message === GPU_LOST;

/**
 * A WebGL context lost mid-export (the GPU process reset, a phone short of memory) is not an error the person has
 * to deal with: the export starts again with a fresh context, once (docs/12 rule 10). The progress bar goes back
 * to the start; the file is whole either way.
 */
async function withGpuRetry<T>(run: () => Promise<T>, onRestart: () => void, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (!gpuLost(e) || attempt >= GPU_RETRIES || signal?.aborted) throw e;
      console.warn('the GPU was reset during the export; starting it again', e);
      onRestart();
      await new Promise((r) => setTimeout(r, 1000)); // the GPU process comes back first
      if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError'); // Cancel in the pause starts nothing
    }
  }
}

/** The video encoder gave no packet at all with a profile above Baseline, standing still (`stall`) or failing with an
 * error (`refused`), and the device says it encodes Baseline (`avc`, a codec string) at this size: worth one more start. */
class BaselineWorthTrying extends Error {
  constructor(readonly avc: string, readonly reason: 'stall' | 'refused', override readonly cause: unknown) { super('The video encoder failed above Baseline'); }
}

/** The Baseline codec string to start again with after `asked` failed, or null: it was Baseline, or the device has none. */
async function baselineFor(asked: string, width: number, height: number, quality: Quality, frameRate: number): Promise<string | null> {
  const avc = avcBaseline(asked);
  if (!avc) return null;
  const can = canEncodeVideo('avc', { width, height, quality, frameRate, fullCodecString: avc }).catch(() => false);
  return await within(can, CAPS_MS, () => false) ? avc : null;
}

/**
 * Some phones take an H.264 High configuration and then give nothing back, or refuse it, while their Constrained
 * Baseline encoder works: the person got no file at all, and a lower resolution stalled the same way (audit V-259).
 * That is not an error the person has to deal with either: the export starts again with Baseline, once, at the same
 * size and frame rate, and the progress bar goes back to the start. Baseline failing too is said as it is.
 * An encoder that gave packets and then stopped has shown that its profile works: it gets no second start, and the
 * person does not watch a percent stand still for STALL_MS twice.
 */
async function withBaselineRetry<T>(run: (avc?: string) => Promise<T>, onRestart: (reason: 'stall' | 'refused') => void): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof BaselineWorthTrying)) throw e;
    console.warn(`the video encoder failed (${e.reason}); starting the export again with H.264 Baseline`, e.cause);
    onRestart(e.reason);
    return run(e.avc);
  }
}

/** Renders and encodes the project through the preview's render path (WYSIWYG), sound mixed in sample-aligned windows. */
export function exportProject(whole: Project, opts: ExportOptions, onProgress: (f: number) => void, signal: AbortSignal, film?: Film): Promise<ExportResult> {
  // Guide tracks are for editing only: one longer than the video wrote black and silence to the file (audit V-102).
  const p = withoutGuides(whole);
  const restart = () => onProgress(0);
  return withBaselineRetry(
    (avc) => withGpuRetry(() => exportWithOriginal(p, opts, onProgress, signal, avc, film), restart, signal),
    (reason) => { track('export_baseline_fallback', { reason, resolution: opts.resolution, fps: opts.fps }); restart(); },
  );
}

/** When the original is ineligible, the regular encoder renders every frame as usual. */
async function exportWithOriginal(
  p: Project, opts: ExportOptions, onProgress: (f: number) => void, signal: AbortSignal, baseline?: string, film?: Film,
): Promise<ExportResult> {
  const [width, height] = outputSize(p.settings, opts.resolution);
  let original: OriginalAvc | undefined;
  if (!baseline) {
    const probe = tryOriginalAvc(p, width, height, opts.fps, opts.allowLongOriginalAvc).catch(() => undefined);
    original = await within(probe, 1500, () => {
      void probe.then(late => late?.input.dispose());
      return undefined;
    });
  }
  try {
    signal.throwIfAborted();
    if (original) return await exportOnce(p, opts, onProgress, signal, baseline, film, original);
  } catch (error) {
    if (!(error instanceof OriginalAvcMismatch) || signal.aborted) throw error;
    onProgress(0);
  } finally { original?.input.dispose(); }
  return exportOnce(p, opts, onProgress, signal, baseline, film);
}

/** A new prediction group keeps the encoder from carrying the reversed copy's colour across the cut into its original. */
function reverseExitKeyFrames(p: Project, fps: number): Set<number> {
  const keyFrames = new Set<number>();
  const main = mainTrack(p);
  if (main.hidden) return keyFrames;
  for (let i = 1; i < main.clips.length; i++) {
    const reversed = main.clips[i - 1], forward = main.clips[i];
    if (reversed.kind !== 'video' || forward.kind !== 'video' || forward.reversedFrom
      || reversed.reversedFrom?.assetId !== forward.assetId) continue;
    // At transitions the reversed clip is still drawn for the overlap. Use the same edge tolerance as the compositor.
    const lower = Math.floor(Math.max(clipEnd(reversed), forward.start) * fps);
    const leavesReverse = (at: number) => !clipActiveOnFrame(reversed, at) && clipActiveOnFrame(forward, at);
    const first = leavesReverse(lower / fps) ? lower : lower + 1;
    if (clipActiveOnFrame(reversed, (first - 1) / fps) && leavesReverse(first / fps)) keyFrames.add(first);
  }
  return keyFrames;
}

/** `baseline`: the H.264 codec string to encode with instead of Mediabunny's choice (see withBaselineRetry). */
async function exportOnce(
  p: Project, opts: ExportOptions, onProgress: (f: number) => void, signal: AbortSignal, baseline?: string, film?: Film,
  original?: OriginalAvc,
): Promise<ExportResult> {
  const started = performance.now();
  const duration = projectDuration(p);
  if (duration <= 0) throw new MediaError('The timeline is empty');
  const [width, height] = outputSize(p.settings, opts.resolution);
  const quality = opts.quality === 'high' ? QUALITY_VERY_HIGH : QUALITY_HIGH;
  // Asked as the encoder will be set up, frame rate included: an encoder has a ceiling of pixels a second, so one that
  // takes this size at 30 fps may refuse it at 60 while the next codec takes it. The sheet offers 60 by asking about
  // every codec at 60 (supportedResolutions); asked without the rate, the export took the first codec anyway (D-13).
  const videoCodec = original ? 'avc' : await within(getFirstEncodableVideoCodec(['avc', 'vp9', 'av1'], { width, height, frameRate: opts.fps, quality }), CAPS_MS, noAnswer);
  if (!videoCodec) throw new MediaError('This device cannot encode {w}×{h} video. Try a lower resolution.', { w: width, h: height });
  const mp4 = videoCodec === 'avc';
  const audioCodec = await within(getFirstEncodableAudioCodec(mp4 ? ['aac', 'opus'] : ['opus'], { numberOfChannels: 2, sampleRate: SAMPLE_RATE }), CAPS_MS, noAnswer);

  await warmModels(p, signal);
  const type = mp4 ? 'video/mp4' : 'video/webm';
  const diskProgress: DiskProgress = { pendingSince: null, finishedAt: 0 };
  const { target, result, drop } = await openTarget(mp4 ? 'mp4' : 'webm', type, diskProgress);
  const output = new Output({
    // The index goes first in every file: at the end, a file cannot start playing until it has all arrived, and upload
    // sites ask for it at the start (audit V-237). Reserve its space so either target can receive media as it encodes.
    format: mp4 ? new Mp4OutputFormat({ fastStart: 'reserve' }) : new WebMOutputFormat(),
    target,
  });
  const frames = new FrameRenderer(p, width, height);
  // What the video encoder was asked for, how many packets it gave, and whether the export was waiting for it when it
  // failed: together they say that the encoder never worked with this profile, and which codec string to try instead.
  const encoder = { asked: '', packets: 0, awaited: false };
  const video = original ? new EncodedVideoPacketSource('avc') : new CanvasSource(frames.canvas, {
    codec: videoCodec, bitrate: quality, keyFrameInterval: 2,
    ...(mp4 && baseline ? { fullCodecString: baseline } : {}),
    onEncoderConfig: (config) => { encoder.asked = config.codec; },
    onEncodedPacket: (packet, meta) => { encoder.packets++; matchStreamRange(packet, meta); },
  });
  output.addVideoTrack(video, { frameRate: opts.fps, maximumPacketCount: Math.ceil(duration * opts.fps) + 8 });
  const audio = audioCodec ? new AudioBufferSource({ codec: audioCodec, quality: await soundQuality(audioCodec, 2, SAMPLE_RATE) }) : null;
  if (audio) output.addAudioTrack(audio, { maximumPacketCount: Math.ceil(duration * AUDIO_PACKETS_PER_S) + 64 });
  // The encoder's priming is taken off the start so the sound meets the picture.
  const mix = new MixStream(p, frames.pool, duration, signal, audioCodec ? await encoderDelay(audioCodec, 2, SAMPLE_RATE) : 0);
  // Loudness pre-pass takes the first 5% of the progress bar (audio renders far faster than video).
  const pre = audio && opts.loudness !== false ? 0.05 : 0;

  const guard = stallGuard(signal, diskProgress);
  // A frame handed over, or the end of the file: a stall or an error in here is the video encoder's.
  const encoding = async (work: Promise<void>) => { encoder.awaited = true; await guard.race(work); encoder.awaited = false; };
  try {
    await guard.race(output.start());
    if (pre) await guard.race(mix.normalize((f) => { guard.tick(); onProgress(f * pre); }));
    const count = Math.max(1, Math.round(duration * opts.fps));
    const shown = film ? filmFrames(count, film.frames) : null;
    const keyFrames = reverseExitKeyFrames(p, opts.fps);
    const pumpAudio = async (untilS: number) => {
      while (audio && mix.due(untilS)) for (const b of await mix.read()) await audio.add(b);
    };
    for (let i = 0; i < count; i++) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
      const t = i / opts.fps;
      await guard.race(pumpAudio(t + 1));
      const filmSlots = shown?.get(i);
      await guard.race(frames.draw(t));
      if (original && frames.unread) throw new OriginalAvcMismatch();
      for (const k of filmSlots ?? []) film!.take(frames.canvas, k);
      if (original && video instanceof EncodedVideoPacketSource) {
        const { done, value } = await guard.race(original.packets.next());
        if (done) throw new OriginalAvcMismatch();
        await guard.race(video.add(value, i === 0 ? { decoderConfig: original.config } : undefined));
      } else if (video instanceof CanvasSource) {
        try {
          await encoding(video.add(t, 1 / opts.fps, keyFrames.has(i) ? { keyFrame: true } : undefined));
        } catch (e) {
          if (!(await frames.lostWith(e))) throw e;
          console.warn('the encoder could not take the frame: the GPU context was lost', e);
          throw new MediaError(GPU_LOST);
        }
      }
      guard.tick();
      onProgress(pre + ((i + 1) / count) * (1 - pre));
      if (i % 8 === 0) await yieldToUi();
    }
    if (original && !(await guard.race(original.packets.next())).done) throw new OriginalAvcMismatch();
    await guard.race(pumpAudio(Infinity));
    frames.check(); // the last frame went to the encoder with the context it was drawn with
    if (frames.unread > count / 2) throw new MediaError(UNREADABLE); // audit V-161, V-168
    video.close();
    audio?.close();
    await encoding(output.finalize());
    const { blob, disk } = await guard.race(result());
    const download = mp4 ? await guard.race(compactExportMp4(blob, signal)) : blob;
    return { blob: download, disk, compactedMp4: disk && download !== blob ? true : undefined, fileName: `${fileBase(p)}.${mp4 ? 'mp4' : 'webm'}`, seconds: (performance.now() - started) / 1000, noSound: !audio && soundEntries(p).length > 0 };
  } catch (e) {
    mix.dispose();
    if (output.state === 'finalized') {
      // The muxer and the encoders have already closed. Only getting the finished file can still fail.
      drop?.();
      throw e;
    }
    if (target instanceof ExportBlobTarget) target.drop();
    // A stuck encoder holds a graceful end forever: after a stall, or a Cancel that cannot end within ABANDON_MS,
    // the encoders are closed outright.
    const ended = !guard.stalled && await Promise.race([
      abandon(output, signal, audio ? [video, audio] : [video]).then(() => true),
      new Promise<false>((r) => setTimeout(() => r(false), ABANDON_MS)),
    ]);
    if (!ended) {
      drop?.();
      closeEncoders(video, audio);
      void output.cancel().catch(() => undefined);
    }
    // The export was waiting for the encoder, and it never gave a packet: this profile does not work here.
    const dead = !baseline && !gpuLost(e) && !signal.aborted && guard.stalled !== 'disk' && encoder.awaited && encoder.packets === 0;
    const avc = dead ? await baselineFor(encoder.asked, width, height, quality, opts.fps) : null;
    if (avc && !signal.aborted) throw new BaselineWorthTrying(avc, guard.stalled ? 'stall' : 'refused', e);
    throw e;
  } finally {
    guard.stop();
    mix.dispose();
    frames.dispose();
  }
}

/** The whole mix as an audio file: M4A (AAC) where available, else WebM (Opus). */
export async function exportAudio(whole: Project, loudness: boolean, onProgress: (f: number) => void, signal: AbortSignal): Promise<ExportResult> {
  const p = withoutGuides(whole);
  const started = performance.now();
  const duration = projectDuration(p);
  if (duration <= 0) throw new MediaError('The timeline is empty');
  const codec = await getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: 2, sampleRate: SAMPLE_RATE });
  if (!codec) throw new MediaError('This browser cannot encode audio');
  const m4a = codec === 'aac';
  const output = new Output({ format: m4a ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(), target: new MemoryTarget() });
  const audio = new AudioBufferSource({ codec, quality: await soundQuality(codec, 2, SAMPLE_RATE) });
  output.addAudioTrack(audio);
  const pool = new MediaPool(16);
  const mix = new MixStream(p, pool, duration, signal, await encoderDelay(codec, 2, SAMPLE_RATE));
  const pre = loudness ? 0.4 : 0;
  try {
    await output.start();
    if (loudness) await mix.normalize((f) => onProgress(f * pre));
    while (!mix.finished) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
      for (const b of await mix.read()) await audio.add(b);
      onProgress(pre + (1 - pre) * mix.progress);
      await yieldToUi();
    }
    audio.close();
    await output.finalize();
    const blob = output.target.blob(m4a ? 'audio/mp4' : 'audio/webm');
    return { blob, fileName: `${fileBase(p)}.${m4a ? 'm4a' : 'webm'}`, seconds: (performance.now() - started) / 1000 };
  } catch (e) {
    mix.dispose();
    await abandon(output, signal, [audio]);
    throw e;
  } finally {
    mix.dispose();
    pool.dispose();
  }
}

/** One frame at time `t` as a JPEG in the export resolution. */
export function exportFrame(p: Project, t: number, resolution: Resolution): Promise<ExportResult> {
  return withGpuRetry(() => frameOnce(withoutGuides(p), t, resolution), () => undefined);
}

async function frameOnce(p: Project, t: number, resolution: Resolution): Promise<ExportResult> {
  const started = performance.now();
  const [width, height] = outputSize(p.settings, resolution);
  const r = new FrameRenderer(p, width, height);
  try {
    await r.draw(t);
    const blob = await new Promise<Blob | null>((res) => r.canvas.toBlob(res, 'image/jpeg', 0.92));
    r.check(); // a reset while the browser encodes the JPEG can leave a valid file with an empty frame
    if (!blob) throw new MediaError('Could not save the photo');
    return { blob, fileName: `${fileBase(p)}.jpg`, seconds: (performance.now() - started) / 1000 };
  } finally {
    r.dispose();
  }
}

/** Animated GIF (looping, 12 fps, 480 px long side) with one palette sampled across the video: no flicker. */
export function exportGif(p: Project, onProgress: (f: number) => void, signal: AbortSignal, film?: Film): Promise<ExportResult> {
  return withGpuRetry(() => gifOnce(withoutGuides(p), onProgress, signal, film), () => onProgress(0), signal);
}

async function gifOnce(p: Project, onProgress: (f: number) => void, signal: AbortSignal, film?: Film): Promise<ExportResult> {
  const started = performance.now();
  const duration = projectDuration(p);
  if (duration <= 0) throw new MediaError('The timeline is empty');
  if (duration > MAX_GIF_S + 0.05) throw new MediaError('GIF works for videos up to {n} s. Trim the project or export a video.', { n: MAX_GIF_S });
  const { GIFEncoder, quantize, applyPalette } = await import('gifenc');
  const [w, h] = gifSize(p.settings);
  const r = new FrameRenderer(p, w, h);
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  ctx.canvas.width = w;
  ctx.canvas.height = h;
  const pixels = async (t: number) => { await r.draw(t); ctx.drawImage(r.canvas, 0, 0); return ctx.getImageData(0, 0, w, h).data; };
  try {
    const count = Math.max(1, Math.round(duration * GIF_FPS));
    const samples = Math.min(count, 6);
    const sampled = new Uint8Array(w * h * 4 * samples);
    for (let i = 0; i < samples; i++) sampled.set(await pixels(((i + 0.5) / samples) * duration), i * w * h * 4);
    const palette = quantize(sampled, 256, { format: 'rgb565' });
    const gif = GIFEncoder();
    const shown = film ? filmFrames(count, film.frames) : null;
    for (let i = 0; i < count; i++) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
      const frame = await pixels(i / GIF_FPS);
      for (const k of shown?.get(i) ?? []) film!.take(ctx.canvas, k);
      const index = applyPalette(frame, palette, 'rgb565');
      gif.writeFrame(index, w, h, i === 0 ? { palette, delay: gifDelayMs(i), repeat: 0 } : { delay: gifDelayMs(i) });
      onProgress((i + 1) / count);
      if (i % 4 === 0) await yieldToUi();
    }
    gif.finish();
    return { blob: new Blob([gif.bytes() as Uint8Array<ArrayBuffer>], { type: 'image/gif' }), fileName: `${fileBase(p)}.gif`, seconds: (performance.now() - started) / 1000 };
  } finally {
    r.dispose();
    letGo(ctx.canvas); // read back every frame: not left to the collector (audit V-169)
  }
}
