import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { curveIntegral } from '../src/core/speed';
import { timelineTimeOf } from '../src/core/timeline';
import type { AudioClip, Project } from '../src/core/types';
import { audits, exportAs, fx, importFiles, newProject, putProject, selectClip, sheet, storedProject, tool } from './qa-platform-kit';
import { compareSound } from './soundMatch';
import { exportedSound, playPreviewSound, tapPreviewSound } from './soundPreview';

audits();
test.use({ bypassCSP: true, serviceWorkers: 'block' });

test('curved processed AAC preview and export agree across native window boundaries', async ({ page }, info) => {
  test.setTimeout(120_000);
  mkdirSync(info.outputDir, { recursive: true });
  const file = info.outputPath('speech.m4a');
  const duration = 24;
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-stream_loop', '5', '-i', fx('speech_en.mp4'),
    '-t', String(duration), '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'aac', '-b:a', '160k', file]);
  await page.addInitScript(() => {
    const decode = OfflineAudioContext.prototype.decodeAudioData;
    OfflineAudioContext.prototype.decodeAudioData = function (data, ...callbacks) {
      const probe = (window as unknown as { curveWindows?: number[] }).curveWindows;
      return decode.call(this, data, ...callbacks).then((decoded) => {
        probe?.push(decoded.duration);
        return decoded;
      });
    };
  });
  await tapPreviewSound(page);
  await newProject(page);
  await importFiles(page, 'Audio', [file]);
  const audio = page.locator('.tl-row.audio .clip');
  await expect(audio).toHaveCount(1);
  await selectClip(page, audio.first());
  await tool(page, 'Voice').click();
  const deep = sheet(page).getByRole('radio', { name: 'Deep', exact: true });
  await deep.click();
  await expect(deep).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Done' }).click();
  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();
  const firstSound = (p: Project) => p.tracks.flatMap((track) => track.clips).find((clip): clip is AudioClip => clip.kind === 'audio')!;
  await expect.poll(async () => firstSound(await storedProject<Project>(page))?.audioAssetId).toBeTruthy();
  await putProject<Project>(page, (p) => {
    const clip = firstSound(p);
    clip.curve = [1, 1.3, 1.7, 1.1, 1.4];
    clip.duration *= curveIntegral(clip.curve);
  });
  const p = await storedProject<Project>(page), clip = firstSound(p);
  expect(p.assets[clip.audioAssetId!]?.mime).toBe('audio/mp4');
  const { played, rate } = await playPreviewSound(page, info, () => page.evaluate(() => {
    (window as unknown as { curveWindows: number[] }).curveWindows = [];
  }));
  const batches = await page.evaluate(() => {
    const probe = (window as unknown as { curveWindows?: number[] });
    const batches = probe.curveWindows!;
    delete probe.curveWindows;
    return batches;
  });
  const exported = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
  const a = timelineTimeOf(clip, clip.in + 10), b = timelineTimeOf(clip, clip.in + 20);
  const same = compareSound(played, exported, rate, [
    ['opening', 0.25, 2.1], ['first native seam', a - 0.3, a + 0.3], ['second native seam', b - 0.3, b + 0.3],
  ]);
  console.log(`Curved AAC (${info.project.name}) windows ${batches}: ${same.header}\n${same.rows.join('\n')}`);
  expect(batches).toHaveLength(3);
  expect(Math.max(...batches)).toBeLessThan(10.15);
  expect(played.length - same.best).toBeGreaterThan(exported.length - rate / 2);
  expect(same.drops).toEqual([]);
  for (const { name, gain, rest } of same.stats) {
    expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
    expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
  }
});
