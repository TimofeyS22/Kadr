// What the preview plays is what the file has, for processed sound (QA matrix Q-22, Q-23 — docs/11 §3.2): «Enhance
// voice» or «Reduce background noise» on one clip and the «Deep» voice effect on another, together.
// The preview is tapped on the audio thread, as in «WYSIWYG for sound» (e2e/editor.spec.ts). The check proves it can
// fail: the same preview against a file without the processing is far off.
import { expect, test, type Page } from '@playwright/test';
import { tapPreviewSound, playPreviewSound, exportedSound } from './soundPreview';
import type { Project } from '../src/core/types';
import { switchableNetwork } from './network';
import { compareSound } from './soundMatch';
import { audits, decodeErrors, expectedConsole, exportAs, importFiles, newProject, probe, rmsDb, samples, selectClip, sheet, storedProject, tool } from './qa-platform-kit';


audits();
// The tap is test equipment: WebKit loads its worklet from a routed URL the app's CSP would refuse (as in editor.spec).
test.use({ bypassCSP: true, serviceWorkers: 'block' });

for (const [processing, label] of [['Enhance voice', 'enhanced voice'], ['Reduce background noise', 'noise reduction']] as const) {
  test(`${label} under a «Deep» voice: the preview plays the processed sound the file has, at its time and level (Q-22, Q-23)`, async ({ page }, info) => {
    test.setTimeout(600_000);
    await tapPreviewSound(page);
    await newProject(page);
    await importFiles(page, 'Audio', ['noisy_en.m4a']); // 7.9 s of speech in noise; on an empty project it keeps its length
    const noisy = page.locator('.tl-row.audio .clip').first();
    await expect(noisy).toHaveCount(1);
    await selectClip(page, noisy);
    await tool(page, 'Volume').click();
    await page.getByRole('switch', { name: processing }).check();
    await expect(page.getByRole('switch', { name: processing })).toBeChecked({ timeout: 180_000 });
    await page.getByRole('button', { name: 'Done' }).click();
    await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = 0; });
    const close = page.getByRole('button', { name: 'Close tools' });
    if (await close.isVisible()) await close.click();
    await importFiles(page, 'Media', ['speech_en.mp4']); // 5.9 s of speech
    const speech = page.locator('.tl-row.main .clip').first();
    await expect(speech).toHaveCount(1);
    await selectClip(page, speech);
    await tool(page, 'Voice').click();
    await sheet(page).getByRole('radio', { name: 'Deep', exact: true }).click();
    await expect(sheet(page).getByRole('radio', { name: 'Deep', exact: true })).toHaveAttribute('aria-checked', 'true', { timeout: 180_000 });
    await page.getByRole('button', { name: 'Done' }).click();
    if (await close.isVisible()) await close.click();

    const { played, rate } = await playPreviewSound(page, info);
    // Both processed sounds play together over the 5.9 s of speech (the file is as long as the video).
    const windows = [[`Deep speech over ${label}`, 0.2, 2.8], ['…and on to the end of the speech', 2.8, 5.5]] as const;
    const processed = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
    const same = compareSound(played, processed, rate, windows);
    console.log(`WYSIWYG processed sound (${info.project.name}): ${same.header}\n${same.rows.join('\n')}`);
    expect(played.length - same.best, 'the preview played to the end').toBeGreaterThan(processed.length - rate / 2);
    expect.soft(same.drops, 'the sound starts with the picture and plays without dropouts').toEqual([]);
    for (const { name, gain, rest } of same.stats) {
      expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
      expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
    }
    // The measure tells processed from plain: undo both, and the file no longer matches what was played.
    await page.getByRole('button', { name: 'Undo' }).click();
    await page.getByRole('button', { name: 'Undo' }).click();
    const plain = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
    const other = compareSound(played, plain, rate, windows);
    console.log(`…against the plain file: ${other.rows.join(' | ')}`);
    expect(Math.min(...other.stats.map((s) => s.rest)), 'the plain file is far from the processed preview').toBeGreaterThan(0.2);
  });
}

async function applyVoiceEffect(page: Page, effect: string) {
  await selectClip(page, page.locator('.tl-row.audio .clip').first());
  await tool(page, 'Voice').click();
  const choice = sheet(page).getByRole('radio', { name: effect, exact: true });
  await choice.click();
  await expect(choice).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Done' }).click();
}

