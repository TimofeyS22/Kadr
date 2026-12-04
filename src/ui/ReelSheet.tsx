// "Reel in one tap" sheet (docs/08 A): a few switches, one button, an honest progress and a summary that can be undone.
import { useEffect, useRef, useState } from 'react';
import { MOODS, type Mood } from '../core/music';
import { player } from '../engine/player';
import { CAPTION_CATEGORIES, CAPTION_PRESETS } from '../core/presets';
import { CAPTION_LANGUAGES, startingModel, type DownloadConsent } from '../engine/captions';
import { formatTime } from './format';
import { t } from '../lib/i18n';
import { errorMessage, track } from '../lib/telemetry';
import { editor, useEditor } from '../state/store';
import { finishPace, reportPace, startPace, type Pace } from '../core/pace';
import { soundMainClips } from '../core/autoreel';
import { SERVER_SPEECH_MAX_SECONDS } from '../engine/serverSpeech';
import { SpeechExecutionPicker, useSpeechExecution } from './speechExecution';
import { projectDuration } from '../core/timeline';
import { DEFAULT_REEL, makeReel, reelDownload, reelUsesSpeech, undoReel, type ReelOptions, type ReelReport } from './autoreel';
import { PaceBar, learnPace, speechStages } from './pace';
import { Chips, Toggle, useSheetGuard } from './controls';
import { ModelAsk, useModelAsk } from './modelAsk';
import { MOOD_LABEL } from './MusicSheet';
import { StylePicker } from './picker';
import { drawCaptionTile } from './tiles';
import { useHoldUpdates } from '../lib/update';
import { Button } from './ck/controls';

const KEY = 'kadr.reel';
function loadOptions(): ReelOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<ReelOptions> | null;
    // The model has no control here: always the one that reads the speech's language best (docs/20 ADR-С2). Before, it
    // came from the interface language, and Russian speech in an English interface was read by Whisper base.
    const opts = { ...DEFAULT_REEL };
    for (const key of Object.keys(DEFAULT_REEL) as (keyof ReelOptions)[]) {
      if (key !== 'model' && saved?.[key] !== undefined) Object.assign(opts, { [key]: saved[key] });
    }
    return opts;
  } catch { return { ...DEFAULT_REEL, model: 'auto' }; }
}
const saveOptions = (o: ReelOptions) => { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch { /* storage blocked */ } };

type Phase = { kind: 'setup' } | { kind: 'running'; label: string } | { kind: 'done'; report: ReelReport };

