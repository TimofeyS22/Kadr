import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { createAudioClip, createProject, createTextClip } from '../src/core/defaults';
import type { Asset, Project } from '../src/core/types';
import { audits, exportAs, probe, rmsDb, samples, selectClip, storedProject, toastErrors, tool } from './qa-platform-kit';

audits({ quick: false });

async function restore(page: Page, info: TestInfo, project: Project, media: Record<string, Uint8Array> = {}) {
  const file = info.outputPath('settings.kadr');
  writeFileSync(file, zipSync({ ...media, 'project.json': strToU8(JSON.stringify(project)) }));
  await page.goto('./');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await (await chooser).setFiles(file);
  await expect(page.locator('.preview-canvas')).toBeVisible();
  return storedProject<Project>(page);
}

function wave(info: TestInfo, id: string, filter: string) {
  const file = info.outputPath(id + '.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', filter, '-t', '1', '-ar', '48000', '-ac', '1', file]);
  return readFileSync(file);
}

test('V-205 ZIP with an unknown voice plays the original sound', async ({ page }, info) => {
  const p = createProject('Unknown voice', '16:9');
  const audio: Asset = { id: 'source', kind: 'audio', name: 'source.wav', mime: 'audio/wav', duration: 1, size: 96_000, width: 0, height: 0, hasAudio: true };
  p.assets.source = audio;
  p.assets.derived = { ...audio, id: 'derived', name: 'derived.wav' };
  const clip = createAudioClip(audio);
  Object.assign(clip, { voice: 'unsupported-voice', audioAssetId: 'derived', audioKey: 'vunsupported-voice~2' });
  p.tracks.push({ id: 'audio', kind: 'audio', clips: [clip] });
  const restored = await restore(page, info, p, {
    'media/source': wave(info, 'source', 'sine=frequency=440:sample_rate=48000'),
    'media/derived': wave(info, 'derived', 'anullsrc=r=48000:cl=mono'),
  });
  const sound = restored.tracks.find((t) => t.kind === 'audio')?.clips[0];
  expect(sound?.kind).toBe('audio');
  if (sound?.kind !== 'audio') throw new Error('The restored audio clip is missing');
  expect.soft(sound).not.toHaveProperty('voice');
  expect(sound.audioKey).toBe('vunsupported-voice~2');
  expect(sound.audioAssetId).toBeTruthy();
  expect(sound.audioAssetId).not.toBe(sound.assetId);
  expect(restored.assets[sound.audioAssetId!]?.name).toBe('derived.wav');
  const file = await exportAs(page, info, 'Audio', { loudness: false });
  expect(probe(file).duration).toBeCloseTo(1, 1);
  expect(rmsDb(samples(file), 0.2, 0.8), 'the tone plays instead of the silent processed asset').toBeGreaterThan(-30);
});

test('V-205 ZIP drops a malformed fpsSet and keeps the chosen rate', async ({ page }, info) => {
  const p = createProject('Frame rate', '16:9');
  Object.assign(p.settings, { fps: 24, fpsSet: 'true' });
  p.tracks.push({ id: 'text', kind: 'overlay', clips: [{ ...createTextClip(0, 'Frame rate'), duration: 1 }] });
  const restored = await restore(page, info, p);
  expect.soft(restored.settings).not.toHaveProperty('fpsSet');
  expect(restored.settings.fps).toBe(24);
  const file = await exportAs(page, info, 'Video', { small: false });
  expect(probe(file).video).toMatchObject({ fps: 24, frames: 24 });
});

test('V-205 ZIP repairs an old attachment using its existing processing cache', async ({ page }, info) => {
  const p = createProject('Old attachment', '16:9');
  const audio: Asset = { id: 'source', kind: 'audio', name: 'source.wav', mime: 'audio/wav', duration: 1, size: 96_000, width: 0, height: 0, hasAudio: true };
  p.assets.source = { ...audio, derived: { sync: 2, denoise: 'clean', pitch: { dp2: 'old-pitch' } } };
  p.assets.clean = { ...audio, id: 'clean', name: 'clean.wav' };
  p.assets['old-pitch'] = { ...audio, id: 'old-pitch', name: 'old-pitch.wav' };
  // The curve was removed and playback reset to 1×, but the old effect-only key still points to the pitch output.
  const clip = createAudioClip(audio);
  Object.assign(clip, { denoise: true, audioAssetId: 'old-pitch', audioKey: 'd~2' });
  p.tracks.push({ id: 'audio', kind: 'audio', clips: [clip] });
  await restore(page, info, p, {
    'media/source': wave(info, 'source', 'anullsrc=r=48000:cl=mono'),
    'media/clean': wave(info, 'clean', 'sine=frequency=440:sample_rate=48000'),
    'media/old-pitch': wave(info, 'old-pitch', 'anullsrc=r=48000:cl=mono'),
  });
  await expect.soft.poll(async () => {
    const saved = await storedProject<Project>(page);
    const restored = saved.tracks.find((t) => t.kind === 'audio')?.clips[0];
    if (restored?.kind !== 'audio') return null;
    const cache = saved.assets[restored.assetId]?.derived;
    return {
      key: restored.audioKey, cleanReused: restored.audioAssetId === cache?.denoise, sync: cache?.sync,
      oldPitchKept: cache?.pitch && !!saved.assets[cache.pitch.dp2], files: Object.keys(saved.assets).length,
    };
  }, { timeout: 5_000 }).toEqual({ key: 'd~3', cleanReused: true, sync: 2, oldPitchKept: true, files: 3 });
  const file = await exportAs(page, info, 'Audio', { loudness: false });
  expect(rmsDb(samples(file), 0.2, 0.8), 'the corrected cached tone plays instead of the old attachment').toBeGreaterThan(-30);
});

