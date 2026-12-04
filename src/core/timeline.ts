// Timeline operations. All functions mutate a draft Project (use inside immer `produce`)
// and keep the invariants: main track packed, free tracks sorted and non-overlapping.
import { evalAnim as evalAnimAt, mapAnimTime, splitAnim } from './anim';
import { splitWords } from './captions';
import { RESAMPLE_POINTS, clampRate, curveAt, curveIntegral, subCurve, timeFractionToU, uToTimeFraction } from './speed';
import { anim, createImageClip, uid } from './defaults';
import { migrateProject } from './migrate';
import type {
  Anim, Asset, AudioClip, Clip, Look, MediaClip, Project, Sound, SoundClip, Track, TrackKind, Transform, Transition, VisualClip,
} from './types';

export const MIN_CLIP = 0.1;
export const MIN_TRANSITION = 0.1;
export const MAX_STILL = 3600;
const EPS = 1e-6;

export const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
export const clipEnd = (c: Clip): number => c.start + c.duration;
export const isMedia = (c: Clip): c is MediaClip => c.kind === 'video' || c.kind === 'audio';
export const isVisual = (c: Clip): c is VisualClip => c.kind !== 'audio';
export const isSound = (c: Clip): c is SoundClip => c.kind === 'video' || c.kind === 'audio';
export const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** Seconds of source a media clip plays. */
export const sourceSpan = (c: MediaClip): number => (c.curve ? (c.duration * c.speed) / curveIntegral(c.curve) : c.duration * c.speed);

/** Source time shown at timeline time t (speed curves included). */
export function sourceTime(c: MediaClip, t: number): number {
  if (!c.curve) return c.in + (t - c.start) * c.speed;
  return c.in + sourceSpan(c) * timeFractionToU(c.curve, (t - c.start) / c.duration);
}

/** Timeline time at which source time s plays (inverse of sourceTime). */
export function timelineTimeOf(c: MediaClip, s: number): number {
  if (!c.curve) return c.start + (s - c.in) / c.speed;
  const L = sourceSpan(c);
  const u = (s - c.in) / L;
  if (u <= 0) return c.start + (s - c.in) / (c.speed * c.curve[0]);
  if (u >= 1) return c.start + c.duration + (s - c.in - L) / (c.speed * c.curve[c.curve.length - 1]);
  return c.start + c.duration * uToTimeFraction(c.curve, u);
}

/** Playback rate at timeline time t. */
export const rateAt = (c: MediaClip, t: number): number =>
  c.curve ? c.speed * curveAt(c.curve, timeFractionToU(c.curve, (t - c.start) / c.duration)) : c.speed;

/** Natural voice at any speed is the default (v1.0); only an explicit `keepPitch: false` lets the pitch follow the speed. */
export const keepsPitch = (c: SoundClip): boolean => c.keepPitch !== false;

/**
 * Fades as they sound. A clip trimmed shorter than its fades (3 s in and out, then cut to 1 s) used to stay near
 * silent in its middle (−31 dB): fades that do not fit share the clip's length in proportion instead.
 */
export function fitFades(duration: number, fadeIn: number, fadeOut: number): [number, number] {
  const k = fadeIn + fadeOut > duration ? Math.max(0, duration) / (fadeIn + fadeOut) : 1;
  return [fadeIn * k, fadeOut * k];
}

/** Version of processed sounds: 2 = encoder delay removed (v1.2.1; older ones were ~44 ms late and are rebuilt). */
export const SOUND_SYNC = 2;
// Effect-only attachments may point at a pitch stage made for an old speed curve. The stages themselves are reusable.
const SOUND_EFFECT_OUTPUT_VERSION = 3;
const AUTHORED_AAC_SYNC = 4;
export const soundStageVersion = (source?: Asset): number => source?.audioClock === 'authored-aac' ? AUTHORED_AAC_SYNC : SOUND_SYNC;
interface SoundProcessing {
  cleanup: '' | 'd' | 'e';
  voice: Sound['voice'];
  pitch: number | null;
  voiceKey: string;
  pitchKey: string;
  key: string;
}

// Output metadata and settings applied while mixing do not change the derived file.
const SOUND_PROCESSING_FIELDS: Record<keyof Sound, ((c: SoundClip, plan: SoundProcessing) => void) | null> = {
  volume: null,
  muted: null,
  fadeIn: null,
  fadeOut: null,
  audioAssetId: null,
  audioKey: null,
  denoise(c, plan) { if (c.denoise && !c.enhance) plan.cleanup = 'd'; },
  enhance(c, plan) { if (c.enhance) plan.cleanup = 'e'; },
  keepPitch(c, plan) { if (keepsPitch(c) && c.speed !== 1 && !c.curve) plan.pitch = c.speed; },
  voice(c, plan) { if (c.voice) plan.voice = c.voice; },
  duck: null,
  guide: null,
};
const soundProcessingRules = Object.values(SOUND_PROCESSING_FIELDS);

/** Processing steps and cache keys for a clip. An empty key selects the source sound. */
export function soundProcessing(c: SoundClip, source?: Asset): SoundProcessing {
  const plan: SoundProcessing = { cleanup: '', voice: undefined, pitch: null, voiceKey: '', pitchKey: '', key: '' };
  for (const rule of soundProcessingRules) rule?.(c, plan);
  if (plan.voice) plan.voiceKey = plan.cleanup + 'v' + plan.voice;
  const beforePitch = plan.voiceKey || plan.cleanup;
  if (plan.pitch !== null) plan.pitchKey = beforePitch + 'p' + plan.pitch;
  const key = plan.pitchKey || beforePitch;
  if (key) {
    const version = soundStageVersion(source);
    plan.key = key + '~' + (version === SOUND_SYNC && plan.pitch === null ? SOUND_EFFECT_OUTPUT_VERSION : version);
  }
  return plan;
}
export const expectedAudioKey = (c: SoundClip, source?: Asset): string => soundProcessing(c, source).key;

