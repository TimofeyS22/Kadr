import { devices, expect, test, type Page, type Request } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { renderLegal } from '../seo/render';

const SINK = '/api/reliability/v2/count';
const FILE_MARK = 'kadrfilemark7q', PROJECT_MARK = 'kadrprojmark4w', TEXT_MARK = 'Секретнаястрока9';
const MARKS = [FILE_MARK, PROJECT_MARK, TEXT_MARK].flatMap((m) => [m, encodeURIComponent(m), Buffer.from(m).toString('base64').slice(0, -2)]);
const ALLOWED = [/^127\.0\.0\.1$/, /^localhost$/, /^timofeys22\.github\.io$/];

// Read the pages from the network so the service worker cannot replace the test's enabled shell with its cached copy.
test.use({
  serviceWorkers: 'block', isMobile: false, hasTouch: false,
  viewport: { width: 820, height: 900 },
});

const CONSENT_ENTRY = 'assets/privacy-consent-test.js';
let fallbackScript: Promise<string> | undefined;

function consentScript() {
  // The default CI build has no consent entry. Build just the actual Privacy module for that fixture.
  return fallbackScript ??= import('vite').then(async ({ build }) => {
    const result = await build({
      configFile: false, publicDir: false, logLevel: 'silent',
      build: { write: false, rollupOptions: { input: path.resolve(import.meta.dirname, '../src/lib/privacy-consent.ts') } },
    });
    const bundle = Array.isArray(result) ? result[0] : result;
    if (!bundle || !('output' in bundle)) throw new Error('Privacy test bundle is missing');
    const entry = bundle.output.find((file) => file.type === 'chunk' && file.isEntry);
    if (!entry || entry.type !== 'chunk') throw new Error('Privacy test entry is missing');
    return entry.code;
  });
}

type Sent = { day: string; device: string; operation: string; outcome: string };
async function sinkPage(page: Page, baseURL: string | undefined, desktop = true) {
  const events: Sent[] = [];
  const requests: { url: string; text: string }[] = [];
  page.context().on('request', (r: Request) => {
    if (/^(blob|data):/.test(r.url())) return;
    requests.push({ url: r.url(), text: [r.url(), JSON.stringify(r.headers()), r.postData() ?? ''].join('\n') });
  });
  await page.route((url) => url.pathname === SINK, (route) => {
    events.push(route.request().postDataJSON() as Sent);
    return route.fulfill({ status: 204 });
  });
  const home = new URL(baseURL ?? 'http://127.0.0.1/').href;
  const rootIndex = new URL('index.html', home).pathname;
  await page.route((u) => u.href === home || u.pathname === rootIndex, async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const res = await route.fetch();
    const original = await res.text();
    const html = original.includes('name="kadr-reliability"') ? original
      : original.replace('</head>', '<meta name="kadr-reliability" content="1" /></head>');
    const headers = Object.fromEntries(Object.entries(res.headers()).filter(([k]) => !/^content-(length|encoding)$/i.test(k)));
    return route.fulfill({ status: res.status(), body: html, headers: { ...headers, 'content-type': 'text/html' } });
  });
  await page.route((u) => u.pathname === new URL(CONSENT_ENTRY, home).pathname, async (route) => {
    await route.fulfill({ contentType: 'text/javascript', body: await consentScript() });
  });
  for (const lang of ['en', 'ru'] as const) {
    await page.route(new URL(`${lang}/privacy/`, home).href, async (route) => {
      const response = await route.fetch();
      if ((await response.text()).includes('id="reliability-consent"')) return route.fulfill({ response });
      await route.fulfill({ contentType: 'text/html', body: renderLegal('privacy', lang, home, CONSENT_ENTRY) });
    });
  }
  page.on('dialog', (d) => void d.accept()); // «Leave the page?» while an export runs: yes
  await page.addInitScript((emulateDesktop) => {
    if (emulateDesktop) {
      // Preserve the actual engine token and version while removing the emulated mobile OS tokens.
      const ua = navigator.userAgent
        .replace(/\([^)]*\)/, '(Macintosh; Intel Mac OS X 10_15_7)')
        .replace(/\sMobile(?:\/[^\s]+)?/g, '');
      Object.defineProperty(navigator, 'userAgent', { value: ua });
    }
    // A person, not a robot: the sink stays quiet under automation (src/lib/events.ts), which this test is.
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    for (const [k, v] of Object.entries({ 'kadr.tips': '99', 'kadr.iosFormatCard.v1': '1', 'kadr.locale': 'en', 'kadr.hint.move': '1', 'kadr.iosVideoTip.v3': '1' })) localStorage.setItem(k, v);
    localStorage.setItem('kadr.exportPrefs', JSON.stringify({ quick: false }));
    Object.defineProperty(navigator, 'canShare', { value: undefined }); // headless WebKit has no share sheet
  }, desktop);
  return { events, requests, names: () => events.map((e) => `${e.operation}:${e.outcome}`) };
}

