// Seeing failures without a server (docs/12 stage 4): every error toast offers "Details" — version, device, where
// and what kind of error — and copies them for support. Nothing leaves by itself, and no file name or text of the
// person's is in it. The same entries are kept on the device and listed in ?diag.
import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { newProject } from './qa-media-kit';

const fx = (n: string) => path.join(import.meta.dirname, '..', 'fixtures', n);
const tool = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test.use({ serviceWorkers: 'block' }); // the speech worker is rewritten below

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('kadr.tips', '99'); localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.locale', 'en');
    localStorage.setItem('kadr.hint.move', '1');
  });
});

async function project(page: Page, file: string) {
  await page.goto('./');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  const chooser = page.waitForEvent('filechooser');
  await tool(page, 'Media').click();
  await (await chooser).setFiles([fx(file)]);
}

async function copied(page: Page, browserName: string, details: ReturnType<Page['locator']>): Promise<string> {
  const text = (await details.locator('pre').textContent()) ?? '';
  if (browserName === 'chromium') { // WebKit gives no clipboard permission to grant
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await details.getByRole('button', { name: 'Copy for support' }).click();
    await expect(details.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  }
  return text;
}

test('a speech engine error: the toast has Details, they copy, name no file, and ?diag lists them', async ({ page, context, browserName }) => {
  test.setTimeout(300_000);
  // As an iPhone that cannot reserve the speech heap at all (qa-iphone-speech.spec.ts).
  await context.route(/\/assets\/asr\.worker-[\w-]+\.js$/, async (route) => {
    const res = await route.fetch();
    const shim = "{const N=WebAssembly.Memory;function M(d){if(d&&d.shared)throw new RangeError('Out of memory');return new N(d)}M.prototype=N.prototype;Object.defineProperty(WebAssembly,'Memory',{value:M,writable:true,configurable:true});}\n";
    await route.fulfill({ response: res, body: shim + (await res.text()) });
  });
  await project(page, 'speech_en.mp4');
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await page.getByRole('button', { name: 'Close tools' }).click();
  await tool(page, 'Captions').click();
  await page.getByRole('button', { name: 'Download and make captions', exact: true }).click({ timeout: 30_000 }); // the question before the first model download (audit V-181)
  const toast = page.locator('.toast.error').filter({ hasText: 'Not enough memory on this device for the speech model' });
  await expect(toast).toBeVisible({ timeout: 120_000 });
  await toast.getByRole('button', { name: 'Details' }).click();
  await page.waitForTimeout(7000); // opened details keep the toast past its usual 6 s
  const details = toast.locator('.error-details');
  await expect(details).toBeVisible();
  const text = await copied(page, browserName, details);
  expect(text).toMatch(/^Chetko \d+\.\d+\.\d+, \d{4}-\d\d-\d\dT/);
  expect(text).toMatch(browserName === 'webkit' ? /iPhone, iOS [\d.]+/ : /Android [\d.]+, Chrome \d+/);
  expect(text).toMatch(/captions: MediaError: Not enough memory on this device for the speech model/);
  expect(text).not.toContain('speech_en');
  await toast.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(toast).toHaveCount(0);

  await page.goto('./?diag');
  await expect(page.locator('.diag-report')).toContainText(/## Error log\n\S+: Chetko [\d.]+, captions: MediaError: Not enough memory/, { timeout: 60_000 });
  await context.unrouteAll({ behavior: 'ignoreErrors' }); // ?diag starts the speech worker again: its route is not for the next test
});

test('a file that cannot be added: the toast names it, its Details do not', async ({ page, browserName }) => {
  await project(page, 'hostile_text.mp4');
  const toast = page.locator('.toast.error').filter({ hasText: 'hostile_text.mp4' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Details' }).click();
  const text = await copied(page, browserName, toast.locator('.error-details'));
  expect(text).toMatch(/MediaError: /);
  expect(text).not.toContain('hostile_text');
});

test('Q-2: a missing font module on project reopen offers recovery and keeps the error details', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'WebKit can reuse the module on reload and bypass the controlled network denial');
  test.setTimeout(20_000);
  const module = /\/assets\/customFonts-[\w-]+\.js$/;
  let denyFont = false;
  let returned404 = false;
  await context.route(module, async (route) => {
    if (!denyFont) { await route.continue(); return; }
    await route.fulfill({ status: 404, body: '' });
    returned404 = true;
  });
  await newProject(page);
  await tool(page, 'Text').click();
  await page.getByRole('textbox', { name: 'Text', exact: true }).fill('Saved design');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add font' }).click();
  await (await chooser).setFiles(path.join(import.meta.dirname, '..', 'node_modules/@fontsource/press-start-2p/files/press-start-2p-latin-400-normal.woff2'));
  await expect(page.getByRole('radiogroup', { name: 'Font' }).getByRole('radio', { name: 'press-start-2p-latin-400-normal' })).toBeChecked();
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.getByRole('button', { name: 'Open Project 1' })).toBeVisible();
  // The update recovery already tried reloading. A second missing script must offer a way out in the editor.
  await page.evaluate(() => sessionStorage.setItem('kadr.reloadedForUpdate', String(Date.now())));
  denyFont = true;
  await page.reload();
  const toast = page.locator('.toast.error').filter({ hasText: 'Part of Chetko did not load. Reload the page.' });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('button', { name: 'Open Project 1' }).click();
  await expect.poll(() => returned404, { timeout: 5000, message: 'the browser requested the missing font module' }).toBe(true);
  await expect(page.locator('.clip-text')).toHaveCount(1);
  await expect.poll(async () => ({ reported: await toast.isVisible(), errors }), { timeout: 5000, message: 'the failed font import belongs to the project-open flow' })
    .toMatchObject({ reported: true, errors: [] });
  await toast.getByRole('button', { name: 'Details' }).click();
  await expect(toast.locator('.error-details pre')).toContainText(/Importing a module script failed|Failed to fetch dynamically imported module/);
  await context.unroute(module);
  await page.reload();
  await expect(page.locator('.clip-text')).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => [...document.fonts].some((font) =>
    font.family.replace(/["']/g, '').startsWith('Kadr Custom ') && font.status === 'loaded'))).toBe(true);
  expect(errors).toEqual([]);
});