/**
 * Whether the clip's settings need a sound made on the device: only when its file has a sound. A silent video at 2× (its
 * pitch kept by default) or with noise reduction asked for one, and the export failed with «This clip has no sound» (SW-C-4).
 */
export const needsSoundJob = (p: Project, c: SoundClip): boolean => !!p.assets[c.assetId]?.hasAudio && expectedAudioKey(c, p.assets[c.assetId]) !== '';

/** Asset to play for a clip's sound: the processed one if it matches the clip's settings, else the source. */
export function soundAssetId(c: SoundClip, p?: Pick<Project, 'assets'>): string {
  const key = c.audioKey ?? (c.denoise ? 'd' : '');
  return c.audioAssetId && key === expectedAudioKey(c, p?.assets[c.assetId]) && key !== '' ? c.audioAssetId : c.assetId;
}

export function mainTrack(p: Project): Track {
  const t = p.tracks.find((x) => x.kind === 'main');
  if (!t) throw new Error('Project has no main track');
  return t;
}

/** What "Apply to all pieces" copies: a sheet's own part of the look. */
export type LookPart = 'filter' | 'adjust' | 'effect';

/** Copies a clip's look to the other video and photo pieces of its track; other properties stay. Returns how many changed. */
export function applyLookToTrack(p: Project, id: string, parts: readonly LookPart[]): number {
  const found = findClip(p, id);
  if (!found || (found.clip.kind !== 'video' && found.clip.kind !== 'image')) return 0;
  const from = found.clip;
  let changed = 0;
  for (const c of found.track.clips) {
    if (c === from || (c.kind !== 'video' && c.kind !== 'image')) continue;
    if (parts.includes('filter')) {
      c.filter = from.filter ? { ...from.filter } : null;
      if (from.lut) c.lut = { ...from.lut }; else delete c.lut;
    }
    if (parts.includes('adjust')) c.adjust = { ...from.adjust };
    if (parts.includes('effect')) {
      if (from.effect) c.effect = { ...from.effect }; else delete c.effect;
    }
    changed++;
  }
  return changed;
}

export function findClip(p: Project, id: string): { track: Track; clip: Clip; index: number } | null {
  for (const track of p.tracks) {
    const index = track.clips.findIndex((c) => c.id === id);
    if (index >= 0) return { track, clip: track.clips[index], index };
  }
  return null;
}

/**
 * Captions and titles made from the media never make the project longer: a clip ending after every media clip
 * (the 0.5 s caption tail after the last word, a title over a shorter video) is cut to end with them.
 */
export function endWithContent(p: Project, c: Clip): void {
  let end = 0;
  for (const t of p.tracks) for (const x of t.clips) if (x !== c && x.kind !== 'caption' && x.kind !== 'text') end = Math.max(end, clipEnd(x));
  if (end > c.start && clipEnd(c) > end) c.duration = r6(Math.max(MIN_CLIP, end - c.start));
}

export function projectDuration(p: Project): number {
  let d = 0;
  for (const t of p.tracks) for (const c of t.clips) d = Math.max(d, clipEnd(c));
  return r6(d);
}

/** Longest timeline duration a clip may have given its source. */
export function maxDuration(c: Clip, asset: Asset | undefined): number {
  if (isMedia(c)) {
    if (!asset) return c.duration;
    if (!c.curve) return Math.max(MIN_CLIP, (asset.duration - c.in) / c.speed);
    const rest = asset.duration - c.in - sourceSpan(c); // source left after the current range, played at the end rate
    return Math.max(MIN_CLIP, c.duration + rest / (c.speed * c.curve[c.curve.length - 1]));
  }
  return MAX_STILL;
}

/**
 * Copies the listed fields that are set. The lists name every field of the type: a new sound setting or look does not
 * compile until it is here, so a detached sound or a freeze frame cannot quietly lose it (audit V-108, V-174).
 */
function copyFields<T extends object>(fields: Record<keyof T, 1>, from: T, to: T): void {
  for (const k of Object.keys(fields) as (keyof T)[]) if (from[k] !== undefined) to[k] = clone(from[k]);
}
const SOUND_FIELDS: Record<keyof Sound, 1> = { volume: 1, muted: 1, fadeIn: 1, fadeOut: 1, audioAssetId: 1, audioKey: 1, denoise: 1, enhance: 1, keepPitch: 1, voice: 1, duck: 1, guide: 1 };
const LOOK_FIELDS: Record<keyof Look, 1> = { adjust: 1, filter: 1, chroma: 1, crop: 1, mask: 1, effect: 1, lut: 1, privacy: 1, removeBg: 1, flipX: 1, flipY: 1 };

/** A hidden area moves with the picture: every edit of a clip's time moves its keyframes too (audit V-213). */
function privacyAnims(c: Clip): Anim[] {
  return (c.kind === 'video' || c.kind === 'image') && c.privacy ? c.privacy.areas.flatMap((a) => [a.x, a.y]) : [];
}

function mapClipAnims(c: Clip, fn: (t: number) => number): void {
  if (isVisual(c)) for (const a of Object.values(c.transform)) mapAnimTime(a, fn);
  for (const a of privacyAnims(c)) mapAnimTime(a, fn);
}

/**
 * Where a reversed clip starts in its forward video. The stored point is that of the whole clip when it was reversed; a
 * piece cut from it, or a trimmed one, shows another part of it, and a reversed file runs backwards (audit V-209).
 */
