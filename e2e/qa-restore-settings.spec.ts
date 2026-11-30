import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { createAudioClip, createProject, createTextClip } from '../src/core/defaults';
import type { Asset, Project } from '../src/core/types';
import { audits, exportAs, probe, rmsDb, samples, storedProject } from './qa-platform-kit';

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

test('V-205 ZIP with an unknown voice plays the original sound', async ({ page }, info) => {
  const p = createProject('Unknown voice', '16:9');
  const audio: Asset = { id: 'source', kind: 'audio', name: 'source.wav', mime: 'audio/wav', duration: 1, size: 96_000, width: 0, height: 0, hasAudio: true };
  p.assets.source = audio;
  p.assets.derived = { ...audio, id: 'derived', name: 'derived.wav' };
  const clip = createAudioClip(audio);
  Object.assign(clip, { voice: 'unsupported-voice', audioAssetId: 'derived', audioKey: 'vunsupported-voice~2' });
  p.tracks.push({ id: 'audio', kind: 'audio', clips: [clip] });
  const wave = (id: string, filter: string) => {
    const file = info.outputPath(id + '.wav');
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', filter, '-t', '1', '-ar', '48000', '-ac', '1', file]);
    return readFileSync(file);
  };
  const restored = await restore(page, info, p, {
    'media/source': wave('source', 'sine=frequency=440:sample_rate=48000'),
    'media/derived': wave('derived', 'anullsrc=r=48000:cl=mono'),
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