test('Deep on the same enhanced clip plays the complete processed chain (Q-22, Q-23)', async ({ page }, info) => {
  test.setTimeout(360_000);
  await tapPreviewSound(page);
  await newProject(page);
  await importFiles(page, 'Audio', ['noisy_en.m4a']);
  const clip = page.locator('.tl-row.audio .clip').first();
  await expect(clip).toBeVisible();
  await selectClip(page, clip);
  await tool(page, 'Volume').click();
  const enhance = page.getByRole('switch', { name: 'Enhance voice' });
  await enhance.check();
  await expect(enhance).toBeChecked({ timeout: 180_000 });
  await page.getByRole('button', { name: 'Done' }).click();
  await applyVoiceEffect(page, 'Deep');
  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();

  await expect.poll(async () => {
    const p = await storedProject<Project>(page);
    const audio = p?.tracks.flatMap((track) => track.clips).find((candidate) => candidate.kind === 'audio');
    if (!audio) return null;
    const stages = p.assets[audio.assetId]?.derived;
    const chain = [stages?.denoise, stages?.enhance, stages?.voice?.evdeep];
    return {
      stages: new Set(chain.filter((id) => id && p.assets[id])).size,
      attached: Boolean(audio.audioAssetId && audio.audioAssetId === chain.at(-1)),
    };
  }).toEqual({ stages: 3, attached: true });

  const { played, rate } = await playPreviewSound(page, info);
  const exportSound = async () => exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
  const processed = await exportSound();
  const windows = [['speech starts', 0.2, 1.8], ['middle of speech', 1.8, 3.6], ['end of speech', 3.6, 5.4]] as const;
  const same = compareSound(played, processed, rate, windows);
  console.log(`Three-stage voice (${info.project.name}): ${same.header}\n${same.rows.join('\n')}`);
  expect(played.length - same.best).toBeGreaterThan(processed.length - rate / 2);
  expect.soft(same.drops).toEqual([]);
  for (const { name, gain, rest, shiftMs } of same.stats) {
    expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
    expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
    expect.soft(Math.abs(shiftMs), `local timing, ${name}`).toBeLessThan(1);
  }
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  const withoutDeep = compareSound(played, await exportSound(), rate, windows);
  expect(Math.min(...withoutDeep.stats.map(({ rest }) => rest))).toBeGreaterThan(0.2);
});

for (const effect of ['Robot', 'Chipmunk']) {
  test(`voice DSP parity: ${effect} matches the exported audio (Q-23)`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await tapPreviewSound(page);
    await newProject(page);
    await importFiles(page, 'Audio', ['speech_en.mp4']);
    await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
    await applyVoiceEffect(page, effect);
    const close = page.getByRole('button', { name: 'Close tools' });
    if (await close.isVisible()) await close.click();

    const { played, rate } = await playPreviewSound(page, info);
    const exportSound = async () => exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
    const processed = await exportSound();
    const windows = [['start of the speech', 0.2, 2.8], ['rest of the speech', 2.8, 5.5]] as const;
    const same = compareSound(played, processed, rate, windows);
    console.log(`${effect} (${info.project.name}): ${same.header}\n${same.rows.join('\n')}`);
    expect(played.length - same.best).toBeGreaterThan(processed.length - rate / 2);
    expect.soft(same.drops).toEqual([]);
    for (const { name, gain, rest } of same.stats) {
      expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
      expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
    }
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    const plain = compareSound(played, await exportSound(), rate, windows);
    console.log(`${effect} against the plain file: ${plain.rows.join(' | ')}`);
    expect(Math.min(...plain.stats.map(({ rest }) => rest))).toBeGreaterThan(0.2);
  });
}

test.describe('first voice effect offline', () => {
  test.use({ bypassCSP: false, serviceWorkers: 'allow' });

  test('a new project applies its first voice effect and exports offline (Q-23)', async ({ page, context, baseURL, browserName }, info) => {
    test.setTimeout(120_000);
    test.skip(!baseURL?.startsWith('http://'), 'the network is taken away through a local proxy (e2e/network.ts)');
    expectedConsole(/Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|WebKit encountered an internal error|Load failed|FetchEvent/);
    const net = await switchableNetwork(baseURL!);
    try {
      await page.goto(net.url);
      await page.evaluate(async () => { await navigator.serviceWorker.ready; });
      await page.reload();
      await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
      net.off();
      if (browserName === 'chromium') await context.setOffline(true);
      await page.reload();
      await page.getByRole('button', { name: 'New project' }).click();
      await page.locator('.aspect-card', { hasText: '9:16' }).click();
      await importFiles(page, 'Audio', ['speech_en.mp4']);
      await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
      const savedAudio = async () => (await storedProject<Project>(page))?.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'audio');
      await expect.poll(async () => {
        const c = await savedAudio();
        return !!c && !c.voice && !c.audioAssetId;
      }).toBe(true);
      const exportAudio = () => exportAs(page, info, 'Audio', { loudness: false });
      const plainFile = await exportAudio();
      const plain = samples(plainFile);

      await applyVoiceEffect(page, 'Robot');
      await expect.poll(async () => {
        const c = await savedAudio();
        return { voice: c?.voice, derived: !!c?.audioAssetId };
      }).toEqual({ voice: 'robot', derived: true });
      const effectFile = await exportAudio();
      expect(decodeErrors(effectFile)).toBe('');
      expect(probe(effectFile)).toEqual(probe(plainFile));
      const processed = samples(effectFile);
      expect(processed.length).toBe(plain.length);
      expect(rmsDb(processed, 0.5, 5)).toBeGreaterThan(-40);
      let error = 0, energy = 0;
      for (let i = 0; i < processed.length; i++) {
        error += (processed[i] - plain[i]) ** 2;
        energy += processed[i] ** 2;
      }
      const residual = Math.sqrt(error / energy);
      console.log(`First offline voice (${info.project.name}): ${processed.length} PCM samples, plain residual ${residual.toFixed(3)}`);
      expect(residual).toBeGreaterThan(0.2);
    } finally {
      await context.setOffline(false);
      await net.close();
    }
  });
});