export function forwardIn(p: Project, c: MediaClip): number | null {
  if (!c.reversedFrom || !p.assets[c.reversedFrom.assetId]) return null;
  // The length of the reversed range, not of the reversed file: in Chromium the file came out a frame longer than the
  // range, and the clip came back a frame late (SW-C-2). Projects reversed before the range was kept use the file's length.
  const { span } = c.reversedFrom;
  const range = span !== undefined && Number.isFinite(span) && span > 0 ? span : p.assets[c.assetId]?.duration ?? 0;
  return r6(c.reversedFrom.in + Math.max(0, range - c.in - sourceSpan(c)));
}

/** The forward range a reverse turns around, in seconds: as `engine/reverse` takes it, never past the end of the file. */
export function reversedSpan(p: Project, c: MediaClip): number {
  const end = Math.min(p.assets[c.assetId]?.duration ?? Infinity, c.in + sourceSpan(c));
  return r6(Math.max(0, end - c.in));
}

/** After the picture of a clip turned backwards: a hidden area follows what it hides, so its keyframes turn too. */
export function mirrorPrivacyKeys(c: Clip): void {
  for (const a of privacyAnims(c)) {
    if (!a.k) continue;
    for (const k of a.k) k.t = r6(c.duration - k.t);
    a.k.reverse();
  }
}

/** Lays main-track clips end to end; a clip's transitionIn overlaps it with the previous clip. */
export function packMain(track: Track): void {
  let t = 0;
  let prevTail = Infinity; // time of the previous clip not used by its own incoming transition
  track.clips.forEach((c, i) => {
    let overlap = 0;
    if (isVisual(c) && c.transitionIn) {
      const prev = track.clips[i - 1];
      const maxD = prev ? Math.min(prevTail, prev.duration / 2, c.duration / 2) : 0;
      if (maxD < MIN_TRANSITION) delete c.transitionIn;
      else overlap = c.transitionIn.duration = r6(clamp(c.transitionIn.duration, MIN_TRANSITION, maxD));
    }
    c.start = r6(Math.max(0, t - overlap));
    t = c.start + c.duration;
    prevTail = c.duration - overlap;
  });
}

function sortTrack(track: Track): void {
  track.clips.sort((a, b) => a.start - b.start);
}

function overlaps(track: Track, start: number, end: number, ignoreId?: string): boolean {
  return track.clips.some((c) => c.id !== ignoreId && c.start < end - EPS && clipEnd(c) > start + EPS);
}

const freeKind = (c: Clip): TrackKind => (c.kind === 'audio' ? 'audio' : 'overlay');

/** A new track at index `at` of `p.tracks`; by default overlays go above the main track and other overlays, below audio. */
function newTrack(p: Project, kind: TrackKind, at?: number): Track {
  const track: Track = { id: uid(), kind, clips: [] };
  if (kind === 'audio') p.tracks.push(track);
  else {
    if (at === undefined) {
      at = 0;
      p.tracks.forEach((t, i) => { if (t.kind !== 'audio') at = i + 1; });
    }
    p.tracks.splice(at, 0, track);
  }
  return track;
}

const isWords = (c: Clip): boolean => c.kind === 'caption' || c.kind === 'text';

/**
 * Where pictures stop (v1.6, the owner: "an overlay must lie under the captions"): the index in `p.tracks` of the
 * lowest overlay track with captions or text, or -1. Layers are drawn in track order, so a video or photo placed on its
 * own never goes above it; moving it there is a choice made in Layers (`moveLayer`) or by dragging it onto that track.
 */
function wordsFloor(p: Project): number {
  return p.tracks.findIndex((t) => t.kind === 'overlay' && t.clips.some(isWords));
}

/**
 * Places a clip on a free track: the preferred one if it fits, else the first that fits, else a new track. A video or
 * photo is placed below captions and text (`wordsFloor`), whichever overlay track it would otherwise land on.
 */
export function placeClip(p: Project, clip: Clip, preferredTrackId?: string): Track {
  const kind = freeKind(clip);
  const end = clipEnd(clip);
  const floor = kind === 'overlay' && !isWords(clip) ? wordsFloor(p) : -1;
  const candidates = p.tracks.filter((t) => t.kind === kind);
  const preferred = candidates.find((t) => t.id === preferredTrackId);
  const below = floor < 0 ? candidates : candidates.filter((t) => p.tracks.indexOf(t) < floor);
  const track = (preferred && !overlaps(preferred, clip.start, end, clip.id) ? preferred : undefined)
    ?? below.find((t) => !overlaps(t, clip.start, end, clip.id))
    ?? newTrack(p, kind, floor < 0 ? undefined : floor);
  track.clips.push(clip);
  sortTrack(track);
  return track;
}

export type LayerMove = 'front' | 'up' | 'down' | 'back';

/** An overlay clip's layers: its row among the overlay tracks and the rows of the clips it shares the screen with. */
function layersOf(p: Project, id: string) {
  const f = findClip(p, id);
  if (!f || f.track.kind !== 'overlay') return null;
  const rows = p.tracks.filter((t) => t.kind === 'overlay');
  const i = rows.indexOf(f.track);
  const hits = rows.flatMap((t, j) => (j !== i && overlaps(t, f.clip.start, clipEnd(f.clip), id) ? [j] : []));
  return { f, rows, i, hits };
}

/**
 * Where an overlay clip is among the clips it shares the screen with: `above` and `below` count them (the clips drawn
 * over and under it). Null for clips that are not overlays.
 */
export function layerPlace(p: Project, id: string): { above: number; below: number } | null {
  const L = layersOf(p, id);
  if (!L) return null;
  const { f, rows, i } = L;
  const count = (j: number) => rows[j].clips.filter((c) => c.id !== id && c.start < clipEnd(f.clip) - EPS && clipEnd(c) > f.clip.start + EPS).length;
  let above = 0, below = 0;
  for (const j of L.hits) { if (j > i) above += count(j); else below += count(j); }
  return { above, below };
}

