import { expect, test, type Locator, type Page } from '@playwright/test';
import { RU } from '../src/lib/locale-ru';
import { audited, fx, selectClip } from './qa-video-kit';

audited();

const toolbar = (page: Page) => page.locator('.ck-editor .toolbar');
const tool = (parent: Locator | Page, name: string) => parent.getByRole('button', { name, exact: true });

async function openProject(page: Page, locale: 'ru' | 'en', name: string) {
  await page.addInitScript(locale => localStorage.setItem('kadr.locale', locale), locale);
  await page.goto('./');
  await tool(page, name).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  await expect(page.locator('.preview-canvas')).toBeVisible();
}

async function ribbonFits(page: Page) {
  const layout = await toolbar(page).evaluate(nav => {
    const { left, right } = nav.getBoundingClientRect();
    const buttons = [...nav.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
    const boxes = buttons.map(b => b.getBoundingClientRect());
    return {
      clipped: boxes.some(b => b.left < left - 0.5 || b.right > right + 0.5),
      overlaps: boxes.some((b, i) => i > 0 && b.left < boxes[i - 1].right - 0.5),
      labels: buttons.flatMap(b => [...b.querySelectorAll('span:not(.ck-sr)')]).filter(label => label.scrollWidth > label.clientWidth + 1)
        .map(label => label.textContent),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  expect(layout).toEqual({ clipped: false, overlaps: false, labels: [], overflow: 0 });
}

test.describe('fine-pointer tools', () => {
  test.use({ viewport: { width: 1466, height: 850 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });

  for (const locale of ['en', 'ru'] as const) {
    test(`desktop toolbar and catalog across clip selections (${locale})`, async ({ page }, info) => {
      page.setDefaultTimeout(15_000);
      const t = (key: string) => locale === 'ru' ? RU[key] ?? key : key;
      await openProject(page, locale, t('New project'));
      expect(await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches)).toBe(true);
      const ribbon = toolbar(page);
      const all = tool(ribbon, t('All tools'));
      const catalog = page.getByRole('dialog', { name: t('All tools') });
      await expect(all).toBeVisible();
      await page.screenshot({ path: info.outputPath('empty-1466.png') });
      for (const [width, height] of [[900, 600], [1024, 490], [1466, 850], [1920, 1080]]) {
        await page.setViewportSize({ width, height });
        await ribbonFits(page);
        await all.focus();
        await all.press('Enter');
        await expect(catalog).toBeFocused();
        await expect(catalog.getByRole('button')).toHaveCount(13); // 12 actions plus close
        await expect(catalog.getByRole('heading', { name: t('Capture and canvas') })).toBeVisible();
        const rect = await catalog.boundingBox();
        expect(rect?.width).toBeLessThan(800);
        expect(rect?.x ?? 0).toBeGreaterThan(0);
        expect((rect?.y ?? 0) + (rect?.height ?? 0)).toBeLessThanOrEqual(height);
        await page.keyboard.press('Tab');
        await expect(tool(catalog, t('Close'))).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(tool(catalog, t('Canvas'))).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(tool(catalog, t('Close'))).toBeFocused();
        if (width === 1024) await page.screenshot({ path: info.outputPath('catalog-1024.png'), animations: 'disabled' });
        await page.keyboard.press('Escape');
        await expect(catalog).toBeHidden();
        await expect(all).toBeFocused();
      }
      await page.setViewportSize({ width: 900, height: 680 });
      const chooseMedia = page.waitForEvent('filechooser');
      await tool(ribbon, t('Media')).click();
      await (await chooseMedia).setFiles(fx('avsync.mp4'));
      await expect(page.locator('.clip-video.sel')).toBeVisible();
      const closeFit = page.locator('.ck-frame-fit .ck-ib');
      if (await closeFit.isVisible()) await closeFit.click();
      await ribbonFits(page);
      await all.click();
      await expect(catalog.getByRole('heading', { name: t('Masks and privacy') })).toBeVisible();
      await expect(tool(catalog, t('Select several'))).toBeVisible();
      await page.screenshot({ path: info.outputPath('video-catalog-900.png'), animations: 'disabled' });
      await tool(catalog, t('Select several')).click();
      await expect(ribbon).toHaveClass(/multi/);
      await ribbonFits(page);
      await all.click();
      await expect(catalog.getByRole('heading', { name: t('Selected clips') })).toBeVisible();
      await expect(tool(catalog, t('To playhead'))).toBeEnabled();
      await page.keyboard.press('Escape');
      await tool(ribbon, t('Done: finish selecting')).click();
      const back = tool(ribbon, t('Back: close tools'));
      if (await back.isVisible()) await back.click();

      // The audio import is reachable from All at this width and still opens the native picker in the same click.
      await all.click();
      const chooseAudio = page.waitForEvent('filechooser');
      await tool(catalog, t('Audio')).click();
      await (await chooseAudio).setFiles(fx('beat120.m4a'));
      await selectClip(page, page.locator('.clip-audio').first());
      await ribbonFits(page);
      await all.click();
      await expect(tool(catalog, t('Beat'))).toBeVisible();
      await page.keyboard.press('Escape');
      await back.click();
      const chooseOverlay = page.waitForEvent('filechooser');
      await tool(ribbon, t('Overlay')).click();
      await (await chooseOverlay).setFiles(fx('avsync.mp4'));
      await expect(page.locator('.tl-row.overlay .clip-video.sel')).toBeVisible();
      await ribbonFits(page);
      await all.click();
      await expect(tool(catalog, t('Layers'))).toBeVisible();
      await page.keyboard.press('Escape');
      await back.click();
      await tool(ribbon, t('Text')).click();
      await expect(page.locator('.clip-text.sel')).toBeVisible();
      await tool(page, t('Done')).click();
      await ribbonFits(page);
      await all.click();
      await expect(catalog.getByRole('heading', { name: t('Text and placement') })).toBeVisible();
      await expect(tool(catalog, t('Transform'))).toBeVisible();
      await page.keyboard.press('Escape');
    });
  }
});

test('phone retains the scrolling ribbon and bottom-sheet catalog', async ({ page }, info) => {
  await openProject(page, 'en', 'New project');
  const ribbon = toolbar(page);
  const scroller = ribbon.locator('.ck-ribbon-tools');
  await expect(scroller).toHaveCSS('overflow-x', 'auto');
  expect(await scroller.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('mobile-ribbon.png') });
  await tool(ribbon, 'All tools').click();
  const catalog = page.getByRole('dialog', { name: 'All tools' });
  await expect(catalog.getByRole('heading')).toHaveCount(1); // only the sheet title
  await expect(catalog.getByRole('button')).toHaveCount(13);
  await expect(catalog).toHaveCSS('bottom', '0px');
  await page.screenshot({ path: info.outputPath('mobile-catalog.png'), animations: 'disabled' });
});
