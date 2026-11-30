// Q-17–Q-19. The renderer's source is imported on the dev server to observe its owned canvases.
import { expect, test, type Page } from '@playwright/test';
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
    const rasters = new Set<HTMLCanvasElement>();
    Object.assign(window, { exportTextProbe: rasters });
    const get = TextRasterizer.prototype.get;
    TextRasterizer.prototype.get = function (...args: Parameters<import('../src/engine/text').TextRasterizer['get']>) {
      const drawing = get.apply(this, args);
      if (this !== player.text && drawing?.image instanceof HTMLCanvasElement) rasters.add(drawing.image);
      return drawing;
    };
  });
  const file = await exportAs(page, info, 'Photo');
  expect(probe(file).video?.width).toBeGreaterThan(0);
  const sizes = await page.evaluate(() =>
    [...(window as unknown as { exportTextProbe: Set<HTMLCanvasElement> }).exportTextProbe].map((c) => c.width * c.height));
  expect(sizes.length, 'the photo rasterized at least one text').toBeGreaterThan(0);
  expect(sizes.every((pixels) => pixels === 0), `export text pixels after save: ${sizes.join(', ')}`).toBe(true);
});