/**
 * Layers (v1.6): moves an overlay clip above or below the overlay clips it overlaps in time — one of them (`up`,
 * `down`) or all of them (`front`, `back`). Clips that never share the screen with it are not layers above or below it,
 * so they are not counted. The clip goes to a free track right past the one it passes, or to a new track there.
 * Returns false when nothing is in the way (already at the front or the back).
 */
export function moveLayer(p: Project, id: string, dir: LayerMove): boolean {
  const L = layersOf(p, id);
  if (!L) return false;
  const { f, rows, i, hits } = L;
  const c = f.clip;
  const up = dir === 'front' || dir === 'up';
  const side = hits.filter((j) => (up ? j > i : j < i));
  if (!side.length) return false;
  const pass = dir === 'front' ? side[side.length - 1] : dir === 'up' ? side[0] : dir === 'down' ? side[side.length - 1] : side[0];
  const next = up ? pass + 1 : pass - 1;
  f.track.clips.splice(f.index, 1);
  const free = next >= 0 && next < rows.length && next !== i && !hits.includes(next) ? rows[next] : null;
  const to = free ?? newTrack(p, 'overlay', p.tracks.indexOf(rows[pass]) + (up ? 1 : 0));
  to.clips.push(c);
  sortTrack(to);
  removeEmptyTracks(p);
  return true;
}

function removeEmptyTracks(p: Project): void {
  p.tracks = p.tracks.filter((t) => t.kind === 'main' || t.clips.length > 0);
}

function afterEdit(p: Project, track: Track): void {
  if (track.kind === 'main') packMain(track);
  else sortTrack(track);
  removeEmptyTracks(p);
}

/** Inserts a visual clip into the main track at the clip boundary closest to `t`. */
export function insertMain(p: Project, clip: VisualClip, t: number): void {
  const main = mainTrack(p);
  const i = main.clips.findIndex((c) => c.start + c.duration / 2 > t);
  main.clips.splice(i < 0 ? main.clips.length : i, 0, clip);
  packMain(main);
}

export function splitClip(p: Project, id: string, t: number, minPiece = MIN_CLIP): string | null {
  const f = findClip(p, id);
  if (!f) return null;
  const c = f.clip;
  const local = r6(t - c.start);
  if (local < minPiece - EPS || c.duration - local < minPiece - EPS) return null;
  const right = clone(c);
  right.id = uid();
  right.start = r6(c.start + local);
  right.duration = r6(c.duration - local);
  c.duration = local;
  if (isMedia(c) && isMedia(right)) {
    if (c.curve) {
      // Cut in source space; each part's duration follows from its exact source span, so the picture
      // is continuous at the cut even though the re-sampled curves differ slightly from the original.
      const L = (c.duration + right.duration) * c.speed / curveIntegral(c.curve);
      const us = timeFractionToU(c.curve, local / (c.duration + right.duration));
      const total = c.duration + right.duration;
      right.in = r6(c.in + L * us);
      right.curve = subCurve(c.curve, us, 1, RESAMPLE_POINTS);
      c.curve = subCurve(c.curve, 0, us, RESAMPLE_POINTS);
      fitCurved(c, local, L * us);
      fitCurved(right, total - c.duration, L * (1 - us));
      right.start = r6(c.start + c.duration);
    } else right.in = r6(c.in + local * c.speed);
  }
  if (isVisual(c) && isVisual(right)) {
    for (const key of Object.keys(c.transform) as (keyof Transform)[]) {
      [c.transform[key], right.transform[key]] = splitAnim(c.transform[key], local);
    }
    delete right.transitionIn;
  }
  if ((c.kind === 'video' || c.kind === 'image') && (right.kind === 'video' || right.kind === 'image')) {
    c.privacy?.areas.forEach((area, i) => {
      const other = right.privacy!.areas[i];
      [area.x, other.x] = splitAnim(area.x, local);
      [area.y, other.y] = splitAnim(area.y, local);
    });
  }
  if (isSound(c) && isSound(right)) { c.fadeOut = 0; right.fadeIn = 0; }
  if (c.kind === 'caption' && right.kind === 'caption') [c.words, right.words] = splitWords(c.words, local);
  if (c.kind === 'text' && right.kind === 'text') {
    c.animOut = { ...c.animOut, type: 'none' };
    right.animIn = { ...right.animIn, type: 'none' };
  }
  f.track.clips.splice(f.index + 1, 0, right);
  afterEdit(p, f.track);
  return right.id;
}

/** Moves one edge of a clip to timeline time `t` (for main-track clips, `t` is relative to the current layout). */
export function trimClip(p: Project, id: string, edge: 'start' | 'end', t: number): void {
  const f = findClip(p, id);
  if (!f) return;
  const { clip: c, track } = f;
  const free = track.kind !== 'main';
  if (isMedia(c) && c.curve) { trimCurved(p, c, edge, t, free, track, f.index); afterEdit(p, track); return; }
  const prevEnd = free && f.index > 0 ? clipEnd(track.clips[f.index - 1]) : 0;
  const nextStart = free && f.index < track.clips.length - 1 ? track.clips[f.index + 1].start : Infinity;
  if (edge === 'start') {
    let lo = c.duration - MAX_STILL; // stills may grow leftwards up to MAX_STILL
    if (isMedia(c)) lo = Math.max(lo, -c.in / c.speed); // not before the source start
    if (free) lo = Math.max(lo, prevEnd - c.start); // not over the previous clip or below 0
    const delta = r6(clamp(t - c.start, lo, c.duration - MIN_CLIP));
    if (isMedia(c)) c.in = r6(Math.max(0, c.in + delta * c.speed));
    c.start = r6(c.start + delta);
    c.duration = r6(c.duration - delta);
    mapClipAnims(c, (k) => k - delta);
    if (c.kind === 'caption') c.words = c.words.map((w) => ({ ...w, t0: w.t0 - delta, t1: w.t1 - delta }));
  } else {
    const limit = Math.min(maxDuration(c, isMedia(c) || c.kind === 'image' ? p.assets[c.assetId] : undefined), nextStart - c.start);
    c.duration = r6(clamp(t - c.start, MIN_CLIP, limit));
  }
  afterEdit(p, track);
}

