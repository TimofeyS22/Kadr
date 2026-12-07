// Camera with a teleprompter (v0.6): record yourself reading a script; the clip lands on the main track at the
// playhead. The camera and microphone are on only while this screen is open (every track is stopped on close).
import { CircleAlert, Pencil, SwitchCamera, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { player } from '../engine/player';
import { t } from '../lib/i18n';
import { errorMessage, track } from '../lib/telemetry';
import { editor } from '../state/store';
import { addStored } from './actions';
import { TakeWriter, deleteBlob } from '../storage/db';
import { saveTake } from '../engine/importer';
import { uid } from '../core/defaults';
import { DESKTOP_POINTER, Slider, Values } from './controls';
import { Button, IconButton } from './ck/controls';
import { Field } from './ck/Field';
import { giveBack, opener } from './ck/focus';
import './capture.css';
import { formatTime } from './format';
import { useHoldUpdates } from '../lib/update';
import { within } from '../lib/limits';

const MAX_S = 10 * 60;
const SCRIPT_KEY = 'kadr.script';
type State = 'starting' | 'ready' | 'countdown' | 'recording' | 'saving' | 'error';
type WakeLock = { release(): Promise<void> };
/** A take being recorded: `owner` is the project it is for, `t0` when it started. */
type Take = { recorder: MediaRecorder; stopped: Promise<void>; take: TakeWriter; lock: WakeLock | null; mirror: { stop: () => void } | null; watch: number[]; detachInputs: () => void; owner: string; script: string; t0: number; micMuted: boolean };
/** The recorder gets this long to hand over its last chunk after stop (docs/12 G2). */
const STOP_MS = 3000;
/**
 * A recorder that gives nothing (S-1-12): under load WebKit's MediaRecorder ran a whole take without one piece and
 * handed 0 bytes at Stop, and the person learned it afterwards as "Unsupported file format". It cuts a piece every
 * second (measured: the first comes 1.1–2.3 s after the start on a loaded Mac); with nothing by SILENT_MS the take is
 * stopped and said not to have started, while the person can still record again.
 */
const SILENT_MS = 5000;

const load = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const save = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } };
const stopAll = (s: MediaStream) => s.getTracks().forEach((tr) => tr.stop());
const micAvailable = (tr: MediaStreamTrack) => tr.readyState === 'live' && tr.enabled && !tr.muted;

function cameraError(e: unknown): string {
  const name = (e as Error)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return t('Camera access was denied. Allow it in the browser settings and try again.');
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return t('No camera was found on this device');
  if (name === 'NotReadableError') return t('The camera is busy in another app');
  return t('Camera is not available: {error}', { error: errorMessage(e) });
}

/** A recording format this browser can make and Kadr can import: MP4 in Safari, MP4 or WebM in Chrome. */
const pickMime = () => ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
  .find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m));

