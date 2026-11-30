// What leaves the device (audit V-238, docs/16 N14). The audit in editor.spec.ts checks hosts and methods, so text in a
// GET to an allowed host went unseen. Here a file name, a project name, a typed line and captions carry marks, and no
// request may contain them in any usual encoding: not in the URL, the headers or the body, on any host, from any thread.
import { expect, test, type Page, type Request } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const fx = (n: string) => path.join(import.meta.dirname, '..', 'fixtures', n);
const tool = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

const FILE_MARK = 'kadrfilemark7q';
const PROJECT_MARK = 'kadrprojmark4w';
const TEXT_MARK = 'Секретнаястрока9';
const CAPTION_MARK = 'Субтитрметка3';
const MARKS = [FILE_MARK, PROJECT_MARK, TEXT_MARK, CAPTION_MARK];

/** Every form a mark could travel in: plain, URL-encoded, hex, and base64 at each of the three byte alignments. */
function forms(mark: string): string[] {
  const bytes = Buffer.from(mark, 'utf8');
  const out = [mark, encodeURIComponent(mark), encodeURIComponent(mark).toLowerCase(), bytes.toString('hex')];
  for (const skip of [0, 1, 2]) {
    const b64 = bytes.subarray(skip).toString('base64').replace(/=+$/, '');
    // The last characters depend on the bytes that follow; the middle does not.
    out.push(b64.slice(0, -2), b64.slice(0, -2).replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return out;
}
const LOOK_FOR = MARKS.flatMap((m) => forms(m).map((form) => ({ mark: m, form })));

type Seen = { url: string; text: string; missingHeaders?: { bootstrap: boolean; reason: string } };
async function record(r: Request, bootstrap: boolean): Promise<Seen> {
  let missingHeaders: Seen['missingHeaders'];
  const headers = await r.allHeaders().catch((error: unknown) => {
    missingHeaders = { bootstrap, reason: error instanceof Error ? error.message : String(error) };
    return r.headers();
  });
  const body = r.postDataBuffer();
  return { url: r.url(), text: [r.url(), ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), body?.toString('latin1') ?? '', body?.toString('utf8') ?? ''].join('\n'), missingHeaders };
}
const leaks = (seen: Seen[]) => seen.flatMap((s) => LOOK_FOR.filter((l) => s.text.includes(l.form)).map((l) => `${l.mark} (as ${l.form}) in ${s.url}`));

test.use({ storageState: { cookies: [], origins: [] } });

test('names and text stay on the device: no request carries them, and the check sees one that does', async ({ page, context }, info) => {
  test.setTimeout(300_000);
  const workerScript = new URL('sw.js', info.project.use.baseURL!).href;
  expect(await context.cookies(), 'the canary starts in a fresh context').toEqual([]);
  const requests: { request: Request; seen: Promise<Seen> }[] = [];
  let privateInput = false;
  context.on('request', (r) => {
    if (/^(blob|data):/.test(r.url())) return;
    const bootstrap = !privateInput && r.url() === workerScript && r.serviceWorker()?.url() === workerScript
      && r.resourceType() === 'script' && r.method() === 'GET' && r.headers()['service-worker'] === 'script'
      && r.postDataBuffer() === null;
    requests.push({ request: r, seen: record(r, bootstrap) });
  });
  page.on('dialog', (d) => {
    if (d.type() === 'prompt') {
      privateInput = true;
      void d.accept(PROJECT_MARK);
    } else void d.accept();
  });
  await page.addInitScript(() => {
    localStorage.setItem('kadr.tips', '99'); localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.locale', 'en');
    localStorage.setItem('kadr.hint.move', '1');
    localStorage.setItem('kadr.iosVideoTip.v3', '1');
    localStorage.setItem('kadr.exportPrefs', JSON.stringify({ quick: false }));
    Object.defineProperty(navigator, 'canShare', { value: undefined }); // headless WebKit has no share sheet
  });

  const video = info.outputPath(`${FILE_MARK}.mp4`), srt = info.outputPath('c.srt');
  fs.copyFileSync(fx('landscape.mp4'), video);
  fs.writeFileSync(srt, `1\n00:00:00,500 --> 00:00:03,000\n${CAPTION_MARK}\n`);

  await page.goto('./');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  await expect(page.locator('.preview-canvas')).toBeVisible();

  await tool(page, 'Captions').click();
  const subs = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import .srt or .vtt' }).click();
  privateInput = true;
  await (await subs).setFiles(srt);
  await expect(page.locator('.clip-caption')).toHaveCount(1);
  await page.getByRole('button', { name: 'Done' }).click();
  await page.keyboard.press('Escape');
  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();

  const media = page.waitForEvent('filechooser');
  await tool(page, 'Media').click();
  await (await media).setFiles(video);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  if (await close.isVisible()) await close.click();

  await tool(page, 'Text').click();
  await page.getByRole('textbox', { name: 'Text', exact: true }).fill(TEXT_MARK);
  await page.getByRole('button', { name: 'Done' }).click();
  await page.waitForTimeout(1200); // autosave: the words reach storage

  await page.getByRole('button', { name: 'Export' }).first().click();
  await page.getByRole('radio', { name: 'Video', exact: true }).click();
  await page.getByRole('radio', { name: 'Small file' }).click();
  await page.getByRole('button', { name: 'Export video' }).click();
  await expect(page.getByText(/Ready: .* MB/)).toBeVisible({ timeout: 120_000 });
  await page.getByRole('button', { name: 'Done' }).click();

  // The name is typed on the home screen; coming back there also loads whatever the home screen loads.
  await page.goto('./');
  await page.getByRole('button', { name: /^Rename / }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Rename' }); // the app's own sheet since Chetko Ч4 release 2
  await sheet.getByRole('textbox', { name: 'Project name' }).fill(PROJECT_MARK);
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: `Open ${PROJECT_MARK}` })).toBeVisible();
  await page.waitForTimeout(800);

  // Observe real browser requests. The URL and method identify each control, so other traffic stays in the quiet scan.
  const base = new URL(page.url());
  const planted = new Map<Request, string>();
  const plant = async (target: URL, method: string, mark: string, send: (url: string) => Promise<void>) => {
    const start = requests.length;
    const matches = () => requests.slice(start).filter(({ request }) => request.url() === target.href && request.method() === method);
    await send(target.href);
    await expect.poll(() => matches().length, { message: `the planted ${method} ${target.pathname} request was recorded` }).toBeGreaterThan(0);
    for (const { request } of matches()) planted.set(request, mark);
  };
  const get = (url: string) => page.evaluate(async (target) => { await fetch(target); }, url);
  await plant(new URL(`?t=${encodeURIComponent(TEXT_MARK)}`, base), 'GET', TEXT_MARK, get);
  await plant(new URL(`?x=${Buffer.from(FILE_MARK).toString('base64')}`, base), 'GET', FILE_MARK, get);
  const cookie = new URL('.kadr-privacy-cookie', base);
  await context.addCookies([{ name: 'kadr-privacy-canary', value: PROJECT_MARK, domain: cookie.hostname, path: cookie.pathname }]);
  await plant(cookie, 'GET', PROJECT_MARK, get);
  await plant(new URL('.kadr-privacy-body', base), 'POST', CAPTION_MARK, (url) => page.evaluate(async ({ target, mark }) => {
    await fetch(target, { method: 'POST', body: mark });
  }, { target: url, mark: CAPTION_MARK }));
  await plant(new URL(`?w=${encodeURIComponent(CAPTION_MARK)}`, base), 'GET', CAPTION_MARK, (url) => page.evaluate(async (target) => {
    const src = `fetch(${JSON.stringify(target)}).then(() => postMessage(true), () => postMessage(false))`;
    const blob = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const worker = new Worker(blob);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker control fetch did not settle')), 5000);
        worker.onmessage = ({ data }) => {
          clearTimeout(timer);
          if (data) resolve(); else reject(new Error('worker control fetch failed'));
        };
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(blob);
    }
  }, url));

  // Chromium can leave allHeaders pending for a SW script with no response. Closing the context ends that wait.
  // Only the browser-owned worker bootstrap before any private input may lack raw headers. It is still scanned.
  await context.close();
  const captured = await Promise.all(requests.map(async ({ request, seen }) => ({ request, seen: await seen })));
  const incomplete = captured.flatMap(({ seen }) => seen.missingHeaders ? [{ url: seen.url, ...seen.missingHeaders }] : []);
  if (incomplete.length) console.log('privacy canary incomplete raw headers:', JSON.stringify(incomplete));
  expect(incomplete.filter(({ bootstrap }) => !bootstrap), 'all requests outside pre-input SW bootstrap have raw headers').toEqual([]);
  const quiet = captured.filter(({ request }) => !planted.has(request)).map(({ seen }) => seen);
  expect(quiet.length, 'the page loaded through the recorder').toBeGreaterThan(3);
  expect(leaks(quiet)).toEqual([]);
  for (const { request, seen } of captured) {
    const mark = planted.get(request);
    if (mark) expect(leaks([seen]).join('\n'), `the detector sees ${mark} in ${seen.url}`).toContain(mark);
  }
  console.log(`privacy marks (${info.project.name}): ${quiet.length} requests clean, ${path.basename(video)} and three texts absent; 5 planted leaks seen`);
});
