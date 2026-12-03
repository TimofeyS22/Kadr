import { expect, test, type Locator, type Page } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 720 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });

const languages = [
  { locale: 'en', create: 'New project', format: 'Frame format', rename: 'Rename', close: 'Back to projects', remove: 'Delete', cancel: 'Cancel', install: 'Install Chetko' },
  { locale: 'ru', create: 'Новый проект', format: 'Формат кадра', rename: 'Переименовать', close: 'К проектам', remove: 'Удалить', cancel: 'Отмена', install: 'Установить «Чётко»' },
] as const;

async function centred(page: Page, dialog: Locator) {
  await expect(dialog).toBeVisible();
  const viewport = page.viewportSize()!;
  await expect.poll(async () => {
    const box = (await dialog.boundingBox())!;
    return Math.max(Math.abs(box.x + box.width / 2 - viewport.width / 2), Math.abs(box.y + box.height / 2 - viewport.height / 2));
  }).toBeLessThan(2);
}

for (const words of languages) {
  test(`desktop Home places install and project choices in the same workspace (${words.locale})`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript((locale) => {
      localStorage.setItem('kadr.locale', locale);
      localStorage.setItem('kadr.tips', '99');
    }, words.locale);
    await page.goto('./');
    const fine = await page.evaluate(() => matchMedia('(pointer: fine)').matches);
    expect(fine).toBe(true);
    await page.evaluate(() => {
      const offer = new Event('beforeinstallprompt', { cancelable: true });
      Object.assign(offer, {
        prompt: async () => { document.documentElement.dataset.installPrompt = 'shown'; },
        userChoice: Promise.resolve({ outcome: 'accepted' }),
      });
      window.dispatchEvent(offer);
    });

    const create = page.getByRole('button', { name: words.create, exact: true });
    const install = page.getByRole('button', { name: words.install, exact: true });
    const start = page.locator('.ck-home-start');
    const templates = page.locator('.ck-home-template');
    await expect(install).toBeVisible();
    expect((await install.boundingBox())!.y).toBeCloseTo((await create.boundingBox())!.y, 0);
    const startBox = (await start.boundingBox())!;
    const installBox = (await install.boundingBox())!;
    expect(installBox.x + installBox.width).toBeGreaterThan(startBox.x + startBox.width - 32);
    const posters = await templates.locator('.ck-home-art').evaluateAll((arts) => arts.map((art) => getComputedStyle(art).backgroundImage));
    expect(new Set(posters).size).toBe(6);
    await page.screenshot({ path: info.outputPath('home.png') });
    await install.click();
    await expect(page.locator('html')).toHaveAttribute('data-install-prompt', 'shown');

    await create.click();
    const format = page.getByRole('dialog', { name: words.format, exact: true });
    await centred(page, format);
    const formatCards = format.locator('.ck-home-aspect');
    await expect(formatCards).toHaveCount(5);
    expect(new Set(await formatCards.evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().top))).size).toBe(1);
    await page.screenshot({ path: info.outputPath('format.png') });
    await formatCards.first().click();
    await page.getByRole('button', { name: words.close, exact: true }).click();

    await page.getByRole('button', { name: new RegExp(`^${words.rename} `) }).click();
    const rename = page.getByRole('dialog', { name: words.rename, exact: true });
    await centred(page, rename);
    await expect(rename.getByRole('textbox')).toBeFocused();
    await page.screenshot({ path: info.outputPath('rename.png') });
    await page.keyboard.press('Escape');
    await expect(rename).toBeHidden();

    await page.getByRole('button', { name: new RegExp(`^${words.remove} `) }).click();
    const remove = page.getByRole('dialog', { name: new RegExp(`^${words.remove} `) });
    await centred(page, remove);
    await expect(remove.getByRole('button', { name: words.cancel, exact: true })).toBeFocused();
    await page.screenshot({ path: info.outputPath('delete.png') });
    await remove.getByRole('button', { name: words.cancel, exact: true }).click();
    await expect(remove).toBeHidden();
    await expect(page.locator('.project-card')).toHaveCount(1);

    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.locator('.ck-home-dock')).toBeVisible();
    await expect(start.locator('.ck-home-actions')).toBeHidden();
    expect(await start.evaluate((el) => getComputedStyle(el).display)).toBe('contents');
    await page.getByRole('button', { name: words.create, exact: true }).click();
    await expect(format).toBeVisible();
    const phone = (await format.boundingBox())!;
    expect(phone.y + phone.height).toBeCloseTo(812, 0);
    expect(phone.width).toBeCloseTo(375, 0);
    await page.screenshot({ path: info.outputPath('mobile-format.png') });
  });
}
