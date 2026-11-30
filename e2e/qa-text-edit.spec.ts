// Moving, sizing and pinching text and stickers (QA matrix Q-17, Q-20 — docs/11 §3.1, §3.3–3.5): each gesture is one
// undo step back to exactly where it was, redo replays it, a reload keeps it, the file shows it where the preview does,
// and a pinch stops at its limits. The older pinch test ran on Chromium only (multi-touch through DevTools); here two
// fingers are two pointers dispatched in the page, on both engines — not a real finger (that is in the L5 queue).
import { expect, test, type Page } from '@playwright/test';
import { audits, exportAs, meanAbsDiff, newProject, note, previewAt, probe, rgbOf, storedProject, worstBlock } from './qa-platform-kit';
import { switchableNetwork } from './network';
import type { Project, TextClip } from '../src/core/types';

audits();

const layer = async (page: Page) => {
  const p = await storedProject<Project>(page);
  return p.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'text') as TextClip | undefined;
};
const tf = (c: TextClip | undefined) => (c ? { x: c.transform.x.v, y: c.transform.y.v, scale: c.transform.scale.v, rotation: c.transform.rotation.v } : null);
/** The stored transform, once the save after an edit has landed (it differs from `before`). */
async function savedAfter(page: Page, before: ReturnType<typeof tf>) {
  await expect.poll(async () => JSON.stringify(tf(await layer(page))), { timeout: 20_000 }).not.toBe(JSON.stringify(before));
  return tf(await layer(page));
}
async function savedAs(page: Page, want: ReturnType<typeof tf>) {
  await expect.poll(async () => JSON.stringify(tf(await layer(page))), { timeout: 20_000 }).toBe(JSON.stringify(want));
}

