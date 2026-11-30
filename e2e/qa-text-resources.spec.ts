// Q-17–Q-19. The renderer's source is imported on the dev server to observe its owned canvases.
import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { audits, exportAs, probe } from './qa-platform-kit';

audits();

async function withText(page: Page) {
  await page.goto('./');
  const dev = await page.evaluate(async () => /javascript/.test((await fetch('/src/engine/text.ts')).headers.get('content-type') ?? ''));
  test.skip(!dev, 'needs the dev server to inspect the real renderer');
  await page.getByRole('button', { name: 'New project' }).click();
  const format = page.getByRole('dialog', { name: 'Frame format' });
  await expect(format).toBeVisible();
  await format.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await format.locator('.aspect-card', { hasText: '9:16' }).click();
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await page.getByRole('textbox', { name: 'Text', exact: true }).fill('Кадр Title');
}

test('Q-17–Q-19: hundreds of text edits reuse canvases, and leaving the project releases their pixels', async ({ page }) => {
  await withText(page);
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.sel-box')).toBeVisible();
  const totals = await page.evaluate(async () => {
    const imp = (s: string) => import(/* @vite-ignore */ s);
    const [{ player }, { useEditor }] = await Promise.all([imp('/src/engine/player.ts'), imp('/src/state/store.ts')]);
    const text = player.text;
    const canvases = new Set<HTMLCanvasElement>();
    const collect = () => {
      for (const d of text.cache.values()) if (d?.image instanceof HTMLCanvasElement) canvases.add(d.image);
      for (const canvas of [text.sil, text.stamp, text.measure?.canvas, ...text.spare]) if (canvas) canvases.add(canvas);
    };
    const totals: { entries: number; canvases: number }[] = [];
    for (let n = 1; n <= 300; n++) {
      const drawn = new Promise<void>((done, fail) => {
        const off = player.onFrame(() => { clearTimeout(timer); off(); done(); });
        const timer = setTimeout(() => {
          off();
          fail(new Error(`preview did not draw edit ${n}`));
        }, 5000);
      });
      useEditor.getState().commit((project: import('../src/core/types').Project) => {
        const clip = project.tracks.flatMap((track) => track.clips).find((c) => c.kind === 'text')!;
        clip.text = `Текст ${n}\nTitle ${n}`;
        clip.style.lines = [{ scale: 1 }, { scale: 0.8 }];
        clip.style.copies = [{ color: '#ff2d92', x: 0.04, y: 0.04, depth: true }];
      });
      await drawn;
      collect();
      if (n === 150 || n === 300) totals.push({ entries: text.cache.size, canvases: canvases.size });
    }
    Object.assign(window, { textProbe: { text, canvases } });
    return totals;
  });
  expect(totals.map((x) => x.entries)).toEqual([96, 96]);
  expect(totals[1].canvases, 'the second 150 edits allocate no more canvases').toBe(totals[0].canvases);
  expect(totals[1].canvases).toBeGreaterThanOrEqual(96);
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  const released = await page.evaluate(() => {
    const probe = (window as unknown as { textProbe: { text: { cache: Map<string, unknown> }; canvases: Set<HTMLCanvasElement> } }).textProbe;
    return { entries: probe.text.cache.size, pixels: [...probe.canvases].reduce((sum, canvas) => sum + canvas.width * canvas.height, 0) };
  });
  console.log(JSON.stringify({ totals, released }));
  expect(released).toEqual({ entries: 0, pixels: 0 });

  await page.getByRole('button', { name: 'Open Project 1' }).click();
  await expect(page.locator('.clip-text')).toHaveCount(1);
  await page.locator('.clip-text').click();
  await expect(page.locator('.sel-box')).toBeVisible();
});

test('Q-17–Q-19: a photo export releases the text canvases it used', async ({ page }, info) => {
  await withText(page);
  await page.getByRole('button', { name: 'Done' }).click();
  await page.evaluate(async () => {
    const imp = (s: string) => import(/* @vite-ignore */ s);
    const [{ TextRasterizer }, { player }] = await Promise.all([imp('/src/engine/text.ts'), imp('/src/engine/player.ts')]);
    const rasters = new Map<HTMLCanvasElement, { width: number; height: number }>();
    Object.assign(window, { exportTextProbe: rasters });
    const get = TextRasterizer.prototype.get;
    TextRasterizer.prototype.get = function (...args: Parameters<import('../src/engine/text').TextRasterizer['get']>) {
      const drawing = get.apply(this, args);
      if (this !== player.text && drawing?.image instanceof HTMLCanvasElement) {
        rasters.set(drawing.image, { width: args[2], height: args[3] });
      }
      return drawing;
    };
  });
  const file = await exportAs(page, info, 'Photo');
  const size = probe(file).video;
  expect(size?.width).toBeGreaterThan(0);
  // Style tiles can finish a queued draw after closing their sheet. They render at their own size.
  const sizes = await page.evaluate(({ width, height }) => {
    const { exportTextProbe } = window as unknown as { exportTextProbe: Map<HTMLCanvasElement, { width: number; height: number }> };
    return [...exportTextProbe]
      .filter(([, draw]) => draw.width === width && draw.height === height)
      .map(([canvas]) => canvas.width * canvas.height);
  }, { width: size!.width, height: size!.height });
  expect(sizes.length, 'the photo rasterized at least one text').toBeGreaterThan(0);
  expect(sizes.every((pixels) => pixels === 0), `export text pixels after save: ${sizes.join(', ')}`).toBe(true);
});

