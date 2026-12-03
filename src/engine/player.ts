// Preview playback: audio clock drives time; frames render asynchronously and drop when late.
import { buildFrame, withoutLook } from '../core/frame';
import { clamp, clipEnd, findClip, isMedia, projectDuration, soundAssetId, sourceTime } from '../core/timeline';
import type { Project, SoundClip } from '../core/types';
import { AudioEngine, duckRanges, soundEntries, type SoundEntry } from './audio';
import { Compositor, type LayerBounds } from './compositor';
import { MediaPool } from './media';
import { resolveDrawables } from './render';
import { frameDrawn } from '../lib/perf';
import { TextRasterizer } from './text';
import { letGo } from '../lib/canvas';

const PREVIEW_MAX_DIM = 1280;
const PRELOAD_S = 0.7;
/** How long a lost GPU context may take to come back before the preview gets a new canvas. */
const CONTEXT_MS = 2500;

function onlyVolumeChanged(before: SoundClip, after: SoundClip): boolean {
  if (before.volume === after.volume || !Number.isFinite(before.volume) || before.volume <= 0
    || !Number.isFinite(after.volume) || after.volume <= 0) return false;
  const fields = Object.keys(before) as (keyof SoundClip)[];
  return fields.length === Object.keys(after).length
    && fields.every((key) => Object.hasOwn(after, key) && (key === 'volume' || Object.is(before[key], after[key])));
}

function sameEnvelope(a: SoundEntry, b: SoundEntry): boolean {
  return a.fadeIn === b.fadeIn && a.fadeOut === b.fadeOut && a.duck === b.duck;
}

/** Immutable clip and asset snapshots cover timing, source and guide status. Fades can also depend on neighbors. */
function retainedSound(before: Project, after: Project, entries: SoundEntry[]): 'same' | 'volumes' | null {
  if (before.id !== after.id) return null;
  const previous = soundEntries(before);
  if (previous.length !== entries.length) return null;
  let volumes = false;
  for (const [i, entry] of entries.entries()) {
    const old = previous[i];
    if (!sameEnvelope(entry, old)) return null;
    const asset = soundAssetId(entry.clip);
    if (before.assets[asset] !== after.assets[asset]) return null;
    if (entry.clip !== old.clip) {
      if (!onlyVolumeChanged(old.clip, entry.clip)) return null;
      volumes = true;
    }
  }
  return volumes ? 'volumes' : 'same';
}

/** Returns whether the speaker ranges changed, or null if the source graph also changed. */
function retainedEnvelopes(before: Project, after: Project, entries: SoundEntry[]): boolean | null {
  if (before.id !== after.id) return null;
  const previous = soundEntries(before);
  if (previous.length !== entries.length) return null;
  let remapDucks = false;
  for (const [i, entry] of entries.entries()) {
    const old = previous[i];
    const c = entry.clip;
    const asset = soundAssetId(c);
    if (before.assets[asset] !== after.assets[asset] || !sameClipFields(old.clip, c, ['fadeIn', 'fadeOut', 'duck'])) return null;
    if (![entry.fadeIn, entry.fadeOut, entry.duck, old.fadeIn, old.fadeOut, old.duck].every((v) => Number.isFinite(v) && v >= 0)) return null;
    if (!c.guide && ((entry.duck > 0) !== (old.duck > 0))) remapDucks = true;
  }
  return remapDucks;
}

function sameClipFields(before: SoundClip, after: SoundClip, ignore: (keyof SoundClip)[]): boolean {
  if (before === after) return true;
  const fields = (c: SoundClip) => (Object.keys(c) as (keyof SoundClip)[]).filter((key) => !ignore.includes(key));
  const previous = fields(before);
  return previous.length === fields(after).length
    && previous.every((key) => Object.hasOwn(after, key) && Object.is(before[key], after[key]));
}

interface SoundSlotMapping {
  previous: (number | undefined)[];
  remapDucks: boolean;
  changedEnvelopes: boolean;
}

