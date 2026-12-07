// A backup says when it is not whole (audit V-236).
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../storage/db', () => ({
  openMedia: async (id: string) => (id === 'gone' ? undefined : new Blob([id])),
  deleteBlob: vi.fn(), putBlob: vi.fn(), putCopy: vi.fn(), saveProject: vi.fn(),
}));
vi.mock('./importer', () => ({ ensureRoom: vi.fn() }));
vi.mock('./media', () => ({ MediaError: class extends Error {} }));
vi.mock('./opfs', () => ({ diskFile: async () => null }));

import { Zip, ZipPassThrough, strToU8, zipSync } from 'fflate';
import { captionSource } from '../core/captions';
import { createAudioClip, createProject, createVideoClip } from '../core/defaults';
import { insertMain, placeClip } from '../core/timeline';
import { SCHEMA_VERSION, type Asset } from '../core/types';
import { putBlob, putCopy } from '../storage/db';
import { exportAllBackup, exportBackup, importBackup, importBackups } from './backup';
import { saveProject } from '../storage/db';
import { zipEntries } from './zipread';

const video = (id: string): Asset => ({ id, kind: 'video', name: id, mime: 'video/mp4', size: 1, duration: 3, width: 16, height: 9, hasAudio: false });

describe('exportBackup', () => {
  it('counts the media it could not find', async () => {
    const p = createProject('a', '9:16');
    for (const id of ['here', 'gone']) { p.assets[id] = video(id); insertMain(p, createVideoClip(p.assets[id], 0), 0); }
    const { blob, missing } = await exportBackup(p);
    expect(missing).toBe(1);
    expect(blob.size).toBeGreaterThan(0);
  });
});

describe('importBackup', () => {
  // On Safari a stored Blob cut out of the picked backup came back as the whole backup: every restored file was the
  // zip, and nothing played (SW-A-4). What goes to storage is a copy of each file's own bytes.
  it('stores each file of the backup as a copy of its own bytes, never as the slice of the backup', async () => {
    const p = createProject('a', '9:16');
    for (const id of ['one', 'two']) { p.assets[id] = video(id); insertMain(p, createVideoClip(p.assets[id], 0), 0); }
    const parts: Uint8Array[] = [];
    const zip = new Zip((err, data) => { if (err) throw err; parts.push(data); });
    const add = (name: string, bytes: Uint8Array) => { const e = new ZipPassThrough(name); zip.add(e); e.push(bytes, true); };
    add('project.json', strToU8(JSON.stringify(p)));
    add('media/one', strToU8('the bytes of the first video'));
    add('media/two', strToU8('and those of the second one'));
    zip.end();
    const { project } = await importBackup(new Blob(parts as BlobPart[]));
    expect(vi.mocked(putBlob)).not.toHaveBeenCalled();
    const copies = await Promise.all(vi.mocked(putCopy).mock.calls.map(async ([id, blob, type]) => [project.assets[id]?.name, await blob.text(), type]));
    expect(copies).toEqual([['one', 'the bytes of the first video', 'video/mp4'], ['two', 'and those of the second one', 'video/mp4']]);
  });
});

it('restores archives with invalid schema numbers within a bounded worker run', async () => {
  // A synchronous migration loop cannot be interrupted by Vitest's own test timeout.
  const cli = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli, 'run', 'src/engine/backup.test.ts', '--pool=threads', '--maxWorkers=1',
    '--testNamePattern', '^version guard worker checks actual archives$',
  ], { timeout: 12_000, env: { ...process.env, KADR_BACKUP_VERSION_WORKER: '1' } });
  expect(stdout).toMatch(/1 passed/);
}, 15_000);

it.skipIf(process.env.KADR_BACKUP_VERSION_WORKER !== '1')('version guard worker checks actual archives', async () => {
  const project = createProject('Legacy schema', '9:16');
  const backup = (version: string) => {
    // Keep the JSON spelling: JSON.stringify maps non-finite values to null.
    const json = JSON.stringify({ ...project, version: null }).replace('"version":null', `"version":${version}`);
    return new Blob([zipSync({ 'project.json': strToU8(json) })]);
  };
  for (const version of ['1', '0', '-0.5', '-1e309', '-1e12']) {
    const { project: restored } = await importBackup(backup(version));
    expect(restored.version).toBe(SCHEMA_VERSION);
    expect(restored.name).toBe('Legacy schema (restored)');
  }
  for (const future of [String(SCHEMA_VERSION + 1), '1e309']) {
    await expect(importBackup(backup(future))).rejects.toThrow(/newer version/);
  }
});

