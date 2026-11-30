import { expect, test } from '@playwright/test';
import type { Project } from '../src/core/types';
import { switchableNetwork } from './network';
import { audits, decodeErrors, expectedConsole, exportAs, importFiles, probe, rmsDb, samples, selectClip, sheet, storedProject, tool } from './qa-platform-kit';

audits();
test.use({ serviceWorkers: 'allow' });

test('a saved Deep voice exports the same audio after an offline reload (Q-23)', async ({ page, context, baseURL, browserName }, info) => {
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
    await expect.poll(async () => {
      const saved = await storedProject<Project>(page);
      const audio = saved?.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'audio');
      return { effect: audio?.voice, derived: !!audio?.audioAssetId };
    }).toEqual({ effect: 'deep', derived: true });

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

    net.off();
    if (browserName === 'chromium') await context.setOffline(true);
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
