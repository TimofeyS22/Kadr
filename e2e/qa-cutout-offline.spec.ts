import { expect, test } from '@playwright/test';
import { audited, closeTools, expectToast, exportPhoto, importFiles, mainClips, meanAbsDiff, rgbAt, selectClip, settledProject, tool } from './qa-video-kit';
import { switchableNetwork } from './network';

audited();

test('Cutout works offline after model download and saved effects render without the detector', async ({ page, context, browserName, baseURL }, info) => {
  test.skip(!baseURL || !/^http:\/\/(localhost|127\.0\.0\.1):[0-9]+\/$/.test(baseURL), 'the offline proxy targets a local production preview');
  test.setTimeout(180_000);
  const net = await switchableNetwork(baseURL!);
  try {
    await page.goto(net.url);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await page.getByRole('button', { name: 'New project' }).click();
    await page.locator('.aspect-card', { hasText: '9:16' }).click();
    await importFiles(page, 'Media', ['person.jpg']);
    const clip = mainClips(page).first();
    const cutout = tool(page, 'Cutout');
    await selectClip(page, clip);
    await cutout.click();
    await expect(cutout).toHaveAttribute('aria-pressed', 'true', { timeout: 60_000 });
    await settledProject(page);
    await closeTools(page);
    const online = rgbAt(await exportPhoto(page, info));

    net.off();
    await page.reload();
    if (browserName === 'chromium') await context.setOffline(true);
    await selectClip(page, clip);
    await expect(cutout).toHaveAttribute('aria-pressed', 'true');
    await cutout.click();
    await expect(cutout).toHaveAttribute('aria-pressed', 'false');
    await cutout.click();
    await expectToast(page, 'Background removed. Works best with people in the frame.', 60_000);
    await expect(cutout).toHaveAttribute('aria-pressed', 'true');
    await settledProject(page);

    const deleted = await page.evaluate(async () => {
      const cache = await caches.open('kadr-ai');
      const model = (await cache.keys()).find((r) => /deeplab_v3-.*\.tflite$/.test(r.url));
      return !!model && cache.delete(model);
    });
    expect(deleted).toBe(true);
    await context.setOffline(false); // WebKit and Chromium reload through the proxy, which is still offline
    await page.reload();
    if (browserName === 'chromium') await context.setOffline(true);
    await expect(clip).toBeVisible();
    await closeTools(page);
    const offline = rgbAt(await exportPhoto(page, info));
    expect(meanAbsDiff(online, offline)).toBeLessThan(1);
  } finally {
    await context.setOffline(false);
    await net.close();
  }
});
