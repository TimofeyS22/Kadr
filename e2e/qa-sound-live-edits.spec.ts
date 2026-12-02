import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { audits, exportAs, fx, importFiles, newProject, selectClip, tool } from './qa-platform-kit';
import { compareSound } from './soundMatch';
import { exportedSound, playPreviewSound, tapPreviewSound } from './soundPreview';

audits();
test.use({ bypassCSP: true, serviceWorkers: 'block' });

for (const kind of ['volume', 'visual'] as const) test(`an original AAC ${kind} edit during Play preserves PCM phase and continuity (Q-22, Q-23)`, async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const source = info.outputPath('speech-loop.m4a');
  const pcm = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', fx('speech_en.mp4'),
    '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1']);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', 'pipe:0',
    '-af', `aloop=loop=-1:size=${pcm.length / 2}`, '-t', '12', '-c:a', 'aac', '-b:a', '160k', source], { input: pcm });

  await tapPreviewSound(page);
  await newProject(page);
  await importFiles(page, 'Audio', [source]);
  const clip = page.locator('.tl-row.audio .clip');
  await expect(clip).toHaveCount(1);
  if (kind === 'visual') {
    const close = page.getByRole('button', { name: 'Close tools' });
    if (await close.isVisible()) await close.click();
    await importFiles(page, 'Media', ['photo.png']);
    const photo = page.locator('.tl-row.main .clip');
    await expect(photo).toHaveCount(1);
    await selectClip(page, photo);
  } else await selectClip(page, clip);
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  let edit!: Promise<number>;
  const { played, rate } = await playPreviewSound(page, info, async () => {
    edit = (async () => {
      // Only a UI trigger. The actual change point is fitted from the recorded PCM below.
      await expect.poll(async () => Number((await page.locator('.time b').textContent())?.split(':').at(-1))).toBeGreaterThanOrEqual(kind === 'visual' ? 2 : 3);
      await expect(pause).toBeVisible();
      if (kind === 'visual') {
        const mirror = tool(page, 'Mirror');
        await expect(mirror).toHaveAttribute('aria-pressed', 'false');
        await mirror.click();
        await expect(mirror).toHaveAttribute('aria-pressed', 'true');
        await expect(pause).toBeVisible();
        return 1;
      }
      await tool(page, 'Volume').click();
      const slider = page.getByRole('slider', { name: 'Volume', exact: true });
      await expect(slider).toHaveAttribute('aria-valuenow', '1');
      await slider.press('PageDown');
      await expect(slider).not.toHaveAttribute('aria-valuenow', '1');
      const volume = Number(await slider.getAttribute('aria-valuenow'));
      expect(volume).toBeGreaterThan(0);
      expect(volume).toBeLessThan(1);
      await expect(pause).toBeVisible();
      await page.getByRole('button', { name: 'Done' }).click();
      return volume;
    })();
    void edit.catch(() => undefined);
  });
  const volume = await edit;
  const reference = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);

  // Local fits reveal a restart that returns on a different source sample, even if it is short.
  const preEnd = kind === 'visual' ? 1.4 : 2.4;
  const pre = compareSound(played, reference.subarray(0, Math.round(preEnd * rate)), rate, [['pre-edit', 0.25, preEnd - 0.4]]);
  const after = 7 * rate;
  const post = compareSound(played.subarray(after), reference.subarray(after), rate, [['post-edit', 0.25, 3]]);
  const change = Math.round(preEnd * rate), end = 7 * rate;
  // Fit a single gain step at integer sample precision. Every frame on both sides still contributes to the error.
  let score = 0;
  let minScore = 0;
  let cut = change;
  for (let i = change; i < end; i++) {
    const heard = played[pre.best + i];
    const y = reference[i];
    score += (heard - y / volume) ** 2 - (heard - y) ** 2;
    if (score < minScore) { minScore = score; cut = i + 1; }
  }

  let residual = 0, expectedEnergy = 0;
  const quiet: number[] = [];
  const block = Math.round(0.02 * rate);
  for (let i = change; i + block <= end; i += block) {
    let heardEnergy = 0, wantEnergy = 0;
    for (let j = i; j < i + block; j++) {
      const expected = reference[j] / (j < cut ? volume : 1);
      const heard = played[pre.best + j];
      residual += (heard - expected) ** 2;
      wantEnergy += expected ** 2;
      heardEnergy += heard ** 2;
    }
    expectedEnergy += wantEnergy;
    if (wantEnergy > block * 0.01 ** 2 && heardEnergy < 0.01 * wantEnergy) quiet.push(i / rate);
  }
  const normalized = Math.sqrt(residual / expectedEnergy);
  const signature = { volume, gainStepSec: kind === 'visual' ? null : cut / rate, phaseBefore: pre.best, phaseAfter: post.best, rmsResidual: normalized, quiet };
  await info.attach('live-edit.json', { body: JSON.stringify(signature), contentType: 'application/json' });
  console.log(`Live AAC ${kind} (${info.project.name}): ${JSON.stringify(signature)}\n${pre.rows.join('\n')}\n${post.rows.join('\n')}`);
  expect(played.length - pre.best, 'the measured Play reaches the end').toBeGreaterThan(reference.length - rate / 2);
  expect.soft(Math.abs(pre.stats[0].gain * volume - 1), 'level before the edit').toBeLessThan(0.03);
  expect.soft(Math.abs(post.stats[0].gain - 1), 'level after the edit').toBeLessThan(0.03);
  expect.soft(pre.stats[0].rest, 'PCM before the edit').toBeLessThan(0.06);
  expect.soft(post.stats[0].rest, 'PCM after the edit').toBeLessThan(0.06);
  expect.soft(Math.abs(post.best - pre.best), 'the edit keeps the source phase to one sample').toBeLessThanOrEqual(1);
  expect.soft(quiet, 'the transition contains no 20 ms dropout').toEqual([]);
  expect.soft(normalized, kind === 'visual' ? 'PCM stays continuous through the visual edit' : 'all PCM across the transition agrees with a single gain change').toBeLessThan(0.06);
});
