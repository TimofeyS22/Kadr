// "Reel in one tap" (docs/08 A): runs the plan from core/autoreel on the open project. Every change is its own
// history step, so "Undo all" (and plain undo) walks it back; a cancel mid-way restores the project as it was.
import { produce } from 'immer';
import { fillerCuts, fitWordsToPauses, hookClip, hookText, jumpZoom, pauseCuts, soundMainClips, withoutIndices } from '../core/autoreel';
import { captionLayout, setCaptionLayout } from '../core/captions';
import { createAudioClip, createCaptionClip } from '../core/defaults';
import { fitTrack, type Mood } from '../core/music';
import { CAPTION_ACCENT, CAPTION_PRESETS } from '../core/presets';
import { cutTimelineRanges, endWithContent, mainTrack, placeClip, projectDuration, soundAssetId } from '../core/timeline';
import type { CaptionWord, Project } from '../core/types';
import type { AsrChoice, CaptionProgress, DownloadConsent, ModelDownload } from '../engine/captions';
import { MediaError, PEAKS_PER_SEC, waveform } from '../engine/media';
import { SERVER_SPEECH_MAX_SECONDS, serverSpeechTooLong } from '../engine/serverSpeech';
import { SERVER_SPEECH_LABELS } from './speechExecution';
import { player } from '../engine/player';
import { t } from '../lib/i18n';
import { errorMessage, track, trackAttempt } from '../lib/telemetry';
import { editor, useEditor } from '../state/store';
import { downloadLibraryTrack, loadManifest } from './actions';
import { keepAwake } from '../lib/wakeLock';

export interface ReelOptions {
  pauses: boolean; fillers: boolean; captions: boolean; preset: string; zoom: boolean; hook: boolean;
  music: Mood | null; language: string; model: AsrChoice;
}
export const DEFAULT_REEL: ReelOptions = {
  pauses: true, fillers: true, captions: true, preset: 'bold', zoom: true, hook: true, music: 'calm', language: '', model: 'auto',
};

export interface ReelReport {
  steps: number; before: number; after: number; pauses: number; fillers: number; words: number; zoomed: number;
  hook: string | null; music: string | null; musicError: string | null; noSpeech: boolean; seconds: number;
  /** Speech language used (id from CAPTION_LANGUAGES) and whether Kadr detected it. */
  language: string | null; detected: boolean;
  original: Project; result: Project; session: number;
}

/** Whether the reel will listen to speech (and so needs the speech stages on its bar). */
export const reelUsesSpeech = (o: ReelOptions): boolean => o.captions || o.fillers || o.hook;

/** Stage on the progress bar (ui/pace), what to say, and the fraction when the job knows it. */
function speechLabel(p: CaptionProgress): [string, string, number | null] {
  if (p.phase === 'download') return ['model', t('Downloading the speech model: {done} of {mb} MB, once…', { done: Math.round(p.fraction * p.mb), mb: p.mb }), p.fraction];
  if (p.phase === 'load') return ['model', t('Starting the speech model (it is on this device)…'), null];
  if (p.phase === 'prepare') return ['prepare', t('Preparing the sound…'), null];
  if (p.phase === 'listen') return ['listen', t('Finding speech…'), null];
  return ['transcribe', t('Recognizing speech…'), p.fraction];
}

/**
 * The speech model download this reel would start with, for the question before it (audit V-181); null when the
 * model is on this device, or the reel does not listen to speech at all.
 */
export async function reelDownload(o: ReelOptions, p: Project): Promise<ModelDownload | null> {
  if (!reelUsesSpeech(o) || !soundMainClips(p).length) return null;
  const { firstDownload } = await import('../engine/captions');
  return firstDownload(o.model, o.language || null);
}