async function addFireSticker(page: Page) {
  await page.getByRole('button', { name: 'Stickers' }).click();
  const sticker = page.getByRole('button', { name: 'Add 🔥' });
  await expect(sticker).toBeVisible();
  const target = await sticker.boundingBox();
  expect(target?.width).toBeGreaterThanOrEqual(44);
  expect(target?.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await sticker.click();
  await expect(page.locator('.sel-box')).toBeVisible();
}

/** Two pointers move from half-distance d0 to d1 around the selected layer, optionally rotating. */
async function pinch(page: Page, d0: number, d1: number, degrees = 0) {
  const b = (await page.locator('.sel-box').boundingBox())!;
  await page.locator('.preview').evaluate((el, [d0, d1, cx, cy, degrees]) => {
    const ev = (type: string, id: number, distance: number, angle: number) => el.dispatchEvent(new PointerEvent(type, {
      pointerId: id, pointerType: 'touch', isPrimary: id === 11,
      clientX: cx + distance * Math.cos(angle), clientY: cy + distance * Math.sin(angle), bubbles: true, cancelable: true,
    }));
    ev('pointerdown', 11, -d0, 0); ev('pointerdown', 12, d0, 0);
    for (let k = 1; k <= 10; k++) {
      const distance = d0 + ((d1 - d0) * k) / 10, angle = degrees * Math.PI * k / 1800;
      ev('pointermove', 11, -distance, angle); ev('pointermove', 12, distance, angle);
    }
    const angle = degrees * Math.PI / 180;
    ev('pointerup', 11, -d1, angle); ev('pointerup', 12, d1, angle);
  }, [d0, d1, b.x + b.width / 2, b.y + b.height / 2, degrees]);
}

const coloredPixels = (rgb: Buffer): number => {
  let count = 0;
  for (let i = 0; i < rgb.length; i += 3) if (rgb[i] > 100 && rgb[i] > rgb[i + 2] + 35) count++;
  return count;
};

test('a sticker pinched with two fingers grows, stops at its limits, undoes in one step, and the file shows it as the preview does (Q-20)', async ({ page }, info) => {
  test.setTimeout(240_000);
  // Pointers made in the page have no capture to take: the app's capture call must not throw on them.
  await page.addInitScript(() => {
    for (const k of ['setPointerCapture', 'releasePointerCapture'] as const) {
      const own = Element.prototype[k];
      Element.prototype[k] = function (this: Element, id: number) { try { own.call(this, id); } catch { /* a pointer made by the test */ } };
    }
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await newProject(page);
  await addFireSticker(page);
  const done = page.getByRole('button', { name: 'Done' });
  if (await done.isVisible()) await done.click();
  await expect.poll(async () => !!(await layer(page)), { timeout: 20_000 }).toBe(true); // saved
  const start = tf(await layer(page));
  await pinch(page, 20, 60, 45);
  const grown = await savedAfter(page, start);
  expect(grown!.scale / start!.scale, 'three times as far apart: three times as big').toBeGreaterThan(2.5);
  expect(grown!.rotation, 'the gesture rotates and snaps to a diagonal').toBe(45);
  // One undo: back to exactly where it was; redo: the pinch again. (Gestures of one layer within 1.2 s are one step,
  // store.ts COALESCE_MS: each group here waits that out.)
  await page.waitForTimeout(1300);
  await page.getByRole('button', { name: 'Undo' }).click();
  await savedAs(page, start);
  await page.getByRole('button', { name: 'Redo' }).click();
  await savedAs(page, grown);
  // Its limits: never under 5%, never over 10×.
  await page.waitForTimeout(1300);
  for (let i = 0; i < 4; i++) await pinch(page, 80, 4);
  await expect.poll(async () => tf(await layer(page))!.scale, { timeout: 20_000 }).toBe(0.05);
  await page.waitForTimeout(1300);
  for (let i = 0; i < 6; i++) await pinch(page, 4, 120);
  await expect.poll(async () => tf(await layer(page))!.scale, { timeout: 20_000 }).toBe(10);
  // Back to the grown one (the two groups are two steps), then the file: the sticker where and as big as the preview shows it.
  await page.waitForTimeout(1300);
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.getByRole('button', { name: 'Undo' }).click();
  await savedAs(page, grown);
  await page.reload();
  await expect(page.locator('.clip-text')).toHaveCount(1);
  await savedAs(page, grown);
  expect((await layer(page))?.text).toBe('🔥');
  const t = 1.0;
  const preview = rgbOf(await previewAt(page, info, t));
  const photo = rgbOf(await exportAs(page, info, 'Photo'));
  const [mean, block] = [meanAbsDiff(preview, photo), worstBlock(preview, photo)];
  note(info, 'frame.txt', `mean ${mean.toFixed(2)}, worst block ${block.toFixed(1)}`);
  expect(coloredPixels(photo), 'the sticker is actually painted in the JPEG').toBeGreaterThan(100);
  expect(mean, 'the photo is the preview').toBeLessThan(3);
  expect(block, 'the sticker in the same place and size').toBeLessThan(40);

  page.on('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: /^Save a backup of/ }).click();
  const download = await downloading;
  const backup = info.outputPath(download.suggestedFilename());
  await download.saveAs(backup);
  const restoring = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await (await restoring).setFiles(backup);
  await expect(page.locator('.clip-text')).toHaveCount(1);
  await savedAs(page, grown);
  expect((await layer(page))?.text).toBe('🔥');
});

test('Q-20: the sticker catalog and photo export work without a network after the first visit', async ({ page, context, baseURL, browserName, request }, info) => {
  test.skip(!baseURL?.startsWith('http://'), 'needs a local production build and the offline proxy');
  const source = await request.get('/src/engine/text.ts');
  test.skip(/javascript/.test(source.headers()['content-type'] ?? ''), 'the dev server has no production service worker');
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
    await page.locator('.aspect-card', { hasText: '9:16' }).click();
    await expect(page.locator('.preview-canvas')).toBeVisible();
    net.off();
    if (browserName === 'chromium') await context.setOffline(true);
    await page.reload();
    await addFireSticker(page);
    const photo = await exportAs(page, info, 'Photo');
    expect(probe(photo).video?.codec).toBe('mjpeg');
    expect(coloredPixels(rgbOf(photo)), 'the offline JPEG contains the colored emoji').toBeGreaterThan(100);
  } finally {
    if (browserName === 'chromium') await context.setOffline(false);
    await net.close();
  }
});

test('Q-20: 300 sticker transforms reuse the raster at the same preview size', async ({ page, request }) => {
  const source = await request.get('/src/engine/text.ts');
  test.skip(!/javascript/.test(source.headers()['content-type'] ?? ''), 'needs the dev server to inspect the real rasterizer');
  await newProject(page);
  await addFireSticker(page);
  await expect(page.getByRole('dialog', { name: 'Stickers' })).toHaveCount(0);
  const stats = await page.evaluate(async () => {
    const imp = (module: string) => import(/* @vite-ignore */ module);
    const [{ player }, { useEditor }] = await Promise.all([imp('/src/engine/player.ts'), imp('/src/state/store.ts')]);
    const canvases = new Set<HTMLCanvasElement>();
    const entries = [], drawTimes: number[] = [];
    for (let n = 1; n <= 300; n++) {
      const started = performance.now();
      const rendered = new Promise<void>((done, fail) => {
        const off = player.onFrame(() => { clearTimeout(timer); off(); done(); });
        const timer = setTimeout(() => { off(); fail(new Error(`preview did not draw transform ${n}`)); }, 5000);
      });
      useEditor.getState().commit((project: Project) => {
        const sticker = project.tracks.flatMap((track) => track.clips).find((clip) => clip.kind === 'text' && clip.text === '🔥');
        if (!sticker || sticker.kind !== 'text') throw new Error('sticker not found');
        sticker.transform.scale.v = 0.5 + n / 100;
        sticker.transform.rotation.v = n;
      });
      await rendered;
      drawTimes.push(performance.now() - started);
      for (const drawing of player.text.cache.values()) if (drawing?.image instanceof HTMLCanvasElement) canvases.add(drawing.image);
      if (n === 150 || n === 300) {
        const { width, height } = player.canvas;
        const dimensions = [...player.text.cache.keys()].map((key) => {
          const [glyph, , w, h] = JSON.parse(key);
          return { glyph, w, h };
        });
        const active = dimensions.filter((entry) => entry.glyph === '🔥' && entry.w === width && entry.h === height).length;
        entries.push({ cache: dimensions.length, canvases: canvases.size, active, dimensions });
      }
    }
    drawTimes.sort((a, b) => a - b);
    return { entries, p95: drawTimes[Math.ceil(drawTimes.length * 0.95) - 1] };
  });
  console.log(`Q-20 p95 transform to frame: ${stats.p95.toFixed(2)} ms, cache: ${JSON.stringify(stats.entries)}`);
  expect(stats.entries.map((entry) => entry.active)).toEqual([1, 1]);
  expect(stats.entries[1]).toEqual(stats.entries[0]);
});

test('text moved and sized by hand: one undo step each, redo, a reload keeps it, and the file shows it where the preview does (Q-17)', async ({ page }, info) => {
  test.setTimeout(240_000);
  await newProject(page);
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await page.getByRole('textbox', { name: 'Text', exact: true }).fill('Кадр 2026');
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.sel-box')).toBeVisible();
  await expect.poll(async () => (await layer(page))?.text, { timeout: 20_000 }).toBe('Кадр 2026'); // saved
  const start = tf(await layer(page));
  // Move: drag the text by 60, 120 px.
  const b = (await page.locator('.sel-box').boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 60, b.y + b.height / 2 + 120, { steps: 10 });
  await page.mouse.up();
  const moved = await savedAfter(page, start);
  expect(moved!.y, 'lower in the frame').toBeGreaterThan(start!.y);
  // Size: the corner handle, out.
  const h = (await page.locator('.sel-handle').boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 + 50, h.y + h.height / 2 + 25, { steps: 8 });
  await page.mouse.up();
  const sized = await savedAfter(page, moved);
  expect(sized!.scale, 'bigger').toBeGreaterThan(moved!.scale);
  // Undo twice: sized → moved → start, each exactly; redo twice back.
  await page.getByRole('button', { name: 'Undo' }).click();
  await savedAs(page, moved);
  await page.getByRole('button', { name: 'Undo' }).click();
  await savedAs(page, start);
  await page.getByRole('button', { name: 'Redo' }).click();
  await savedAs(page, moved);
  await page.getByRole('button', { name: 'Redo' }).click();
  await savedAs(page, sized);
  await page.reload();
  await expect(page.locator('.clip-text')).toHaveCount(1, { timeout: 30_000 });
  expect(tf(await layer(page)), 'after a reload').toEqual(sized);
  // The file shows the text where the preview does (past its entrance).
  const preview = rgbOf(await previewAt(page, info, 1.0));
  const photo = rgbOf(await exportAs(page, info, 'Photo'));
  const [mean, block] = [meanAbsDiff(preview, photo), worstBlock(preview, photo)];
  note(info, 'frame.txt', `mean ${mean.toFixed(2)}, worst block ${block.toFixed(1)}`);
  expect(mean).toBeLessThan(3);
  expect(block, 'the text in the same place and size').toBeLessThan(40);
});
