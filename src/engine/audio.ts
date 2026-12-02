// Audio mixing with Web Audio. The same scheduling code drives realtime preview (AudioContext)
// and export (OfflineAudioContext rendered in windows), so the exported mix matches the preview.
import { duckBreakpoints, duckGain, mergeRanges } from '../core/duck';
import { withoutGuides } from '../core/music';
import { speechRanges } from '../core/silence';
import { curveSourceIntervals } from '../core/speed';
import { clipEnd, fitFades, soundAssetId, sourceSpan, sourceTime, timelineTimeOf } from '../core/timeline';
import type { Project, SoundClip } from '../core/types';
import { MediaError, PEAKS_PER_SEC, waveform, type MediaPool } from './media';
import { ContinuousSoundSink, type SoundBuffer, type SoundSink } from './sound';
import { isStorageError } from '../storage/reader';

export interface SoundEntry { clip: SoundClip; fadeIn: number; fadeOut: number; duck: number; silent?: true }

/** Audible clips with effective fades (main-track transitions crossfade the sound too). */
export function soundEntries(p: Project, includeSilent = false): SoundEntry[] {
  const out: SoundEntry[] = [];
  for (const track of p.tracks) {
    if (track.muted && !includeSilent) continue;
    track.clips.forEach((c, i) => {
      if (c.kind !== 'video' && c.kind !== 'audio') return;
      const silent = !!track.muted || c.muted || c.volume <= 0;
      if (silent && !includeSilent) return;
      if (!p.assets[soundAssetId(c)]?.hasAudio) return;
      let fadeIn = c.fadeIn, fadeOut = c.fadeOut;
      if (track.kind === 'main') {
        const next = track.clips[i + 1];
        if (c.kind === 'video' && c.transitionIn) fadeIn = Math.max(fadeIn, c.transitionIn.duration);
        if (next && next.kind !== 'audio' && next.transitionIn) fadeOut = Math.max(fadeOut, next.transitionIn.duration);
      }
      [fadeIn, fadeOut] = fitFades(c.duration, fadeIn, fadeOut);
      out.push({ clip: c, fadeIn, fadeOut, duck: c.duck ?? 0, ...(silent && { silent: true }) });
    });
  }
  return out;
}

const duckCache = new WeakMap<Project, Promise<[number, number][]>>();

/**
 * Timeline ranges with sound in clips that are not themselves ducked (voices, talking video) — the music
 * clips marked for ducking are lowered during these. Cached per project version.
 */
/** The sounds music ducks under. A guide is not in the file, so it ducks nothing in the preview either (audit V-130). */
export const duckSpeakers = (p: Project): SoundEntry[] => soundEntries(withoutGuides(p)).filter((e) => e.duck <= 0);

export function duckRanges(p: Project): Promise<[number, number][]> {
  let r = duckCache.get(p);
  if (!r) {
    r = (async () => {
      const ranges: [number, number][] = [];
      for (const e of duckSpeakers(p)) {
        const c = e.clip;
        const peaks = await waveform(soundAssetId(c));
        for (const [a, b] of speechRanges(peaks, PEAKS_PER_SEC, c.in, c.in + sourceSpan(c), { threshold: 0.02, minPause: 0.5, pad: 0.05 })) {
          ranges.push([Math.max(c.start, timelineTimeOf(c, a)), Math.min(clipEnd(c), timelineTimeOf(c, b))]);
        }
      }
      return mergeRanges(ranges);
    })();
    duckCache.set(p, r);
  }
  return r;
}

function envelope(e: SoundEntry, t: number, ducks: [number, number][], volume: number): number {
  const c = e.clip;
  let g = volume * (e.duck > 0 ? duckGain(t, ducks, e.duck) : 1);
  if (e.fadeIn > 0) g *= Math.min(1, Math.max(0, (t - c.start) / e.fadeIn));
  if (e.fadeOut > 0) g *= Math.min(1, Math.max(0, (clipEnd(c) - t) / e.fadeOut));
  return g;
}

interface ClipLevel { value: number; node?: GainNode }
interface ClipSlot {
  controller: AbortController;
  nodes: Set<AudioNode>;
  level: ClipLevel;
}

function stopSlot(slot: ClipSlot): void {
  slot.controller.abort();
  for (const n of slot.nodes) {
    if (n instanceof AudioScheduledSourceNode) try { n.stop(); } catch { /* not started */ }
    n.disconnect();
  }
  slot.nodes.clear();
}

