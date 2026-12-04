// User-level editing actions shared by the toolbar, sheets and keyboard shortcuts.
import { produce } from 'immer';
import { clipWordsOnTimeline, mergeCaptionWords, parseSubtitles, setCaptionLayout, setClipWords, toSrt, type CaptionLayout } from '../core/captions';
import { anim, createAudioClip, createCaptionClip, createImageClip, createTextClip, createVideoClip, uid } from '../core/defaults';
import { MAX_CUBE_BYTES, parseCube, toBase64 } from '../core/lut';
import { endWithVideo, fitTrack, type LibraryTrack, type MusicManifest } from '../core/music';
import { CAPTION_ACCENT, CAPTION_PRESETS } from '../core/presets';
import {
  clipEnd, deleteClip, deleteClips, endWithContent, detachAudio, duplicateClip, duplicateClips, moveClipsBy, expectedAudioKey, findClip, insertFreezeFrame, forwardIn, insertMain, isSound, mainTrack, mirrorPrivacyKeys, placeClip, projectDuration,
  needsSoundJob, reversedSpan, sourceTime, splitClip, setCurve,
} from '../core/timeline';
import type { Asset, CaptionClip, CaptionWord, Clip, ImageClip, Project, SoundClip, VideoClip } from '../core/types';
import { deleteBlob, getBlob } from '../storage/db';
import { coverScale, reframeKeys } from '../core/reframe';
import { offerFile } from '../engine/save';
import { MediaError, captureFrame, inspectSourceAudioClock } from '../engine/media';
import { importFile, importFiles, importStored, pickFiles } from '../engine/importer';
import { putBlob } from '../storage/db';
import { player } from '../engine/player';
import { IOS } from '../lib/device';
import { readBody, within } from '../lib/limits';
import { errorMessage, track, trackAttempt } from '../lib/telemetry';
import { editor, useEditor } from '../state/store';
import { mark } from '../lib/perf';
import { importNoteText, t, useLocale } from '../lib/i18n';
import type { Got } from '../engine/watchedFetch';

export type AddTarget = 'main' | 'overlay' | 'audio';

/** `afterCard`: the person has just read the format card and tapped its button. */
export async function addMedia(target: AddTarget, afterCard = false): Promise<void> {
  if (IOS && target !== 'audio' && !afterCard && !seen(IOS_CARD_KEY)) {
    cardTarget = target;
    editor().openSheet('iosFormat');
    return;
  }
  const opened = performance.now();
  const files = await pickFiles(target === 'audio' ? 'audio/*,video/*' : 'video/*,image/*');
  const waited = performance.now() - opened;
  await addFiles(files, target, {}, waited);
}

/** Imports files and places them at the playhead (also used for drag and drop). */
/** `meta.script`: the teleprompter text the files were recorded with (kept on their assets for captions). */
/** Adds the files to the project; how many went in. */
/** `pickMs`: how long the system picker was open, when the files came from it. */
export async function addFiles(files: File[], target: AddTarget, meta: { script?: string } = {}, pickMs = 0): Promise<number> {
  if (!files.length) return 0;
  const s = editor();
  const owner = s.project?.id;
  const busy = (i: number) => useEditor.setState({ busy: { label: t('Adding {i} of {n}…', { i: i + 1, n: files.length }), progress: i / files.length } });
  busy(0);
  mark('import:start');
  const finishAttempt = trackAttempt('import', 'media_import_started', { files: files.length });
  let assets: Asset[] = [];
  let failed = 0;
  let succeeded = false;
  try {
    try {
      assets = await importFiles(files, (name, e) => {
        const error = errorMessage(e);
        failed++;
        track('media_import_failed', { error });
        s.toast(t('Could not add {name}: {error}', { name, error }), 'error');
      }, busy, (name, note) => s.toast(importNoteText(name, note), 'info', 10_000));
    } finally {
      useEditor.setState({ busy: null });
      track('media_import_ended', { added: assets.length, failed });
    }
    const placed = await placeAssets(assets, target, owner, meta, pickMs);
    succeeded = placed > 0 && failed === 0;
    return placed;
  } finally {
    finishAttempt(succeeded ? 'succeeded' : 'failed');
  }
}

/**
 * A camera take already saved as the stored file `assetId` (docs/19 ADR-М5) goes into the project as an imported file
 * does. A take that does not read is said so, and its stored copy goes; the take's pieces stay with the caller.
 */
export async function addStored(assetId: string, name: string, target: AddTarget, meta: { script?: string } = {}): Promise<number> {
  const s = editor();
  const owner = s.project?.id;
  let asset: Asset;
  try {
    asset = await importStored(assetId, name, (note) => s.toast(importNoteText(name, note), 'info', 10_000));
  } catch (e) {
    await deleteBlob(assetId);
    s.toast(t('Could not add {name}: {error}', { name, error: errorMessage(e) }), 'error');
    return 0;
  }
  return placeAssets([asset], target, owner, meta);
}

