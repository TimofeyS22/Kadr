import { expect, test } from '@playwright/test';
import { audits, importFiles, newProject, probe } from './qa-platform-kit';

audits();

test('the fallback saves a whole video without passing raw media bytes to the final Blob (D-12)', async ({ page }, info) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.storage, 'getDirectory', {
      value: () => Promise.reject(new DOMException('OPFS unavailable', 'SecurityError')),
    });
    const types: boolean[][] = [];
    Object.defineProperty(window, 'exportBlobParts', { value: types });
    window.Blob = new Proxy(Blob, {
      construct(target, args, newTarget) {
        const [parts, options] = args as [BlobPart[] | undefined, BlobPropertyBag | undefined];
        if (options?.type?.startsWith('video/') && parts?.length) {
          types.push(parts.map((part) => part instanceof Blob));
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
  });
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await page.getByRole('button', { name: 'Export' }).first().click();
  await page.getByRole('radio', { name: 'Small file' }).click();
  await page.getByRole('button', { name: 'Export video' }).click();
  await expect(page.getByText(/Ready: .* MB/)).toBeVisible();
  const parts = await page.evaluate(() => (window as unknown as { exportBlobParts: boolean[][] }).exportBlobParts.at(-1));
  expect(parts).toBeDefined();
  expect(parts?.every(Boolean), 'the final Blob reuses previously stored Blob chunks').toBe(true);

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save / Share' }).click();
  const saved = await download;
  const file = info.outputPath(saved.suggestedFilename());
  await saved.saveAs(file);
  const media = probe(file);
  expect(media.video?.codec).toBe('h264');
  expect(media.video?.fps).toBe(30);
  expect(media.audio).toBeTruthy();
  expect(Math.abs(media.duration - 6)).toBeLessThan(0.1);
});
