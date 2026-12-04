import { devices, expect, test, type Page } from '@playwright/test';
import path from 'node:path';

const laptops = [{ width: 1024, height: 768 }, { width: 1440, height: 900 }];
const landscape = path.join(import.meta.dirname, '..', 'fixtures', 'landscape.mp4');

async function openFrameFit(page: Page, desktop: boolean) {
  await page.getByRole('button', { name: 'Новый проект', exact: true }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  const importButton = desktop
    ? page.locator('.ck-stage-import button')
    : page.locator('.toolbar .tool', { hasText: /^Медиа$/ });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), importButton.click()]);
  await chooser.setFiles(landscape);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  const note = page.getByRole('note').filter({ hasText: 'чёрные поля' });
  await expect(note).toBeVisible();
  return note;
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    localStorage.setItem('kadr.locale', 'ru');
    localStorage.setItem('kadr.tips', '99');
    localStorage.setItem('kadr.hint.move', '1');
    localStorage.setItem('kadr.undoMoved.v1', '1');
    localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.iosVideoTip.v3', '1');
  });
});

test.describe('desktop pointer', () => {
  test.use({
    isMobile: false,
    hasTouch: false,
    deviceScaleFactor: 1,
    userAgent: async ({ browserName }, use) => {
      await use(devices[browserName === 'webkit' ? 'Desktop Safari' : 'Desktop Chrome'].userAgent);
    },
  });

  test('SW-U-11: frame-fit row stays clear of a centred laptop preview', async ({ page }, info) => {
    await page.setViewportSize(laptops[0]);
    await page.goto('./');
    expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
    const note = await openFrameFit(page, true);
    for (const viewport of laptops) {
      await page.setViewportSize(viewport);
      const measurements = () => note.evaluate((row) => {
        const frame = document.querySelector('.preview-canvas')!;
        const stage = document.querySelector('.ck-stage')!.getBoundingClientRect();
        const controls = document.querySelector('.transport')!.getBoundingClientRect();
        const preview = frame.getBoundingClientRect();
        const box = row.getBoundingClientRect();
        return {
          height: Math.round(box.height),
          width: Math.round(preview.width),
          outline: getComputedStyle(frame).outlineStyle,
          centred: Math.abs((preview.left - stage.left) - (stage.right - preview.right)) <= 2,
          clearance: box.top - preview.bottom,
          controlsClear: controls.top >= box.bottom - 1,
          fits: document.documentElement.scrollWidth <= innerWidth,
        };
      });
      const height = (await measurements()).height;
      expect(height, 'the note is one row').toBeLessThanOrEqual(64);
      // ResizeObserver fits the portrait preview into the stage after a viewport change.
      await expect.poll(async () => {
        const { centred, clearance } = await measurements();
        return centred && clearance >= 2 && clearance <= 12;
      }, { message: 'the centred preview fills the available stage height and its outline clears the note' }).toBe(true);
      const m = await measurements();
      console.log(`${viewport.width}×${viewport.height}: ${JSON.stringify(m)}`);
      expect(m.width, 'the preview is large enough to judge the bars').toBeGreaterThanOrEqual(160);
      expect(m.outline, 'the canvas shows the outline while the note is up').toBe('dashed');
      expect(m.controlsClear).toBe(true);
      expect(m.fits).toBe(true);
      await page.screenshot({ path: info.outputPath(`frame-fit-${viewport.width}.png`) });
    }
  });

  test('SW-U-20: both wordmarks use the loaded font and fit the laptop content edges', async ({ page }, info) => {
    await page.setViewportSize(laptops[0]);
    await page.goto('./');
    for (const [locale, name] of [['ru', 'Чётко'], ['en', 'Chetko']] as const) {
      if (locale === 'en') await page.getByRole('radio', { name: 'EN', exact: true }).click();
      const heading = page.getByRole('heading', { name, level: 1, exact: true });
      await expect(heading, 'the localized Home heading').toBeVisible({ timeout: 3_000 });
      for (const viewport of laptops) {
        await page.setViewportSize(viewport);
        const m = await heading.evaluate(async (wordmark) => {
          const styles = getComputedStyle(wordmark);
          const faces = await document.fonts.load(`${styles.fontWeight} ${styles.fontSize} Geologica`, wordmark.textContent!);
          const header = wordmark.closest('header')!.getBoundingClientRect();
          const start = document.querySelector('.ck-home-start')!.getBoundingClientRect();
          const word = wordmark.getBoundingClientRect();
          const languages = document.querySelector('.ck-home-lang')!.getBoundingClientRect();
          return {
            font: styles.fontFamily.split(',')[0].replace(/["']/g, '') === 'Geologica' && faces.length > 0 && faces.every((face) => face.status === 'loaded'),
            left: header.left,
            right: innerWidth - header.right,
            startAligned: Math.abs(start.left - header.left) <= 1 && Math.abs(start.right - header.right) <= 1,
            fits: word.right <= languages.left && document.documentElement.scrollWidth <= innerWidth,
          };
        });
        console.log(`${locale} ${viewport.width}×${viewport.height}: ${JSON.stringify(m)}`);
        expect(m.font).toBe(true);
        expect(Math.abs(m.left - m.right)).toBeLessThanOrEqual(1);
        expect(m.startAligned).toBe(true);
        expect(m.fits).toBe(true);
        await page.screenshot({ path: info.outputPath(`home-${locale}-${viewport.width}.png`) });
      }
    }
  });
});

test('SW-U-13: the actual format button outline reaches 3:1 on the raised row', async ({ page }, info) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto('./');
  const note = await openFrameFit(page, false);
  const format = note.getByRole('button', { name: 'Формат кадра 16:9' });
  for (const hover of [false, true]) {
    if (hover) await format.hover();
    const m = await format.evaluate((button) => {
      const style = getComputedStyle(button);
      const row = getComputedStyle(button.closest('.ck-frame-fit')!);
      const colour = style.boxShadow.match(/\b(?:rgba?|oklch|color)\([^)]*\)/)?.[0];
      if (!colour) throw new Error(`Missing outline colour in ${style.boxShadow}`);
      const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const luminance = (value: string) => {
        pixel.clearRect(0, 0, 1, 1);
        pixel.fillStyle = value;
        pixel.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
        if (a !== 255) throw new Error(`Expected an opaque colour, got ${value}`);
        const linear = (channel: number) => {
          const s = channel / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      };
      const outline = luminance(colour);
      const background = luminance(row.backgroundColor);
      const { width, height } = button.getBoundingClientRect();
      return { ratio: (Math.max(outline, background) + 0.05) / (Math.min(outline, background) + 0.05),
        colour, surface: row.backgroundColor, width, height, hovered: button.matches(':hover') };
    });
    console.log(`SW-U-13: ${JSON.stringify(m)}`);
    expect(m.hovered).toBe(hover);
    expect(m.ratio, 'the rendered outline follows the design system minimum').toBeGreaterThanOrEqual(3);
    expect(Math.min(m.width, m.height), 'the format button is at least 44 px on both sides').toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({ path: info.outputPath('quiet-button-375.png') });
});
