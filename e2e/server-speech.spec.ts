import { expect, test } from '@playwright/test';
import path from 'node:path';

test.use({ serviceWorkers: 'block' });

test('server captions require a fresh upload click, cancel remotely, and can be created on retry', async ({ page }) => {
  let starts = 0;
  let deletes = 0;
  const modelRequests: string[] = [];
  page.on('request', (r) => { if (/\.onnx(\.parts\/\d+)?(\?|$)/.test(r.url())) modelRequests.push(r.url()); });
  await page.route('**/api/speech/capabilities', (route) => route.fulfill({
    json: { available: true, model: 'gigaam-v3', language: 'russian', maxSeconds: 600, maxBytes: 19_200_044, retentionSeconds: 900 },
  }));
  await page.route('**/api/speech/jobs', async (route) => {
    const req = route.request();
    expect(req.method()).toBe('POST');
    expect(req.headers()['content-type']).toBe('audio/wav');
    expect(req.postDataBuffer()?.subarray(0, 4).toString()).toBe('RIFF');
    starts++;
    await route.fulfill({ status: 202, json: { id: `job-${starts}`, token: `secret-${starts}` } });
  });
  await page.route('**/api/speech/jobs/*', async (route) => {
    const req = route.request();
    const id = /job-(\d+)$/.exec(req.url())?.[1];
    expect(req.headers().authorization).toBe(`Bearer secret-${id}`);
    if (req.method() === 'DELETE') {
      deletes++;
      await route.fulfill({ status: 204 });
    } else {
      await route.fulfill({ json: id === '1' ? { status: 'running' } : {
        status: 'done',
        result: { language: 'russian', words: [{ text: 'Привет', t0: 0.1, t1: 0.4 }], speech: [[0.1, 0.4]] },
      } });
    }
  });
  await page.addInitScript(() => {
    localStorage.setItem('kadr.tips', '99');
    localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.locale', 'en');
    // A prior preference cannot authorize sending media on an automatic captions run.
    localStorage.setItem('kadr.captionLook', JSON.stringify({ model: 'ru', execution: 'server' }));
  });
  await page.goto('./');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Media', exact: true }).click();
  await (await chooser).setFiles(path.join(import.meta.dirname, '..', 'fixtures', 'eval_ru.mp4'));
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await page.getByRole('button', { name: 'Close tools' }).click();
  await page.getByRole('button', { name: 'Captions', exact: true }).click();
  await page.getByRole('button', { name: 'Not now', exact: true }).click({ timeout: 20_000 });
  const device = page.getByRole('radio', { name: 'On this device', exact: true });
  const server = page.getByRole('radio', { name: 'On the server', exact: true });
  await expect(device).toHaveAttribute('aria-checked', 'true');
  expect(starts).toBe(0);
  await server.click();
  await expect(page.getByText('Russian speech only · GigaAM v3')).toBeVisible();
  await expect(page.getByText(/delete audio after processing/)).toBeVisible();
  await expect(page.getByText(/server receives the voice as it sounds before voice effects/)).toBeVisible();
  expect(starts).toBe(0);

  const upload = page.getByRole('button', { name: 'Upload audio and create captions' });
  await upload.click();
  await expect(page.getByText('Recognizing Russian speech on the server…')).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(upload).toBeVisible();
  await expect.poll(() => deletes).toBe(1);
  expect(starts).toBe(1);
  await expect(page.locator('.caption-row')).toHaveCount(0);

  await upload.click();
  await expect(page.locator('.caption-row input').first()).toHaveValue(/^привет$/i);
  await expect.poll(() => deletes).toBe(2);
  expect(starts).toBe(2);
  expect(modelRequests).toEqual([]);
});
