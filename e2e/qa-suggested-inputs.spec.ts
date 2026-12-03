import { expect, test, type Locator, type Page } from '@playwright/test';
import { audited, fx, newProject, selectClip, tool } from './qa-video-kit';

audited();

const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
async function expectSelected(input: Locator) {
  const size = (await input.inputValue()).length;
  expect(size).toBeGreaterThan(0);
  await expect.poll(() => input.evaluate((el: HTMLInputElement | HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]))
    .toEqual([0, size]);
}

async function expectCaret(input: Locator) {
  await expect.poll(() => input.evaluate((el: HTMLInputElement | HTMLTextAreaElement) =>
    document.activeElement === el && el.selectionStart === el.selectionEnd)).toBe(true);
}

test.describe('desktop keyboard and mouse', () => {
  test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });

  test('generated names select once, and an explicitly saved identical name remains editable', async ({ page }) => {
    await newProject(page);
    const name = field(page, 'Project name');
    const original = await name.inputValue();
    await name.click({ position: { x: 16, y: 12 } });
    await expectSelected(name);
    await name.click({ position: { x: 16, y: 12 } });
    await expectCaret(name);

    await tool(page, 'Back to projects').click();
    await page.getByRole('button', { name: `Open ${original}`, exact: true }).click();
    await name.focus(); // keyboard focus has the same selection behavior as mouse entry
    await expectSelected(name);
    await name.pressSequentially(original);
    await expect(name).toHaveValue(original);
    await name.press('Enter');
    await tool(page, 'Back to projects').click();

    // Home rename already opens ready to replace the displayed value.
    await tool(page, `Rename ${original}`).click();
    const rename = page.getByRole('dialog', { name: 'Rename', exact: true });
    const draft = rename.getByRole('textbox', { name: 'Project name' });
    await expectSelected(draft);
    await rename.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: `Open ${original}`, exact: true }).click();
    await name.click({ position: { x: 16, y: 12 } });
    await expectCaret(name);
  });

  test('the quote template starts with a replaceable name and title', async ({ page }) => {
    await page.goto('./');
    const choose = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: /Quote card/ }).click();
    await (await choose).setFiles(fx('avsync.mp4'));
    const name = field(page, 'Project name');
    await expect(name).toHaveValue('Quote card');
    await name.click();
    await expectSelected(name);
    await selectClip(page, page.locator('.clip-text').first());
    await tool(page, 'Edit text').click();
    const title = field(page, 'Text');
    await expect(title).toHaveValue('“Write your quote here.”');
    await title.click();
    await expectSelected(title);
    await title.pressSequentially('My quote');
    await expect(title).toHaveValue('My quote');
  });
});

test('phone entry uses empty drafts and preserves untouched or authored text', async ({ page }) => {
  await newProject(page);
  const name = field(page, 'Project name');
  const generated = await name.inputValue();
  await name.tap();
  await expect(name).toHaveValue('');
  await expect(name).toHaveAttribute('placeholder', generated);
  await name.press('Enter');
  await expect(name).toHaveValue(generated);
  await name.tap();
  await name.pressSequentially('My project');
  await expect(name).toHaveValue('My project');
  await name.press('Enter');
  await name.tap({ position: { x: 16, y: 12 } });
  await expectCaret(name);
  await expect(name).toHaveValue('My project');
  await name.press('Enter');

  await tool(page, 'Text').click();
  const text = field(page, 'Text');
  await expect(text).toHaveValue('Your text');
  await text.tap();
  await expect(text).toHaveValue('');
  await expect(text).toHaveAttribute('placeholder', 'Your text');
  await text.pressSequentially('My title');
  await expect(text).toHaveValue('My title');
  await tool(page, 'Done').click();
  await selectClip(page, page.locator('.clip-text').first());
  await tool(page, 'Edit text').click();
  await text.tap({ position: { x: 16, y: 12 } });
  await expectCaret(text);
  await expect(text).toHaveValue('My title');
});