/** A voice-over into the project at `at` s, on a sound track, selected: from the Record sheet, or back after a crash. */
export function placeVoice(asset: Asset, at: number): void {
  let id = '';
  editor().commit((d) => {
    d.assets[asset.id] = asset;
    const c = createAudioClip(asset, at);
    placeClip(d, c);
    id = c.id;
  });
  editor().select(id);
}

/** Puts stored assets into the project `owner`, as `addFiles` does after the import. */
export async function placeAssets(assets: Asset[], target: AddTarget, owner: string | undefined, meta: { script?: string } = {}, pickMs = 0): Promise<number> {
  if (!assets.length) return 0;
  if (editor().project?.id !== owner) { // the person left for another project: this one must not receive them
    await Promise.all(assets.map((a) => deleteBlob(a.id)));
    return 0;
  }
  if (meta.script) for (const a of assets) a.script = meta.script;
  let first: string | null = null;
  const now = player.time;
  const fitted: { name: string; kept: number; total: number }[] = [];
  editor().commit((d) => {
    let at = now;
    for (const a of assets) {
      d.assets[a.id] = a;
      const clip = clipFor(a, target);
      if (!clip) continue;
      if (clip.kind === 'audio' || target !== 'main') {
        clip.start = at;
        if (clip.kind !== 'audio') clip.transform.scale = anim(0.6);
        // A sound ends with the video, as a library track does: no black after the video in the file (S-1-4).
        if (clip.kind === 'audio' && endWithVideo(d, clip) > 0) fitted.push({ name: a.name, kept: clip.duration, total: a.duration });
        placeClip(d, clip);
      } else {
        insertMain(d, clip, at);
      }
      at = clipEnd(clip);
      first ??= clip.id;
    }
  });
  if (first) editor().select(first);
  for (const f of fitted) editor().toast(t('“{name}” ends with the video: {kept} s of {total} s. Drag the end of the clip to make it longer.', { name: f.name, kept: f.kept.toFixed(1), total: f.total.toFixed(1) }), 'info', 8000);
  track('media_imported', { count: assets.length, target });
  slowPickTip(assets, pickMs);
  return assets.length;
}

export { IOS };
const IOS_CARD_KEY = 'kadr.iosFormatCard.v1';
const SLOW_PICK_KEY = 'kadr.iosSlowPick';
/** The picker open this long with an H.264 video coming out of it: the iPhone was re-encoding, not the person browsing. */
const SLOW_PICK_MS = 15_000;
const SLOW_PICK_TIMES = 3;
let cardTarget: AddTarget = 'main';

function seen(key: string): boolean {
  try { return !!localStorage.getItem(key); } catch { return true; } // no storage: no card either, it would come every time
}

/** The button of the format card: the picker opens inside this tap. */
export function pickAfterFormatCard(): Promise<void> {
  try { localStorage.setItem(IOS_CARD_KEY, '1'); } catch { /* shown again next time */ }
  editor().openSheet(null);
  return addMedia(cardTarget, true);
}

/**
 * An iPhone records HEVC unless told otherwise, so an H.264 video after a long wait in the picker is almost certainly
 * the picker's re-encoded copy. Said with the seconds it took, a few times at most; an HEVC original never triggers it.
 */
function slowPickTip(assets: Asset[], pickMs: number): void {
  if (!IOS || pickMs < SLOW_PICK_MS || !assets.some((a) => a.kind === 'video' && a.codec === 'avc')) return;
  try {
    const shown = Number(localStorage.getItem(SLOW_PICK_KEY) ?? 0);
    if (shown >= SLOW_PICK_TIMES) return;
    localStorage.setItem(SLOW_PICK_KEY, String(shown + 1));
  } catch { return; }
  editor().toast(t('The Photos window was open for {n} s and the video arrived as H.264: the iPhone has probably re-encoded it. For videos in seconds and at full quality, tap ⋯ → Options → Format: Current in that window.', { n: Math.round(pickMs / 1000) }), 'info', 20_000);
}

function clipFor(a: Asset, target: AddTarget): Clip | null {
  if (target === 'audio' || a.kind === 'audio') return a.hasAudio ? createAudioClip(a) : null;
  return a.kind === 'image' ? createImageClip(a) : createVideoClip(a);
}

const showFrom = (t: number) => { player.pause(); player.seek(t); useEditor.setState({ time: player.time }); };

export function addText(): void {
  let id = '';
  editor().commit((d) => {
    const c = createTextClip(player.time, t('Your text')); // in the person's language, not English in a Russian app (UI-6)
    c.textIsSuggested = true;
    endWithVideo(d, c); // ends with the video, not 3 s past it in black (S-1-4)
    placeClip(d, c);
    id = c.id;
  });
  editor().select(id);
  showFrom(player.time); // the new text has no fade-in, so it is visible right where it starts
  editor().openSheet('text');
  moveHintOnce();
}

/** First time a text or sticker appears: how to move it (it follows the finger from anywhere in the frame). */
function moveHintOnce(): void {
  try {
    if (localStorage.getItem('kadr.hint.move')) return;
    localStorage.setItem('kadr.hint.move', '1');
  } catch { return; }
  editor().toast(t('Drag anywhere in the frame to move it. Tap an empty spot when you are done.'));
}

