import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProject, createVideoClip } from '../core/defaults';
import { mainTrack } from '../core/timeline';
import type { Asset } from '../core/types';
import type { Transcript } from '../engine/captions';
import { editor } from '../state/store';
import { DEFAULT_REEL, makeReel, undoReel } from './autoreel';

const { device, server, downloadMusic } = vi.hoisted(() => ({ device: vi.fn(), server: vi.fn(), downloadMusic: vi.fn() }));
vi.mock('../engine/captions', () => ({ transcribeProject: device, transcribeProjectOnServer: server }));
vi.mock('../engine/media', () => ({
  MediaError: class extends Error {},
  PEAKS_PER_SEC: 50,
  waveform: () => new Float32Array(500).fill(0.5),
}));
vi.mock('../engine/player', () => ({ player: { pause: vi.fn(), seek: vi.fn() } }));
vi.mock('../lib/wakeLock', () => ({ keepAwake: () => vi.fn() }));
vi.mock('./actions', () => ({
  loadManifest: async () => ({ tracks: [{ mood: 'calm', duration: 10, title: 'Track' }] }),
  downloadLibraryTrack: downloadMusic,
}));

const options = { ...DEFAULT_REEL, pauses: false, zoom: false, music: null };
const transcript: Transcript = {
  language: 'russian', detected: false, engine: 'ru', unreadable: [], speech: [[0, 3]], ranges: null,
  words: [{ text: 'Привет', t0: 0.1, t1: 0.4 }, { text: 'эм', t0: 1.1, t1: 1.3 }, { text: 'друзья!', t0: 2, t1: 2.5 }],
};
function open(duration = 10) {
  const p = createProject('Example', '9:16');
  const a: Asset = { id: 'a', name: 'Example', kind: 'video', duration, hasAudio: true, width: 1080, height: 1920, mime: 'video/mp4', size: 42 };
  p.assets[a.id] = a;
  mainTrack(p).clips.push(createVideoClip(a));
  editor().open(p);
  return p;
}

beforeEach(() => {
  server.mockReset().mockResolvedValue(transcript);
  device.mockReset().mockResolvedValue(transcript);
  downloadMusic.mockReset();
});
afterEach(() => editor().close());

it('recognizes once and uses the same server transcript for the three speech edits', async () => {
  const p = open();
  const r = await makeReel(options, vi.fn(), new AbortController(), 'upload');
  expect(server).toHaveBeenCalledExactlyOnceWith(p, expect.any(Function), expect.any(AbortSignal), null);
  expect(device).not.toHaveBeenCalled();
  expect(r).toMatchObject({ words: 2, fillers: 1, hook: 'Привет друзья!', steps: 3 });
  expect(r.result.tracks.flatMap((track) => track.clips).filter((clip) => clip.kind === 'text' || clip.kind === 'caption'))
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'text', fitLongWords: true }),
      expect.objectContaining({ kind: 'caption', fitLongWords: true }),
    ]));
  expect(editor().project).toBe(r.result);
  expect(undoReel(r)).toBe(true);
  expect(editor().project).toBe(p);
  editor().redo();
  expect(editor().project).not.toBe(p);
});

it('keeps the normal model choice and download consent on the device', async () => {
  const p = open();
  const consent = { ask: vi.fn() };
  const ac = new AbortController();
  await makeReel({ ...options, model: 'auto', language: 'english' }, vi.fn(), ac, { device: consent });
  expect(device).toHaveBeenCalledExactlyOnceWith(p, 'auto', 'english', expect.any(Function), ac.signal, consent);
  expect(server).not.toHaveBeenCalled();
});

it('skips speech-dependent edits when the server finds no speech', async () => {
  const p = open();
  server.mockResolvedValue({ ...transcript, words: [], speech: [] });
  const r = await makeReel(options, vi.fn(), new AbortController(), 'upload');
  expect(r).toMatchObject({ noSpeech: true, words: 0, fillers: 0, hook: null, steps: 0 });
  expect(editor().project).toBe(p);
});

it('rejects overlong projects and never silently falls back after a server error', async () => {
  open(601);
  await expect(makeReel(options, vi.fn(), new AbortController(), 'upload')).rejects.toThrow('10 minutes');
  expect(server).not.toHaveBeenCalled();
  const p = open();
  server.mockRejectedValue(new Error('Busy'));
  await expect(makeReel(options, vi.fn(), new AbortController(), 'upload')).rejects.toThrow('Busy');
  expect(device).not.toHaveBeenCalled();
  expect(editor().project).toBe(p);
});

it('cancels while music is pending without publishing a partial reel or changing undo/redo', async () => {
  const p = open();
  editor().commit((d) => { d.name = 'Edited'; });
  editor().undo();
  const history = editor().future;
  const ac = new AbortController();
  downloadMusic.mockImplementation(async () => {
    expect(editor().project).toBe(p);
    ac.abort();
  });
  await expect(makeReel({ ...options, music: 'calm' }, vi.fn(), ac, 'upload')).rejects.toHaveProperty('name', 'AbortError');
  expect(downloadMusic).toHaveBeenCalledOnce();
  expect(editor().project).toBe(p);
  expect(editor().future).toBe(history);
});

it('aborts on changes to the open project and does not undo unrelated changes', async () => {
  open();
  server.mockImplementation(async () => {
    editor().commit((d) => { d.name = 'Other edit'; });
    return transcript;
  });
  const ac = new AbortController();
  await expect(makeReel(options, vi.fn(), ac, 'upload')).rejects.toHaveProperty('name', 'AbortError');
  expect(ac.signal.aborted).toBe(true);
  expect(editor().project?.name).toBe('Other edit');
  expect(editor().past).toHaveLength(1);
});

it('keeps the prior reel if a replacement is cancelled and refuses to undo later edits', async () => {
  const p = open();
  const r = await makeReel(options, vi.fn(), new AbortController(), 'upload');
  const ac = new AbortController();
  device.mockImplementation(async (project: unknown) => {
    expect(project).toBe(p);
    ac.abort();
    return transcript;
  });
  await expect(makeReel(options, vi.fn(), ac, { device: { ask: vi.fn() } }, r)).rejects.toHaveProperty('name', 'AbortError');
  expect(editor().project).toBe(r.result);
  editor().commit((d) => { d.name = 'Later edit'; });
  expect(undoReel(r)).toBe(false);
  expect(editor().project?.name).toBe('Later edit');
});