test('Q-18: a Latin-only custom font draws Latin and falls back for Cyrillic', async ({ page }, info) => {
  await withText(page);
  const font = info.outputPath('LatinLobster.woff');
  fs.copyFileSync(path.join(import.meta.dirname, '../node_modules/@fontsource/lobster/files/lobster-latin-400-normal.woff'), font);
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add font' }).click();
  await (await chooser).setFiles(font);
  await expect(page.getByRole('radiogroup', { name: 'Font' }).getByRole('radio', { name: 'LatinLobster' })).toBeChecked();
  await page.getByRole('button', { name: 'Done' }).click();

  const glyphs = await page.evaluate(async () => {
    const imp = (s: string) => import(/* @vite-ignore */ s);
    const [{ TextRasterizer, ensureFont }, { useEditor }] = await Promise.all([imp('/src/engine/text.ts'), imp('/src/state/store.ts')]);
    const clip = (useEditor.getState().project as import('../src/core/types').Project).tracks
      .flatMap((track) => track.clips).find((c) => c.kind === 'text')!;
    const rasterizer = new TextRasterizer();
    const draw = async (text: string, font: import('../src/core/types').TextStyle['font']) => {
      const look = { ...clip, text, style: { ...clip.style, font } };
      await ensureFont(look.style, text);
      const { image } = rasterizer.get(look, Infinity, 540, 960, true);
      const ctx = image.getContext('2d')!;
      const { data } = ctx.getImageData(0, 0, image.width, image.height);
      // The first family in the stack supplies the line metrics, even for glyphs drawn by a fallback face.
      // Align on the ink so the comparison tests the glyphs rather than the baseline chosen by the engine.
      let x0 = image.width, y0 = image.height, x1 = -1, y1 = -1;
      for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
        if (data[(y * image.width + x) * 4 + 3] < 8) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      if (x1 < x0) return { width: 0, height: 0, alpha: new Uint8ClampedArray() };
      const bounds = ctx.getImageData(x0, y0, x1 - x0 + 1, y1 - y0 + 1);
      return { width: bounds.width, height: bounds.height, alpha: bounds.data.filter((_, index) => index % 4 === 3) };
    };
    const apart = (a: Awaited<ReturnType<typeof draw>>, b: Awaited<ReturnType<typeof draw>>) => {
      let delta = 0, ink = 0;
      for (let y = 0; y < Math.max(a.height, b.height); y++) for (let x = 0; x < Math.max(a.width, b.width); x++) {
        const left = x < a.width && y < a.height ? a.alpha[y * a.width + x] : 0;
        const right = x < b.width && y < b.height ? b.alpha[y * b.width + x] : 0;
        delta += Math.abs(left - right);
        ink += Math.max(left, right);
      }
      return { ink, delta: ink ? delta / ink : 0, dimensions: [[a.width, a.height], [b.width, b.height]] };
    };
    const fallback = 'custom:fallback-control';
    const latin = await draw('Golden Title', clip.style.font);
    const cyrillic = await draw('Ёж', clip.style.font);
    return {
      font: clip.style.font,
      latin: apart(latin, await draw('Golden Title', fallback)),
      cyrillic: apart(cyrillic, await draw('Ёж', fallback)),
      wrongCyrillic: apart(cyrillic, await draw('Ёж', 'lobster')),
    };
  });
  expect(glyphs.font).toMatch(/^custom:/);
  console.log(JSON.stringify(glyphs));
  expect([glyphs.latin, glyphs.cyrillic, glyphs.wrongCyrillic].every((drawing) => drawing.ink > 0)).toBe(true);
  expect(glyphs.latin.delta, 'Latin uses the uploaded font').toBeGreaterThan(0.2);
  expect(glyphs.cyrillic.delta, 'Cyrillic ink matches the system fallback').toBeLessThan(0.08);
  expect(glyphs.wrongCyrillic.delta, 'the same letters in a different font fail the fallback check').toBeGreaterThan(0.2);
});