/** Matches audible slots by timeline order so duplicate restored clip IDs remain independent. */
function audibilityMapping(before: Project, after: Project): SoundSlotMapping | null {
  if (before.id !== after.id) return null;
  const previous = soundEntries(before, true), next = soundEntries(after, true);
  if (previous.length !== next.length) return null;
  const indices: (number | undefined)[] = [];
  let oldIndex = 0, changed = false, remapDucks = false;
  for (const [i, entry] of next.entries()) {
    const old = previous[i];
    const c = entry.clip, prev = old.clip;
    const asset = soundAssetId(c);
    if (!sameEnvelope(entry, old) || before.assets[asset] !== after.assets[asset]) return null;
    if (c !== prev && (
      !Number.isFinite(c.volume) || c.volume < 0 || !Number.isFinite(prev.volume) || prev.volume < 0
      || !sameClipFields(prev, c, ['volume', 'muted'])
    )) return null;
    if (entry.silent !== old.silent) {
      if (entry.duck <= 0 && !c.guide) remapDucks = true;
      changed = true;
    }
    if (!entry.silent) indices.push(old.silent ? undefined : oldIndex);
    if (!old.silent) oldIndex++;
  }
  return changed ? { previous: indices, remapDucks, changedEnvelopes: false } : null;
}

/** Preserves matching occurrences when sound is only added or removed. */
function membershipMapping(before: Project, after: Project): SoundSlotMapping | null {
  if (before.id !== after.id) return null;
  // Include silent clips so a mixed edit cannot look like pure removal just because it muted a changed clip.
  const old = soundEntries(before, true), next = soundEntries(after, true);
  if (old.length === next.length) return null;
  const occurrences = new Map<SoundClip, { entry: SoundEntry; slot?: number }[]>();
  let oldSlot = 0;
  for (const entry of old) {
    const { clip } = entry;
    const slot = entry.silent ? undefined : oldSlot++;
    const asset = soundAssetId(clip);
    if (before.assets[asset] !== after.assets[asset]) continue;
    const queue = occurrences.get(clip);
    const occurrence = { entry, slot };
    if (queue) queue.push(occurrence);
    else occurrences.set(clip, [occurrence]);
  }

  const speaker = ({ clip, duck, silent }: SoundEntry) => !silent && duck <= 0 && !clip.guide;
  const previous: (number | undefined)[] = [];
  let matched = 0, remapDucks = false, changedEnvelopes = false;
  for (const entry of next) {
    const match = occurrences.get(entry.clip)?.shift();
    if (match) {
      if (match.entry.silent !== entry.silent) return null;
      matched++;
      if (!entry.silent && !sameEnvelope(entry, match.entry)) changedEnvelopes = true;
    } else if (speaker(entry)) remapDucks = true;
    if (!entry.silent) previous.push(match?.slot);
  }
  if (matched !== Math.min(old.length, next.length)) return null;

  const retained = new Set(previous);
  oldSlot = 0;
  for (const entry of old) {
    if (entry.silent) continue;
    if (!retained.has(oldSlot) && speaker(entry)) remapDucks = true;
    oldSlot++;
  }
  return { previous, remapDucks, changedEnvelopes };
}

/** Keeps the current source across a split or its reversal when the remaining PCM has the same source mapping. */
function splitMapping(before: Project, after: Project, entries: SoundEntry[], now: number): SoundSlotMapping | null {
  if (before.id !== after.id) return null;
  const old = soundEntries(before);
  const merging = entries.length < old.length;
  const [wholeEntries, parts] = merging ? [entries, old] : [old, entries];
  if (parts.length !== wholeEntries.length + 1) return null;
  const split = wholeEntries.findIndex((entry, i) => entry.clip !== parts[i].clip);
  if (split < 0) return null;
  const original = wholeEntries[split], left = parts[split], right = parts[split + 1];
  const whole = original.clip, first = left.clip, second = right.clip;
  if (whole.kind !== 'audio' || whole.curve || !Number.isFinite(whole.speed) || whole.speed <= 0
    || !Number.isFinite(whole.volume) || whole.volume <= 0) return null;

  // Allow arithmetic roundoff, well below the precision of persisted edits or a sample.
  const equalTime = (a: number, b: number) => Math.abs(a - b) <= 1e-9;
  if (first.id !== whole.id || second.id === whole.id || first.start !== whole.start || first.in !== whole.in
    || first.duration <= 0 || second.duration <= 0 || now < Math.max(clipEnd(first), second.start)
    || now >= clipEnd(whole) || !equalTime(clipEnd(first), second.start)
    || !equalTime(clipEnd(second), clipEnd(whole)) || !equalTime(second.in, sourceTime(whole, second.start))) return null;

  const asset = soundAssetId(whole);
  if (before.assets[asset] !== after.assets[asset]
    || [first, second].some((part) => soundAssetId(part) !== asset
      || !sameClipFields(whole, part, ['id', 'start', 'in', 'duration', 'fadeIn', 'fadeOut']))) return null;
  for (const [i, entry] of wholeEntries.entries()) {
    if (i === split) continue;
    const retained = parts[i > split ? i + 1 : i];
    const id = soundAssetId(entry.clip);
    if (entry.clip !== retained.clip || !sameEnvelope(entry, retained) || before.assets[id] !== after.assets[id]) return null;
  }
  return {
    previous: merging
      ? entries.map((_entry, i) => i >= split ? i + 1 : i)
      : entries.map((_entry, i) => i === split ? undefined : i > split ? i - 1 : i),
    remapDucks: !whole.guide && original.duck <= 0,
    changedEnvelopes: !sameEnvelope(original, right) || original.fadeIn > 0 || original.duck > 0,
  };
}