/** Splits the selected clip, or the main-track clip under the playhead. */
export function splitAtPlayhead(): void {
  const s = editor();
  const p = s.project;
  if (!p) return;
  const now = player.time;
  const covers = (c: Clip) => now > c.start && now < clipEnd(c);
  let id = s.selection;
  const sel = id ? findClip(p, id)?.clip : undefined;
  if (!sel || !covers(sel)) id = mainTrack(p).clips.find(covers)?.id ?? null;
  if (!id) { s.toast(t('Move the playhead over a clip to split it')); return; }
  let right: string | null = null;
  s.commit((d) => { right = splitClip(d, id, now); });
  if (!right) s.toast(t('Too close to the edge of the clip'));
  else track('clip_split');
}

export function deleteSelected(): void {
  const { selection, commit, select, project, time } = editor();
  if (!selection) return;
  const f = project ? findClip(project, selection) : null;
  commit((d) => deleteClip(d, selection));
  select(null);
  // The main track closes the gap: a playhead on the removed piece goes to the join, one after it keeps its picture
  // (v1.6, the owner: it used to stay put, so it ended up as far into the next clip as the piece was long).
  if (f?.track.kind === 'main') {
    const end = clipEnd(f.clip);
    const at = time > end + 1e-6 ? time - f.clip.duration : time >= f.clip.start - 1e-6 ? f.clip.start : time;
    if (at !== time) showFrom(Math.max(0, Math.min(at, projectDuration(editor().project!))));
  }
}

/** Multi-select: ids that still exist (undo may have removed some). */
function picked(): string[] {
  const { multi, project } = editor();
  return project && multi ? multi.filter((id) => findClip(project, id)) : [];
}

export function deleteMulti(): void {
  const ids = picked();
  if (!ids.length) return;
  editor().commit((d) => deleteClips(d, ids));
  editor().setMulti([]);
  track('multi_delete', { n: ids.length });
}

export function duplicateMulti(): void {
  const ids = picked();
  if (!ids.length) return;
  let copies: string[] = [];
  editor().commit((d) => { copies = duplicateClips(d, ids); });
  editor().setMulti(copies);
  track('multi_duplicate', { n: ids.length });
}

/** Moves the picked free clips so the earliest one starts at the playhead. */
export function multiToPlayhead(): void {
  const ids = picked();
  const p = editor().project;
  const free = p ? ids.map((id) => findClip(p, id)).filter((f) => f && f.track.kind !== 'main') : [];
  if (!free.length) { editor().toast(t('Main-track clips keep their order; pick clips on other tracks to move them')); return; }
  const delta = player.time - Math.min(...free.map((f) => f!.clip.start));
  editor().commit((d) => moveClipsBy(d, ids, delta));
}

export function duplicateSelected(): void {
  const { selection, commit, select } = editor();
  if (!selection) return;
  let id: string | null = null;
  commit((d) => { id = duplicateClip(d, selection); });
  if (id) select(id);
}

export function detachSelectedAudio(): void {
  const { selection, commit, toast, project } = editor();
  if (!selection) return;
  const clip = project ? findClip(project, selection)?.clip : undefined;
  let id: string | null = null;
  commit((d) => { id = detachAudio(d, selection); });
  // A muted clip has nothing to give (SW-C-1): its sound is on a track already, or the person turned it off.
  toast(id ? t('Audio extracted to its own track') : clip?.kind === 'video' && clip.muted ? t('The sound of this clip is off or already on its own track') : t('This clip has no audio'));
}

/** Edits one clip by id inside an undoable commit. */
export function editClip(id: string, fn: (c: Clip) => void, key?: string): void {
  editor().commit((d) => {
    const f = findClip(d, id);
    if (f) fn(f.clip);
  }, key);
}


/** Clip under the playhead: the selected one if it covers the playhead, else the main-track clip. */
function clipAtPlayhead(kinds: Clip['kind'][]): Clip | null {
  const s = editor();
  if (!s.project) return null;
  const now = player.time;
  const covers = (c: Clip) => now >= c.start && now < clipEnd(c) && kinds.includes(c.kind);
  const sel = s.selection ? findClip(s.project, s.selection)?.clip : undefined;
  return sel && covers(sel) ? sel : mainTrack(s.project).clips.find(covers) ?? null;
}

/**
 * Long jobs (reverse, reframe, freeze) apply their result only if their clip is untouched in the meantime:
 * immer keeps unchanged clips as the same object, so any edit or undo that affected the clip changes its identity.
 */
function unchanged(clip: Clip): boolean {
  const p = editor().project;
  const same = !!p && findClip(p, clip.id)?.clip === clip;
  if (!same && p) editor().toast(t('The clip changed while this was running. Try again.'));
  return same;
}

export async function freezeFrame(): Promise<void> {
  const c = clipAtPlayhead(['video']);
  if (!c || c.kind !== 'video') { editor().toast(t('Put the playhead over a video clip')); return; }
  player.pause();
  const now = player.time;
  try {
    const blob = await captureFrame(c.assetId, sourceTime(c, now));
    const still = await importFile(blob, 'Freeze frame.jpg');
    if (!unchanged(c)) return;
    let id: string | null = null;
    editor().commit((d) => { id = insertFreezeFrame(d, c.id, now, still); });
    if (id) editor().select(id);
    track('freeze_frame');
  } catch (e) {
    editor().toast(errorMessage(e), 'error');
  }
}