// A Kadr on the Home Screen keeps its own storage, apart from Safari's: its projects get there through one file with
// every project (SW-A-22, the owner's iPhone, 2026-11-23).
describe('a backup of every project', () => {
  const two = () => {
    const a = createProject('Trip', '9:16'), b = createProject('Talk', '16:9');
    for (const [p, id] of [[a, 'sea'], [a, 'song'], [b, 'face'], [b, 'song']] as const) { p.assets[id] = video(id); insertMain(p, createVideoClip(p.assets[id], 0), 0); }
    return [a, b];
  };

  it('is one zip with each project under projects/<n>/ and a file two projects share once', async () => {
    const { blob, missing } = await exportAllBackup(two());
    expect(missing).toBe(0);
    const names = (await zipEntries(blob)).map((e) => e.name).sort();
    expect(names).toEqual(['media/face', 'media/sea', 'media/song', 'projects/0/project.json', 'projects/1/project.json']);
  });

  it('comes back as every project, each with new ids, and the shared file stored once for both', async () => {
    vi.mocked(putCopy).mockClear();
    vi.mocked(saveProject).mockClear();
    const { blob } = await exportAllBackup(two());
    const { projects, dropped } = await importBackups(blob);
    expect(dropped).toBe(0);
    expect(projects.map((p) => p.name)).toEqual(['Trip (restored)', 'Talk (restored)']);
    expect(vi.mocked(saveProject)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(putCopy)).toHaveBeenCalledTimes(3);
    const [trip, talk] = projects;
    expect(Object.keys(trip.assets)).not.toContain('sea'); // new ids: a restore never overwrites
    const song = (p: typeof trip) => Object.values(p.assets).find((x) => x.name === 'song')!.id;
    expect(song(trip)).toBe(song(talk));
    expect(trip.tracks.flatMap((t) => t.clips)).toHaveLength(2);
    expect(talk.tracks.flatMap((t) => t.clips)).toHaveLength(2);
  });

  it('a backup of one project is still project.json, and the one-project restore still reads it', async () => {
    const [a] = two();
    const { blob } = await exportBackup(a);
    expect((await zipEntries(blob)).map((e) => e.name)).toContain('project.json');
    const { project } = await importBackup(blob);
    expect(project.name).toBe('Trip (restored)');
    expect((await importBackups(blob)).projects).toHaveLength(1);
  });

  it('says so when there is nothing to save', async () => {
    await expect(exportAllBackup([])).rejects.toThrow();
  });
});

it('retains the identity of generated sound effects through a backup without dropping their clips', async () => {
  const p = createProject('Narration with a chime', '9:16');
  const narration: Asset = { ...video('narration'), hasAudio: true };
  const effect: Asset = { ...video('effect'), kind: 'audio', name: 'Chime.wav', mime: 'audio/wav', width: 0, height: 0, hasAudio: true, soundEffect: true };
  const picked: Asset = { ...effect, id: 'picked', soundEffect: undefined };
  for (const asset of [narration, effect, picked]) p.assets[asset.id] = asset;
  insertMain(p, createVideoClip(narration, 0), 0);
  placeClip(p, createAudioClip(effect, 0));
  placeClip(p, createAudioClip(picked, 0));

  const { blob, missing } = await exportBackup(p);
  expect(missing).toBe(0);
  const { project: restored, dropped } = await importBackup(blob);
  expect(dropped).toBe(0);
  expect(restored.tracks.flatMap((t) => t.clips)).toHaveLength(3);
  const generated = Object.values(restored.assets).find((a) => a.soundEffect);
  expect(generated?.name).toBe('Chime.wav');
  expect(captionSource(restored).tracks.flatMap((t) => t.clips)).toHaveLength(2);
});


it('keeps template background music identifiable after a backup even with ducking off', async () => {
  const p = createProject('Narration with backing music', '9:16');
  const narration: Asset = { ...video('narration'), hasAudio: true };
  const music: Asset = { ...video('music'), kind: 'audio', name: 'Backing.wav', mime: 'audio/wav', width: 0, height: 0, hasAudio: true, backgroundMusic: true };
  p.assets = { narration, music };
  insertMain(p, createVideoClip(narration, 0), 0);
  placeClip(p, createAudioClip(music, 0));

  const { blob, missing } = await exportBackup(p);
  expect(missing).toBe(0);
  const { project: restored, dropped } = await importBackup(blob);
  expect(dropped).toBe(0);
  expect(restored.tracks.flatMap((t) => t.clips)).toHaveLength(2);
  expect(captionSource(restored).tracks.flatMap((t) => t.clips)).toHaveLength(1);
});