/** Moves a free (overlay/audio) clip in time and optionally to another track of the same kind. */
export function moveClip(p: Project, id: string, start: number, trackId?: string): void {
  const f = findClip(p, id);
  if (!f || f.track.kind === 'main') return;
  f.track.clips.splice(f.index, 1);
  f.clip.start = r6(Math.max(0, start));
  placeClip(p, f.clip, trackId ?? f.track.id);
  removeEmptyTracks(p);
}

export function reorderMain(p: Project, id: string, toIndex: number): void {
  const main = mainTrack(p);
  const from = main.clips.findIndex((c) => c.id === id);
  if (from < 0) return;
  const [c] = main.clips.splice(from, 1);
  main.clips.splice(clamp(toIndex, 0, main.clips.length), 0, c);
  packMain(main);
}

export function deleteClip(p: Project, id: string): void {
  const f = findClip(p, id);
  if (!f) return;
  f.track.clips.splice(f.index, 1);
  afterEdit(p, f.track);
}

export function duplicateClip(p: Project, id: string): string | null {
  const f = findClip(p, id);
  if (!f) return null;
  const copy = clone(f.clip);
  copy.id = uid();
  if (f.track.kind === 'main') {
    f.track.clips.splice(f.index + 1, 0, copy);
    packMain(f.track);
  } else {
    copy.start = clipEnd(f.clip);
    placeClip(p, copy, f.track.id);
  }
  return copy.id;
}

// ---- Group operations (multi-select, v0.6): one call = one undo step. ----

type Found = NonNullable<ReturnType<typeof findClip>>;
const foundAll = (p: Project, ids: string[]): Found[] => ids.map((id) => findClip(p, id)).filter((f): f is Found => !!f);

export function deleteClips(p: Project, ids: string[]): void {
  for (const id of ids) deleteClip(p, id);
}

/**
 * Duplicates a group. Main-track copies go, in order, right after the last selected main clip; free clips keep
 * their relative offsets and land after the group's end. Returns the new ids.
 */
export function duplicateClips(p: Project, ids: string[]): string[] {
  const found = foundAll(p, ids);
  const out: string[] = [];
  const main = found.filter((f) => f.track.kind === 'main').sort((a, b) => a.index - b.index);
  if (main.length) {
    const copies = main.map((f) => ({ ...clone(f.clip), id: uid() }));
    main[0].track.clips.splice(main.at(-1)!.index + 1, 0, ...copies);
    packMain(main[0].track);
    out.push(...copies.map((c) => c.id));
  }
  const free = found.filter((f) => f.track.kind !== 'main');
  if (free.length) {
    const span = Math.max(...free.map((f) => clipEnd(f.clip))) - Math.min(...free.map((f) => f.clip.start));
    for (const f of free) {
      const c = { ...clone(f.clip), id: uid() };
      c.start = r6(c.start + span);
      placeClip(p, c, f.track.id);
      out.push(c.id);
    }
  }
  return out;
}

/** Moves free (non-main) clips together by `delta` seconds, keeping their offsets; never before 0. */
export function moveClipsBy(p: Project, ids: string[], delta: number): void {
  const free = foundAll(p, ids).filter((f) => f.track.kind !== 'main');
  if (!free.length) return;
  const d = Math.max(-Math.min(...free.map((f) => f.clip.start)), delta);
  // Move the clip that travels into the others' space last, so the group does not collide with itself.
  const order = free.map((f) => ({ id: f.clip.id, start: f.clip.start, track: f.track.id })).sort((a, b) => (d > 0 ? b.start - a.start : a.start - b.start));
  for (const c of order) moveClip(p, c.id, c.start + d, c.track);
}

/** Keeps the source in-point; timeline duration scales by old/new speed, capped by the source length. */
export function setSpeed(p: Project, id: string, speed: number): void {
  const f = findClip(p, id);
  if (!f || !isMedia(f.clip)) return;
  const c = f.clip;
  // A piece too short for this speed would play past the end of its source to fill MIN_CLIP (found by the timeline
  // fuzz, docs/11 §3.5: 0.46 s of source at ×10 ran 0.54 s past the end). The speed is lowered until it fits.
  const a = p.assets[c.assetId];
  const fits = a ? ((a.duration - c.in) * (c.curve ? curveIntegral(c.curve) : 1)) / MIN_CLIP : 10;
  const next = clamp(speed, 0.1, Math.max(0.1, Math.min(10, fits)));
  const ratio = c.speed / next;
  c.speed = next;
  c.duration = r6(clamp(c.duration * ratio, MIN_CLIP, maxDuration(c, p.assets[c.assetId])));
  mapClipAnims(c, (k) => k * ratio);
  if (f.track.kind === 'main') packMain(f.track);
  else resolveOverlap(p, c.id);
}

/** Moves a free clip to another track if it now overlaps a neighbour. */
export function resolveOverlap(p: Project, id: string): void {
  const f = findClip(p, id);
  if (!f || f.track.kind === 'main') return;
  if (!overlaps(f.track, f.clip.start, clipEnd(f.clip), id)) return;
  f.track.clips.splice(f.index, 1);
  placeClip(p, f.clip);
  removeEmptyTracks(p);
}