export function addSticker(emoji: string): void {
  let id = '';
  editor().commit((d) => {
    const c = createTextClip(player.time, emoji);
    c.style = { ...c.style, size: 0.14, shadow: false };
    c.animIn = { type: 'pop', duration: 0.35 };
    c.animOut = { type: 'fade', duration: 0.2 };
    placeClip(d, c);
    id = c.id;
  });
  editor().select(id);
  showFrom(player.time + 0.36);
  moveHintOnce();
  editor().openSheet(null);
  track('sticker_added');
}

/** Adds a caption clip from words in timeline time. */
/**
 * The Captions tool (v1.3, owner's feedback "captions in one tap on every video"): one tap captions the whole
 * timeline with the defaults; when the project already has captions, they open for editing instead of doubling.
 */
export function startCaptions(): void {
  const s = editor();
  const existing = s.project?.tracks.flatMap((tr) => tr.clips).find((c) => c.kind === 'caption');
  if (existing) { s.select(existing.id); s.openSheet('captionEdit'); return; }
  useEditor.setState({ startAuto: true });
  s.openSheet('captions');
}

/** Adds captions as one clip; they replace earlier captions in the same undo step (one set of captions per project). */
/** `lowerStart` (v1.6): lines start with a small letter; off for imported subtitles, which keep their own text. */
/**
 * `ranges` (docs/20 ADR-С6): the captions were made for these parts of the video only. Captions the project has
 * outside them stay — their words, corrections and look — and the new words take the parts; still one clip.
 */
export function addCaptions(words: CaptionWord[], presetId = 'pop', layout?: CaptionLayout | { wordsPerPage: number }, lowerStart = true, ranges?: [number, number][] | null): void {
  const had = (editor().project?.tracks ?? []).flatMap((tr) => tr.clips.filter((c): c is CaptionClip => c.kind === 'caption'));
  const kept = ranges && had.length ? had.flatMap(clipWordsOnTimeline) : null;
  if (!words.length) {
    editor().toast(t(ranges ? 'No speech was found in this part of the video' : 'No speech was found in this video'));
    if (!kept) return;
  }
  const all = kept && ranges ? mergeCaptionWords(kept, words, ranges) : words;
  if (!all.length) { editor().commit((d) => { deleteClips(d, d.tracks.flatMap((tr) => tr.clips.filter((c) => c.kind === 'caption').map((c) => c.id))); }); return; }
  const preset = CAPTION_PRESETS.find((x) => x.id === presetId) ?? CAPTION_PRESETS[0];
  let id = '';
  editor().commit((d) => {
    deleteClips(d, d.tracks.flatMap((tr) => tr.clips.filter((c) => c.kind === 'caption').map((c) => c.id)));
    let c: CaptionClip;
    if (kept) {
      // The look the captions already have, not the sheet's: a part made again reads as one with the rest.
      c = structuredClone(had[0]);
      c.id = uid();
      setClipWords(c, all);
    } else {
      c = createCaptionClip(all, typeof layout === 'object' ? { ...preset, ...layout } : preset);
      // The template brings its layout (v1.5); another one chosen in the sheet wins.
      if (typeof layout === 'string' && layout !== preset.layout) setCaptionLayout(c, layout, preset.highlight ?? CAPTION_ACCENT);
      if (lowerStart) c.lowerStart = true;
    }
    endWithContent(d, c);
    placeClip(d, c);
    id = c.id;
  });
  editor().select(id);
  editor().openSheet('captionEdit');
}

export async function importSubtitles(): Promise<void> {
  const [file] = await pickFiles('.srt,.vtt,text/vtt,application/x-subrip', false);
  if (!file) return;
  const words = parseSubtitles(await file.text());
  if (!words.length) { editor().toast(t('No subtitles found in this file'), 'error'); return; }
  addCaptions(words, 'clean', { wordsPerPage: 16 }, false); // imported cues keep their own lines and letters
  track('subtitles_imported', { words: words.length });
}

export async function exportSubtitles(): Promise<void> {
  const p = editor().project;
  if (!p) return;
  const clips = p.tracks.flatMap((t) => t.clips.filter((c): c is CaptionClip => c.kind === 'caption'));
  if (!clips.length) { editor().toast(t('There are no captions yet')); return; }
  const offered = await offerFile(new Blob([toSrt(clips)], { type: 'application/x-subrip' }), `${p.name || 'captions'}.srt`);
  if (offered === 'refused') editor().toast(t('The menu did not open: tap the button again.'));
}

/**
 * Changes a clip's sound settings (noise reduction, keep pitch) and builds the processed sound on device if
 * needed. Until processing finishes the clip plays its source sound.
 */
export function updateClipSound(clipId: string, change: (c: SoundClip) => void, onProgress: (f: number) => void, signal: AbortSignal): Promise<void> {
  return updateSoundEdit(clipId, (p) => {
    const clip = findClip(p, clipId)?.clip;
    if (clip && isSound(clip)) change(clip);
  }, onProgress, signal);
}