/** The front camera is recorded the way the preview shows it: frames are flipped on a canvas, the microphone passes through. */
function mirrored(s: MediaStream, v: HTMLVideoElement): { stream: MediaStream; stop: () => void } {
  const c = Object.assign(document.createElement('canvas'), { width: v.videoWidth || 1280, height: v.videoHeight || 720 });
  const g = c.getContext('2d')!;
  g.setTransform(-1, 0, 0, 1, c.width, 0);
  let alive = true;
  const next = () => { if (!alive) return; if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(draw); else requestAnimationFrame(draw); };
  const draw = () => { if (!alive) return; g.drawImage(v, 0, 0, c.width, c.height); next(); };
  const out = c.captureStream(30);
  const stop = () => { alive = false; stopAll(out); };
  try {
    const stream = new MediaStream([...out.getVideoTracks(), ...s.getAudioTracks()]);
    draw();
    return { stream, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

/**
 * Ends a take and puts it into the project it was recorded for, as Stop does. Also when the screen closes mid-take —
 * the system Back, Safari's edge swipe, Esc: that threw the take away without a word (SW-A-11), and a moment filmed
 * cannot be filmed again; a take not wanted goes with one Undo. `close` shuts the screen before the import (Stop).
 * 'empty': the recorder gave nothing (S-1-12), for the caller to say.
 */
async function keepTake(r: Take, close: () => void): Promise<'added' | 'empty' | 'not-added'> {
  r.watch.forEach(clearTimeout);
  r.detachInputs();
  // A recorder that never reports its stop (seen in WebKit) keeps what it has: the 1 s pieces are already stored.
  // Inactive can mean the last data and stop event are still queued.
  if (r.recorder.state !== 'inactive') r.recorder.stop();
  await within(r.stopped, STOP_MS, () => undefined);
  r.mirror?.stop();
  void r.lock?.release().catch(() => undefined);
  const type = r.recorder.mimeType || 'video/webm';
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  const stamp = new Date().toTimeString().slice(0, 5).replace(':', '-');
  const name = `${t('Camera')} ${stamp}.${ext}`;
  // The take's bytes become the stored file as they are: nothing read back from the store is saved again, so deleting
  // its pieces cannot stop the file reading (docs/19 ADR-М5, S-1-13).
  const assetId = uid();
  let size: number;
  try {
    size = await saveTake(r.take, assetId, name, type.split(';')[0]);
  } catch (e) {
    // No room or no storage: the pieces stay, and the take comes back when the project opens again.
    void r.take.release();
    close();
    if (editor().project?.id === r.owner) editor().toast(t('Could not add {name}: {error}', { name, error: errorMessage(e) }), 'error');
    return 'not-added';
  }
  // Nothing came out of the recorder: said as it is, not as a file "in an unsupported format" (S-1-12).
  if (!size) return 'empty';
  track('camera_recording_saved', { seconds: Math.round((performance.now() - r.t0) / 1000), mb: Math.round(size / 1e6) });
  close(); // closes this screen (stops the camera) before the import overlay
  // The project was left meanwhile: the pieces stay, and the take comes back when that project opens (unfinishedTakes).
  if (editor().project?.id !== r.owner) { await deleteBlob(assetId); void r.take.release(); return 'not-added'; }
  // Only once it is in the project does the take leave storage: a full disk at this moment no longer loses the recording.
  // Not put in: the pieces stay, its lock goes, and it comes back when the project opens (SW-A-17).
  if (await addStored(assetId, name, 'main', { script: r.script || undefined })) {
    void r.take.discard();
    if (r.micMuted && editor().project?.id === r.owner) {
      editor().toast(t('The microphone was muted during recording. Check the sound in the saved clip.'), 'info', 8000);
    }
    return 'added';
  }
  void r.take.release();
  return 'not-added';
}

export function CameraSheet() {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const prompter = useRef<HTMLDivElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const rec = useRef<Take | null>(null);
  const [facing, setFacing] = useState<'user' | 'environment'>('user');
  const [state, setState] = useState<State>('starting');
  useHoldUpdates(state === 'countdown' || state === 'recording' || state === 'saving');
  const [error, setError] = useState('');
  const [count, setCount] = useState(3);
  const [elapsed, setElapsed] = useState(0);
  const [script, setScript] = useState(() => load(SCRIPT_KEY) ?? '');
  const [speed, setSpeed] = useState(() => Number(load(`${SCRIPT_KEY}.speed`)) || 1);
  const [size, setSize] = useState(() => Number(load(`${SCRIPT_KEY}.size`)) || 26);
  const [editing, setEditing] = useState(false);
  const [previewing, setPreviewing] = useState(false);

  useEffect(() => {
    const layer = dialog.current;
    if (!layer) return;
    const host = layer.closest('.ck-editor');
    const name = t('Camera');
    const cameraTool = () => [...(host?.querySelectorAll<HTMLButtonElement>('.toolbar button') ?? [])]
      .find((button) => button.textContent === name);
    const trigger = opener();
    // Safari can leave focus on another tool after a pointer opens the camera.
    const back = trigger?.textContent === name ? trigger : cameraTool() ?? null;
    layer.showModal();
    layer.focus({ preventScroll: true });
    return () => {
      layer.close();
      giveBack(back, () => cameraTool() ?? host?.querySelector<HTMLElement>('.toolbar button:not(:disabled)'));
    };
  }, []);

  // Leaving the screen mid-take keeps the take, as Stop does (SW-A-11). Declared before the camera's effect: on the way
  // out the recorder is stopped first, then the camera's tracks.
  useEffect(() => () => {
    const r = rec.current;
    rec.current = null;
    if (r) void keepTake(r, () => undefined).then((got) => {
      if (got !== 'empty') return;
      void r.take.discard();
      if (editor().project?.id === r.owner) editor().toast(t('The recording came out empty: the browser gave no video. Record again.'), 'error');
    });
  }, []);

  // Opens (or re-opens after a flip) the camera; the cleanup stops every track.
  useEffect(() => {
    let alive = true;
    player.pause();
    setError('');
    setState('starting');
    const md = navigator.mediaDevices;
    if (!md?.getUserMedia) { setError(t('No camera was found on this device')); setState('error'); return; }
    md.getUserMedia({
      video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true },
    }).then((s) => {
      if (!alive) { stopAll(s); return; }
      stream.current = s;
      const v = video.current!;
      v.srcObject = s;
      void v.play().catch(() => undefined);
      setState('ready');
    }).catch((e) => { if (alive) { setError(cameraError(e)); setState('error'); } });
    return () => {
      alive = false;
      if (stream.current) stopAll(stream.current);
      stream.current = null;
    };
  }, [facing]);

  // Countdown → recording.
  useEffect(() => {
    if (state !== 'countdown') return;
    if (count === 0) { begin(); return; }
    const id = setTimeout(() => setCount((c) => c - 1), 1000);
    return () => clearTimeout(id);
  }, [state, count]);

  // Timer and auto-stop at the limit.
  useEffect(() => {
    if (state !== 'recording') return;
    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const s = (now - t0) / 1000;
      setElapsed(s);
      if (s >= MAX_S) { void stop(); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [state]);

  // Teleprompter scroll, about `speed` lines per second: while recording, and as a live preview of the chosen speed
  // (looping) before it. Changing speed or size mid-preview continues from where the text is.
  const scrolling = state === 'recording' || (previewing && state === 'ready');
  useEffect(() => {
    if (!scrolling) return;
    let last = performance.now(), raf = 0;
    let pos = prompter.current?.scrollTop ?? 0; // fractional: scrollTop rounds small per-frame steps away
    const tick = (now: number) => {
      pos += ((now - last) / 1000) * speed * size * 1.3;
      last = now;
      const el = prompter.current;
      if (el) {
        if (state !== 'recording' && pos >= el.scrollHeight - el.clientHeight) pos = 0;
        el.scrollTop = pos;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [scrolling, speed, size]);

  function captureInput(): MediaStream | null {
    const s = stream.current;
    if (s?.getAudioTracks().some((track) => track.readyState === 'live')
      && s.getVideoTracks().some((track) => track.readyState === 'live')) return s;
    if (s) stopAll(s);
    stream.current = null;
    setError(t('The camera or microphone disconnected. Reopen the camera and try again.'));
    setState('error');
    return null;
  }

  function start() {
    if (!captureInput()) return;
    setError('');
    setEditing(false);
    setPreviewing(false);
    if (prompter.current) prompter.current.scrollTop = 0;
    setCount(3);
    setState('countdown');
  }

  function begin() {
    const s = captureInput();
    if (!s) return;
    const audio = s.getAudioTracks();
    if (!audio.some(micAvailable)) {
      setError(t('The microphone is muted or disabled. Unmute it and try recording again.'));
      setState('ready');
      return;
    }
    let mirror: ReturnType<typeof mirrored> | null = null;
    try {
      const mime = pickMime();
      mirror = facing === 'user' && video.current ? mirrored(s, video.current) : null;
      // A key frame every second (V-250, E4 2026-11-16): Chromium's MP4 recorder cuts its pieces at key frames only, so
      // with its default spacing 9 s of a take came as 2 pieces and a crash lost all after the last one. Safari ignores it.
      const options = { mimeType: mime, videoBitsPerSecond: 8_000_000, videoKeyFrameIntervalDuration: 1000 } as MediaRecorderOptions;
      const recorder = new MediaRecorder(mirror?.stream ?? s, mime ? options : undefined);
      // Recorder events are queued. Acquire storage only after the browser accepts the take.
      recorder.start(1000);
      const take = new TakeWriter(editor().project!.id);
      let got = false;
      recorder.ondataavailable = (e) => { if (e.data.size) { got = true; take.add(e.data); } };
      const stopped = new Promise<void>((resolve) => recorder.addEventListener('stop', () => {
        resolve();
        // The browser may stop on its own. A stop we requested has already released this take's ownership.
        if (rec.current?.recorder === recorder) void stop(true);
      }, { once: true }));
      const watch = [window.setTimeout(() => { if (!got && rec.current?.recorder === recorder) gaveNothing(); }, SILENT_MS)];
      // MediaRecorder can continue when only one input ends. A mirrored camera also records a canvas track
      // whose lifetime is independent of the original camera. End the take before it accumulates silent or frozen video.
      const inputs = s.getTracks();
      const onInputEnded = () => {
        if (rec.current?.recorder === recorder) void stop(true);
      };
      const onMicMute = () => {
        const active = rec.current;
        if (active?.recorder !== recorder || audio.some(micAvailable)) return;
        active.micMuted = true;
        setError(t('The microphone was muted. Check the sound after saving.'));
      };
      for (const input of inputs) input.addEventListener('ended', onInputEnded);
      for (const mic of audio) mic.addEventListener('mute', onMicMute);
      const detachInputs = () => {
        for (const input of inputs) input.removeEventListener('ended', onInputEnded);
        for (const mic of audio) mic.removeEventListener('mute', onMicMute);
      };
      rec.current = { recorder, stopped, take, lock: null, mirror, watch, detachInputs, owner: editor().project!.id, script: script.trim(), t0: performance.now(), micMuted: false };
      const wl = (navigator as Navigator & { wakeLock?: { request(t: 'screen'): Promise<WakeLock> } }).wakeLock;
      void wl?.request('screen').then((l) => { if (rec.current?.recorder === recorder) rec.current.lock = l; else void l.release(); }, () => undefined);
      setElapsed(0);
      setState('recording');
      track('camera_recording_started', { facing, mirrored: !!mirror, script: script.length > 0 });
    } catch (e) {
      mirror?.stop();
      stopAll(s);
      stream.current = null;
      setError(cameraError(e));
      setState('error');
    }
  }

  /** Ends a take that holds nothing: the person hears it now, and the camera stays ready for the next one (S-1-12). */
  function dropEmpty(r: NonNullable<typeof rec.current>, said: string) {
    if (rec.current === r) rec.current = null;
    r.watch.forEach(clearTimeout);
    r.detachInputs();
    r.recorder.ondataavailable = null;
    if (r.recorder.state !== 'inactive') r.recorder.stop();
    r.mirror?.stop();
    void r.lock?.release().catch(() => undefined);
    void r.take.discard();
    track('camera_recording_empty', { seconds: Math.round(elapsed) });
    if (editor().project?.id !== r.owner) return;
    if (!dialog.current?.open) {
      editor().toast(said, 'error');
      return;
    }
    setError(said);
    if (prompter.current) prompter.current.scrollTop = 0; // the script waits at its start for the next take, not scrolled away
    setState('ready');
  }

  function gaveNothing() {
    const r = rec.current;
    if (r) dropEmpty(r, t('The recording did not start: the browser gave no video. Record again.'));
  }

  async function stop(interrupted = false) {
    const r = rec.current;
    if (!r) return;
    rec.current = null; // the take is Stop's now: a close while it is saved does not take it a second time
    setError('');
    setState('saving');
    const got = await keepTake(r, () => {
      const s = editor();
      if (dialog.current?.open && s.sheet === 'camera' && s.project?.id === r.owner) s.openSheet(null);
    });
    if (got === 'empty') dropEmpty(r, t('The recording came out empty: the browser gave no video. Record again.'));
    if (got === 'added' && interrupted && editor().project?.id === r.owner) {
      editor().toast(t('The camera stopped recording early. The recorded part was added to the project.'), 'info', 8000);
    }
  }

  const close = () => editor().openSheet(null);
  const recording = state === 'recording';
  const canClose = state !== 'saving' && state !== 'countdown' && !recording;

  return (
    // Chetko (Ч4 release 9): black round the picture, white buttons on solid rounds, the record button white — red is for
    // deleting only (DESIGN.md §2.3). The old class names stay as hooks for the tests and the L5 scripts.
    <dialog ref={dialog} className="camera ck-cam" aria-modal="true" aria-label={t('Camera')} tabIndex={-1}
      onCancel={(e) => {
        e.preventDefault();
        if (canClose && matchMedia(DESKTOP_POINTER).matches) close();
      }}>
      <video ref={video} className="camera-video ck-cam-video" data-mirror={facing === 'user' ? true : undefined} muted playsInline autoPlay aria-hidden="true" />
      <p className="ck-sr" role="status">{recording ? t('Recording') : ''}</p>
      {script && (
        // The plate is as tall as four lines of the script, not a third of the screen over the face; the words scroll
        // inside it and fade at its edges (the art director, release 9).
        <div className="prompter ck-prompter">
          <div ref={prompter} className="ck-prompter-text" style={{ fontSize: size }} role="region" aria-label={t('Teleprompter')}>
            <p>{script}</p>
          </div>
        </div>
      )}
      {state === 'countdown' && <div className="countdown ck-countdown" aria-live="assertive">{count}</div>}
      {error && <p className="camera-error ck-cam-note" role="alert"><CircleAlert aria-hidden />{error}</p>}
      {state === 'saving' && <p className="camera-error ck-cam-note" role="status">{t('Saving the recording…')}</p>}
      {editing && (
        <div className="script-editor ck-script">
          <Field label={t('Script to read')} multiline rows={4} value={script} placeholder={t('Paste or type what you want to say')}
            onChange={(v) => { setScript(v); save(SCRIPT_KEY, v); }} />
          <Values label={t('Speed and size')}>
            <Slider label={t('Scroll speed')} value={speed} min={0.3} max={3} step={0.1} format={(v) => `${v.toFixed(1)}×`} reset={1}
              onChange={(v) => { setSpeed(v); save(`${SCRIPT_KEY}.speed`, String(v)); }} />
            <Slider label={t('Text size')} value={size} min={16} max={48} step={1} format={(v) => `${v}`} reset={26}
              onChange={(v) => { setSize(v); save(`${SCRIPT_KEY}.size`, String(v)); }} />
          </Values>
          <Button disabled={!script || state !== 'ready'} aria-pressed={previewing}
            onClick={() => { if (previewing && prompter.current) prompter.current.scrollTop = 0; setPreviewing((x) => !x); }}>
            {previewing ? t('Stop the test') : t('Test the speed')}
          </Button>
        </div>
      )}
      <div className="camera-bar ck-cam-bar">
        <div className="ck-cam-side">
          {/* Not while a take runs or is counted in: one tap must not throw a take away (DESIGN.md §2.6). */}
          <IconButton hook="icon-btn" label={t('Close camera')} onClick={close} disabled={!canClose}><X aria-hidden /></IconButton>
          <IconButton label={t('Edit script')} onClick={() => { setEditing((e) => !e); setPreviewing(false); }} disabled={recording || state === 'countdown'} aria-pressed={editing}><Pencil aria-hidden /></IconButton>
        </div>
        {recording ? (
          <button type="button" className="rec-btn on ck-rec" data-on onClick={() => void stop()} aria-label={t('Stop recording')} />
        ) : state === 'countdown' ? (
          // 3, 2, 1 can be stopped with the same button, as the phone's own timer: the square, back to ready.
          <button type="button" className="rec-btn on ck-rec" data-on onClick={() => { setCount(3); setState('ready'); }} aria-label={t('Cancel the countdown')} />
        ) : (
          <button type="button" className="rec-btn ck-rec" onClick={start} disabled={state !== 'ready'} aria-label={t('Start recording')} />
        )}
        {/* The time is there before the take: this camera records video. While the take runs, its «now» mark beats. */}
        {(state === 'ready' || state === 'countdown' || recording) && <span className="rec-time ck-rec-time" data-on={recording || undefined}>{formatTime(recording ? elapsed : 0)}</span>}
        <div className="ck-cam-side">
          <IconButton label={t('Switch camera')} onClick={() => setFacing((f) => (f === 'user' ? 'environment' : 'user'))} disabled={recording || state === 'countdown'}><SwitchCamera aria-hidden /></IconButton>
        </div>
      </div>
    </dialog>
  );
}