interface ScheduleOpts {
  ctx: BaseAudioContext;
  out: AudioNode;
  sink: SoundSink;
  entry: SoundEntry;
  from: number;
  to: number;
  /** Timeline time → context time. */
  at: (tl: number) => number;
  keep: (n: AudioNode) => void;
  drop?: (n: AudioNode) => void;
  pace?: (tl: number) => Promise<void>;
  signal?: AbortSignal;
  ducks?: [number, number][];
  level?: ClipLevel;
  /** The clip's buffers from the window start, when they were opened ahead (see `primed`). */
  stream?: AsyncIterable<SoundBuffer>;
}

/** Schedules the part of a clip inside timeline window [from, to). */
/**
 * Sound decoded before the part that is wanted, then dropped. An AAC or Opus decoder that starts cold gets its first
 * frame wrong: the frame is half of an overlap with the one before. Every 2 s export window started cold, so exports of
 * compressed sound clicked and dipped up to -30 dB every 2 s while the preview was clean (audit V-153).
 */
export const PREROLL_S = 0.2;

async function scheduleClip(o: ScheduleOpts): Promise<void> {
  const { ctx, entry: e, at } = o;
  const c = e.clip;
  const t0 = Math.max(o.from, c.start), t1 = Math.min(o.to, clipEnd(c));
  if (t1 <= t0) return;
  const gain = ctx.createGain();
  if (o.level) {
    // Realtime volume changes must not rewrite the scheduled fade and duck envelope.
    const level = ctx.createGain();
    level.gain.value = o.level.value;
    level.connect(o.out);
    gain.connect(level);
    o.level.node = level;
    o.keep(level);
  } else gain.connect(o.out);
  o.keep(gain);
  const volume = o.level ? 1 : c.volume;
  const floor = ctx.currentTime;
  const ducks = o.ducks ?? [];
  const points = [t0, c.start + e.fadeIn, clipEnd(c) - e.fadeOut, t1, ...(e.duck > 0 ? duckBreakpoints(ducks, t0, t1) : [])]
    .filter((x) => x >= t0 && x <= t1).sort((a, b) => a - b);
  gain.gain.setValueAtTime(envelope(e, t0, ducks, volume), Math.max(floor, at(t0)));
  for (const x of points.slice(1)) gain.gain.linearRampToValueAtTime(envelope(e, x, ducks, volume), Math.max(floor, at(x)));

  const s0 = sourceTime(c, t0), s1 = sourceTime(c, t1);
  const span = c.curve ? sourceSpan(c) : 0;
  for await (const { buffer, timestamp, previewWindow } of o.stream ?? o.sink.buffers(Math.max(0, s0 - PREROLL_S), s1)) {
    if (o.signal?.aborted) return;
    const b0 = Math.max(timestamp, s0), b1 = Math.min(timestamp + buffer.duration, s1);
    if (b1 <= b0) continue;
    // The curve's table is linear within each source cell. A decoder boundary may trim a cell but cannot change its rate.
    const parts = c.curve ? curveSourceIntervals(c.in, span, b0, b1) : [[b0, b1]];
    for (const [start, stop] of parts) {
      const tl0 = timelineTimeOf(c, start);
      const tl1 = timelineTimeOf(c, stop);
      if (tl1 <= tl0) continue;
      const rate = (stop - start) / (tl1 - tl0);
      if (!previewWindow && o.pace) await o.pace(tl0);
      if (o.signal?.aborted) return;
      let when = at(tl0);
      let offset = start - timestamp;
      const now = ctx.currentTime;
      if (when < now) { offset += (now - when) * rate; when = now; } // started late: skip what already passed
      const end = at(tl1);
      if (end <= when) continue;
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.playbackRate.value = rate;
      node.connect(gain);
      node.start(when, offset);
      node.stop(end);
      o.keep(node);
      node.onended = () => o.drop?.(node);
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOOKAHEAD = 1.2;
/** Clips starting this soon after the playhead have this much decoded before the clock starts. */
const PRIME_S = 0.5;
/** The longest the clock waits for that sound; then playback starts and late sound joins in sync. */
const PRIME_MAX_MS = 2000;

/** A buffer stream with its first `seconds` already decoded; `close` releases the decoder if it is never played. */
async function primed(it: AsyncGenerator<SoundBuffer, void, unknown>, seconds: number) {
  const head: SoundBuffer[] = [];
  let got = 0, done = false;
  while (got < seconds) {
    const r = await it.next();
    if (r.done) { done = true; break; }
    head.push(r.value);
    got += r.value.duration;
  }
  const close = () => void it.return(undefined).catch(() => undefined);
  return {
    stream: (async function* () { try { yield* head; if (!done) yield* it; } finally { close(); } })(),
    close,
  };
}

/** Realtime preview mixer; its context clock is the playback clock. */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  // Keep soundEntries order even for clips already ended. Restored projects can reuse a clip ID.
  private slots: (ClipSlot | undefined)[] = [];
  private openSlot?: (project: Project, entry: SoundEntry, from: number, soon: boolean, native: boolean) => ClipSlot;
  private abort: AbortController | null = null;
  private startCtx = 0;
  private startTl = 0;
  onError: ((e: unknown) => void) | null = null;

  /**
   * Creates the context ahead of time (it starts suspended). Creating it can block the main thread for a
   * noticeable moment, so it happens while the editor is idle, not inside the Play tap (docs/04).
   */
  warm(): void {
    if (this.ctx) return;
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx.addEventListener('statechange', () => { if (this.ctx?.state !== 'running') this.onInterrupted?.(); });
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
  }

  /** Must run synchronously inside a user gesture (iOS/Chrome autoplay rules). */
  unlock(): void {
    this.warm();
    // Play through the iOS silent switch, like video apps do.
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) session.type = 'playback';
    // iOS refuses while a call or Siri holds the audio ("interrupted"): the promise rejects, and that is no error of ours.
    if (this.ctx!.state !== 'running') void this.ctx!.resume().catch((e) => console.warn('audio did not resume', e));
  }

  /** Called when the sound stops on its own: a call, Siri, the screen locked. */
  onInterrupted: (() => void) | null = null;

  /** Timeline time of the sound being computed now: what scheduling paces against. */
  now(): number {
    return this.ctx ? Math.max(this.startTl, this.startTl + this.ctx.currentTime - this.startCtx) : this.startTl;
  }

  /**
   * Timeline time of the sound coming out of the speaker or headphones now: what the picture follows. `currentTime` is
   * ahead of it by the output latency, 10–40 ms on a phone's speaker and 150–300 ms in Bluetooth headphones, where the
   * preview ran ahead of its sound and cuts made to the beat missed it (audit V-157). The browser's output timestamp
   * says which context time is audible at which moment; without it, the reported latencies are taken off.
   */
  heard(): number {
    const ctx = this.ctx;
    if (!ctx) return this.startTl;
    let audible = ctx.currentTime - (ctx.outputLatency || 0) - (ctx.baseLatency || 0);
    const stamp = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null;
    // contextTime is 0 until the device has played something; performanceTime is on the page's own clock. A stamp that
    // puts the sound more than a second behind (a stale or differently based clock) would freeze the picture: only a
    // latency a real output can have is believed, and a few ms ahead is the render quantum's jitter, clamped below.
    if (stamp?.contextTime && stamp.performanceTime) {
      const stamped = stamp.contextTime + (performance.now() - stamp.performanceTime) / 1000;
      if (ctx.currentTime - stamped > -0.05 && ctx.currentTime - stamped < 1) audible = stamped;
    }
    return Math.max(this.startTl, this.startTl + Math.min(audible, ctx.currentTime) - this.startCtx);
  }

  /**
   * Plays the mix from timeline time `t`. With `wait`, the clock holds at `t` (now() stays put, so does the picture)
   * until the sound at the playhead is decoded, up to PRIME_MAX_MS: otherwise a slow first decode (opening the file,
   * a busy phone) made playback start silent, the clip's first moments skipped as already late (QA, docs/11 §3.2).
   * Without it (a restart after an edit while playing) the clock runs on at once.
   */
  start(p: Project, t: number, pool: MediaPool, wait = false): void {
    this.stop();
    const ctx = this.ctx, master = this.master;
    this.startTl = t;
    if (!ctx || !master) return;
    const ac = new AbortController();
    this.abort = ac;
    this.startCtx = Infinity; // holds now() at t
    const at = (tl: number) => this.startCtx + (tl - t);
    const ready: Promise<void>[] = [];
    let go!: () => void;
    const clock = new Promise<void>((r) => { go = r; });
    ac.signal.addEventListener('abort', () => go()); // waiting tasks see the abort and release what they opened
    const openSlot = (project: Project, entry: SoundEntry, from: number, soon: boolean, native: boolean): ClipSlot => {
      const c = entry.clip;
      const slot: ClipSlot = { controller: new AbortController(), nodes: new Set(), level: { value: c.volume } };
      const signal = slot.controller.signal;
      const pace = async (tl: number, ahead = LOOKAHEAD) => {
        while (!signal.aborted && tl - this.now() > ahead) await sleep(100);
      };
      const opened = (async () => {
        if (!soon) { await clock; await pace(c.start); }
        if (signal.aborted) return null;
        const preview = native ? { signal, waitForSource: (time: number) => pace(timelineTimeOf(c, time), 0) } : undefined;
        const sink = await pool.audioSink(soundAssetId(c), preview);
        if (!sink || signal.aborted) return null;
        const ducks = entry.duck > 0 ? await duckRanges(project) : undefined;
        if (signal.aborted) return null;
        const head = soon ? await primed(sink.buffers(Math.max(0, sourceTime(c, Math.max(from, c.start)) - PREROLL_S), sourceTime(c, clipEnd(c))), PRIME_S + PREROLL_S) : null;
        return { sink, ducks, head };
      })();
      if (soon) ready.push(opened.then(() => undefined, () => undefined));
      void (async () => {
        const o = await opened;
        if (!o) return;
        await clock;
        if (signal.aborted) { o.head?.close(); return; }
        await scheduleClip({
          ctx, out: master, sink: o.sink, entry, from, to: Infinity, at,
          keep: (n) => slot.nodes.add(n), drop: (n) => { if (slot.nodes.delete(n)) n.disconnect(); },
          pace, signal, ducks: o.ducks, stream: o.head?.stream, level: slot.level,
        });
      })().catch((e) => { if (!signal.aborted) this.onError?.(e); });
      return slot;
    };
    this.openSlot = openSlot;
    this.slots = soundEntries(p).map((entry) => clipEnd(entry.clip) <= t
      ? undefined
      : openSlot(p, entry, t, wait && entry.clip.start <= t + PRIME_S, wait));
    const run = () => {
      if (ac.signal.aborted) return;
      this.startCtx = ctx.currentTime + 0.05;
      go();
    };
    if (ready.length) void Promise.race([Promise.all(ready), sleep(PRIME_MAX_MS)]).then(run);
    else run();
  }

  /** Updates only volumes in the current playback, including clips whose streams have not opened yet. */
  updateVolumes(entries: SoundEntry[]): void {
    const time = this.ctx?.currentTime ?? 0;
    for (const [i, { clip }] of entries.entries()) {
      const level = this.slots[i]?.level;
      if (!level || level.value === clip.volume || !Number.isFinite(clip.volume) || clip.volume <= 0) continue;
      level.value = clip.volume;
      level.node?.gain.setValueAtTime(level.value, time);
    }
  }

  /** Changes audibility on the shared playback clock. Indices refer to the former audible entries. */
  updateAudibility(p: Project, entries: SoundEntry[], previous: (number | undefined)[]): void {
    const open = this.openSlot;
    if (!open) return;
    const old = this.slots;
    const retained = new Set(previous);
    old.forEach((slot, i) => { if (slot && !retained.has(i)) stopSlot(slot); });
    const from = this.now();
    this.slots = entries.map((entry, i) => {
      const matched = previous[i];
      if (matched !== undefined) return old[matched];
      if (clipEnd(entry.clip) <= from) return undefined;
      return open(p, entry, from, false, true);
    });
    this.updateVolumes(entries);
  }

  /** Silences playback (e.g. while recording a voice-over) without affecting the mix. */
  setMuted(muted: boolean): void {
    if (this.master) this.master.gain.value = muted ? 0 : 1;
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
    for (const slot of this.slots) if (slot) stopSlot(slot);
    this.slots = [];
    this.openSlot = undefined;
  }

  dispose(): void {
    this.stop();
    void this.ctx?.close();
    this.ctx = null;
    this.master = null;
  }
}

/**
 * Renders the mix for [from, to) seconds (use sample-aligned bounds for gapless concatenation). With `skip`, a sound
 * that cannot be decoded is left out and its asset id added to the set (captions); without it, that is an error.
 */
export function renderAudioWindow(p: Project, pool: MediaPool, from: number, to: number, sampleRate: number, skip?: Set<string>): Promise<AudioBuffer> {
  return mixWindow(p, from, to, sampleRate, (clip) => pool.audioSink(soundAssetId(clip)), skip);
}

/** Owns the forward-only clip decoders for one export mix pass. Offline contexts still render bounded windows. */
export class AudioWindowMix {
  private readonly active = new Map<string, { sink: ContinuousSoundSink; end: number }>();
  private stopRender?: () => void;
  private closed = false;

  constructor(
    private readonly p: Project, private readonly pool: MediaPool, private readonly sampleRate: number,
    private readonly signal: AbortSignal, private readonly nativeWindowSeconds: number,
  ) {}

  private checkOpen(): void {
    this.signal.throwIfAborted();
    if (this.closed) throw new DOMException('Export cancelled', 'AbortError');
  }

  private async sinkFor(clip: SoundClip): Promise<SoundSink | null> {
    this.checkOpen();
    const existing = this.active.get(clip.id);
    if (existing) return existing.sink;
    const sink = await this.pool.audioSink(soundAssetId(clip));
    this.checkOpen();
    if (!sink) return null;
    const end = clipEnd(clip);
    const cursor = new ContinuousSoundSink(sink, sourceTime(clip, end), this.nativeWindowSeconds);
    this.active.set(clip.id, { sink: cursor, end });
    return cursor;
  }

  async render(from: number, to: number): Promise<AudioBuffer> {
    this.checkOpen();
    const stopped = new Promise<never>((_, reject) => {
      this.stopRender = () => reject(new DOMException('Export cancelled', 'AbortError'));
    });
    const abort = () => this.dispose();
    this.signal.addEventListener('abort', abort, { once: true });
    try {
      const buffer = await Promise.race([
        mixWindow(this.p, from, to, this.sampleRate, (clip) => this.sinkFor(clip), undefined, this.signal),
        stopped,
      ]);
      this.checkOpen();
      return buffer;
    } finally {
      this.stopRender = undefined;
      this.signal.removeEventListener('abort', abort);
      for (const [id, { sink, end }] of this.active) {
        if (end > to) continue;
        sink.close();
        this.active.delete(id);
      }
    }
  }

  dispose(): void {
    this.closed = true;
    this.stopRender?.();
    for (const { sink } of this.active.values()) sink.close();
    this.active.clear();
  }
}

async function mixWindow(
  p: Project, from: number, to: number, sampleRate: number, sinkFor: (clip: SoundClip) => Promise<SoundSink | null>, skip?: Set<string>, signal?: AbortSignal,
): Promise<AudioBuffer> {
  const length = Math.max(1, Math.round((to - from) * sampleRate));
  const ctx = new OfflineAudioContext(2, length, sampleRate);
  for (const entry of soundEntries(p)) {
    if (entry.clip.start >= to || clipEnd(entry.clip) <= from) continue;
    const id = soundAssetId(entry.clip);
    if (skip?.has(id)) continue;
    const ducks = entry.duck > 0 ? await duckRanges(p) : undefined;
    try {
      const sink = await sinkFor(entry.clip);
      // The file had sound when it was added: no track that decodes now is a decoding failure, not silence.
      if (!sink && p.assets[id]?.hasAudio) throw new Error('No audio track decodes');
      if (sink) await scheduleClip({ ctx, out: ctx.destination, sink, entry, from, to, at: (tl) => tl - from, keep: () => undefined, ducks, signal });
    } catch (e) {
      if ((e as Error).name === 'AbortError' || e instanceof MediaError) throw e;
      if (skip) { console.warn('sound left out', p.assets[id]?.name, e); skip.add(id); continue; }
      // A file that cannot be read is no sound that does not decode: the storage's words and the browser's
      // NotReadableError go out as they are, and errorMessage says them (V-113; the preview does the same).
      if (isStorageError(e) || (e instanceof DOMException && ['NotReadableError', 'NotFoundError'].includes(e.name))) throw e;
      // Name the file: a bare decoder message ("Unsupported configuration…") does not tell anyone what to do.
      // The decoder's own words go to the details (`vars.error`), not into the sentence (S-1-7).
      throw new MediaError('The sound of “{name}” cannot be decoded in this browser', { name: p.assets[id]?.name ?? '?', error: (e as Error).message ?? String(e) });
    }
  }
  signal?.throwIfAborted();
  return ctx.startRendering();
}