const tool = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const EN_CONSENT = 'Send anonymous statistics';
const RU_CONSENT = 'Отправлять обезличенную статистику';

async function privacy(page: Page, locale: 'ru' | 'en' = 'en') {
  await page.goto(`${locale}/privacy/`);
  const toggle = page.getByRole('switch', { name: locale === 'ru' ? RU_CONSENT : EN_CONSENT });
  await expect(toggle).toBeVisible();
  return toggle;
}

async function newProjectWith(page: Page, file: string) {
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  await expect(page.locator('.preview-canvas')).toBeVisible();
  const media = page.waitForEvent('filechooser');
  await tool(page, 'Media').click();
  await (await media).setFiles(file);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();
}

async function exportVideo(page: Page) {
  await page.getByRole('button', { name: 'Export' }).first().click();
  await page.getByRole('radio', { name: 'Video', exact: true }).click();
  await page.getByRole('radio', { name: 'Small file' }).click();
  await page.getByRole('button', { name: 'Export video' }).click();
}

test('with a sink, only outcome events leave, to the same origin, without names or text; the Privacy switch stops them (G-3)', async ({ page, baseURL }, info) => {
  test.setTimeout(300_000);
  const s = await sinkPage(page, baseURL);
  const video = info.outputPath(`${FILE_MARK}.mp4`);
  fs.copyFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'landscape.mp4'), video);
  const sw = await privacy(page);
  await expect(sw).not.toBeChecked();
  await page.goto('./');
  await expect(page.getByRole('switch', { name: EN_CONSENT })).toHaveCount(0);
  await newProjectWith(page, video);
  expect(s.events).toEqual([]);
  await privacy(page);
  await sw.click();
  await expect(sw).toBeEnabled();
  await expect(sw).toBeChecked();
  await page.goto('./');
  await page.getByRole('button', { name: /^Open / }).first().click();
  await tool(page, 'Text').click();
  await page.getByRole('textbox', { name: 'Text', exact: true }).fill(TEXT_MARK);
  await page.getByRole('button', { name: 'Done' }).click();
  await exportVideo(page);
  await expect(page.getByText(/Ready: .* MB/)).toBeVisible({ timeout: 120_000 });
  await page.getByRole('button', { name: 'Done' }).click();
  await expect.poll(s.names).toEqual(['export:started', 'export:succeeded']);
  // The project name also stays out of the network trace.
  await page.goto('./');
  await page.getByRole('button', { name: /^Rename / }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Rename' });
  await sheet.getByRole('textbox', { name: 'Project name' }).fill(PROJECT_MARK);
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: `Open ${PROJECT_MARK}` })).toBeVisible();

  for (const message of s.events) {
    expect(Object.keys(message).sort()).toEqual(['day', 'device', 'operation', 'outcome']);
    expect(message.device).toBe('desktop');
  }
  const outside = s.requests.filter((r) => !ALLOWED.some((h) => h.test(new URL(r.url).hostname)));
  expect(outside.map((r) => r.url), 'no new host').toEqual([]);
  const leaks = s.requests.flatMap((r) => MARKS.filter((m) => r.text.includes(m)).map((m) => `${m} in ${r.url}`));
  expect(leaks, 'no file name, project name or text in any request').toEqual([]);
  // The control: a request that does carry a mark is seen, to the sink too. If the recorder goes blind, this goes red.
  const seen = s.requests.length;
  await page.evaluate(async ([url, m]) => { await fetch(url, { method: 'POST', body: JSON.stringify({ eventName: 'x', props: { m } }) }).catch(() => undefined); }, [SINK, FILE_MARK]);
  await expect.poll(() => s.requests.slice(seen).filter((r) => r.text.includes(FILE_MARK)).length, { message: 'a planted leak is seen' }).toBeGreaterThan(0);

  await privacy(page);
  await expect(sw).toBeChecked();
  await sw.click();
  await expect(sw).toBeEnabled();
  await expect(sw).not.toBeChecked();
  const before = s.events.length;
  await page.goto('./');
  await page.getByRole('button', { name: `Open ${PROJECT_MARK}` }).click();
  await exportVideo(page);
  await expect(page.getByText(/Ready: .* MB/)).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(1000);
  expect(s.events.length, 'nothing after the person said no').toBe(before);
});

