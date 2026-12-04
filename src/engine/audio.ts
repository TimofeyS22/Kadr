// Audio mixing with Web Audio. The same scheduling code drives realtime preview (AudioContext)
// and export (OfflineAudioContext rendered in windows), so the exported mix matches the preview.
import { mergeRanges } from '../core/duck';
import { withoutGuides } from '../core/music';
import { speechRanges } from '../core/silence';
import { SOUND_MIX } from '../core/soundMix';
import { curveSourceIntervals } from '../core/speed';
import { clipEnd, fitFades, soundAssetId, sourceSpan, sourceTime, timelineTimeOf } from '../core/timeline';
import type { Project, SoundClip } from '../core/types';
import { MediaError, PEAKS_PER_SEC, waveform, type MediaPool } from './media';
import { ContinuousSoundSink, type SoundBuffer, type SoundSink } from './sound';
import { isStorageError } from '../storage/reader';
import { envelopeKnots, envelopeWindow, type EnvelopeKnot } from './audioEnvelope';

export interface SoundEntry { clip: SoundClip; fadeIn: number; fadeOut: number; duck: number; silent?: true }

/** Audible clips with effective fades (main-track transitions crossfade the sound too). */
export function soundEntries(p: Project, includeSilent = false): SoundEntry[] {
  const out: SoundEntry[] = [];
  for (const track of p.tracks) {
    if (track.muted && !includeSilent) continue;
    track.clips.forEach((c, i) => {
      if (c.kind !== 'video' && c.kind !== 'audio') return;
      const silent = !!track.muted || SOUND_MIX.muted(c) || SOUND_MIX.volume(c) <= 0;
      if (silent && !includeSilent) return;
      if (!p.assets[soundAssetId(c, p)]?.hasAudio) return;
      let fadeIn = SOUND_MIX.fadeIn(c), fadeOut = SOUND_MIX.fadeOut(c);
      if (track.kind === 'main') {
        const next = track.clips[i + 1];
        if (c.kind === 'video' && c.transitionIn) fadeIn = Math.max(fadeIn, c.transitionIn.duration);
        if (next && next.kind !== 'audio' && next.transitionIn) fadeOut = Math.max(fadeOut, next.transitionIn.duration);
      }
      [fadeIn, fadeOut] = fitFades(c.duration, fadeIn, fadeOut);
      out.push({ clip: c, fadeIn, fadeOut, duck: SOUND_MIX.duck(c), ...(silent && { silent: true }) });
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
        const peaks = await waveform(soundAssetId(c, p));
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

interface Envelope {
  entry: SoundEntry;
  knots: EnvelopeKnot[];
}

interface EnvelopeSchedule {
  param: AudioParam;
  from: number;
  to: number;
}

function scheduleEnvelope({ param, from, to }: EnvelopeSchedule, knots: EnvelopeKnot[], at: (tl: number) => number, floor: number, cut?: number): void {
  // A decoder that opened late joins the gain curve at the same clock position as its PCM.
  const resume = cut ?? Math.max(from, from + (floor - at(from)));
  const end = Math.min(to, knots[knots.length - 1][0]);
  if (resume >= end) return;
  const points = envelopeWindow(knots, resume, end);
  if (cut !== undefined) param.cancelScheduledValues(Math.max(floor, at(resume)));
  const [[start, gain], ...later] = points;
  param.setValueAtTime(gain, Math.max(floor, at(start)));
  for (const [tl, value] of later) param.linearRampToValueAtTime(value, Math.max(floor, at(tl)));
}

interface ClipLevel { value: number; node?: GainNode }
interface ClipSlot {
  controller: AbortController;
  nodes: Set<AudioNode>;
  level: ClipLevel;
  envelope?: Envelope;
  automation?: EnvelopeSchedule;
  pendingEnvelope?: { entry: SoundEntry };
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
  knots: EnvelopeKnot[];
  slot?: ClipSlot;
  startup?: {
    head: SoundBuffer[];
    /** Signal that this slot's first sources are built, then wait for the shared clock. */
    wait: () => Promise<void>;
  };
  /** Buffers after the primed head. */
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
  const { ctx, at, slot } = o;
  const c = o.entry.clip;
  const t0 = Math.max(o.from, c.start), t1 = Math.min(o.to, clipEnd(c));
  if (t1 <= t0) return;
  const gain = ctx.createGain();
  const automation = { param: gain.gain, from: t0, to: t1 };
  if (slot) {
    // The volume and envelope have independent automation during preview.
    const level = ctx.createGain();
    level.gain.value = slot.level.value;
    level.connect(o.out);
    gain.connect(level);
    slot.level.node = level;
    o.keep(level);
  } else gain.connect(o.out);
  o.keep(gain);
  const s0 = sourceTime(c, t0), s1 = sourceTime(c, t1);
  const span = c.curve ? sourceSpan(c) : 0;
  type Slice = { buffer: AudioBuffer; previewWindow?: true; tl0: number; tl1: number; rate: number; offset: number };
  function* slices({ buffer, timestamp, previewWindow }: SoundBuffer): Generator<Slice> {
    const b0 = Math.max(timestamp, s0), b1 = Math.min(timestamp + buffer.duration, s1);
    if (b1 <= b0) return;
    // The curve's table is linear within each source cell. A decoder boundary may trim a cell but cannot change its rate.
    const parts = c.curve ? curveSourceIntervals(c.in, span, b0, b1) : [[b0, b1]];
    for (const [start, stop] of parts) {
      const tl0 = timelineTimeOf(c, start), tl1 = timelineTimeOf(c, stop);
      if (tl1 > tl0) yield { buffer, previewWindow, tl0, tl1, rate: (stop - start) / (tl1 - tl0), offset: start - timestamp };
    }
  }
  const prepare = ({ buffer, rate }: Slice) => {
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = rate;
    node.connect(gain);
    o.keep(node);
    return node;
  };
  const schedule = (slice: Slice, prepared?: AudioBufferSourceNode) => {
    const end = at(slice.tl1);
    if (!prepared && end <= ctx.currentTime) return;
    const node = prepared ?? prepare(slice);
    const when = Math.max(at(slice.tl0), ctx.currentTime);
    if (end <= when) {
      if (o.drop) o.drop(node);
      else node.disconnect();
      return;
    }
    const offset = slice.offset + (when - at(slice.tl0)) * slice.rate;
    node.start(when, offset);
    node.stop(end);
    node.onended = () => o.drop?.(node);
  };

  const startup = o.startup;
  // Build sources that start under the existing lead time before anchoring the clock. Later slices still
  // get their nodes through the normal schedule, including speed-curve cells farther into a primed buffer.
  const anchoring = at(t0) === Infinity;
  const first = startup?.head.flatMap((buffer) => Array.from(slices(buffer), (slice) => ({
    slice, node: anchoring && slice.tl0 < t0 + START_LEAD_S ? prepare(slice) : undefined,
  }))) ?? [];
  if (startup) {
    startup.head.length = 0;
    await startup.wait();
  }
  if (o.signal?.aborted) return;
  if (slot) slot.automation = automation;
  scheduleEnvelope(automation, slot?.envelope?.knots ?? o.knots, at, ctx.currentTime);
  for (const { slice, node } of first) {
    if (!slice.previewWindow && o.pace && slice.tl0 - o.from > LOOKAHEAD) await o.pace(slice.tl0);
    if (o.signal?.aborted) return;
    schedule(slice, node);
  }
  first.length = 0;

  for await (const buffer of o.stream ?? (o.signal
    ? o.sink.buffers(Math.max(0, s0 - PREROLL_S), s1, undefined, o.signal)
    : o.sink.buffers(Math.max(0, s0 - PREROLL_S), s1))) {
    if (o.signal?.aborted) return;
    for (const slice of slices(buffer)) {
      if (!slice.previewWindow && o.pace) await o.pace(slice.tl0);
      if (o.signal?.aborted) return;
      schedule(slice);
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOOKAHEAD = 1.2;
const START_LEAD_S = 0.05;
/** Clips starting this soon after the playhead have this much decoded before the clock starts. */
const PRIME_S = 0.5;
/** The longest the clock waits for that sound; then playback starts and late sound joins in sync. */
const PRIME_MAX_MS = 2000;

/** Decodes the first `seconds` and keeps the iterator available for the rest of the clip. */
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
    head,
    stream: (async function* () { if (!done) yield* it; })(),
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
   * Without it the clock runs on at once.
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
    const pending = new Set<AbortSignal>();
    let go!: () => void;
    const clock = new Promise<void>((r) => { go = r; });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      if (ac.signal.aborted || this.startCtx !== Infinity) return;
      clearTimeout(deadline);
      pending.clear();
      this.startCtx = ctx.currentTime + START_LEAD_S;
      go();
    };
    const settled = (signal: AbortSignal) => {
      if (!pending.delete(signal)) return;
      // Muting or replacing a clip updates the whole set in one task before reconsidering the gate.
      queueMicrotask(() => { if (!pending.size) run(); });
    };
    ac.signal.addEventListener('abort', () => {
      clearTimeout(deadline);
      pending.clear();
      go();
    }, { once: true });
    const openSlot = (project: Project, entry: SoundEntry, from: number, soon: boolean, native: boolean): ClipSlot => {
      const c = entry.clip;
      const slot: ClipSlot = { controller: new AbortController(), nodes: new Set(), level: { value: SOUND_MIX.volume(c) } };
      const signal = slot.controller.signal;
      const pace = async (tl: number, ahead = LOOKAHEAD) => {
        while (!signal.aborted && tl - this.now() > ahead) await sleep(100);
      };
      if (soon) {
        pending.add(signal);
        signal.addEventListener('abort', () => settled(signal), { once: true });
      }
      const opened = (async () => {
        if (!soon) { await clock; await pace(c.start); }
        if (signal.aborted) return null;
        const preview = native ? { signal, waitForSource: (time: number) => pace(timelineTimeOf(c, time), 0) } : undefined;
        const sink = await pool.audioSink(soundAssetId(c, project), preview);
        if (!sink || signal.aborted) return null;
        const ducks = entry.duck > 0 ? await duckRanges(project) : undefined;
        if (signal.aborted) return null;
        slot.envelope ??= { entry, knots: envelopeKnots(entry, ducks ?? [], 1) };
        const head = soon ? await primed(sink.buffers(Math.max(0, sourceTime(c, Math.max(from, c.start)) - PREROLL_S), sourceTime(c, clipEnd(c)), undefined, signal), PRIME_S + PREROLL_S) : null;
        return { sink, head };
      })();
      void (async () => {
        const o = await opened;
        if (!o) return;
        try {
          if (signal.aborted) return;
          const startup = o.head ? {
            head: o.head.head,
            wait: () => { settled(signal); return clock; },
          } : undefined;
          await scheduleClip({
            ctx, out: master, sink: o.sink, entry, from, to: Infinity, at,
            keep: (n) => slot.nodes.add(n), drop: (n) => { if (slot.nodes.delete(n)) n.disconnect(); },
            pace, signal, startup, stream: o.head?.stream, slot, knots: slot.envelope!.knots,
          });
        } finally {
          o.head?.close();
        }
      })().catch((e) => { if (!signal.aborted) this.onError?.(e); }).finally(() => settled(signal));
      return slot;
    };
    this.openSlot = openSlot;
    this.slots = soundEntries(p).map((entry) => clipEnd(entry.clip) <= t
      ? undefined
      : openSlot(p, entry, t, wait && entry.clip.start <= t + PRIME_S, wait));
    if (pending.size) deadline = setTimeout(run, PRIME_MAX_MS);
    else run();
  }

  /** Updates only volumes in the current playback, including clips whose streams have not opened yet. */
  updateVolumes(entries: SoundEntry[]): void {
    const time = this.ctx?.currentTime ?? 0;
    for (const [i, { clip }] of entries.entries()) {
      const level = this.slots[i]?.level;
      const volume = SOUND_MIX.volume(clip);
      if (!level || level.value === volume || !Number.isFinite(volume) || volume <= 0) continue;
      level.value = volume;
      level.node?.gain.setValueAtTime(level.value, time);
    }
  }

  /** Applies source changes on the shared playback clock. Indices refer to the former audible entries. */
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
      return open(p, entry, from, this.startCtx === Infinity && entry.clip.start <= from + PRIME_S, true);
    });
    this.updateVolumes(entries);
  }

  /** Reschedules gain automation on the live sources while the audio clock continues. */
  updateEnvelopes(p: Project, entries: SoundEntry[], remapDucks: boolean): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const at = (tl: number) => this.startCtx + (tl - this.startTl);
    const waiting: { slot: ClipSlot; request: NonNullable<ClipSlot['pendingEnvelope']> }[] = [];
    const apply = (slot: ClipSlot, entry: SoundEntry, ducks: [number, number][] = []) => {
      slot.pendingEnvelope = undefined;
      const knots = envelopeKnots(entry, ducks, 1);
      slot.envelope = { entry, knots };
      const automation = slot.automation;
      if (!automation) return;
      const floor = ctx.currentTime;
      const cut = Math.max(automation.from, this.startTl + (floor - this.startCtx));
      if (cut < automation.to) scheduleEnvelope(automation, knots, at, floor, cut);
    };
    for (const [i, entry] of entries.entries()) {
      const slot = this.slots[i];
      if (!slot || slot.controller.signal.aborted) continue;
      const old = slot.pendingEnvelope?.entry ?? slot.envelope?.entry;
      if (old && entry.fadeIn === old.fadeIn && entry.fadeOut === old.fadeOut && entry.duck === old.duck
        && (entry.clip.start === old.clip.start || (entry.fadeIn === 0 && entry.duck === 0))
        && !(remapDucks && entry.duck > 0)) continue;
      if (entry.duck <= 0) apply(slot, entry);
      else {
        const request = { entry };
        slot.pendingEnvelope = request;
        waiting.push({ slot, request });
      }
    }
    const current = ({ slot, request }: typeof waiting[number]) => !slot.controller.signal.aborted && slot.pendingEnvelope === request;
    if (waiting.length) void duckRanges(p).then((ducks) => {
      for (const target of waiting) if (current(target)) apply(target.slot, target.request.entry, ducks);
    }).catch((e) => {
      const active = waiting.filter(current);
      for (const { slot } of active) slot.pendingEnvelope = undefined;
      if (active.length) this.onError?.(e);
    });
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
export function renderAudioWindow(p: Project, pool: MediaPool, from: number, to: number, sampleRate: number, skip?: Set<string>, signal?: AbortSignal): Promise<AudioBuffer> {
  return mixWindow(p, from, to, sampleRate, (clip) => pool.audioSink(soundAssetId(clip, p)), skip, signal);
}

/** Owns the forward-only clip decoders for one export mix pass. Offline contexts still render bounded windows. */
export class AudioWindowMix {
  // The export snapshot keeps clip objects across windows; restored clip IDs can repeat.
  private readonly active = new Map<SoundClip, { sink: ContinuousSoundSink; end: number }>();
  private envelopes: Map<number, EnvelopeKnot[]> | undefined = new Map();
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
    const existing = this.active.get(clip);
    if (existing) return existing.sink;
    const sink = await this.pool.audioSink(soundAssetId(clip, this.p));
    this.checkOpen();
    if (!sink) return null;
    const end = clipEnd(clip);
    const cursor = new ContinuousSoundSink(sink, sourceTime(clip, end), this.nativeWindowSeconds);
    this.active.set(clip, { sink: cursor, end });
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
        mixWindow(this.p, from, to, this.sampleRate, (clip) => this.sinkFor(clip), undefined, this.signal, this.envelopes),
        stopped,
      ]);
      this.checkOpen();
      return buffer;
    } finally {
      this.stopRender = undefined;
      this.signal.removeEventListener('abort', abort);
      for (const [clip, { sink, end }] of this.active) {
        if (end > to) continue;
        sink.close();
        this.active.delete(clip);
      }
    }
  }

  dispose(): void {
    this.closed = true;
    this.stopRender?.();
    for (const { sink } of this.active.values()) sink.close();
    this.active.clear();
    this.envelopes?.clear();
    this.envelopes = undefined;
  }
}