export function setTransition(p: Project, id: string, tr: Transition | null): void {
  const f = findClip(p, id);
  if (!f || f.track.kind !== 'main' || !isVisual(f.clip)) return;
  if (tr) f.clip.transitionIn = { ...tr };
  else delete f.clip.transitionIn;
  packMain(f.track);
}

/** Puts the same transition (or none) on every cut of the main track: one undo step. */
export function applyTransitionToAll(p: Project, tr: Transition | null): void {
  for (const c of mainTrack(p).clips.slice(1)) setTransition(p, c.id, tr);
}

/**
 * Copies a video clip's sound to an audio track and mutes the video clip. Returns the audio clip id. A muted clip has no
 * sound to take out: it is on a track of its own already, or turned off. Taken again, it played twice, 6 dB louder (SW-C-1).
 */
export function detachAudio(p: Project, id: string): string | null {
  const f = findClip(p, id);
  if (!f || f.clip.kind !== 'video' || f.clip.muted || !p.assets[f.clip.assetId]?.hasAudio) return null;
  const c = f.clip;
  const a: AudioClip = { kind: 'audio', id: uid(), assetId: c.assetId, start: c.start, duration: c.duration, in: c.in, speed: c.speed, curve: c.curve, volume: c.volume, muted: false, fadeIn: c.fadeIn, fadeOut: c.fadeOut };
  copyFields<Sound>(SOUND_FIELDS, c, a);
  a.muted = false;
  c.muted = true;
  placeClip(p, a);
  return a.id;
}

/** Repairs invariants after load (older schema, interrupted writes). */
export function normalizeProject(p: Project): void {
  migrateProject(p);
  if (!p.tracks.some((t) => t.kind === 'main')) p.tracks.unshift({ id: uid(), kind: 'main', clips: [] });
  for (const t of p.tracks) t.clips = t.clips.filter((c) => !('assetId' in c) || !!p.assets[c.assetId]);
  for (const t of p.tracks) for (const c of t.clips) if (isSound(c) && c.audioAssetId && !p.assets[c.audioAssetId]) { delete c.audioAssetId; delete c.denoise; }
  // A reversed clip whose forward video is gone stays reversed: switching to a missing file lost the clip (audit V-242).
  for (const t of p.tracks) for (const c of t.clips) if (c.kind === 'video' && c.reversedFrom && !p.assets[c.reversedFrom.assetId]) delete c.reversedFrom;
  for (const t of p.tracks) if (t.kind === 'main') packMain(t); else sortTrack(t);
  removeEmptyTracks(p);
}

/**
 * Inserts a still image (a captured frame) at `t`. On the main track the clip under `t` is split and the
 * still goes in between; on an overlay it is placed at `t` on a free overlay track. The still copies the look.
 */
export function insertFreezeFrame(p: Project, clipId: string, t: number, still: Asset, duration = 2): string | null {
  const f = findClip(p, clipId);
  if (!f || (f.clip.kind !== 'video' && f.clip.kind !== 'image')) return null;
  const src = f.clip;
  const img = createImageClip(still, t, duration);
  copyFields<Look>(LOOK_FIELDS, src, img);
  img.blend = src.blend;
  const local = t - src.start;
  // What the clip hid at this moment stays hidden, where it was: the still does not move.
  img.privacy?.areas.forEach((a) => { a.x = anim(evalAnimAt(a.x, local)); a.y = anim(evalAnimAt(a.y, local)); });
  for (const k of Object.keys(img.transform) as (keyof Transform)[]) img.transform[k] = anim(evalAnimAt(src.transform[k], local));
  p.assets[still.id] = still;
  if (f.track.kind === 'main') {
    const right = splitClip(p, clipId, t);
    const main = mainTrack(p);
    const at = right ? main.clips.findIndex((c) => c.id === right) : main.clips.findIndex((c) => c.id === clipId) + (local > src.duration / 2 ? 1 : 0);
    main.clips.splice(at, 0, img);
    packMain(main);
  } else {
    placeClip(p, img);
  }
  return img.id;
}



/** Every media file the project's clips can reach: their own, the forward copy of a reversed one, the processed sounds. */
export function usedAssetIds(p: Project): Set<string> {
  const used = new Set<string>();
  for (const t of p.tracks) {
    for (const c of t.clips) {
      if (!('assetId' in c)) continue;
      used.add(c.assetId);
      if (isSound(c) && c.audioAssetId) used.add(c.audioAssetId);
      if (isMedia(c) && c.reversedFrom) used.add(c.reversedFrom.assetId);
    }
  }
  // oxlint-disable-next-line unicorn/no-useless-spread -- a copy: the loop adds to the set it walks
  for (const id of [...used]) {
    const d = p.assets[id]?.derived;
    if (!d) continue;
    for (const x of [d.denoise, d.enhance, ...Object.values(d.pitch ?? {}), ...Object.values(d.voice ?? {})]) if (x) used.add(x);
  }
  return used;
}

/** The project without media no clip reaches (the same object when there is none): what a copy of it must carry. */
export function withUsedAssets(p: Project): Project {
  const used = usedAssetIds(p);
  const kept = Object.entries(p.assets).filter(([id]) => used.has(id));
  return kept.length === Object.keys(p.assets).length ? p : { ...p, assets: Object.fromEntries(kept) };
}