export function ReelBody() {
  const [o, setO] = useState(loadOptions);
  const project = useEditor((state) => state.project);
  const speechExecution = useSpeechExecution();
  const canListen = reelUsesSpeech(o) && !!project && soundMainClips(project).length > 0;
  const server = canListen && speechExecution.availability === true && speechExecution.execution === 'server';
  const exceedsServerLimit = !!project && projectDuration(project) > SERVER_SPEECH_MAX_SECONDS;
  const [phase, setPhase] = useState<Phase>({ kind: 'setup' });
  // The question before a model download (audit V-181). While it is on screen nothing runs: the sheet closes freely.
  const { asked, ask, answer } = useModelAsk();
  const checking = useRef(false);
  const drawCaption = drawCaptionTile; // the styles on the black of the stage, as in the captions sheet (docs/18)
  useHoldUpdates(phase.kind === 'running');
  useSheetGuard(phase.kind === 'running' && !asked ? t('The reel is still being made. Tap again to stop.') : null);
  const abort = useRef<AbortController | null>(null);
  const pace = useRef<Pace | null>(null);
  const set = (patch: Partial<ReelOptions>) => setO((x) => { const n = { ...x, ...patch }; saveOptions(n); return n; });
  useEffect(() => () => abort.current?.abort(), []);

  // From the home card / a deep link: start right away with the saved options.
  useEffect(() => {
    if (!useEditor.getState().startAuto) return;
    useEditor.setState({ startAuto: false });
    void run();
  }, []);

  async function run(opts: ReelOptions = o, execute: 'device' | 'upload' = 'device', previous?: ReelReport) {
    const { project: p, session } = editor();
    if (checking.current || !p || (execute === 'upload' && (!server || exceedsServerLimit))) return;
    if (previous && editor().project !== previous.result) return;
    const ac = new AbortController();
    abort.current = ac;
    let waited = false;
    let label = '';
    checking.current = true;
    try {
      // Only a click on the upload button can skip the local model preflight and authorize one remote run.
      const first = execute === 'upload' ? null : await reelDownload(opts, previous?.original ?? p);
      ac.signal.throwIfAborted();
      if (first && !(await ask(first))) return;
      ac.signal.throwIfAborted();
      if (editor().project !== p || editor().session !== session) return;
      const seconds = projectDuration(previous?.original ?? p);
      const starts = startingModel(opts.model, opts.language || null);
      const stages = speechStages(starts, seconds, { pauses: opts.pauses || opts.fillers, music: !!opts.music });
      pace.current = execute === 'upload' ? null
        : startPace(reelUsesSpeech(opts) ? stages : stages.filter((s) => s.id === 'pauses' || s.id === 'music'), performance.now());
      setPhase({ kind: 'running', label: t('Getting ready…') });
      const consent: DownloadConsent = { agreed: first?.model, ask: (d) => { waited = true; return ask(d); } };
      const report = await makeReel(opts, (stage, l, f) => {
        if (pace.current) reportPace(pace.current, stage, f, performance.now());
        if (l !== label) { label = l; setPhase({ kind: 'running', label: l }); }
      }, ac, execute === 'upload' ? 'upload' : { device: consent }, previous);
      if (pace.current && !waited) learnPace(starts, seconds, finishPace(pace.current, performance.now()));
      setPhase({ kind: 'done', report });
    } catch (e) {
      setPhase(previous ? { kind: 'done', report: previous } : { kind: 'setup' });
      if (!ac.signal.aborted && (e as Error).name !== 'AbortError') editor().toast(t('Could not make the reel: {error}', { error: errorMessage(e) }), 'error');
    } finally {
      checking.current = false;
      pace.current = null;
    }
  }

  if (asked) return <ModelAsk d={asked} yes={t('Download and make the reel')} onAnswer={answer} />;
  if (phase.kind === 'running') {
    return (
      <div className="export-progress ck-work">
        {pace.current && <PaceBar pace={pace} />}
        <p className="ck-work-label" role="status">{phase.label}</p>
        <div className="ck-work-actions"><Button onClick={() => abort.current?.abort()}>{t('Cancel')}</Button></div>
      </div>
    );
  }

  if (phase.kind === 'done') {
    const r = phase.report;
    return (
      <div className="reel-done ck-work">
        <p className="reel-length ck-work-ready"><b>{formatTime(r.before)}</b> → <b>{formatTime(r.after)}</b></p>
        <ul className="reel-list ck-work-list">
          {r.noSpeech && <li>{t('No speech found: captions, fillers and the title were skipped')}</li>}
          {r.pauses > 0 && <li>{t('Pauses removed: {n}', { n: r.pauses })}</li>}
          {r.fillers > 0 && <li>{t('Fillers and repeats removed: {n}', { n: r.fillers })}</li>}
          {r.words > 0 && <li>{t('Captions: {n} words, the spoken word lights up', { n: r.words })}</li>}
          {r.zoomed > 0 && <li>{t('Zoom-ins on cuts: {n}', { n: r.zoomed })}</li>}
          {r.hook && <li>{t('Title: “{text}”', { text: r.hook })}</li>}
          {r.music && <li>{t('Music: “{title}”, quieter under the voice', { title: r.music })}</li>}
          {r.musicError && <li>{t('Music was not added: {error}', { error: r.musicError })}</li>}
        </ul>
        {r.language && !server && (
          <label className="reel-lang ck-work-field">
            <span>{r.detected ? t('Speech language (found by Chetko)') : t('Speech language')}</span>
            <select className="ck-select" value={r.language} aria-label={t('Speech language')} onChange={(e) => {
              track('reel_language_changed', { from: r.language ?? '', to: e.target.value, detected: r.detected });
              void run({ ...o, language: e.target.value }, 'device', r);
            }}>
              {CAPTION_LANGUAGES.filter((l) => l.id).map((l) => <option key={l.code} value={l.id!}>{t(l.label)}</option>)}
            </select>
          </label>
        )}
        <p className="ck-hint">{t('Everything is on the timeline: tap any part to change it.')}</p>
        <Button variant="primary" onClick={() => { editor().openSheet(null); player.seek(0); player.play(); }}>{t('Watch the reel')}</Button>
        <Button disabled={project !== r.result} onClick={() => {
          if (undoReel(r)) { track('reel_undo_all', { steps: r.steps }); setPhase({ kind: 'setup' }); }
        }}>{t('Undo all')}</Button>
      </div>
    );
  }

  return (
    <>
      <p className="ck-hint">{t('Turns a recording of you talking into a ready reel. Each step is on the timeline and can be undone.')}</p>
      <Toggle label={t('Remove pauses')} value={o.pauses} onChange={(v) => set({ pauses: v })} />
      <Toggle label={t('Remove “um”, “uh” and repeats')} value={o.fillers} onChange={(v) => set({ fillers: v })} />
      <Toggle label={t('Captions with the spoken word highlighted')} value={o.captions} onChange={(v) => set({ captions: v })} />
      {o.captions && (
        <StylePicker items={CAPTION_PRESETS} categories={CAPTION_CATEGORIES} value={o.preset} onChange={(id) => set({ preset: id })} label={t('Style')} draw={drawCaption} animated ground="stage" />
      )}
      <Toggle label={t('Zoom in on cuts')} value={o.zoom} onChange={(v) => set({ zoom: v })} />
      <Toggle label={t('Title from the first phrase')} value={o.hook} onChange={(v) => set({ hook: v })} />
      <h3>{t('Music')}</h3>
      <Chips options={['none', ...MOODS] as const} value={o.music ?? 'none'} scroll label={t('Music')}
        onChange={(m) => set({ music: m === 'none' ? null : (m as Mood) })} render={(m) => (m === 'none' ? t('No music') : t(MOOD_LABEL[m]))} />
      {canListen && <SpeechExecutionPicker choice={speechExecution} label={t('Process speech')} />}
      {server && <p className="ck-hint">{t('Russian speech only · GigaAM v3')} · {t('Projects up to 10 minutes')}</p>}
      {reelUsesSpeech(o) && !server && (
        <>
          <h3>{t('Language')}</h3>
          <select className="ck-select" value={o.language} onChange={(e) => set({ language: e.target.value })} aria-label={t('Language')}>
            {CAPTION_LANGUAGES.map((l) => <option key={l.label} value={l.id ?? ''}>{t(l.label)}</option>)}
          </select>
        </>
      )}
      {server ? <p className="ck-hint">{exceedsServerLimit
        ? t('Server recognition supports projects up to 10 minutes. Choose On this device for longer projects.')
        : t('We send audio to our server for speech recognition. The server receives the voice as it sounds before voice effects. Your video stays on this device. We delete audio after processing. The result is kept for up to 15 minutes.')}</p>
        : <p className="ck-hint">{t('Speech is recognized on this device; your video never leaves it.')}</p>}
      <Button variant="primary" disabled={server && exceedsServerLimit}
        onClick={() => void run(o, server ? 'upload' : 'device')}>{server ? t('Upload audio and make the reel') : t('Make the reel')}</Button>
    </>
  );
}