test('an export the tab did not finish is sent as abandoned when Kadr opens again, once (G-3, docs/16 Z3)', async ({ page, baseURL }) => {
  test.setTimeout(300_000);
  const s = await sinkPage(page, baseURL);
  const sw = await privacy(page);
  await sw.click();
  await expect(sw).toBeEnabled();
  await expect(sw).toBeChecked();
  await page.goto('./');
  await newProjectWith(page, path.join(import.meta.dirname, '..', 'fixtures', 'long_1.mp4')); // 60 s: the export is still running
  await exportVideo(page);
  await expect.poll(s.names).toContain('export:started');
  await page.reload(); // the page is gone mid-export
  await expect.poll(s.names).toContain('export:interrupted');
  await page.reload();
  await page.waitForTimeout(1500);
  expect(s.names().filter((n) => n === 'export:interrupted'), 'said once').toHaveLength(1);
  expect(s.names()).not.toContain('export:succeeded');
});

test('mobile Privacy requires fresh consent and reports only the coarse device category', async ({ browser, baseURL }, info) => {
  const iphone = info.project.name === 'iphone-webkit';
  const context = await browser.newContext({ ...devices[iphone ? 'iPhone 15' : 'Pixel 7'], baseURL, serviceWorkers: 'block' });
  try {
    await context.addInitScript(() => localStorage.setItem('kadr.reliability.optin', '1'));
    const page = await context.newPage();
    const s = await sinkPage(page, baseURL, false);
    const media = path.join(import.meta.dirname, '..', 'fixtures', 'landscape.mp4');
    const ru = await privacy(page, 'ru');
    await expect(ru).not.toBeChecked();
    await page.goto('./');
    await expect(page.getByRole('switch', { name: EN_CONSENT })).toHaveCount(0);
    await newProjectWith(page, media);
    expect(s.events).toEqual([]);

    await privacy(page, 'ru');
    await ru.press('Space');
    await expect(ru).toBeEnabled();
    await expect(ru).toBeChecked();
    await page.screenshot({ path: info.outputPath('privacy-consent-ru.png') });
    const en = await privacy(page, 'en');
    await expect(en).toBeChecked();
    await page.goto('./');
    await newProjectWith(page, media);
    await expect.poll(s.names).toEqual(['import:started', 'import:succeeded']);
    for (const message of s.events) {
      expect(Object.keys(message).sort()).toEqual(['day', 'device', 'operation', 'outcome']);
      expect(message.device).toBe(iphone ? 'iphone' : 'android');
    }
  } finally {
    await context.close();
  }
});