async function mixWindow(
  p: Project, from: number, to: number, sampleRate: number, sinkFor: (clip: SoundClip) => Promise<SoundSink | null>, skip?: Set<string>, signal?: AbortSignal,
  envelopes?: Map<number, EnvelopeKnot[]>,
): Promise<AudioBuffer> {
  const length = Math.max(1, Math.round((to - from) * sampleRate));
  const ctx = new OfflineAudioContext(2, length, sampleRate);
  for (const [i, entry] of soundEntries(p).entries()) {
    if (entry.clip.start >= to || clipEnd(entry.clip) <= from) continue;
    const id = soundAssetId(entry.clip, p);
    if (skip?.has(id)) continue;
    let knots = envelopes?.get(i);
    if (!knots) {
      const ducks = entry.duck > 0 ? await duckRanges(p) : [];
      signal?.throwIfAborted();
      knots = envelopeKnots(entry, ducks, SOUND_MIX.volume(entry.clip));
      envelopes?.set(i, knots);
    }
    try {
      const sink = await sinkFor(entry.clip);
      // The file had sound when it was added: no track that decodes now is a decoding failure, not silence.
      if (!sink && p.assets[id]?.hasAudio) throw new Error('No audio track decodes');
      if (sink) await scheduleClip({ ctx, out: ctx.destination, sink, entry, from, to, at: (tl) => tl - from, keep: () => undefined, knots, signal });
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
