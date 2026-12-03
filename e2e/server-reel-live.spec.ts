import { expect, test } from '@playwright/test';
import path from 'node:path';

// Standalone opt-in live test. The only audio uploaded is the public CC BY fixture.
test.use({ serviceWorkers: 'block' });

if (process.env.SERVER_REEL_LIVE === '1') test('public Russian speech makes an undoable reel with one real server job', async ({ page }) => {
  const origin = 'https://chetko-montazh.ru';
  const fixture = path.join(import.meta.dirname, '..', 'fixtures', 'eval_ru_talk.mp4');
  const uploads: string[] = [];
  const deleteStatuses: number[] = [];
  const localModels: string[] = [];
  page.on('request', (request) => {
    if (/\.onnx(\.parts\/\d+)?(\?|$)/.test(request.url())) localModels.push(request.url());
  });
  await page.addInitScript(() => {
    localStorage.setItem('kadr.tips', '99');
    localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.locale', 'en');
    localStorage.setItem('kadr.reel', JSON.stringify({ music: null, pauses: false, language: 'russian' }));
  });
  await page.route('**/api/speech/**', async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (request.method() === 'POST') uploads.push(request.headers()['content-type']);
    // Forward the candidate build's same-origin requests to the existing public ASR API.
    const headers: Record<string, string> = { origin };
    for (const name of ['authorization', 'content-type']) {
      const value = request.headers()[name];
      if (value) headers[name] = value;
    }
    const response = await route.fetch({
      url: new URL(target.pathname + target.search, origin).href, headers, maxRedirects: 0,
    });
    if (request.method() === 'DELETE') deleteStatuses.push(response.status());
    await route.fulfill({ response });
  });

  await page.goto('./');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.ck-home-reel').click();
  await (await chooser).setFiles(fixture);
  await page.getByRole('button', { name: 'Not now', exact: true }).click();
  await page.getByRole('radio', { name: 'On the server', exact: true }).click();
  expect(uploads).toHaveLength(0);
  const started = Date.now();
  await page.getByRole('button', { name: 'Upload audio and make the reel', exact: true }).click();
  await expect(page.locator('.reel-done')).toContainText(/Captions: [1-9]\d* words/, { timeout: 90_000 });
  // On phones the open Reel sheet folds the timeline; clips remain mounted for Undo.
  await expect(page.locator('.clip-caption').first()).toBeAttached();
  await expect(page.locator('.clip-text').first()).toBeAttached();
  await expect.poll(() => deleteStatuses).toEqual([204]);
  expect(uploads).toEqual(['audio/wav']);
  expect(localModels).toHaveLength(0);
  console.log(`Real server reel (${test.info().project.name}): ${Date.now() - started} ms including confirmed job deletion`);
  await page.getByRole('button', { name: 'Undo all', exact: true }).click();
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await expect(page.locator('.clip-caption, .clip-text')).toHaveCount(0);
});
