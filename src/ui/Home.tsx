import { ArchiveRestore, ChevronRight, CircleAlert, Clapperboard, Download, FileUp, Lock, Pencil, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { produce } from 'immer';
import { ASPECTS, createProject } from '../core/defaults';
import { TEMPLATES, buildTemplate, type TemplateSpec } from '../core/templates';
import type { AspectId, Project } from '../core/types';
import { IN_APP, IOS, WEBKIT, standalone } from '../lib/device';
import { setStatsOptIn, sinkConfig, statsOptedIn } from '../lib/events';
import { errorMessage, track } from '../lib/telemetry';
import { within } from '../lib/limits';
import { pickFiles } from '../lib/pickFiles';
import { holdUpdates, othersWorking, updatesHeld, useHoldUpdates } from '../lib/update';
import { useEditor } from '../state/store';
import { collectOrphans, deleteProject, keepProjects, listProjects, loadProject, saveProject, storageKept, type ProjectMeta } from '../storage/db';
import { formatTime } from './format';
import { importNoteText, t, useLocale } from '../lib/i18n';
import type { offerFile } from '../engine/save';
import type { ImportNote } from '../engine/importer';
import { InAppNotice, useInAppNotice } from './InAppNotice';
import { useInstall } from './install';
import { TASKS, isTask, openWithTask, projectFromAssets, type TaskId } from './tasks';
// Chetko, stage Ч4 release 2 (docs/17): the home screen is built from the components of the system.
import './ck/ck.css';
import './home.css';
import { Segments } from './ck/choice';
import { Button, IconButton } from './ck/controls';
import { Confirm } from './ck/feedback';
import { Field } from './ck/Field';
import { Empty, ProjectRow } from './ck/home';
import { Sheet } from './ck/Sheet';
import { DESKTOP_EDITOR, useMedia } from './media-query';
import beatPoster from './posters/beat.svg';
import introPoster from './posters/intro.svg';
import pairPoster from './posters/pair.svg';
import quotePoster from './posters/quote.svg';
import slideshowPoster from './posters/slideshow.svg';
import vlogPoster from './posters/vlog.svg';
import { BUILD_SHA, STAGE, own } from '../lib/stage';

/** The task from a deep link (#/start/<task>, the task pages) or "share" (Android share target, #/share). */
function useStartRoute(): TaskId | 'share' | null {
  const read = (): TaskId | 'share' | null => {
    if (location.hash === '#/share') return 'share';
    const task = /^#\/start\/([\w-]+)$/.exec(location.hash)?.[1];
    return isTask(task) ? task : null;
  };
  const [r, setR] = useState(read);
  useEffect(() => {
    const f = () => setR(read());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return r;
}

/**
 * Files shared from another app (parked by public/share-target.js), as File objects. `clear` empties the cache once
 * they are in a project: a page that reloads or is killed before that finds them again.
 */
let taking = false; // React StrictMode runs effects twice in development; the shared files are taken once
/** null: another call is already taking them. */
async function takeSharedFiles(): Promise<{ files: File[]; clear(): Promise<void> } | null> {
  if (taking) return null;
  if (!('caches' in window)) return { files: [], clear: async () => undefined };
  taking = true;
  const cache = await caches.open(own('kadr-share'));
  const keys = await cache.keys();
  const files: File[] = [];
  for (const k of keys) {
    const res = await cache.match(k);
    if (res) files.push(new File([await res.blob()], decodeURIComponent(res.headers.get('x-file-name') ?? 'shared'), { type: res.headers.get('content-type') ?? '' }));
  }
  taking = false;
  return { files, clear: async () => { await Promise.all(keys.map((k) => cache.delete(k))); } };
}

/** A tap's whole job (the picker, the import, opening the project) holds updates: a reload in the picker loses the files. */
let swept = false;

async function held<T>(job: () => Promise<T>): Promise<T> {
  const release = holdUpdates(); // before the job's first await, so the picker still opens inside the tap
  try { return await job(); } finally { release(); }
}

const DESKTOP_TEMPLATE_POSTERS: Record<TemplateSpec['id'], string> = {
  slideshow: slideshowPoster, beat: beatPoster, vlog: vlogPoster, beforeAfter: pairPoster, quote: quotePoster, intro: introPoster,
};

const DESKTOP_TEMPLATE_SUMMARIES: Partial<Record<TemplateSpec['id'], string>> = {
  slideshow: 'Soft zooms and fades. Music optional.',
  beat: 'Quick zooms. Pick clips with music.',
  intro: 'Animated title on the first shot.',
};

const ASPECT_HINT: Record<AspectId, string> = {
  '9:16': 'TikTok · Reels · Shorts', '16:9': 'YouTube', '1:1': 'Square', '4:5': 'Instagram feed', '3:4': 'Portrait',
};

/**
 * A yes holds for the page: each question made a WebGL context, Home asked on every render and let none go, so they
 * piled up to the browser's limit (16 in WebKit), which dropped the oldest with a console error, and each held GPU
 * memory until collected (SW-D-3). The probe's own context is let go at once; a no (no context made) is asked again.
 */
let saidYes = false;
export const browserSupported = (): boolean => {
  if (saidYes) return true;
  const gl = 'VideoDecoder' in window && 'VideoEncoder' in window ? document.createElement('canvas').getContext('webgl2') : null;
  gl?.getExtension('WEBGL_lose_context')?.loseContext();
  return (saidYes = !!gl);
};

/**
 * Whether this browser's video encoder takes any size at all (V-199): one that refuses every size passed the door and
 * failed only at the export. A few small configurations of the codecs the export uses; no answer within 5 s is no
 * refusal (null): the door must never shut on a slow answer.
 */
async function encodesAnySize(): Promise<boolean | null> {
  if (typeof VideoEncoder === 'undefined') return false;
  const configs = [
    { codec: 'avc1.42001f', width: 1280, height: 720 }, { codec: 'avc1.42001e', width: 640, height: 360 },
    { codec: 'vp09.00.10.08', width: 640, height: 360 }, { codec: 'av01.0.04M.08', width: 640, height: 360 },
  ];
  const ask = Promise.all(configs.map((c) => VideoEncoder.isConfigSupported({ ...c, framerate: 30, bitrate: 2_000_000 })
    .then((r) => !!r.supported, () => false)));
  const answers = await within(ask, 5000, () => null);
  return answers === null ? null : answers.some(Boolean);
}

const open = (id: string) => { location.hash = `#/p/${id}`; };
/** Width / height of a project's frame (a list from before aspects were kept counts as vertical). */
const frame = (a: AspectId | undefined) => { const [w, h] = (a && ASPECTS[a]) || ASPECTS['9:16']; return w / h; };
/** v2 (SW-U-18): the advice now opens with what the Home Screen gives — full screen, without Safari's bars — and moves
 *  every project in one copy (SW-A-22); said once more to someone who closed the old one. */
const KEEP_TIP_KEY = 'kadr.keepTip.v2';
/** The app on the Home Screen, opened with no projects: where the ones made in Safari are (dismissed for good). */
const APP_TIP_KEY = 'kadr.appTip.v1';
/** How many projects the copy of all of them held when it was saved (SW-A-22); none: no such copy yet. */
const ALL_COPIED_KEY = 'kadr.allCopied';
/** The buttons moved to the bottom (release 2 of Ч4): said once, where they were, to someone who knew them there (rule Ж1). */
const MOVED_KEY = 'kadr.homeMoved.v1';
/**
 * How long the list and a new project wait for the browser's storage before the person hears why nothing happens
 * (D-15). It can stop answering: a Kadr page frozen in Safari's cache with a write open held it (D-14, fixed). The
 * list still comes in if the storage answers later.
 */
const STORAGE_WAIT_MS = 10_000;
const seenKey = (key: string) => { try { return localStorage.getItem(key) !== null; } catch { return true; } };
const setKey = (key: string) => { try { localStorage.setItem(key, '1'); } catch { /* said again next time */ } };

type BackupOffer = {
  blob: Blob;
  fileName: string;
  release?: () => void;
  projects?: number;
  partial: boolean;
  offerFile: typeof offerFile;
};

export function Home() {
  const desktop = useMedia(`${DESKTOP_EDITOR} and (pointer: fine)`);
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const [naming, setNaming] = useState<ProjectMeta | null>(null);
  const [name, setName] = useState('');
  const [asked, setAsked] = useState<ProjectMeta | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [movedSeen, setMovedSeen] = useState(() => seenKey(MOVED_KEY));
  const root = useRef<HTMLElement>(null);
  const backupUnlock = useRef<(() => void) | null>(null);
  const pendingBackup = useRef<BackupOffer | null>(null);
  const [backupRetry, setBackupRetry] = useState(false);
  const [backupSharing, setBackupSharing] = useState(false);
  useEffect(() => () => {
    pendingBackup.current?.release?.();
    pendingBackup.current = null;
    backupUnlock.current?.();
    backupUnlock.current = null;
  }, []);
  useHoldUpdates(!!busy);
  const toast = useEditor((s) => s.toast);
  const noted = (name: string, note: ImportNote) => toast(importNoteText(name, note), 'info', 10_000);
  const { locale, setLocale } = useLocale();
  // What the door finds out after the first look (V-199): storage that refuses, an encoder that takes no size.
  const [refused, setRefused] = useState<'storage' | 'encoder' | null>(null);
  const supported = browserSupported() && !refused;

  // Safari's 7-day rule (docs/12 §1.3 item 4): a site not on the Home Screen loses its data after a week away. The app
  // on the Home Screen has its own storage, so what was made in Safari does not appear there (audit V-164): the advice
  // comes before the first project, when nothing is left behind, and with projects it says how many stay in Safari and
  // that a backup moves one. Dismissed with no projects ('0'), it is said once more, in full, when there is one to lose.
  const [keepTipSeen, setKeepTipSeen] = useState(() => { try { return localStorage.getItem(KEEP_TIP_KEY); } catch { return '1'; } });
  // Not in an app's built-in browser: it has no "Add to Home Screen", and the notice there says to leave it (audit V-203).
  const inAppNotice = useInAppNotice();
  const kept = projects?.length ?? 0;
  // Closed with projects, it keeps their number: it comes once more if there is still no copy of all of them and there
  // are twice as many now — the work to lose has grown (the lead). After that, never ('done').
  const [allCopied, setAllCopied] = useState(() => { try { return localStorage.getItem(ALL_COPIED_KEY); } catch { return null; } });
  const closedWith = keepTipSeen && /^[1-9]\d*$/.test(keepTipSeen) ? Number(keepTipSeen) : 0;
  const keepTip = IOS && !IN_APP && !standalone() && !busy && projects !== null && (
    keepTipSeen === null || (keepTipSeen === '0' && kept > 0) || (closedWith > 0 && allCopied === null && kept >= 2 * closedWith));
  // The person who followed the advice and finds the app empty (audit V-164): their projects are in Safari's storage,
  // not gone; the copy of all of them saved there comes in with «Восстановить копию» in the dock.
  const [appTipSeen, setAppTipSeen] = useState(() => { try { return localStorage.getItem(APP_TIP_KEY) === '1'; } catch { return true; } });
  const appTip = IOS && standalone() && !busy && projects !== null && projects.length === 0 && !appTipSeen;
  const dismissAppTip = () => { try { localStorage.setItem(APP_TIP_KEY, '1'); } catch { /* shown again next time */ } setAppTipSeen(true); };
  // Whether the browser keeps this site's data for good (V-223): null until it says, or when it cannot. Asked to once
  // there is a project (db.ts keepProjects). Only Safari away from the Home Screen deletes a site's data after 7 days
  // of use without a visit: a line under Home says so while the data is not kept for good. On the iPhone it stays when
  // the card above has been dismissed, and is not said beside it (U).
  const [keptForGood, setKeptForGood] = useState<boolean | null>(null);
  useEffect(() => { void storageKept().then(setKeptForGood); }, []);
  useEffect(() => { if (kept) void keepProjects().then((yes) => { if (yes) setKeptForGood(true); }); }, [kept]);
  const mayLose = WEBKIT && !IN_APP && !standalone() && keptForGood === false && projects !== null && !keepTip;
  const dismissKeepTip = () => {
    const seen = !kept ? '0' : closedWith ? 'done' : String(kept);
    try { localStorage.setItem(KEEP_TIP_KEY, seen); } catch { /* shown again next time */ }
    setKeepTipSeen(seen);
    track('keep_tip_dismissed', { projects: kept });
  };

  // Once a page load, when nothing here or in another tab is working: media left behind by what never finished.
  useEffect(() => {
    if (swept) return;
    swept = true;
    const timer = setTimeout(() => {
      void othersWorking().then(async (busyElsewhere) => {
        if (busyElsewhere || updatesHeld()) return;
        const n = await collectOrphans();
        if (n) track('orphans_collected', { n });
      }).catch((e) => console.warn('could not tidy the stored media', e));
    }, 4000);
    return () => clearTimeout(timer);
  }, []);

  const route = useStartRoute();
  const offered = useInstall();
  const install = IN_APP ? null : offered; // a built-in browser installs nothing, whatever it announces (audit V-203)
  const refresh = () => listProjects().then(setProjects).catch((e) => toast(errorMessage(e), 'error'));
  useEffect(() => {
    // The first read of the list: storage that refuses it (turned off, a private window of an old browser) cannot keep a
    // project either, and is said at the door, not after the person has edited (V-199).
    listProjects().then(setProjects, (e: unknown) => { console.warn('the storage refuses the project list', e); setRefused('storage'); });
    let gone = false;
    void encodesAnySize().then((ok) => { if (!gone && ok === false) setRefused((r) => r ?? 'encoder'); });
    return () => { gone = true; };
  }, []);
  useEffect(() => {
    if (projects !== null || refused) return;
    const timer = setTimeout(() => toast(t('Your projects are not loading: the browser’s storage does not answer. Close other Chetko tabs and reload the page.'), 'error'), STORAGE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [projects, refused]);
  useEffect(() => { if (isTask(route ?? undefined)) track('deeplink_task', { task: route! }); }, [route]);

  /** Media in → a vertical project → the task's tool (shared by the reel card, task links and the share target). */
  async function fromFiles(files: File[], task: TaskId | null, name: string) {
    const { importFiles } = await import('../engine/importer');
    const onError = (n: string, e: unknown) => toast(`${n}: ${errorMessage(e)}`, 'error');
    setBusy(t('Adding {i} of {n}…', { i: 1, n: files.length }));
    try {
      const assets = await importFiles(files, onError, (i, n) => setBusy(t('Adding {i} of {n}…', { i: i + 1, n })), noted);
      if (assets.length) await openWithTask(projectFromAssets(name, assets), task);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  }

  async function startTask(task: TaskId, fromLink = false) {
    const spec = TASKS[task];
    track(fromLink ? 'deeplink_started' : 'task_started', { task });
    if (!spec.accept) {
      await openWithTask({ ...createProject(t(spec.title), '9:16'), nameIsSuggested: true }, task);
      return;
    }
    const accept = spec.accept;
    await held(async () => {
      const files = await pickFiles(accept);
      if (files.length) await fromFiles(files, task, t(spec.title));
    });
  }

  // Android "Share → Kadr": the files are waiting in the cache.
  useEffect(() => {
    if (route !== 'share') return;
    history.replaceState(null, '', location.pathname + location.hash); // drop ?shared=N
    void held(async () => { // #/share counts as work too (main.tsx): no new version until the files are in a project
      const shared = await takeSharedFiles();
      if (!shared) return;
      const { files, clear } = shared;
      track('share_target_received', { files: files.length, kinds: [...new Set(files.map((f) => f.type.split('/')[0]))].join(',') });
      if (files.length) await fromFiles(files, null, t('Shared video'));
      else { history.replaceState(null, '', location.pathname); toast(t('Nothing to add was shared')); }
      await clear();
    }).catch((e) => toast(errorMessage(e), 'error'));
  }, [route]);

  /** The next number no project has: after a delete, «Project 2» was made beside the «Project 2» still there, two rows
   *  nobody could tell apart, whose backups took one file name (SW-D-2). */
  function freeName() {
    const taken = new Set(projects?.map((m) => m.name));
    let n = (projects?.length ?? 0) + 1;
    while (taken.has(t('Project {n}', { n }))) n++;
    return t('Project {n}', { n });
  }

  async function create(aspect: AspectId) {
    const p = createProject(freeName(), aspect);
    p.nameIsSuggested = true;
    try {
      await within(saveProject(p), STORAGE_WAIT_MS, () => { throw new Error(t('the browser’s storage does not answer')); });
    } catch (e) {
      toast(t('Could not create the project: {error}', { error: errorMessage(e) }), 'error');
      return;
    }
    track('project_created', { aspect });
    open(p.id);
  }

  async function sample() {
    setBusy(t('Creating a sample project on your device…'));
    try {
      const { createSampleProject } = await import('../engine/sample');
      const p = await createSampleProject();
      await saveProject(p);
      track('sample_created');
      open(p.id);
    } catch (e) {
      toast(t('Could not create the sample: {error}', { error: errorMessage(e) }), 'error');
    } finally {
      setBusy(null);
    }
  }

  async function restore() {
    const [file] = await pickFiles('.kadr,.zip,application/zip', false);
    if (!file) return;
    setBusy(t('Restoring the backup…'));
    try {
      const { importBackups } = await import('../engine/backup');
      const { projects, dropped } = await importBackups(file);
      track('backup_restored', { projects: projects.length });
      if (dropped) toast(t('Some parts of the backup could not be restored: {n}', { n: dropped }));
      // One project opens, as before; a copy of every project (SW-A-22) is listed here, each under its own name.
      if (projects.length === 1) open(projects[0].id);
      else { toast(t('Projects restored: {n}', { n: projects.length })); await refresh(); }
    } catch (e) {
      toast(t('Could not restore: {error}', { error: errorMessage(e) }), 'error');
    } finally {
      setBusy(null);
    }
  }

  function finishBackup() {
    backupUnlock.current?.();
    backupUnlock.current = null;
    if (!root.current) return;
    setBusy(null);
    setBackupRetry(false);
    setBackupSharing(false);
  }

  async function offerBackup(backup: BackupOffer) {
    setBackupSharing(true);
    try {
      // Called before any await in the retry handler so Safari sees the new tap.
      const offered = await backup.offerFile(backup.blob, backup.fileName, backup.release, { retainOnRefusal: true });
      if (offered === 'refused') {
        if (!root.current) { backup.release?.(); finishBackup(); return; }
        pendingBackup.current = backup;
        setBackupSharing(false);
        setBackupRetry(true);
        return;
      }
      if (offered === 'saved' && !backup.partial) {
        if (backup.projects !== undefined) {
          const count = String(backup.projects);
          try { localStorage.setItem(ALL_COPIED_KEY, count); } catch { /* the advice may come once more */ }
          if (root.current) setAllCopied(count);
        }
        track('backup_saved', { mb: Math.round(backup.blob.size / 1e6), ...(backup.projects === undefined ? {} : { projects: backup.projects }) });
      }
    } catch (e) {
      if (root.current) toast(t('Could not save the backup: {error}', { error: errorMessage(e) }), 'error');
    }
    finishBackup();
  }

  function retryBackup() {
    const backup = pendingBackup.current;
    if (!backup) return;
    pendingBackup.current = null;
    void offerBackup(backup);
  }

  function cancelBackup() {
    const backup = pendingBackup.current;
    if (!backup) return;
    pendingBackup.current = null;
    backup.release?.();
    finishBackup();
  }

  /** With no selection, one archive moves every project from Safari to the Home Screen (SW-A-22). */
  async function packBackup(m?: ProjectMeta) {
    if (backupUnlock.current) return;
    backupUnlock.current = holdUpdates();
    setBusy(m ? t('Packing “{name}”…', { name: m.name }) : t('Packing every project…'));
    try {
      const [{ exportBackup, exportAllBackup }, { offerFile }] = await Promise.all([import('../engine/backup'), import('../engine/save')]);
      const selected = m ? [m] : projects ?? [];
      const all = (await Promise.all(selected.map((meta) => loadProject(meta.id)))).filter((p): p is Project => !!p);
      if (!root.current) { finishBackup(); return; }
      if (m && !all.length) {
        toast(t('Could not read “{name}” for the backup.', { name: m.name }), 'error');
        finishBackup();
        return;
      }
      const skipped = selected.length - all.length;
      const { blob, missing, release } = await (m ? exportBackup(all[0]) : exportAllBackup(all));
      if (!root.current) { release?.(); finishBackup(); return; }
      setBusy(null);
      if (skipped) toast(t('{n} projects could not be read and are missing from the backup.', { n: skipped }), 'error', 10_000);
      if (missing) toast(m
        ? t('{n} media files of this project are missing from this device, so they are not in the backup.', { n: missing })
        : t('{n} media files are missing from this device, so they are not in the backup.', { n: missing }), 'error', 10_000);
      const fileName = m ? `${m.name.replace(/[^\p{L}\p{N}\-_ ]/gu, '').trim() || 'project'}.kadr` : t('Chetko — all projects.kadr');
      await offerBackup({ blob, fileName, release, offerFile, projects: m ? undefined : all.length, partial: !!(missing || skipped) });
    } catch (e) {
      if (root.current) toast(t('Could not save the backup: {error}', { error: errorMessage(e) }), 'error');
      finishBackup();
    }
  }

  async function fromTemplate(tpl: TemplateSpec) {
    const files = await pickFiles(tpl.music === 'none' ? 'video/*,image/*' : 'video/*,image/*,audio/*');
    const { importFiles } = await import('../engine/importer');
    if (!files.length) return;
    const musicFiles = files.filter((f) => f.type.startsWith('audio/'));
    const visualFiles = files.filter((f) => !musicFiles.includes(f));
    if (visualFiles.length < tpl.visuals[0]) { toast(t('{name} needs at least {n} photos or videos', { name: t(tpl.name), n: tpl.visuals[0] }), 'error'); return; }
    if (tpl.music === 'required' && !musicFiles.length) { toast(t('{name} needs a music file too. Select it together with your photos.', { name: t(tpl.name) }), 'error'); return; }
    setBusy(t('Building “{name}”…', { name: t(tpl.name) }));
    try {
      const onError = (name: string, e: unknown) => toast(`${name}: ${errorMessage(e)}`, 'error');
      const visuals = await importFiles(visualFiles.slice(0, tpl.visuals[1]), onError, undefined, noted);
      const [music] = tpl.music === 'none' ? [] : (await importFiles(musicFiles.slice(0, 1), onError)).filter((a) => a.hasAudio);
      if (visuals.length < tpl.visuals[0] || (tpl.music === 'required' && !music)) return;
      const assets = music ? [...visuals, music] : visuals;
      let p = createProject(t(tpl.name), tpl.aspect);
      p.nameIsSuggested = true;
      p.assets = Object.fromEntries(assets.map((a) => [a.id, a]));
      let beats: number[] | undefined;
      if (tpl.id === 'beat' && music) {
        const { detectBeats } = await import('../engine/analysis');
        const grid = await detectBeats(p, music.id, () => undefined, new AbortController().signal);
        if (grid) { beats = grid.times; p.assets[music.id] = { ...music, beats: grid }; }
        else toast(t('No steady beat found, clips are cut evenly instead'));
      }
      p = produce(p, (d) => buildTemplate(d, tpl.id, visuals, music, beats, t));
      await saveProject(p);
      track('template_used', { id: tpl.id, visuals: visuals.length, music: !!music });
      open(p.id);
    } catch (e) {
      toast(t('Could not build the template: {error}', { error: errorMessage(e) }), 'error');
    } finally {
      setBusy(null);
    }
  }

  async function rename(m: ProjectMeta, to: string) {
    const fresh = to.trim();
    if (!fresh) return;
    setNaming(null);
    const p = await loadProject(m.id);
    if (p) {
      const renamed = { ...p, name: fresh };
      delete renamed.nameIsSuggested;
      await saveProject(renamed);
      void refresh();
    }
  }

  async function remove(m: ProjectMeta) {
    setDeleting(true); // the question waits: a second tap must not delete twice, nor «Отмена» pretend to stop it
    try {
      await deleteProject(m.id);
      toast(t('“{name}” is deleted', { name: m.name }));
    } catch (e) { toast(t('Could not delete the project: {error}', { error: errorMessage(e) }), 'error'); }
    // The question closes after the row is gone, so the focus goes to what is left (Confirm's afterClose), not to nothing.
    await refresh();
    setDeleting(false);
    setAsked(null);
  }

  // Someone who knew the buttons at the top is told once where they went; a first visit never saw them there.
  useEffect(() => { if (projects !== null && !projects.length && !movedSeen) { setKey(MOVED_KEY); setMovedSeen(true); } }, [projects, movedSeen]);
  const dismissMoved = () => { setKey(MOVED_KEY); setMovedSeen(true); };
  const movedNote = !movedSeen && !!projects?.length && !busy;

  // Renaming is typing: the name is in the field and selected, ready to be written over.
  useEffect(() => {
    if (!naming) return;
    const input = root.current?.querySelector<HTMLInputElement>('.ck-home-form input');
    input?.focus({ preventScroll: true });
    input?.select();
  }, [naming]);

  // What the Home Screen gives (the owner: Safari's bars take the screen while editing; SW-U-18) and how. With projects
  // the steps come in the order that keeps them: a copy first, then the icon, then the copy opened in the app — the
  // Home Screen app has its own storage (V-164), and someone who added the icon first found it empty. With projects it
  // stands after them, so the list is not pushed off the screen (the art director, Ж2).
  const how = t('⋯ → Share → Add to Home Screen');
  const homeTip = keepTip && (
    <div className="ck-home-card ck-home-tip" role="note" aria-labelledby="home-tip">
      <h2 id="home-tip" className="ck-home-tip-title">{t('Edit full screen')}</h2>
      <p className="ck-home-tip-text">{t('From the Home Screen, Chetko opens without Safari’s bars, and iPhone does not erase your projects after 7 days away.')}</p>
      {kept === 0 ? <p className="ck-home-tip-how">{how}</p> : (
        <>
          <p className="ck-home-tip-how">{t('Projects from Safari do not move to the app by themselves. Move them:')}</p>
          <ol className="ck-home-tip-steps">
            <li>{t('Save a backup of all projects.')}<Button icon={<Download aria-hidden />} onClick={() => void packBackup()}>{t('Save a backup')}</Button></li>
            <li>{how}</li>
            <li>{t('In the app, tap “Restore backup”.')}</li>
          </ol>
        </>
      )}
      <div className="ck-home-tip-acts"><Button variant="plain" onClick={dismissKeepTip}>{t('Got it')}</Button></div>
    </div>
  );

  // Someone coming back sees their work first; the first visit starts with what can be made (audit V-187).
  const yours = (
    <section className="ck-home-section" aria-labelledby="home-yours">
      <h2 id="home-yours" className="ck-home-title">{t('Your projects')}{!!projects?.length && <span className="ck-home-count">{projects.length}</span>}</h2>
      {projects === null ? <p className="ck-home-dim">{t('Loading…')}</p> : projects.length === 0 ? (
        <Empty title={t('No projects yet')}>{t('Start a new one or try the sample.')}</Empty>
      ) : (
        <ul className="ck-home-list">
          {projects.map((m) => (
            <li key={m.id}>
              <ProjectRow title={m.name} meta={`${formatTime(m.duration, false)}, ${new Date(m.updatedAt).toLocaleDateString()}, ${t('saved')}`}
                thumb={m.thumb ? <img src={m.thumb} alt="" /> : <span />} aspect={frame(m.aspect)} onOpen={() => open(m.id)} openLabel={t('Open {name}', { name: m.name })} hooks={{ row: 'project-card', open: 'project-open' }}
                actions={<>
                  <IconButton label={t('Save a backup of {name}', { name: m.name })} onClick={() => void packBackup(m)}><Download aria-hidden /></IconButton>
                  <IconButton label={t('Rename {name}', { name: m.name })} onClick={() => { setName(m.name); setNaming(m); }}><Pencil aria-hidden /></IconButton>
                  <IconButton label={t('Delete {name}', { name: m.name })} danger onClick={() => setAsked(m)}><Trash2 aria-hidden /></IconButton>
                </>} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  const aspects = (Object.keys(ASPECTS) as AspectId[]).map((a) => {
    const [w, h] = ASPECTS[a];
    return (
      <button key={a} type="button" className="ck-home-aspect aspect-card" onClick={() => { setPicking(false); void create(a); }}>
        <span className="ck-home-aspect-shape" style={{ aspectRatio: `${w} / ${h}` }} aria-hidden />
        <b>{a}</b>
        <small>{t(ASPECT_HINT[a])}</small>
      </button>
    );
  });

  const creationActions = (desktop: boolean) => (
    <section className={desktop ? 'ck-home-actions' : 'ck-home-dock'} aria-label={t('Start a project')}>
      {busy ? <p className="ck-home-busy" role="status">{busy}</p> : (
        <>
          <Button variant="primary" size={desktop ? undefined : 'large'} disabled={!supported} icon={<Plus aria-hidden />}
            onClick={() => { dismissMoved(); setPicking(true); }}>{t('New project')}</Button>
          <div className="ck-home-alt">
            {desktop && <Button disabled={!supported} icon={<FileUp aria-hidden />} onClick={() => void held(async () => {
              const files = await pickFiles('video/*,image/*,audio/*');
              if (files.length) await fromFiles(files, null, freeName());
            })}>{t('Import files')}</Button>}
            <Button disabled={!supported} icon={<Sparkles aria-hidden />} onClick={() => void sample()}>{t('Try a sample')}</Button>
            {desktop && kept > 0 && <Button icon={<Download aria-hidden />} onClick={() => void packBackup()}>{t('Save a backup')}</Button>}
            <Button icon={<ArchiveRestore aria-hidden />} onClick={() => void held(restore)}>{t('Restore backup')}</Button>
          </div>
        </>
      )}
    </section>
  );

  return (
    <main
      className="ck ck-home" ref={root}
      // Files dropped on Home start a project (V-148): an iPhone never lists Kadr under «Share», but a video dragged out of
      // Photos into Safari arrives whole as a drop, the way Android's «Share → Kadr» hands one over.
      onDragOver={(e) => { if (supported && !busy && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDropping(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDropping(false); }}
      onDrop={(e) => {
        e.preventDefault();
        setDropping(false);
        const files = Array.from(e.dataTransfer.files);
        if (!files.length || busy) return;
        track('home_drop_received', { files: files.length, kinds: [...new Set(files.map((f) => f.type.split('/')[0]))].join(',') });
        void held(() => fromFiles(files, null, freeName()));
      }}
    >
      <div className="ck-home-in">
        <header className="ck-home-head">
          <span className="ck-home-logo" aria-hidden />
          <h1 className="ck-home-name ck-wm" aria-label={t('Chetko')}>
            {locale === 'ru' ? <span aria-hidden>Ч<span className="ck-yo">е</span>тко</span> : 'Chetko'}
          </h1>
          <div className="ck-home-lang">
            <Segments label={t('Language')} items={[{ id: 'en', label: 'EN' }, { id: 'ru', label: 'RU' }]} value={locale} onChange={(l) => setLocale(l as typeof locale)} />
          </div>
        </header>
        <p className="ck-home-note"><Lock aria-hidden />{t('Edit videos right in your browser.')} {t('Your media stays on this device unless you choose server processing.')}</p>
        <div className="ck-home-start">
          {creationActions(true)}
          {install && !busy && (
            <div className="ck-home-install">
              <p className="ck-home-dim ck-home-share-tip">{t('Installed, Chetko shows up in “Share” in your gallery: send a video straight to the editor.')}</p>
              <Button icon={<Download aria-hidden />} onClick={() => void install()}>{t('Install Chetko')}</Button>
            </div>
          )}
        </div>

        {inAppNotice.shown && <InAppNotice onDismiss={inAppNotice.dismiss} />}

        {!supported && (
          <div className="banner error ck-banner" role="alert">
            <CircleAlert aria-hidden />{refused === 'storage'
              ? t('This browser cannot keep projects: its storage for sites is turned off. Open Chetko in a regular window, or allow site data in the settings.')
              : t('This browser can’t edit video yet. Use a current Chrome, Edge or Safari 26+ (iPhone: iOS 26+).')}
          </div>
        )}

        {isTask(route ?? undefined) && !busy && (
          <section className="ck-home-card ck-home-task task-banner" aria-label={t(TASKS[route as TaskId].title)}>
            <b>{t(TASKS[route as TaskId].title)}</b>
            <div className="ck-home-task-acts">
              <Button variant="primary" disabled={!supported} onClick={() => void startTask(route as TaskId, true)}>
                {TASKS[route as TaskId].accept ? t('Choose a video') : t('Open')}
              </Button>
              <Button onClick={() => { location.hash = ''; }}>{t('Not now')}</Button>
            </div>
          </section>
        )}

        {!!projects?.length && yours}

        {!busy && !isTask(route ?? undefined) && (
          <button type="button" className="ck-home-card ck-home-reel" disabled={!supported} onClick={() => void startTask('reel')}>
            <Clapperboard aria-hidden />
            <span><b>{t('Reel in 1 tap')}</b><small>{t('Pick a video of you talking: pauses and “um”s go, captions, zooms and music come.')}</small></span>
            <ChevronRight className="ck-home-go" aria-hidden />
          </button>
        )}

        {movedNote && (
          <div className="ck-home-moved" role="note">
            <p>{t('The “New project”, “Try a sample” and “Restore backup” buttons are now at the bottom ↓')}</p>
            <Button variant="plain" onClick={dismissMoved}>{t('Got it')}</Button>
          </div>
        )}

        {kept === 0 && homeTip}
        {appTip && (
          <div className="ck-home-card ck-home-tip" role="note" aria-labelledby="home-app-tip">
            <h2 id="home-app-tip" className="ck-home-tip-title">{t('Projects from Safari')}</h2>
            <p className="ck-home-tip-text">{t('They stayed in Safari. Open Chetko there, save a backup of all projects, then tap “Restore backup” below ↓')}</p>
            <div className="ck-home-tip-acts"><Button variant="plain" onClick={dismissAppTip}>{t('Got it')}</Button></div>
          </div>
        )}

        {kept > 0 && homeTip}

        <section className="ck-home-section" aria-labelledby="home-templates">
          <h2 id="home-templates" className="ck-home-title">{t('Start from a template')}</h2>
          <div className="ck-home-templates">
            {TEMPLATES.map((tpl) => {
              const summary = desktop ? DESKTOP_TEMPLATE_SUMMARIES[tpl.id] : undefined;
              const artStyle = {
                aspectRatio: ASPECTS[tpl.aspect].join(' / '),
                backgroundImage: desktop ? `url("${DESKTOP_TEMPLATE_POSTERS[tpl.id]}")` : undefined,
              };
              return (
                <button key={tpl.id} type="button" className="ck-home-template template-card" disabled={!supported || !!busy}
                  title={summary ? t(tpl.description) : undefined} onClick={() => void held(() => fromTemplate(tpl))}>
                  <span className="ck-home-template-preview" data-aspect={tpl.aspect} aria-hidden>
                    <span className={`ck-home-art ck-art-${tpl.id}`} style={artStyle} />
                  </span>
                  <b>{t(tpl.name)}</b>
                  <small>{t(summary ?? tpl.description)}</small>
                </button>
              );
            })}
          </div>
        </section>

        {!projects?.length && yours}

        <footer className="ck-home-foot home-foot">{/* home-foot: the iPhone script and the smoke test read the version here */}
          {mayLose && (
            <p className="ck-home-foot-keep">
              {IOS ? t('Safari may delete projects if Chetko is not opened for 7 days. Add Chetko to the Home Screen or save a backup.')
                : t('Safari may delete projects if Chetko is not opened for 7 days. Add Chetko to the Dock or save a backup.')}
            </p>
          )}
          {t('Projects and media are stored in this browser.')} {t('Chetko')} v{__APP_VERSION__}
          {STAGE && <b className="ck-home-stage" data-stage={STAGE}>{' · '}{STAGE}{BUILD_SHA && ` · ${BUILD_SHA}`}</b>}{/* the candidate's mark (lib/stage.ts) */}
          {' · '}<a href={`${locale}/privacy/`}>{t('Privacy')}</a>{' · '}<a href={`${locale}/licenses/`}>{t('Licenses')}</a>
          {sinkConfig() && <>{' · '}<StatsSwitch /></>}
        </footer>
      </div>

      {creationActions(false)}

      <Sheet open={picking && !busy} title={t('Frame format')} closeLabel={t('Close')} closeIcon={<X aria-hidden />} onClose={() => setPicking(false)}>
        <div className="ck-home-aspects">{aspects}</div>
      </Sheet>
      <Sheet open={!!naming} title={t('Rename')} closeLabel={t('Close')} closeIcon={<X aria-hidden />} onClose={() => setNaming(null)}>
        <form className="ck-home-form" onSubmit={(e) => { e.preventDefault(); if (naming) void rename(naming, name); }}>
          <Field label={t('Project name')} value={name} onChange={setName} maxLength={80} count countLabel={(n, max) => t('{n} of {max} characters', { n, max })} enterKeyHint="done"
            error={name.trim() ? undefined : t('Write at least one letter: the name is how you find a project in the list.')} />
          <Button variant="primary" type="submit" disabled={!name.trim()}>{t('Save')}</Button>
        </form>
      </Sheet>
      <Confirm open={!!asked} title={t('Delete “{name}”?', { name: asked?.name ?? '' })}
        text={t('Its video and edits will be removed from this device. They cannot be brought back.')}
        confirmLabel={t('Delete')} cancelLabel={t('Cancel')} busy={deleting ? t('Deleting…') : undefined} onCancel={() => setAsked(null)} onConfirm={() => { if (asked) void remove(asked); }}
        afterClose={() => root.current?.querySelector<HTMLElement>('.ck-project-open') ?? [...root.current?.querySelectorAll<HTMLElement>(':is(.ck-home-dock, .ck-home-actions) .ck-primary') ?? []].find((button) => button.getClientRects().length)} />
      <Confirm open={backupRetry} title={t('Backup ready to save')}
        text={t('The menu did not open: tap the button again.')} confirmLabel={t('Save / Share')} cancelLabel={t('Cancel')}
        confirmVariant="primary" busy={backupSharing ? t('Opening the save menu…') : undefined}
        onCancel={cancelBackup} onConfirm={retryBackup} />
      {dropping && <div className="drop-hint ck-drop">{t('Drop videos, photos or music to start a project')}</div>}
    </main>
  );
}

/**
 * Explicit consent for first-party counts, alongside the Privacy link.
 */
function StatsSwitch() {
  const [on, setOn] = useState(statsOptedIn);
  useEffect(() => {
    const sync = () => setOn(statsOptedIn());
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={t('Anonymous statistics')} className="ck-home-foot-switch"
      onClick={() => setOn(setStatsOptIn(!on))}>
      {on ? t('Anonymous statistics: on') : t('Anonymous statistics: off')}
    </button>
  );
}