/** Gives every asset a new id (used when importing a backup next to existing projects). */
export function remapAssets(p: Project, idFor: (old: string) => string): void {
  const ids = (r?: Record<string, string>) => r && Object.fromEntries(Object.entries(r).map(([k, v]) => [k, idFor(v)]));
  const assets: Record<string, Asset> = {};
  for (const a of Object.values(p.assets)) {
    const id = idFor(a.id);
    // Every processed version (denoise, enhance, pitch, voice): one missed was a sound lost after a restore (audit V-242).
    const d = a.derived;
    const derived = d && {
      ...d,
      ...(d.denoise ? { denoise: idFor(d.denoise) } : {}),
      ...(d.enhance ? { enhance: idFor(d.enhance) } : {}),
      ...(d.pitch ? { pitch: ids(d.pitch) } : {}),
      ...(d.voice ? { voice: ids(d.voice) } : {}),
    };
    assets[id] = { ...a, id, ...(derived ? { derived } : {}) };
  }
  p.assets = assets;
  for (const t of p.tracks) {
    for (const c of t.clips) {
      if ('assetId' in c) c.assetId = idFor(c.assetId);
      if (isSound(c) && c.audioAssetId) c.audioAssetId = idFor(c.audioAssetId);
      // The forward video a reversed clip came from: kept as an old id, "play forward again" lost the clip (audit V-242).
      if (c.kind === 'video' && c.reversedFrom) c.reversedFrom = { ...c.reversedFrom, assetId: idFor(c.reversedFrom.assetId) };
    }
  }
}

/**
 * "Remove pauses": takes out of a clip everything between the given source ranges. A clip on the main track is cut out
 * of the timeline, so the captions and the end of the video move with it (audit V-178); any other clip is cut in place.
 */
export function removeSourceGaps(p: Project, id: string, keep: [number, number][]): void {
  const f = findClip(p, id);
  if (!f || !isMedia(f.clip) || f.clip.curve || !keep.length) return;
  if (f.track.kind !== 'main') { keepSourceRanges(p, id, keep); return; }
  const c = f.clip;
  const at = (s: number) => c.start + (s - c.in) / c.speed;
  const gaps: [number, number][] = [];
  let cursor = c.in;
  for (const [a, b] of keep) {
    if (a > cursor) gaps.push([at(cursor), at(a)]);
    cursor = b;
  }
  const end = c.in + c.duration * c.speed;
  if (cursor < end) gaps.push([at(cursor), at(end)]);
  cutTimelineRanges(p, gaps);
}

/**
 * Keeps only the given source ranges of a media clip (e.g. speech after "Remove pauses"), laid end to end
 * from the clip's start. The first piece keeps the clip id, its incoming transition and fade-in.
 */
export function keepSourceRanges(p: Project, id: string, keep: [number, number][]): string[] {
  const f = findClip(p, id);
  if (!f || !isMedia(f.clip) || f.clip.curve || !keep.length) return [];
  const c = f.clip;
  const pieces: MediaClip[] = [];
  let cursor = c.start;
  keep.forEach(([a, b], i) => {
    const piece = clone(c);
    piece.id = i === 0 ? c.id : uid();
    piece.in = r6(a);
    piece.duration = r6((b - a) / c.speed);
    piece.start = r6(cursor);
    const offset = (a - c.in) / c.speed;
    mapClipAnims(piece, (k) => k - offset);
    if (i > 0) { piece.fadeIn = 0; if (piece.kind === 'video') delete piece.transitionIn; }
    if (i < keep.length - 1) piece.fadeOut = 0;
    cursor += piece.duration;
    pieces.push(piece);
  });
  if (f.track.kind === 'main') {
    f.track.clips.splice(f.index, 1, ...pieces);
    packMain(f.track);
  } else {
    f.track.clips.splice(f.index, 1);
    for (const piece of pieces) placeClip(p, piece, f.track.id);
  }
  return pieces.map((x) => x.id);
}

/** Trim for clips with a speed curve: edges move in source space and the curve is re-cut to the new range. */
function trimCurved(p: Project, c: MediaClip, edge: 'start' | 'end', t: number, free: boolean, track: Track, index: number): void {
  const curve = c.curve!;
  const L = sourceSpan(c), D = c.duration;
  if (edge === 'start') {
    const prevEnd = !free ? -Infinity : index > 0 ? clipEnd(track.clips[index - 1]) : 0; // a free clip never before 0
    const lo = Math.max(-c.in / (c.speed * curve[0]), prevEnd - c.start);
    const delta = clamp(t - c.start, lo, D - MIN_CLIP);
    const ds = delta >= 0 ? L * timeFractionToU(curve, delta / D) : delta * c.speed * curve[0];
    const end = c.start + D, in0 = c.in;
    c.in = r6(Math.max(0, c.in + ds));
    c.curve = subCurve(curve, ds / L, 1, RESAMPLE_POINTS);
    fitCurved(c, D - delta, L - (c.in - in0));
    const shift = end - c.duration - c.start;
    c.start = r6(end - c.duration);
    mapClipAnims(c, (k) => k - shift);
  } else {
    const nextStart = free && index < track.clips.length - 1 ? track.clips[index + 1].start : Infinity;
    const d = clamp(t - c.start, MIN_CLIP, Math.min(maxDuration(c, p.assets[c.assetId]), nextStart - c.start));
    const u1 = d <= D ? timeFractionToU(curve, d / D) : 1 + ((d - D) * c.speed * curve[curve.length - 1]) / L;
    c.curve = subCurve(curve, 0, u1, RESAMPLE_POINTS);
    fitCurved(c, d, L * u1);
  }
}

/**
 * A curved clip whose edit fixed its timeline length `d` and its source span (v1.4.8). Re-sampling a curve changes its
 * integral a little, and letting the length absorb that made pieces overlap their neighbours, play past the source or
 * fall under MIN_CLIP (timeline fuzz, docs/11 §3.5). The curve is scaled by that tiny factor instead: same shape, and
 * the speed the user set stays as it is.
 */
