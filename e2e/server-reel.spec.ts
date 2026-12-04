import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { exportAs, probe } from './qa-media-kit';

test.use({ serviceWorkers: 'block' });

const fixture = (name: string) => path.join(import.meta.dirname, '..', 'fixtures', name);
const capability = { available: true, model: 'gigaam-v3', language: 'russian', maxSeconds: 600, maxBytes: 19_200_044, retentionSeconds: 900 };
const words = [
  { text: 'привет', t0: 0.1, t1: 0.4 },
  { text: 'эм', t0: 1.1, t1: 1.3 },
  { text: 'друзья', t0: 2, t1: 2.5 },
];
const result = { language: 'russian', words, speech: [[0.1, 2.5]] };

async function setup(page: Page) {
  const calls = { uploads: 0, deletes: 0, localModels: 0 };
  page.on('request', (r) => { if (/\.onnx(\.parts\/\d+)?(\?|$)/.test(r.url())) calls.localModels++; });
  await page.addInitScript(() => {
    localStorage.setItem('kadr.tips', '99');
    localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.locale', 'en');
    localStorage.setItem('kadr.reel', JSON.stringify({ music: null, pauses: false, language: 'russian', execution: 'server' }));
  });
  await page.route('**/api/speech/capabilities', (route) => route.fulfill({ json: capability }));
  await page.route('**/api/speech/jobs', async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['content-type']).toBe('audio/wav');
    expect(route.request().postDataBuffer()?.subarray(0, 4).toString()).toBe('RIFF');
    calls.uploads++;
    await route.fulfill({ status: 202, json: { id: `job-${calls.uploads}`, token: 'test-token' } });
  });
  return calls;
}

async function newProject(page: Page, name: string) {
  await page.goto('./');
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Media', exact: true }).click();
  await (await chooser).setFiles(fixture(name));
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await page.getByRole('button', { name: 'Close tools' }).click();
}

