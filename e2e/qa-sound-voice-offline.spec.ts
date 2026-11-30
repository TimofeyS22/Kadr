import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { unzipSync } from 'fflate';
import type { Project } from '../src/core/types';
import { switchableNetwork } from './network';
import { audits, decodeErrors, expectedConsole, exportAs, importFiles, probe, rmsDb, samples, selectClip, sheet, storedProject, tool } from './qa-platform-kit';

audits();
test.use({ serviceWorkers: 'allow' });

test('Deep voice survives undo, redo and offline backup restore (Q-23)', async ({ page, context, baseURL, browserName }, info) => {
  test.setTimeout(120_000);
  test.skip(!baseURL?.startsWith('http://'), 'the network is taken away through a local proxy (e2e/network.ts)');
  expectedConsole(/Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|WebKit encountered an internal error|Load failed|FetchEvent/);
  const net = await switchableNetwork(baseURL!);
  try {
    await page.goto(net.url);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await page.getByRole('button', { name: 'New project' }).click();
    await page.locator('.aspect-card', { hasText: '9:16' }).click();
    await importFiles(page, 'Audio', ['speech_en.mp4']);
    const clip = page.locator('.tl-row.audio .clip').first();
    await expect(clip).toBeVisible();

    const exportAudio = () => exportAs(page, info, 'Audio', { loudness: false });
    const plain = samples(await exportAudio());
    await selectClip(page, clip);
    await tool(page, 'Voice').click();
    const deep = sheet(page).getByRole('radio', { name: 'Deep', exact: true });
    await deep.click();
    await expect(deep).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Done' }).click();
    const savedAudio = async () => (await storedProject<Project>(page))?.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'audio');
    const soundSettings = async () => {
      const audio = await savedAudio();
      return { voice: audio?.voice, derived: audio?.audioAssetId, key: audio?.audioKey };
    };
    await expect.poll(async () => (await soundSettings()).derived).toBeTruthy();
    const original = (await savedAudio())!;
    const processed = { voice: 'deep', derived: original.audioAssetId, key: original.audioKey };
    expect(await soundSettings()).toEqual(processed);

    const onlineFile = await exportAudio();
    const online = samples(onlineFile);
    expect(online.length).toBe(plain.length);
    expect(rmsDb(online, 0.5, 5), 'the processed export contains audible speech').toBeGreaterThan(-40);
    let energy = 0;
    let difference = 0;
    for (let i = 0; i < online.length; i++) {
      energy += online[i] ** 2;
      difference += (online[i] - plain[i]) ** 2;
    }
    const plainResidual = Math.sqrt(difference / energy);
    expect(plainResidual, 'the stated effect changes the exported PCM').toBeGreaterThan(0.2);

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(soundSettings).toEqual({ voice: undefined, derived: undefined, key: undefined });
    const undone = samples(await exportAudio());
    expect(undone.length).toBe(plain.length);
    expect(undone.reduce((n, value, i) => n + Number(value !== plain[i]), 0), 'Undo restores the original PCM').toBe(0);
    await page.getByRole('button', { name: 'Redo', exact: true }).click();
    await expect.poll(soundSettings).toEqual(processed);

    const name = await page.getByRole('textbox', { name: 'Project name' }).inputValue();
    await page.getByRole('button', { name: 'Back to projects' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: `Save a backup of ${name}`, exact: true }).click();
    const archive = info.outputPath('deep.kadr');
    await (await download).saveAs(archive);
    const entries = unzipSync(readFileSync(archive));
    expect(entries[`media/${original.assetId}`]?.byteLength).toBeGreaterThan(0);
    expect(entries[`media/${original.audioAssetId}`]?.byteLength).toBeGreaterThan(0);

    net.off();
    if (browserName === 'chromium') await context.setOffline(true);
    await page.reload();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Restore backup' }).click();
    await (await chooser).setFiles(archive);
    await expect(clip).toBeVisible();
    await expect.poll(async () => {
      const restored = await savedAudio();
      return restored?.voice === 'deep' && restored.audioKey === original.audioKey && !!restored.audioAssetId
        && restored.assetId !== original.assetId && restored.audioAssetId !== original.audioAssetId;
    }).toBe(true);
    await page.reload();
    await expect(clip).toBeVisible();
    await selectClip(page, clip);
    await tool(page, 'Voice').click();
    await expect(deep).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Done' }).click();
    const offlineFile = await exportAudio();
    expect(decodeErrors(offlineFile)).toBe('');
    expect(probe(offlineFile)).toEqual(probe(onlineFile));
    const offline = samples(offlineFile);
    expect(offline.length).toBe(online.length);
    const changed = offline.reduce((n, value, i) => n + Number(value !== online[i]), 0);
    console.log(`Voice persistence (${info.project.name}): ${offline.length} PCM samples, ${changed} changed offline, plain residual ${plainResidual.toFixed(3)}`);
    expect(changed, 'offline export preserves the effect sample for sample').toBe(0);
  } finally {
    await context.setOffline(false);
    await net.close();
  }
});
