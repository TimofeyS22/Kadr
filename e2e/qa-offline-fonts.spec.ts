// Offline, every face a text or caption style can pick is there from the first visit (D-16, the owner's choice of
// 2026-11-11): a style never used before is drawn with its own face, in the preview and in the file. Before, the
// service worker kept the interface's fonts up front and the others only once used, so offline they fell back to
// another face without a word, and the captions sheet asked for ~38 of them that had nowhere to come from.
import { expect, test } from '@playwright/test';
import { copyFileSync } from 'node:fs';
import path from 'node:path';
import type { Project } from '../src/core/types';
import { exportAs, meanAbsDiff, previewAt, probe, rgbOf, storedProject, worstBlock } from './qa-platform-kit';
import { switchableNetwork } from './network';

test.use({ serviceWorkers: 'allow' });

test('offline, every font a style can pick is there from the first visit (D-16)', async ({ page, context, baseURL, browserName }) => {
  test.skip(!!process.env.E2E_URL?.includes('localhost:51'), 'dev server has no service worker');
  test.skip(!baseURL?.startsWith('http://'), 'the network is taken away through a local proxy (e2e/network.ts)');
  const net = await switchableNetwork(baseURL!);
  await page.goto(net.url);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; }); // installed: its precache is complete
  await page.reload(); // controlled from now on
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  net.off();
  // Chromium also knows it is offline; WebKit's emulation would block more than a phone without a network does.
  if (browserName === 'chromium') await context.setOffline(true);
  const fonts = await page.evaluate(async () => {
    const urls = new Set<string>();
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of Array.from(rules)) {
        if (!(rule instanceof CSSFontFaceRule)) continue;
        for (const m of rule.style.getPropertyValue('src').matchAll(/url\("?([^")]+\.woff2)"?\)/g)) urls.add(new URL(m[1], sheet.href ?? location.href).href);
      }
    }
    const missing: string[] = [];
    await Promise.all([...urls].map(async (u) => {
      try { if (!(await fetch(u)).ok) missing.push(u); } catch { missing.push(u); }
    }));
    return { declared: urls.size, missing: missing.map((u) => u.split('/').pop()).sort() };
  });
  console.log(`faces declared ${fonts.declared}, missing offline ${fonts.missing.length} (${browserName})`);
  expect(fonts.declared, 'the faces the styles declare').toBeGreaterThan(100);
  expect(fonts.missing, 'faces that do not load without a network').toEqual([]);
  await context.setOffline(false);
  await net.close();
});


test('Q-18: an imported Cyrillic font draws the same photo after a reload without a network', async ({ page, context, baseURL, browserName, request }, info) => {
  test.skip(!baseURL?.startsWith('http://'), 'needs a local production build and the offline proxy');
  const source = await request.get('/src/engine/text.ts');
  test.skip(/javascript/.test(source.headers()['content-type'] ?? ''), 'the dev server has no production service worker');
  await page.addInitScript(() => {
    for (const [key, value] of Object.entries({ tips: '99', locale: 'en', 'iosFormatCard.v1': '1', 'hint.move': '1', 'undoMoved.v1': '1', exportPrefs: '{"quick":false}' })) {
      localStorage.setItem(`kadr.${key}`, value);
    }
    Object.defineProperty(navigator, 'canShare', { value: undefined });
  });
  const font = info.outputPath('CyrillicLobster.woff2');
  copyFileSync(path.join(import.meta.dirname, '../node_modules/@fontsource/lobster/files/lobster-cyrillic-400-normal.woff2'), font);
  const net = await switchableNetwork(baseURL!);
  try {
    await page.goto(net.url);
    await expect.poll(() => page.evaluate(async () =>
      (await navigator.serviceWorker.getRegistration())?.active?.state ?? null), {
      message: 'the first visit installs and activates the service worker', timeout: 30_000,
    }).toBe('activated');
    await page.reload(); // The newly installed worker controls the next navigation.
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state ?? null), {
      message: 'the reloaded page is controlled by the activated service worker', timeout: 30_000,
    }).toBe('activated');
    await page.getByRole('button', { name: 'New project' }).click();
    const format = page.getByRole('dialog', { name: 'Frame format' });
    await expect(format).toBeVisible();
    await format.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await format.locator('.aspect-card', { hasText: '9:16' }).click();
    await page.getByRole('button', { name: 'Text', exact: true }).click();
    await page.getByRole('textbox', { name: 'Text', exact: true }).fill('Кадр, ёж!');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Edit text', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add font' }).click();
    await (await chooser).setFiles(font);
    await expect(page.getByRole('radiogroup', { name: 'Font' }).getByRole('radio', { name: 'CyrillicLobster' })).toBeChecked();
    await page.getByRole('button', { name: 'Done' }).click();
    await expect.poll(async () => Object.keys((await storedProject<Project>(page)).fonts ?? {}).length).toBe(1);
    const online = rgbOf(await exportAs(page, info, 'Photo'));
    net.off();
    if (browserName === 'chromium') await context.setOffline(true);
    await page.reload();
    await expect(page.locator('.clip-text')).toHaveCount(1);
    const preview = rgbOf(await previewAt(page, info, 0.6));
    const photo = await exportAs(page, info, 'Photo');
    expect(probe(photo).video?.codec).toBe('mjpeg');
    const offline = rgbOf(photo);
    const comparisons = [meanAbsDiff(online, offline), worstBlock(online, offline), meanAbsDiff(preview, offline), worstBlock(preview, offline)];
    console.log(`Q-18 ${browserName}: online/photo mean/block ${comparisons.slice(0, 2)}; preview/photo mean/block ${comparisons.slice(2)}`);
    expect(comparisons[0]).toBeLessThan(3);
    expect(comparisons[1]).toBeLessThan(40);
    expect(comparisons[2]).toBeLessThan(3);
    expect(comparisons[3]).toBeLessThan(40);

    // Sensitivity control: evict the registered custom face in this page. Export creates a fresh rasterizer.
    const removed = await page.evaluate(() => {
      const face = [...document.fonts].find((candidate) => candidate.family.replace(/["']/g, '').startsWith('Kadr Custom '));
      return face ? document.fonts.delete(face) : false;
    });
    expect(removed, 'the project registered its supplied font despite being offline').toBe(true);
    const fallback = rgbOf(await exportAs(page, info, 'Photo'));
    expect(worstBlock(fallback, offline), 'exporting with the face missing is detectable').toBeGreaterThan(40);
  } finally {
    if (browserName === 'chromium') await context.setOffline(false);
    await net.close();
  }
});
