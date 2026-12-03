import { expect, test, type Locator, type Page } from '@playwright/test';
import { audited, exportVideo, mainClips, probe, selectClip, time, tool, valueOf } from './qa-video-kit';

test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
audited();

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  expect(box, 'the control is laid out').not.toBeNull();
  return { ...box!, right: box!.x + box!.width, bottom: box!.y + box!.height };
}

async function noDocumentOverflow(page: Page) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(over, 'document fits the viewport').toBeLessThanOrEqual(1);
}

const desktopSizes = [[1440, 900], [1920, 1080], [1024, 768]] as const;

test('desktop Home puts project actions and templates in the workspace', async ({ page }, info) => {
  await page.goto('./');
  const actions = page.getByRole('region', { name: 'Start a project' });
  const templates = page.getByRole('region', { name: 'Start from a template' });
  const create = actions.getByRole('button', { name: 'New project' });
  const restore = actions.getByRole('button', { name: 'Restore backup' });
  for (const [width, height] of desktopSizes) {
    await page.setViewportSize({ width, height });
    await expect(create).toBeVisible();
    await expect(restore).toBeVisible();
    await expect(page.locator('.ck-home-dock')).toBeHidden();
    expect((await bounds(templates)).width).toBeGreaterThan(width * 0.8);
    expect((await bounds(actions)).bottom).toBeLessThan((await bounds(templates)).y);
    expect((await bounds(restore)).bottom).toBeLessThan(height / 2);
    await noDocumentOverflow(page);
    await page.screenshot({ path: info.outputPath(`home-${width}.png`) });
  }
  const chooser = page.waitForEvent('filechooser');
  await actions.getByRole('button', { name: 'Import files' }).click();
  await (await chooser).setFiles([]);
  await expect(create).toBeEnabled();
  await create.click();
  const format = page.getByRole('dialog', { name: 'Frame format' });
  await expect(format).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(format).toBeHidden();
  await expect(create).toBeFocused();
});

test('sample editing and export keep a separate tool panel and full-width timeline', async ({ page }, info) => {
  test.setTimeout(300_000);
  await page.goto('./');
  await tool(page, 'Try a sample').click();
  const frame = page.locator('.preview-canvas');
  await expect(frame).toBeVisible({ timeout: 60_000 });
  await expect(mainClips(page)).toHaveCount(2);
  await page.screenshot({ path: info.outputPath('editor-1440.png') });
  await selectClip(page, mainClips(page).first());
  const ruler = await bounds(page.locator('.ck-tl-ruler'));
  const cursor = await bounds(page.locator('.playhead'));
  await page.mouse.click(cursor.x + cursor.width / 2 + 90, ruler.y + ruler.height / 2);
  await expect.poll(() => time(page)).toContain('0:01.5');
  const widthBefore = (await bounds(mainClips(page).first())).width;
  await tool(page, 'Zoom in timeline').click();
  await expect.poll(async () => (await bounds(mainClips(page).first())).width).toBeGreaterThan(widthBefore);
  await tool(page, 'Zoom out timeline').click();
  await expect.poll(() => time(page)).toContain('0:01.5');
  const at = await time(page);
  await page.keyboard.press('s');
  await expect(mainClips(page)).toHaveCount(3);
  await tool(page, 'Undo').click();
  await expect(mainClips(page)).toHaveCount(2);
  await expect.poll(() => time(page)).toBe(at);

  const volume = tool(page, 'Volume');
  await volume.click();
  const panel = page.getByRole('dialog', { name: 'Volume' });
  const slider = await valueOf(page, 'Volume');
  const before = Number(await slider.getAttribute('aria-valuenow'));
  await slider.press('ArrowLeft');
  await expect.poll(async () => Number(await slider.getAttribute('aria-valuenow'))).toBeLessThan(before);

  const stage = page.locator('.ck-stage');
  const timeline = page.locator('.ck-tl');
  const scroll = () => page.locator('.ck-tl-scroll').evaluate((el) => el.scrollLeft);
  const position = await scroll();
  expect(position).toBeGreaterThan(1);
  for (const [width, height] of desktopSizes) {
    await page.setViewportSize({ width, height });
    const pane = await bounds(panel);
    const screen = await bounds(stage);
    const crop = await bounds(frame);
    const track = await bounds(timeline);
    expect(pane.x).toBeGreaterThanOrEqual(screen.right - 1);
    expect(pane.bottom).toBeLessThanOrEqual(track.y + 1);
    expect(track.width).toBeGreaterThan(width * 0.95);
    expect(crop.width / crop.height).toBeCloseTo(9 / 16, 2);
    await expect.poll(scroll).toBeCloseTo(position, 0);
    await expect.poll(() => time(page)).toBe(at);
    await noDocumentOverflow(page);
    await page.screenshot({ path: info.outputPath(`inspector-${width}.png`) });
  }

  for (const [width, height] of [[390, 844], [375, 812], [932, 430]]) {
    await page.setViewportSize({ width, height });
    // The bottom sheet animates into place when a resize crosses the desktop breakpoint.
    await expect.poll(async () => (await bounds(panel)).bottom).toBeLessThanOrEqual(height + 1);
    const pane = await bounds(panel);
    expect(pane.right).toBeLessThanOrEqual(width + 1);
    expect(pane.y).toBeGreaterThanOrEqual(0);
    await expect(timeline).toBeHidden();
    await expect(tool(page, 'Project media')).toBeHidden();
    await noDocumentOverflow(page);
    await page.screenshot({ path: info.outputPath(`tool-sheet-${width}.png`) });
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await slider.press('Escape');
  await expect(panel).toBeHidden();
  await expect(volume).toBeFocused();
  await expect.poll(scroll).toBeCloseTo(position, 0);
  await expect.poll(() => time(page)).toBe(at);

  await tool(page, 'Project media').click();
  const media = page.getByRole('dialog', { name: 'Project media' });
  await expect(media.getByRole('button', { name: /to the timeline$/ })).toHaveCount(2);
  await expect(media.getByRole('button', { name: 'Import files' })).toBeVisible();
  await media.getByRole('button', { name: 'Close' }).click();
  await expect(tool(page, 'Project media')).toBeFocused();

  const clock = await page.locator('.time').textContent();
  const duration = /\/ 0:(\d+\.\d)$/.exec(clock ?? '');
  expect(duration, 'the sample shows its total duration').not.toBeNull();
  const file = await exportVideo(page, info);
  const encoded = probe(file);
  // The clock rounds to a tenth of a second and the encoder writes whole frames.
  expect(Math.abs(Number(encoded.format.duration) - Number(duration?.[1]))).toBeLessThanOrEqual(0.05 + 1 / 30);
  expect(encoded.streams.find((s) => s.codec_type === 'video')).toMatchObject({ r_frame_rate: '30/1' });
  expect(encoded.streams.some((s) => s.codec_type === 'audio')).toBe(true);
  await expect.poll(() => time(page)).toBe(at);

  await page.setViewportSize({ width: 375, height: 812 });
  await tool(page, 'Back to projects').click();
  await expect(page.locator('.project-card')).toHaveCount(1);
  await expect(page.locator('.ck-home-dock')).toBeVisible();
  expect((await bounds(page.locator('.ck-home-in'))).bottom).toBeLessThanOrEqual((await bounds(page.locator('.ck-home-dock'))).y + 1);
  await noDocumentOverflow(page);
  await page.screenshot({ path: info.outputPath('home-saved-375.png') });
});