async function restoreCurveSound(page: Page, info: TestInfo) {
  const p = createProject('Curve sound', '16:9');
  const audio: Asset = { id: 'source', kind: 'audio', name: 'source.wav', mime: 'audio/wav', duration: 1, size: 96_000, width: 0, height: 0, hasAudio: true };
  p.assets.source = { ...audio, derived: { sync: 2, denoise: 'clean', pitch: { dp2: 'pitched' } } };
  p.assets.clean = { ...audio, id: 'clean', name: 'clean.wav' };
  p.assets.pitched = { ...audio, id: 'pitched', name: 'pitched.wav' };
  const clip = createAudioClip(audio);
  Object.assign(clip, { speed: 2, duration: 0.5, denoise: true, audioAssetId: 'pitched', audioKey: 'dp2~2' });
  p.tracks.push({ id: 'audio', kind: 'audio', clips: [clip] });
  await restore(page, info, p, {
    'media/source': wave(info, 'source', 'anullsrc=r=48000:cl=mono'),
    'media/clean': wave(info, 'clean', 'sine=frequency=440:sample_rate=48000'),
    'media/pitched': wave(info, 'pitched', 'sine=frequency=880:sample_rate=48000'),
  });
}

test('V-205 speed curve switches its cached sound in the same Undo step', async ({ page }, info) => {
  await restoreCurveSound(page, info);
  const check = async (curve: boolean) => {
    await expect.poll(async () => {
      const saved = await storedProject<Project>(page);
      const sound = saved.tracks.find((t) => t.kind === 'audio')?.clips[0];
      if (sound?.kind !== 'audio') return null;
      return { curve: !!sound.curve, key: sound.audioKey, asset: saved.assets[sound.audioAssetId ?? '']?.name, files: Object.keys(saved.assets).length };
    }, { timeout: 5_000 }).toEqual({
      curve, key: curve ? 'd~3' : 'dp2~2', asset: curve ? 'clean.wav' : 'pitched.wav', files: 3,
    });
  };
  const openSpeed = async () => {
    await selectClip(page, page.locator('.tl-row.audio .clip').first());
    await tool(page, 'Speed').click();
  };
  const done = () => page.getByRole('button', { name: 'Done', exact: true }).click();
  const history = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await check(false);
  await openSpeed();
  await page.getByRole('radio', { name: 'Curve', exact: true }).click();
  await check(true);
  await done();
  await history('Undo');
  await check(false);
  await history('Redo');
  await check(true);
  await openSpeed();
  await page.getByRole('radio', { name: 'Normal', exact: true }).click();
  await check(false);
  await done();
  await history('Undo');
  await check(true);
  await history('Redo');
  await check(false);
});

test.describe('sound job error presentation', () => {
  test.use({ serviceWorkers: 'block' });

  test('a late sound error after Cancel stays silent and a current failure is shown', async ({ page }, info) => {
    let release!: () => void;
    let requested!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const request = new Promise<void>((resolve) => { requested = resolve; });
    await page.route(/\/audiofx(?:-[^/?]+\.js|\.ts)(?:\?.*)?$/, async (route) => {
      requested();
      await held;
      await route.fulfill({
        contentType: 'text/javascript',
        body: 'export async function prepareClipSound() { throw new Error("held sound failure"); }',
      });
    }, { times: 1 });
    try {
      await restoreCurveSound(page, info);
      await selectClip(page, page.locator('.tl-row.audio .clip').first());
      await tool(page, 'Speed').click();
      const curve = page.getByRole('radio', { name: 'Curve', exact: true });
      await curve.click();
      await request;
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      release();

      // The mode buttons return when the rejected promise has passed through the job's catch and finally.
      await expect(curve).toBeVisible();
      await expect(page.getByRole('radio', { name: 'Normal', exact: true })).toBeChecked();
      expect(await toastErrors(page), 'the cancelled job did not show its error').toEqual([]);

      await curve.click();
      await expect(page.locator('.toast.error')).toContainText('Sound processing failed');
      expect(await toastErrors(page)).toHaveLength(1);
      await expect(page.getByRole('radio', { name: 'Normal', exact: true })).toBeChecked();
    } finally {
      release();
    }
  });
});