test('reel home auto-start is local, remote cancel deletes the job, retry makes one undoable reel', async ({ page }) => {
  const calls = await setup(page);
  await page.route('**/api/speech/jobs/*', async (route) => {
    const req = route.request();
    expect(req.headers().authorization).toBe('Bearer test-token');
    if (req.method() === 'DELETE') {
      calls.deletes++;
      await route.fulfill({ status: 204 });
    } else {
      await route.fulfill({ json: req.url().endsWith('job-1') ? { status: 'running' } : { status: 'done', result } });
    }
  });
  await page.goto('./');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.ck-home-reel').click();
  await (await chooser).setFiles(fixture('eval_ru.mp4'));
  await page.getByRole('button', { name: 'Not now', exact: true }).click();
  const device = page.getByRole('radio', { name: 'On this device', exact: true });
  const remote = page.getByRole('radio', { name: 'On the server', exact: true });
  await expect(device).toHaveAttribute('aria-checked', 'true');
  await remote.click();
  await expect(page.getByText(/Russian speech only.*Projects up to 10 minutes/)).toBeVisible();
  await expect(page.getByText(/server receives the voice as it sounds before voice effects/)).toBeVisible();
  expect(calls.uploads).toBe(0);
  const upload = page.getByRole('button', { name: 'Upload audio and make the reel', exact: true });
  await upload.click();
  await expect(page.getByText('Recognizing Russian speech on the server…')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(upload).toBeVisible();
  await expect.poll(() => calls.deletes).toBe(1);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await expect(page.locator('.clip-caption, .clip-text')).toHaveCount(0);

  await upload.click();
  const done = page.locator('.reel-done');
  await expect(done).toContainText('Fillers and repeats removed: 1');
  await expect(done).toContainText('Captions: 2 words');
  await expect(done).toContainText('Title: “Привет друзья”');
  await expect.poll(() => calls.deletes).toBe(2);
  expect(calls.uploads).toBe(2);
  expect(calls.localModels).toBe(0);
  await page.getByRole('button', { name: 'Undo all', exact: true }).click();
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await expect(page.locator('.clip-caption, .clip-text')).toHaveCount(0);
});

test('local reel on a silent video completes without an upload or speech model', async ({ page }) => {
  const calls = await setup(page);
  await newProject(page, 'silent.mp4');
  await page.getByRole('button', { name: 'Reel in 1 tap', exact: true }).click();
  await page.getByRole('button', { name: 'Make the reel', exact: true }).click();
  await expect(page.locator('.reel-done')).toContainText('No speech found');
  expect(calls.uploads).toBe(0);
  expect(calls.localModels).toBe(0);
});

test('server transcript times are matched to the user’s script on-device and the captions can be undone', async ({ page }) => {
  const calls = await setup(page);
  await page.route('**/api/speech/jobs/*', (route) => route.request().method() === 'DELETE'
    ? route.fulfill({ status: 204 }) : route.fulfill({ json: { status: 'done', result } }));
  await newProject(page, 'eval_ru.mp4');
  await page.getByRole('button', { name: 'Captions', exact: true }).click();
  await page.getByRole('button', { name: 'Not now', exact: true }).click();
  await page.getByRole('radio', { name: 'From my text', exact: true }).click();
  await page.getByRole('textbox', { name: 'Your text', exact: true }).fill('Привет, друзья!');
  await page.getByRole('radio', { name: 'On the server', exact: true }).click();
  expect(calls.uploads).toBe(0);
  await page.getByRole('button', { name: 'Upload audio and create captions', exact: true }).click();
  const captions = page.locator('.caption-row input');
  await expect(captions).toHaveCount(2);
  await expect(captions.nth(0)).toHaveValue(/^привет,$/i);
  await expect(captions.nth(1)).toHaveValue('друзья!');
  expect(calls.uploads).toBe(1);
  expect(calls.localModels).toBe(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.locator('.clip-caption')).toHaveCount(0);
});

test('the generated reel keeps Видеоредактор whole in the title and captions in preview and export', async ({ page }, info) => {
  test.setTimeout(60_000);
  const calls = await setup(page);
  await page.addInitScript(() => {
    localStorage.setItem('kadr.exportPrefs', JSON.stringify({ quick: false }));
    Object.defineProperty(navigator, 'canShare', { value: undefined });
    const words: { text: string; fill: string }[] = [];
    Object.assign(window, { reelWords: words });
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (word, x, y, maxWidth?) {
      if (/ВИДЕОРЕДАК/.test(word)) words.push({ text: word, fill: String(this.fillStyle) });
      if (maxWidth === undefined) draw.call(this, word, x, y);
      else draw.call(this, word, x, y, maxWidth);
    };
  });
  await page.route('**/api/speech/jobs/*', (route) => route.request().method() === 'DELETE'
    ? route.fulfill({ status: 204 }) : route.fulfill({ json: { status: 'done', result: {
      language: 'russian', speech: [[0.05, 2]], words: [
        { text: 'это', t0: 0.05, t1: 0.25 }, { text: 'видеоредактор', t0: 0.25, t1: 0.85 },
        { text: 'Кадр.', t0: 0.85, t1: 2 },
      ],
    } } }));
  await newProject(page, 'eval_ru.mp4');
  await page.getByRole('button', { name: 'Reel in 1 tap', exact: true }).click();
  await page.getByRole('radio', { name: 'On the server', exact: true }).click();
  await page.getByRole('button', { name: 'Upload audio and make the reel', exact: true }).click();
  await expect(page.locator('.reel-done')).toContainText('Title: “Это видеоредактор Кадр.”');
  await expect(page.locator('.clip-text')).toHaveCount(1);
  await expect(page.locator('.clip-caption')).toHaveCount(1);
  expect(calls.uploads).toBe(1);
  await page.getByRole('button', { name: 'Watch the reel', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.locator('.tl-scroll').evaluate((element) => { element.scrollLeft = 0.6 * 60; });
  const drawn = () => page.evaluate(() => (window as unknown as { reelWords: { text: string; fill: string }[] }).reelWords.splice(0));
  const evidence = { title: false, caption: false, split: [] as string[] };
  const capture = async () => {
    for (const row of await drawn()) {
      if (row.text !== 'ВИДЕОРЕДАКТОР') evidence.split.push(row.text);
      else if (row.fill === '#111111') evidence.title = true;
      else evidence.caption = true;
    }
    return evidence;
  };
  await expect.poll(capture, { timeout: 5000, message: 'the preview draws the whole word for both layers' }).toEqual({ title: true, caption: true, split: [] });
  await page.locator('.preview-canvas').screenshot({ path: info.outputPath('reel-preview.png') });
  await drawn();
  const photo = await exportAs(page, info, 'Photo', 'Save photo');
  const [stream] = probe(photo).streams;
  expect(stream).toMatchObject({ codec_name: 'mjpeg', nb_read_frames: '1' });
  expect(stream.width! * 16).toBe(stream.height! * 9);
  Object.assign(evidence, { title: false, caption: false });
  expect(await capture(), 'the exported photo draws the whole word for both layers').toEqual({ title: true, caption: true, split: [] });
});