/** Changing speed mode also changes which processed stages the clip plays. */
export function updateClipCurve(clipId: string, points: number[] | null, onProgress: (f: number) => void, signal: AbortSignal): Promise<void> {
  return updateSoundEdit(clipId, (p) => setCurve(p, clipId, points), onProgress, signal);
}

async function updateSoundEdit(
  clipId: string, edit: (p: Project) => void, onProgress: (f: number) => void, signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const { project: p, session } = editor();
  const original = p && findClip(p, clipId)?.clip;
  if (!p || !original || !isSound(original)) return;
  // Prepare the target sound before applying the edit, so Cancel leaves both the clip and its sound in place.
  const next = produce(p, edit);
  const clip = findClip(next, clipId)?.clip;
  if (!clip || !isSound(clip)) return;
  const source = p.assets[clip.assetId];
  const audioClock = source && needsSoundJob(p, clip) ? source.audioClock ?? await inspectSourceAudioClock(source, signal) : undefined;
  const versionedSource = source && audioClock && source.audioClock !== audioClock ? { ...source, audioClock } : undefined;
  const input = versionedSource ? { ...p, assets: { ...p.assets, [versionedSource.id]: versionedSource } } : p;
  const key = expectedAudioKey(clip, input.assets[clip.assetId]);
  const ready = !!key && clip.audioKey === key && !!clip.audioAssetId && !!p.assets[clip.audioAssetId];
  const r = !ready && needsSoundJob(input, clip) ? await (await import('../engine/audiofx')).prepareClipSound(input, clip, onProgress, signal) : null;
  const current = editor();
  if (signal.aborted || current.session !== session || !current.project
    || findClip(current.project, clipId)?.clip !== original || current.project.assets[clip.assetId] !== p.assets[clip.assetId]) {
    if (r) await Promise.allSettled(r.created.map((a) => deleteBlob(a.id)));
    signal.throwIfAborted();
    return;
  }
  const apply = (d: Project) => {
    if (next !== p) edit(d);
    if (r) {
      for (const a of r.created) d.assets[a.id] = a;
      const src = d.assets[clip.assetId];
      if (src) {
        src.derived = r.derived;
        if (versionedSource) src.audioClock = versionedSource.audioClock;
      }
    }
    const g = findClip(d, clipId);
    if (!g || !isSound(g.clip) || ready) return;
    if (r?.assetId) { g.clip.audioAssetId = r.assetId; g.clip.audioKey = key; }
    else { delete g.clip.audioAssetId; delete g.clip.audioKey; }
  };
  // One history step applies the edit and its sound. Preparing already-set options stays outside history.
  if (next !== p) current.commit(apply);
  else current.amend(apply);
}

/** Clips whose processed sound (natural pitch, noise reduction, voice enhance) is missing or out of date. */
export const staleSoundClips = (p: Project): SoundClip[] =>
  p.tracks.flatMap((tr) => tr.clips.filter(isSound)).filter((c) => {
    const key = expectedAudioKey(c, p.assets[c.assetId]);
    return needsSoundJob(p, c) && !(c.audioKey === key && c.audioAssetId && p.assets[c.audioAssetId]);
  });

/** Attachments from an older output version are repaired once when the project opens. */
export const outdatedSoundClips = (p: Project): SoundClip[] =>
  staleSoundClips(p).filter((c) => {
    if (!c.audioAssetId || !c.audioKey) return false;
    const version = (key: string) => /~(\d+)$/.exec(key)?.[1];
    return version(c.audioKey) !== version(expectedAudioKey(c, p.assets[c.assetId]));
  });

/** Prepares every stale sound (e.g. natural pitch after a speed change), so the export sounds like the settings say. */
export async function prepareStaleSounds(onProgress: (f: number) => void, signal: AbortSignal): Promise<Project | null> {
  const stale = staleSoundClips(editor().project!);
  for (const [i, c] of stale.entries()) {
    await updateClipSound(c.id, () => undefined, (f) => onProgress((i + f) / stale.length), signal);
  }
  return editor().project;
}

/**
 * Runs a long on-device job with the shared progress overlay; returns null if cancelled. `progress` may say, for a
 * while, other words than `label` (a model downloading first); without them the overlay says `label` again.
 */