export class Player {
  readonly pool = new MediaPool(PREVIEW_MAX_DIM);
  private rasterizer = new TextRasterizer();
  private drawingText: TextRasterizer | null = null;
  get text(): TextRasterizer { return this.rasterizer; }
  /** The clip shown without its colour and effect while a person holds Before / after; never in an export. */
  private original: string | null = null;
  readonly audio = new AudioEngine();
  private compositor: Compositor | null = null;
  private project: Project | null = null;
  private rendering = false;
  private pending: number | null = null;
  /** The next render follows a seek while paused: keyframes are fine, the exact frame comes right after. */
  private fast = false;
  private raf = 0;
  private frameListeners = new Set<() => void>();
  private thumbWaiters: ((url: string | null) => void)[] = [];
  private captureWaiters: ((canvas: HTMLCanvasElement | null) => void)[] = [];
  private captureFrom: Project | null = null;
  private idleSweep = 0;
  private contextTimer = 0;
  playing = false;
  /** An export is running: its decoders are the ones a phone has to spare (audit V-192). */
  locked = false;
  time = 0;
  bounds: LayerBounds[] = [];
  onTick: ((t: number) => void) | null = null;
  onPlayingChange: ((playing: boolean) => void) | null = null;
  onError: ((e: unknown) => void) | null = null;
  /** The GPU took the preview's context and did not give it back: the canvas has to be replaced. */
  onContextGone: (() => void) | null = null;

  get canvas(): HTMLCanvasElement | null { return this.compositor?.canvas ?? null; }
  get duration(): number { return this.project ? projectDuration(this.project) : 0; }

  attach(canvas: HTMLCanvasElement): void {
    const comp = this.compositor = new Compositor(canvas);
    // Not all the GPU's losses come back (audit V-228): what is restored redraws itself; what is not gets a new canvas.
    comp.onRestored = () => { clearTimeout(this.contextTimer); this.requestRender(); };
    comp.onLost = () => {
      clearTimeout(this.contextTimer);
      this.contextTimer = window.setTimeout(() => { if (this.compositor === comp && comp.isLost()) this.onContextGone?.(); }, CONTEXT_MS);
    };
    const idle = (window as Window & { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 300));
    idle(() => this.audio.warm());
    document.addEventListener('visibilitychange', this.onHidden);
    this.audio.onError = (e) => this.onError?.(e);
    // The clock is the sound: without it the picture stands still under a Pause button (audit V-133).
    this.audio.onInterrupted = () => this.pause();
    this.requestRender();
  }

  /** The page went to the background: the sound and the frames stop until the person comes back and presses Play. */
  private readonly onHidden = () => { if (document.visibilityState === 'hidden') this.pause(); };

  detach(): void {
    document.removeEventListener('visibilitychange', this.onHidden);
    this.pause();
    clearTimeout(this.contextTimer);
    const comp = this.compositor;
    comp?.dispose();
    this.compositor = null;
    this.pool.release();
    const text = this.rasterizer;
    this.rasterizer = new TextRasterizer();
    // drawFrame retires the old rasterizer if it is still waiting for a frame or a font.
    if (this.drawingText !== text) text.dispose();
    // The preview's canvas goes with the editor (or is replaced after a GPU loss): its context goes with it. Kept, one a
    // visit piled up until the browser dropped the oldest (SW-D-4). React's test unmount in development keeps the canvas
    // on the page and attaches it again, so the context is let go only once the canvas has left.
    // Its pixels too, not at the next collection (audit V-169).
    if (comp) setTimeout(() => { if (!comp.canvas.isConnected) { comp.releaseContext(); } }, 0);
  }