function fitCurved(c: MediaClip, d: number, span: number): void {
  const want = (d * c.speed) / span; // the integral that makes `span` fill `d` at this speed
  const k = curveIntegral(c.curve!) / want;
  if (Number.isFinite(k) && k > 0) c.curve = c.curve!.map((v) => clampRate(v * k));
  // Where the rate range stopped the scaling (a piece near MIN_CLIP), the speed makes up the rest.
  let got = (span * curveIntegral(c.curve!)) / c.speed;
  if (Math.abs(got - d) >= 1e-4 && span > 0) { c.speed = r6(clamp((span * curveIntegral(c.curve!)) / d, 0.1, 10)); got = (span * curveIntegral(c.curve!)) / c.speed; }
  c.duration = r6(Math.max(MIN_CLIP, Math.abs(got - d) < 1e-4 ? d : got));
}

/** Applies (or removes, with null) a speed curve; the clip keeps its source range, so its duration changes. */
export function setCurve(p: Project, id: string, points: number[] | null): void {
  const f = findClip(p, id);
  if (!f || !isMedia(f.clip)) return;
  const c = f.clip;
  const L = sourceSpan(c);
  if (points) c.curve = points.map(clampRate);
  else delete c.curve;
  const I = c.curve ? curveIntegral(c.curve) : 1;
  // Too short for this curve at this speed: it keeps MIN_CLIP and plays its source a bit slower, never past it;
  // shorter still than MIN_CLIP at 0.1×, it takes the little more it needs from the source before it.
  if ((L * I) / c.speed < MIN_CLIP) c.speed = r6(Math.max(0.1, (L * I) / MIN_CLIP));
  const need = (MIN_CLIP * c.speed) / I;
  if (need > L) c.in = r6(Math.max(0, c.in - (need - L)));
  c.duration = r6(Math.max(MIN_CLIP, (Math.max(L, need) * I) / c.speed));
  if (f.track.kind === 'main') packMain(f.track);
  else resolveOverlap(p, c.id);
}

/** Moves each main-track cut onto the beat grid (every `every`-th beat, timeline seconds). Returns cuts moved. */
export function cutMainToBeats(p: Project, beats: number[], every = 1): number {
  const grid = beats.filter((_, i) => i % every === 0);
  const main = mainTrack(p);
  let moved = 0;
  for (let i = 0; i < main.clips.length; i++) {
    const c = main.clips[i];
    const target = grid.find((b) => b > c.start + 0.3);
    if (target === undefined) break;
    trimClip(p, c.id, 'end', target);
    moved++;
  }
  return moved;
}

const CUT_MIN = 0.01;

/**
 * Removes timeline range [a, b) from one clip: split at both edges and delete the middle. Never removes more
 * than the range — if an edge can't be split, nothing is cut.
 */
function cutClipRange(p: Project, id: string, a: number, b: number): void {
  const f = findClip(p, id);
  if (!f || b - a < CUT_MIN) return;
  const start = f.clip.start, end = clipEnd(f.clip);
  if (b < end - CUT_MIN && !splitClip(p, id, b, CUT_MIN)) return;
  let target = id;
  if (a > start + CUT_MIN) {
    const mid = splitClip(p, id, a, CUT_MIN);
    if (!mid) return;
    target = mid;
  }
  deleteClip(p, target);
}

/**
 * Ripple-cuts timeline ranges out of the main track ("edit by text"). Captions follow: words inside a
 * range are removed and later words move left. Other overlays keep their times. Returns seconds removed.
 */
export function cutTimelineRanges(p: Project, ranges: [number, number][]): number {
  const merged = [...ranges].filter(([a, b]) => b - a > 0.01).sort((x, y) => x[0] - y[0])
    .reduce<[number, number][]>((out, r) => {
      const last = out[out.length - 1];
      if (last && r[0] <= last[1] + 0.02) last[1] = Math.max(last[1], r[1]);
      else out.push([...r]);
      return out;
    }, []);
  const before = projectDuration(p);
  for (const [a, b] of merged.reverse()) { // from the end, so earlier positions stay valid
    const main = mainTrack(p);
    const hits = main.clips.filter((c) => c.start < b && clipEnd(c) > a).reverse();
    if (!hits.length) continue;
    for (const c of hits) cutClipRange(p, c.id, Math.max(a, c.start), Math.min(b, clipEnd(c)));
    const len = b - a;
    for (const t of p.tracks) {
      for (const c of t.clips) {
        if (c.kind !== 'caption') continue;
        if (c.start >= b) { c.start = r6(c.start - len); continue; }
        if (clipEnd(c) <= a) continue;
        const ra = a - c.start, rb = b - c.start;
        // A word goes only when most of it is inside the cut. Whisper often stretches the last word before a pause
        // into the silence: that word stays, its edge clamped to the cut.
        const at = (x: number) => (x <= ra ? x : x >= rb ? x - len : ra);
        c.words = c.words.flatMap((w) => {
          const t0 = at(w.t0), t1 = at(w.t1);
          return t1 - t0 >= (w.t1 - w.t0) / 2 && t1 - t0 > 0.02 ? [t0 === w.t0 && t1 === w.t1 ? w : { ...w, t0, t1 }] : [];
        });
        c.duration = r6(Math.max(MIN_CLIP, c.duration - Math.max(0, Math.min(clipEnd(c), b) - Math.max(c.start, a))));
      }
    }
  }
  return r6(before - projectDuration(p));
}

/** The beats of a music clip's file that fall inside the clip, in timeline seconds. */
export function clipBeatTimes(p: Project, clip: AudioClip): number[] {
  const beats = p.assets[clip.assetId]?.beats;
  if (!beats) return [];
  const end = clip.in + sourceSpan(clip);
  return beats.times.filter((s) => s >= clip.in && s <= end).map((s) => timelineTimeOf(clip, s)).filter((t) => t <= clipEnd(clip));
}