/** Plans against the original timeline and publishes each history step together after the last cancellable await. */
export async function makeReel(
  o: ReelOptions, onProgress: (stage: string, label: string, f: number | null) => void, ac: AbortController,
  speech: { device: DownloadConsent } | 'upload', previous?: ReelReport,
): Promise<ReelReport> {
  const { project: current, session } = editor();
  const p0 = previous?.original ?? current;
  if (!p0 || !mainTrack(p0).clips.length) throw new MediaError('Add a video with speech first');
  const signal = ac.signal;
  if (previous && !canUndoReel(previous)) throw new DOMException('Cancelled', 'AbortError');
  signal.throwIfAborted();
  const before = projectDuration(p0);
  if (speech === 'upload' && (!Number.isFinite(before) || before > SERVER_SPEECH_MAX_SECONDS)) throw serverSpeechTooLong();
  player.pause();
  const started = performance.now();
  const r: ReelReport = { steps: 0, before, after: 0, pauses: 0, fillers: 0, words: 0, zoomed: 0, hook: null, music: null, musicError: null, noSpeech: false, seconds: 0, language: null, detected: false, original: p0, result: p0, session };
  const planned: Project[] = [];
  const step = (fn: (d: Project) => void) => {
    const next = produce(r.result, fn);
    if (next !== r.result) { planned.push(next); r.result = next; }
  };
  const unwatch = useEditor.subscribe((state) => {
    if (state.project !== current || state.session !== session) ac.abort();
  });
  const check = () => signal.throwIfAborted();
  const finishAttempt = trackAttempt('reel', 'reel_started', { ...o, execution: speech === 'upload' ? 'server' : 'device', music: o.music ?? 'none', clips: mainTrack(p0).clips.length, seconds: Math.round(r.before) });
  const awake = keepAwake(); // minutes of work: a dark screen would suspend it
  try {
    const clips = soundMainClips(p0);
    let words: CaptionWord[] = [];
    if (reelUsesSpeech(o) && clips.length) {
      const { transcribeProject, transcribeProjectOnServer } = await import('../engine/captions');
      const tr = speech === 'upload'
        ? await transcribeProjectOnServer(p0, (phase) => onProgress(phase, t(SERVER_SPEECH_LABELS[phase]), null), signal, null)
        : await transcribeProject(p0, o.model, o.language || null, (pr) => onProgress(...speechLabel(pr)), signal, speech.device);
      words = tr.words;
      r.language = tr.language;
      r.detected = tr.detected;
    }
    r.noSpeech = !words.length;
    check();
    const peaks = new Map<string, Float32Array>();
    if (o.pauses || (o.fillers && words.length)) {
      onProgress('pauses', t('Finding pauses…'), null);
      for (const c of clips) {
        peaks.set(c.id, await waveform(soundAssetId(c, p0)));
        check();
      }
    }
    const filler = o.fillers && words.length
      ? fillerCuts(words, clips, (c) => peaks.get(c.id), PEAKS_PER_SEC)
      : { ranges: [] as [number, number][], indices: [] as number[] };
    // All cut ranges are planned on the untouched timeline, before anything moves.
    const pauseRanges = o.pauses ? clips.flatMap((c) => pauseCuts(c, peaks.get(c.id)!, PEAKS_PER_SEC)) : [];
    // Fillers are cut by the recognized words, and the captions say what the recording says (v1.6, the owner: "captions
    // must come from the video", not from the teleprompter text, which people do not read word for word).
    const spoken = fitWordsToPauses(withoutIndices(words, filler.indices), pauseRanges);

    if (o.captions && spoken.length) {
      const preset = CAPTION_PRESETS.find((x) => x.id === o.preset) ?? CAPTION_PRESETS[0];
      step((d) => {
        const c = createCaptionClip(spoken, preset);
        c.fitLongWords = true;
        c.lowerStart = true; // v1.6: lines start with a small letter, as in the Captions tool
        // A reel follows the speech word by word: a template of plain phrases gets the spoken word lit; the others keep
        // their own layout (one word, words appearing).
        if (captionLayout(c) === 'phrase') setCaptionLayout(c, 'highlight', preset.highlight ?? CAPTION_ACCENT);
        endWithContent(d, c);
        placeClip(d, c);
      });
      r.words = spoken.length;
    }
    if (pauseRanges.length || filler.ranges.length) {
      step((d) => { cutTimelineRanges(d, [...pauseRanges, ...filler.ranges]); }); // captions move with the cuts
      r.pauses = pauseRanges.length;
      r.fillers = filler.indices.length;
    }
    if (o.zoom) step((d) => { r.zoomed = jumpZoom(d); });
    const hook = o.hook ? hookText(spoken) : null;
    if (hook) {
      step((d) => {
        const c = hookClip(hook);
        c.fitLongWords = true;
        endWithContent(d, c);
        placeClip(d, c);
      });
      r.hook = hook;
    }
    check();

    if (o.music) {
      // Music is a bonus: if it can't be fetched (offline), the reel is still done.
      try {
        onProgress('music', t('Adding music…'), 0);
        const dur = projectDuration(r.result);
        const pool = (await loadManifest()).tracks.filter((x) => x.mood === o.music);
        check();
        const tr = pool.find((x) => x.duration >= dur) ?? [...pool].sort((a, b) => b.duration - a.duration)[0];
        if (tr) {
          const asset = await downloadLibraryTrack(tr, (f) => onProgress('music', t('Adding music…'), f), signal);
          check();
          step((d) => {
            d.assets[asset.id] = asset;
            const c = createAudioClip(asset, 0);
            const fit = fitTrack(asset.duration, dur);
            c.duration = fit.duration;
            c.fadeOut = fit.fadeOut;
            c.volume = 0.5;
            c.duck = 0.8; // lowered under the voice
            placeClip(d, c);
          });
          r.music = tr.title;
        }
      } catch (e) {
        if ((e as Error).name === 'AbortError') throw e;
        r.musicError = errorMessage(e);
      }
    }
    check();
    if (previous && !canUndoReel(previous)) throw new DOMException('Cancelled', 'AbortError');
    unwatch();
    if (previous) undoReel(previous);
    // No yielding while publishing: cancellation and other editor commands can only run between asynchronous stages.
    for (const next of planned) editor().commit(() => next);
    r.steps = planned.length;
    r.after = projectDuration(r.result);
    r.seconds = (performance.now() - started) / 1000;
    finishAttempt('succeeded');
    track('reel_done', {
      steps: r.steps, seconds: Math.round(r.seconds), before: Math.round(r.before), after: Math.round(r.after),
      pauses: r.pauses, fillers: r.fillers, words: r.words, zoomed: r.zoomed, music: !!r.music, noSpeech: r.noSpeech,
      language: r.language ?? 'none', detected: r.detected,
    });
    editor().select(null);
    player.seek(0);
    useEditor.setState({ time: 0 });
    return r;
  } catch (e) {
    finishAttempt((e as Error).name === 'AbortError' ? 'cancelled' : 'failed');
    if ((e as Error).name === 'AbortError') track('reel_cancelled', { steps: r.steps });
    else track('reel_failed', { error: (e as Error).message });
    throw e;
  } finally {
    unwatch();
    awake();
  }
}

/** An older summary cannot undo someone else's edits or a reopened project's history. */
function canUndoReel(r: ReelReport): boolean {
  const s = editor();
  return s.session === r.session && s.project === r.result && !s.locked
    && (r.steps === 0 || s.past.at(-r.steps) === r.original);
}

export function undoReel(r: ReelReport): boolean {
  if (!canUndoReel(r)) return false;
  for (let i = 0; i < r.steps; i++) editor().undo();
  return true;
}