  onFrame(fn: () => void): () => void {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }

  setProject(p: Project | null): void {
    const previous = this.project;
    this.project = p;
    if (!p) { this.pause(); return; }
    if (p === previous) return;
    const entries = soundEntries(p);
    // Music lowered under speech cannot play until the speech is mapped. Mapped at Play, a talking video's sound was
    // decoded alongside the starting playback (seconds on Chromium) and the music came in late (QA, docs/11 §3.2).
    if (entries.some((e) => e.duck > 0)) setTimeout(() => { if (this.project === p) void duckRanges(p).catch(() => undefined); }, 0);
    if (!this.playing) this.requestRender();
    else {
      const retained = previous ? retainedSound(previous, p, entries) : null;
      if (retained === 'volumes') this.audio.updateVolumes(entries);
      else if (!retained) {
        const recheckDucks = previous ? retainedEnvelopes(previous, p, entries) : null;
        if (recheckDucks !== null) this.audio.updateEnvelopes(p, entries, recheckDucks);
        else {
          const previousSlots = previous
            ? audibilityMapping(previous, p) ?? membershipMapping(previous, p) ?? splitMapping(previous, p, entries, this.audio.now())
            : null;
          if (previousSlots) {
            this.audio.updateAudibility(p, entries, previousSlots.previous);
            if (previousSlots.remapDucks || previousSlots.changedEnvelopes) {
              this.audio.updateEnvelopes(p, entries, previousSlots.remapDucks);
            }
          } else this.audio.start(p, this.audio.heard(), this.pool);
        }
      }
    }
  }

