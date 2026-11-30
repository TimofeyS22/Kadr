import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { unzipSync } from 'fflate';
import type { Project } from '../src/core/types';
import { switchableNetwork } from './network';
import { audits, decodeErrors, expectedConsole, exportAs, importFiles, probe, rmsDb, samples, selectClip, sheet, storedProject, tool } from './qa-platform-kit';

audits();
test.use({ serviceWorkers: 'allow' });

test('enhanced voice survives a ZIP restore and processes a fresh clip offline (Q-22)', async ({ page, context, baseURL, browserName }, info) => {
  test.setTimeout(120_000);
  test.skip(!baseURL?.startsWith('http://'), 'the network is taken away through a local proxy (e2e/network.ts)');
  expectedConsole(/Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|WebKit encountered an internal error|Load failed|FetchEvent/);
  const net = await switchableNetwork(baseURL!);
  try {
    await page.goto(net.url);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    const beginProject = async () => {
      await page.getByRole('button', { name: 'New project' }).click();
      await page.locator('.aspect-card', { hasText: '9:16' }).click();
    };
    await beginProject();

    const clip = page.locator('.tl-row.audio .clip').first();
    const savedAudio = async () => (await storedProject<Project>(page))?.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'audio');
    const exportAudio = () => exportAs(page, info, 'Audio', { loudness: false });
    const enhance = async () => {
      await selectClip(page, clip);
      await tool(page, 'Volume').click();
      const control = sheet(page).getByRole('switch', { name: 'Enhance voice' });
      await control.check();
      await expect(control).toBeChecked();
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await expect.poll(async () => {
        const saved = await savedAudio();
        return { enhance: saved?.enhance, derived: !!saved?.audioAssetId };
      }).toEqual({ enhance: true, derived: true });
      return (await savedAudio())!;
    };

    await importFiles(page, 'Audio', ['noisy_en.m4a']);
    await expect(clip).toBeVisible();
    const plain = samples(await exportAudio());
    const original = await enhance();
    const onlineFile = await exportAudio();
    const online = samples(onlineFile);
    expect(online.length).toBe(plain.length);
    expect(rmsDb(online, 0.5, 5)).toBeGreaterThan(-40);
    let energy = 0, difference = 0;
    for (let i = 0; i < online.length; i++) {
      energy += online[i] ** 2;
      difference += (online[i] - plain[i]) ** 2;
    }
    const plainResidual = Math.sqrt(difference / energy);
    expect(plainResidual, 'the exported enhancement differs from the plain export').toBeGreaterThan(0.2);

    const name = await page.getByRole('textbox', { name: 'Project name' }).inputValue();
    await page.getByRole('button', { name: 'Back to projects' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: `Save a backup of ${name}`, exact: true }).click();
    const archive = info.outputPath('enhanced.kadr');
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
      const saved = await savedAudio();
      return saved?.enhance && !!saved.audioAssetId && saved.assetId !== original.assetId && saved.audioAssetId !== original.audioAssetId;
    }).toBe(true);

    const checkExport = async (what: string) => {
      const file = await exportAudio();
      expect(decodeErrors(file)).toBe('');
      expect(probe(file)).toEqual(probe(onlineFile));
      const offline = samples(file);
      expect(offline.length).toBe(online.length);
      const changed = offline.reduce((n, value, i) => n + Number(value !== online[i]), 0);
      expect(changed, what).toBe(0);
      return offline.length;
    };
    const restoredSamples = await checkExport('the offline restored clip preserves the processed PCM');

    // A fresh offline project has no derived asset and starts at the same playhead position as the online project.
    await page.getByRole('button', { name: 'Back to projects' }).click();
    await beginProject();
    await importFiles(page, 'Audio', ['noisy_en.m4a']);
    await expect(clip).toBeVisible();
    await expect.poll(async () => {
      const saved = await savedAudio();
      return saved && !saved.enhance && !saved.audioAssetId;
    }).toBe(true);
    const fresh = await enhance();
    expect(fresh.start).toBe(original.start);
    expect(entries[`media/${fresh.assetId}`]).toBeUndefined();
    expect(entries[`media/${fresh.audioAssetId}`]).toBeUndefined();
    const freshSamples = await checkExport('real offline reprocessing matches the online enhancement');
    console.log(`Processed backup (${info.project.name}): plain residual ${plainResidual.toFixed(3)}, restored ${restoredSamples} and freshly processed ${freshSamples} identical PCM samples offline`);
  } finally {
    await context.setOffline(false);
    await net.close();
  }
});
