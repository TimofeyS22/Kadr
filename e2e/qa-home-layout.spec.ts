import { expect, test } from '@playwright/test';

for (const [width, height] of [[375, 812], [393, 659], [1280, 800]]) {
  test(`home actions occupy their own row at ${width}x${height}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      localStorage.setItem('kadr.tips', '99');
      localStorage.setItem('kadr.locale', 'ru');
      Object.defineProperty(navigator, 'standalone', { value: true });
    });
    await page.goto('./');
    const dock = page.locator('.ck-home-dock');
    await expect(dock).toBeVisible();
    const content = page.locator('.ck-home-in');
    const geometry = async () => ({ content: await content.boundingBox(), dock: await dock.boundingBox() });
    const overflowingCards = await page.locator('.ck-home-card').evaluateAll((cards) => cards.filter((card) =>
      [...card.children].some((child) => child.getBoundingClientRect().bottom > card.getBoundingClientRect().bottom + 1),
    ).map((card) => card.textContent?.slice(0, 60)));
    expect(overflowingCards, 'cards keep their natural height inside the scrolling area').toEqual([]);
    const before = await geometry();
    await page.screenshot({ path: info.outputPath('home-start.png') });
    expect(before.content!.y + before.content!.height, 'scrolling content ends before the action panel').toBeLessThanOrEqual(before.dock!.y + 1);
    expect(before.dock!.y + before.dock!.height).toBeCloseTo(height, 0);
    await page.locator('.home-foot').scrollIntoViewIfNeeded();
    const footer = (await page.locator('.home-foot').boundingBox())!;
    expect(footer.y + footer.height).toBeLessThanOrEqual((await dock.boundingBox())!.y + 1);
    await page.getByRole('button', { name: 'Новый проект', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.screenshot({ path: info.outputPath('home-dialog.png') });
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await page.screenshot({ path: info.outputPath('home.png') });
    await page.setViewportSize({ width: 812, height: 375 });
    await dock.scrollIntoViewIfNeeded();
    expect(await dock.evaluate((el) => getComputedStyle(el).position)).toBe('static');
    await page.setViewportSize({ width, height });
    const returned = await geometry();
    expect(returned.content!.y + returned.content!.height).toBeLessThanOrEqual(returned.dock!.y + 1);
    expect(returned.dock!.y + returned.dock!.height).toBeCloseTo(height, 0);
    await expect(page.getByRole('button', { name: 'Новый проект', exact: true })).toBeVisible();
  });
}