  play(): void {
    if (!this.project || this.playing || this.locked) return;
    this.audio.unlock();
    if (this.time >= this.duration - 0.02) this.time = 0;
    this.playing = true;
    this.onPlayingChange?.(true);
    this.audio.start(this.project, this.time, this.pool, true);
    const loop = () => {
      if (!this.playing) return;
      const t = this.audio.heard(); // what is heard now, not what is being computed: Bluetooth adds 150–300 ms
      if (t >= this.duration) {
        this.pause();
        this.time = this.duration;
        this.onTick?.(this.time);
        this.requestRender();
        return;
      }
      this.time = t;
      this.onTick?.(t);
      this.requestRender(t);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  pause(): void {
    if (!this.playing) return;
    this.time = Math.min(this.audio.heard(), this.duration); // the moment the person stopped on is the one they heard
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.audio.stop();
    this.onPlayingChange?.(false);
    // That moment is drawn: the screen kept the last frame drawn while playing, up to 5 frames before it where the page
    // got few frames (a busy phone), and «Save photo» saved a frame the person had not seen (SW-A-2).
    this.requestRender();
  }

  toggle(): void { if (this.playing) this.pause(); else this.play(); }

  setMuted(muted: boolean): void { this.audio.setMuted(muted); }

  /** Creates/resumes the audio context; call synchronously inside a user gesture. */
  prime(): void { this.audio.unlock(); }

  seek(t: number): void {
    this.time = clamp(t, 0, this.duration);
    this.fast = !this.playing;
    if (this.playing && this.project) this.audio.start(this.project, this.time, this.pool, true);
    this.requestRender(this.time);
  }

  requestRender(t = this.time): void {
    this.pending = t;
    if (!this.rendering) void this.drain();
  }

  /**
   * The next rendered frame copied to a 2D canvas at the preview's size, to read colours from (the eyedropper). With
   * `from`, that frame is drawn from another version of the project (the chroma key's colour is picked with the key
   * off), and the screen goes back to the real one right after.
   */
  capture(from?: Project | null): Promise<HTMLCanvasElement | null> {
    this.captureFrom = from ?? null; // never an earlier capture's version
    return new Promise((resolve) => { this.captureWaiters.push(resolve); this.requestRender(); });
  }

  /** Resolves with a small JPEG data URL of the next rendered frame. */
  snapshot(): Promise<string | null> {
    return new Promise((resolve) => { this.thumbWaiters.push(resolve); this.requestRender(); });
  }

  private async drain(): Promise<void> {
    this.rendering = true;
    try {
      while (this.pending !== null) {
        const t = this.pending;
        this.pending = null;
        await this.renderAt(t);
      }
    } catch (e) {
      this.onError?.(e);
    } finally {
      this.rendering = false;
    }
  }

  private async renderAt(t: number): Promise<void> {
    const comp = this.compositor;
    if (!this.project || !comp) { for (const w of [...this.thumbWaiters.splice(0), ...this.captureWaiters.splice(0)]) w(null); return; }
    // A capture gets a frame begun after it was asked for: one asked mid-frame waits for the next (requestRender), or
    // the chroma key's eyedropper read the frame with the key on, already see-through.
    const capture = this.captureWaiters.splice(0);
    const from = capture.length ? this.captureFrom : null;
    if (capture.length) this.captureFrom = null;
    let shot: HTMLCanvasElement | null = null;
    try {
      shot = await this.drawFrame(t, comp, from, capture.length > 0);
    } finally {
      for (const w of capture) w(shot);
    }
  }

  showOriginal(clipId: string | null): void {
    if (this.original === clipId) return;
    this.original = clipId;
    this.requestRender();
  }

  /** Draws the frame at `t` (from `from` instead of the project, if given); with `copy`, returns a copy of it. */
  private async drawFrame(t: number, comp: Compositor, from: Project | null, copy: boolean): Promise<HTMLCanvasElement | null> {
    const p = from ?? this.project!;
    const started = performance.now();
    const tt = Math.max(0, Math.min(t, this.duration - 1e-3));
    const built = buildFrame(p, tt);
    const desc = !from && this.original ? withoutLook(built, this.original) : built;
    const { width, height } = comp.canvas;
    const fast = this.fast;
    this.fast = false;
    const text = this.rasterizer;
    this.drawingText = text;
    const sources = await resolveDrawables(desc, this.pool, text, width, height, fast, comp.frameMax).finally(() => {
      this.drawingText = null;
      // The old compositor is detached, so it will never upload these sources.
      if (this.rasterizer !== text) text.dispose();
    });
    if (this.compositor !== comp) return null;
    this.bounds = comp.draw(desc, sources);
    const approx = [...sources.values()].some((d) => d.approx);
    frameDrawn(tt, performance.now() - started, !approx);
    if (approx && this.pending === null) this.pending = tt; // refine to the exact frame unless scrubbing moved on
    if (this.thumbWaiters.length) this.flushThumb(comp.canvas);
    const shot = copy ? copyCanvas(comp.canvas) : null;
    if (from && this.pending === null) this.pending = tt; // the real frame again
    for (const fn of this.frameListeners) fn();

    const keep = new Set<string>();
    for (const l of desc.layers) if (l.source.kind === 'video') keep.add(l.source.clipId);
    if (this.playing) {
      for (const l of buildFrame(p, tt + PRELOAD_S).layers) {
        if (l.source.kind !== 'video' || keep.has(l.source.clipId)) continue;
        const f = findClip(p, l.source.clipId);
        if (!f || !isMedia(f.clip)) continue;
        keep.add(l.source.clipId);
        void this.pool.picture(l.source.clipId, l.source.assetId, f.clip.in, false, comp.frameMax).catch(() => undefined);
      }
    }
    this.pool.sweep(keep);
    this.pool.trimImages(new Set(desc.layers.flatMap((l) => (l.source.kind === 'image' ? [l.source.assetId] : []))));
    // The preview renders nothing while it is still, so nothing closed the decoders of clips the playhead passed on its
    // way (a scrub across 8 clips kept 8 hardware decoders, which a phone does not have to spare: audit V-171). They
    // close once the screen has been still for a moment.
    clearTimeout(this.idleSweep);
    this.idleSweep = window.setTimeout(() => { if (!this.playing && !this.rendering) this.pool.sweep(keep); }, 1600);
    return shot;
  }

  private flushThumb(src: HTMLCanvasElement): void {
    let url: string | null = null;
    try {
      const s = 240 / Math.max(src.width, src.height);
      const c = document.createElement('canvas');
      c.width = Math.round(src.width * s);
      c.height = Math.round(src.height * s);
      c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height);
      url = c.toDataURL('image/jpeg', 0.7);
      letGo(c); // made for every project thumbnail: not left to the collector (audit V-169)
    } catch { /* tainted or lost context */ }
    for (const w of this.thumbWaiters.splice(0)) w(url);
  }
}

/** Copies the frame just drawn: a WebGL canvas is readable only before the browser composites it. */
function copyCanvas(src: HTMLCanvasElement): HTMLCanvasElement | null {
  try {
    const out = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height });
    out.getContext('2d', { willReadFrequently: true })!.drawImage(src, 0, 0);
    return out;
  } catch { return null; /* tainted or lost context */ }
}

export const player = new Player();