export async function withBusy<T>(label: string, job: (progress: (f: number | null, saying?: string) => void, signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const ac = new AbortController();
  const set = (progress: number | null, saying = label) => useEditorSet({ busy: { label: saying, progress, cancel: () => ac.abort() } });
  set(null);
  try {
    return await job((f, saying) => set(f, saying), ac.signal);
  } catch (e) {
    if ((e as Error).name !== 'AbortError') editor().toast(errorMessage(e), 'error');
    return null;
  } finally {
    useEditorSet({ busy: null });
  }
}
const useEditorSet = (patch: Partial<ReturnType<typeof editor>>) => useEditor.setState(patch);

/** The vision runtime starts downloading on the person's intent (engine/vision.ts `preloadVision`, SW-L-3). */
export const preloadVision = () => { import('../engine/vision').then((v) => v.preloadVision(), () => undefined); };

/** «3.5» or «3,5»: megabytes as a person of the interface's language writes them. */
const mb1 = (v: number) => new Intl.NumberFormat(useLocale.getState().locale === 'ru' ? 'ru-RU' : 'en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v);

/**
 * The overlay while an on-device model downloads first (SW-L-3): how far it is, in megabytes when the server says, so
 * a slow network looks slow, not dead. Once it is in, the job's own words come back.
 */
const downloading = (progress: (f: number | null, saying?: string) => void) => (g: Got) => {
  if (g.share >= 1) progress(null);
  else progress(g.share, g.mb ? t('Downloading the on-device model, once: {done} of {total} MB', { done: mb1(g.mb.done), total: mb1(g.mb.total) }) : t('Downloading the on-device model, once…'));
};

/**
 * The job, or an AbortError as soon as the overlay's Cancel is pressed. A model download goes on behind it, for the
 * next try: Cancel did nothing until it came (SW-L-3).
 */
function orCancel<T>(job: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new DOMException('Cancelled', 'AbortError'));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export async function reverseSelected(): Promise<void> {
  const s = editor();
  const f = s.project && s.selection ? findClip(s.project, s.selection) : null;
  if (!f || f.clip.kind !== 'video') return;
  const clip = f.clip;
  // Back to the forward video only if it is still here; otherwise the reversed clip is reversed again (audit V-242).
  const forward = forwardIn(s.project!, clip);
  if (clip.reversedFrom && forward !== null) {
    const back = { assetId: clip.reversedFrom.assetId, in: forward };
    s.commit((d) => { const g = findClip(d, clip.id); if (g && g.clip.kind === 'video') { g.clip.assetId = back.assetId; g.clip.in = back.in; delete g.clip.reversedFrom; delete g.clip.audioAssetId; delete g.clip.audioKey; mirrorPrivacyKeys(g.clip); g.clip.curve?.reverse(); } });
    s.toast(t('Playing forward again'));
    return;
  }
  player.pause();
  // The overlay goes up in the same tap (before the module loads), so nothing can be edited while this runs.
  const project = s.project!;
  const rev = await withBusy(t('Reversing the clip on this device…'), async (progress, signal) =>
    (await import('../engine/reverse')).reverseClipSource(project, clip, progress, signal));
  if (!rev || !unchanged(clip)) return;
  editor().commit((d) => {
    d.assets[rev.id] = rev;
    const g = findClip(d, clip.id);
    if (!g || g.clip.kind !== 'video') return;
    g.clip.reversedFrom = { assetId: g.clip.assetId, in: g.clip.in, span: reversedSpan(d, g.clip) };
    g.clip.assetId = rev.id;
    g.clip.in = 0;
    delete g.clip.audioAssetId;
    delete g.clip.audioKey;
    mirrorPrivacyKeys(g.clip);
    g.clip.curve?.reverse(); // the fast part stays with the same moments of the picture
  });
  track('clip_reversed', { seconds: Math.round(rev.duration) });
}

/** Turns automatic face hiding on (loading the on-device detector first) or off. */
export async function setHideFaces(clipId: string, on: boolean): Promise<void> {
  if (on) {
    const ok = await withBusy(t('Preparing face detection…'), async (progress, signal) => {
      const { warmFaces } = await import('../engine/faces');
      await orCancel(warmFaces(downloading(progress)), signal);
      return true;
    });
    if (!ok) return;
  }
  editClip(clipId, (c) => {
    if (c.kind !== 'video' && c.kind !== 'image') return;
    c.privacy ??= { faces: false, areas: [], style: 'blur' };
    c.privacy.faces = on;
  });
  track('hide_faces', { on });
}

/** Imports a .cube LUT into the project and applies it to the clip. */
export async function importLut(clipId: string): Promise<void> {
  // No accept filter: iOS greys out files whose extension it does not know, and .cube is one of them.
  const [file] = await pickFiles('', false);
  if (!file) return;
  try {
    if (file.size > MAX_CUBE_BYTES) throw new MediaError('This LUT file is too large (over 10 MB)');
    const lut = parseCube(await file.text());
    const id = uid();
    editor().commit((d) => {
      d.luts = { ...d.luts, [id]: { name: (lut.title || file.name.replace(/\.cube$/i, '')).slice(0, 40), size: lut.size, data: toBase64(lut.data) } };
      const f = findClip(d, clipId);
      if (f && (f.clip.kind === 'video' || f.clip.kind === 'image')) f.clip.lut = { id, intensity: 1 };
    });
    track('lut_imported', { size: lut.size });
  } catch (e) {
    editor().toast(t('Could not import the LUT: {error}', { error: errorMessage(e) }), 'error');
  }
}

/** Adds a font file (TTF/OTF/WOFF/WOFF2) to the project and applies it to the text clip. */
export async function addCustomFont(clipId: string): Promise<void> {
  // No accept filter: iOS greys out font files it does not know.
  const [file] = await pickFiles('', false);
  if (!file) return;
  try {
    const { validateFont, registerFont } = await import('../engine/customFonts');
    await validateFont(file);
    const id = uid();
    await putBlob(id, file);
    await registerFont(id, id);
    const name = file.name.replace(/\.(ttf|otf|woff2?)$/i, '').slice(0, 32) || 'Font';
    editor().commit((d) => {
      d.fonts = { ...d.fonts, [id]: { name, blobId: id } };
      const f = findClip(d, clipId);
      if (f && (f.clip.kind === 'text' || f.clip.kind === 'caption')) f.clip.style.font = `custom:${id}`;
    });
    editor().toast(t('Font added: {name}. Check that it has the letters you need.', { name }));
    track('font_added');
  } catch (e) {
    editor().toast(t('Could not add the font: {error}', { error: errorMessage(e) }), 'error');
  }
}

/** A music request that sends nothing for this long has hung. */
const MUSIC_STALL_MS = 20_000;

export const musicUrl = (path: string): string => new URL(`${import.meta.env.BASE_URL}music/${path}`, location.origin).href;

/** Downloads a library track (with progress), imports it with its beat grid and puts it under the video. */
let manifest: Promise<MusicManifest> | null = null;
export function loadManifest(): Promise<MusicManifest> {
  const unavailable = () => new MediaError('The music library is not available right now');
  manifest ??= within(fetch(musicUrl('music.json')).then((r) => {
    // The service worker's own answer when it has neither the network nor a kept list (vite.config.ts, SW-D-7): what
    // happened is that the server did not answer, and the person is told that, as for a refused request (S-1-6).
    if (r.headers.get('x-kadr-no-network')) throw new MediaError(navigator.onLine ? 'The server did not answer. Try again in a minute, or on another network.' : 'No internet connection.');
    if (!r.ok) throw unavailable();
    return r.json() as Promise<MusicManifest>;
  }), MUSIC_STALL_MS, () => { throw unavailable(); });
  manifest.catch(() => { manifest = null; });
  return manifest;
}

/** Downloads a library track (cached by the service worker afterwards) and stores it as a project asset. */
export async function downloadLibraryTrack(tr: LibraryTrack, progress: (f: number) => void, signal: AbortSignal): Promise<Asset> {
  // A connection that hangs fails after MUSIC_STALL_MS of silence instead of holding the reel forever (docs/12 G2).
  const failed = () => new MediaError(navigator.onLine ? 'Could not download the track: the server did not answer. Try again in a minute, or on another network.' : 'No internet. A track downloads once; after that it works offline.');
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  signal.addEventListener('abort', cancel);
  try {
    const res = await within(fetch(musicUrl(tr.file), { signal: ctrl.signal }), MUSIC_STALL_MS, () => { ctrl.abort(); throw failed(); });
    if (!res.ok) throw failed();
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let got = 0;
    await readBody(res, (value) => {
      parts.push(value);
      got += value.length;
      progress(Math.min(0.95, got / tr.bytes));
    }, MUSIC_STALL_MS, failed, signal);
    return await libraryAsset(tr, parts);
  } catch (e) {
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    // Aborted, but not by the person: the stall guard let the request go. In Chromium abort() rejects the fetch at
    // once, ahead of the guard's own error, and an AbortError would read as Cancel — the reel was undone in silence.
    if ((e as Error).name === 'AbortError') throw failed();
    throw e;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function libraryAsset(tr: LibraryTrack, parts: Uint8Array<ArrayBuffer>[]): Promise<Asset> {
  const a = await importFile(new File(parts, `${tr.title}.m4a`, { type: 'audio/mp4' }), `${tr.title} — ${tr.artist}`);
  return {
    ...a,
    beats: tr.bpm && tr.beats ? { bpm: tr.bpm, times: tr.beats } : undefined,
    library: { id: tr.id, title: tr.title, artist: tr.artist, license: tr.license, licenseUrl: tr.licenseUrl, source: tr.source },
  } satisfies Asset;
}

export async function addLibraryTrack(tr: LibraryTrack): Promise<void> {
  const asset = await withBusy(t('Adding “{title}”…', { title: tr.title }), (progress, signal) => downloadLibraryTrack(tr, progress, signal));
  if (!asset) return;
  const s = editor();
  const p = s.project;
  if (!p) return;
  const videoS = mainTrack(p).clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  const fit = fitTrack(asset.duration, videoS);
  let id = '';
  s.commit((d) => {
    d.assets[asset.id] = asset;
    const c = createAudioClip(asset, 0);
    c.duration = fit.duration;
    c.fadeOut = fit.fadeOut;
    placeClip(d, c);
    id = c.id;
  });
  s.select(id);
  s.openSheet(null);
  s.toast(t('Added “{title}”. Free to use anywhere, no credit needed.', { title: tr.title }));
  track('music_added', { mood: tr.mood, bpm: Math.round(tr.bpm ?? 0) });
}

/** Mirrors the selected video or photo (v1.2): one tap, like CapCut's "Mirror"; `y` turns it upside down. */
export function toggleFlip(axis: 'x' | 'y'): void {
  const s = editor();
  const f = s.project && s.selection ? findClip(s.project, s.selection) : null;
  if (!f || (f.clip.kind !== 'video' && f.clip.kind !== 'image')) return;
  const key = axis === 'x' ? 'flipX' : 'flipY';
  editClip(f.clip.id, (c) => { if (c.kind === 'video' || c.kind === 'image') { if (c[key]) delete c[key]; else c[key] = true; } });
  track('flip', { axis });
}

/** Is there a person at the start, the middle or the end of the clip (a video may be empty at any one of them)? */
async function clipHasPerson(c: VideoClip | ImageClip, download: (g: Got) => void, signal: AbortSignal): Promise<boolean> {
  const { withPersonDetector, warmSegmenter } = await import('../engine/segment');
  signal.throwIfAborted();
  const found = await withPersonDetector((g) => { if (!signal.aborted) download(g); }, async (ready) => {
    const hasPerson = await orCancel(ready, signal);
    const frameHasPerson = async (blob: Blob): Promise<boolean> => {
      signal.throwIfAborted();
      const bmp = await createImageBitmap(blob);
      try {
        signal.throwIfAborted();
        const detected = await hasPerson(bmp);
        signal.throwIfAborted();
        return detected;
      } finally {
        bmp.close();
      }
    };
    if (c.kind === 'image') {
      const blob = await getBlob(c.assetId);
      signal.throwIfAborted();
      return blob ? frameHasPerson(blob) : false;
    }
    const span = c.duration * c.speed;
    for (const at of [0.1, 0.5, 0.9]) {
      signal.throwIfAborted();
      if (await frameHasPerson(await captureFrame(c.assetId, c.in + span * at))) return true;
    }
    return false;
  });
  if (found) await orCancel(warmSegmenter(download), signal);
  return found;
}

export async function toggleCutout(): Promise<void> {
  const s = editor();
  const f = s.project && s.selection ? findClip(s.project, s.selection) : null;
  if (!f || (f.clip.kind !== 'video' && f.clip.kind !== 'image')) return;
  const on = !f.clip.removeBg;
  if (on) {
    const found = await withBusy(t('Preparing person detection…'), async (progress, signal) => clipHasPerson(f.clip as VideoClip | ImageClip, downloading(progress), signal));
    if (found === undefined || found === null) return;
    // On a picture with nobody in it the cutout is a black frame, and "Background removed" said all was well (audit V-103).
    if (!found) { s.toast(t('No person found in this clip, so the background stays.')); return; }
  }
  editClip(f.clip.id, (c) => { if (c.kind === 'video' || c.kind === 'image') c.removeBg = on; });
  s.toast(on ? t('Background removed. Works best with people in the frame.') : t('Background restored'));
  track('cutout', { on });
}

export async function addSfx(id: string): Promise<void> {
  const { SFX, renderSfx, toWav } = await import('../engine/sfx');
  const sfx = SFX.find((x) => x.id === id);
  if (!sfx) return;
  const asset = await importFile(toWav(await renderSfx(sfx)), `${sfx.name}.wav`);
  asset.soundEffect = true;
  let clipId = '';
  editor().commit((d) => {
    d.assets[asset.id] = asset;
    const c = createAudioClip(asset, player.time);
    placeClip(d, c);
    clipId = c.id;
  });
  editor().select(clipId);
  track('sfx_added', { id });
}

/** Pans a horizontal clip inside a narrower canvas so the person stays in frame (keyframed transform.x). */
export async function autoReframe(): Promise<void> {
  const s = editor();
  const f = s.project && s.selection ? findClip(s.project, s.selection) : null;
  if (!s.project || !f || f.clip.kind !== 'video') return;
  const clip = f.clip;
  const asset = s.project.assets[clip.assetId];
  const crop = clip.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const src = (asset.width * crop.w) / Math.max(1, asset.height * crop.h);
  const canvas = s.project.settings.width / s.project.settings.height;
  if (src <= canvas * 1.05) { s.toast(t('Auto reframe is for horizontal videos in vertical or square projects')); return; }
  player.pause();
  const samples = await withBusy(t('Following the person in the shot…'), async (progress, signal) => {
    const [{ trackSubject }, { warmSegmenter }] = await Promise.all([import('../engine/reframe'), import('../engine/segment')]);
    await orCancel(warmSegmenter(downloading(progress)), signal);
    return trackSubject(clip, progress, signal);
  });
  if (!samples || !unchanged(clip)) return;
  const found = samples.filter((x) => x.u !== null).length;
  if (!found) { s.toast(t('No person found in this clip')); return; }
  const width = coverScale(src, canvas);
  const keys = reframeKeys(samples, width);
  editClip(clip.id, (c) => {
    if (c.kind !== 'video') return;
    c.transform.scale = anim(width);
    c.transform.y = anim(0);
    c.transform.x = keys.length > 1 ? { v: keys[0].v, k: keys } : anim(keys[0]?.v ?? 0);
  });
  s.toast(t('Reframed: the shot follows the person. Fine-tune in Transform.'));
  track('auto_reframe', { samples: samples.length, found, keys: keys.length });
}
