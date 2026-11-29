import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, devices, webkit } from 'playwright';

const live = new URL('http://127.0.0.1:4651/Kadr/');
const next = new URL('http://localhost:4651/Kadr/next/');
const stage = process.argv[2];
const manifestText = await fs.readFile(`${stage}/sw.js`, 'utf8');
const entries = [...manifestText.matchAll(/\{url:"([^"]+)",revision:(null|"[^"]+")\}/g)];
const badAssets = [];
for (let i = 0; i < entries.length; i += 8) {
  await Promise.all(entries.slice(i, i + 8).map(async ([, path, revision]) => {
    const url = new URL(path, next);
    const rev = JSON.parse(revision);
    if (rev) url.searchParams.set('__WB_REVISION__', rev);
    const response = await fetch(url);
    const mime = response.headers.get('content-type');
    const body = Buffer.from(await response.arrayBuffer());
    const expected = await fs.readFile(`${stage}/${decodeURIComponent(path)}`);
    if (!response.ok || !body.equals(expected) || (path.endsWith('.js') && !/javascript/.test(mime ?? ''))) {
      badAssets.push({ path, status: response.status, mime, bytesMatch: body.equals(expected) });
    }
  }));
}

const result = { precache: { total: entries.length, failures: badAssets }, browsers: {} };
const states = (page) => page.evaluate(async () => ({
  url: location.href,
  marker: document.querySelector('.ck-home-stage')?.textContent ?? null,
  noindex: document.querySelector('meta[name=robots]')?.getAttribute('content') ?? null,
  projects: document.querySelectorAll('.project-open').length,
  controller: navigator.serviceWorker.controller?.scriptURL ?? null,
  registrations: (await navigator.serviceWorker.getRegistrations()).map((r) => ({
    scope: r.scope,
    installing: r.installing?.state ?? null,
    waiting: r.waiting?.state ?? null,
    active: r.active?.state ?? null,
  })),
}));

async function waitActivated(page, scope, changes, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = (await states(page)).registrations.find((r) => r.scope === scope) ?? null;
    if (JSON.stringify(value) !== JSON.stringify(changes.at(-1))) changes.push(value);
    if (value?.active === 'activated') return;
    await delay(250);
  }
  throw new Error(`Worker at ${scope} did not activate in ${timeout} ms`);
}

for (const [engine, type, device] of [['webkit', webkit, 'iPhone 15'], ['chromium', chromium, 'Pixel 7']]) {
  const browser = await type.launch();
  const events = [];
  const observed = result.browsers[engine] = { events };
  try {
    const page = await browser.newPage({ ...devices[device] });
    page.setDefaultTimeout(15_000);
    const context = page.context();
    context.on('requestfailed', (req) => { if (req.url().startsWith(next.href)) events.push({ requestFailed: req.url(), failure: req.failure() }); });
    context.on('response', (res) => { if (res.url().startsWith(next.href) && res.status() >= 400) events.push({ responseError: res.url(), status: res.status() }); });
    page.on('console', (msg) => { if (msg.type() === 'error') events.push({ pageError: msg.text() }); });
    if (engine === 'chromium') {
      const devtools = await context.newCDPSession(page);
      devtools.on('ServiceWorker.workerErrorReported', ({ errorMessage }) => { events.push({ workerError: errorMessage }); });
      await devtools.send('ServiceWorker.enable');
    }
    await page.goto(live.href);
    observed.liveActivation = [];
    await waitActivated(page, live.href, observed.liveActivation, 15_000);
    await page.reload();
    await page.waitForFunction(() => /\/Kadr\/sw\.js$/.test(navigator.serviceWorker.controller?.scriptURL ?? ''));
    observed.oldController = (await states(page)).controller;
    const nav = await page.goto(next.href);
    await page.locator('.ck-home-stage').waitFor();
    await page.getByText('Loading…', { exact: true }).waitFor({ state: 'hidden' });
    observed.beforeReload = await states(page);
    observed.response = { status: nav?.status(), fromServiceWorker: nav?.fromServiceWorker() };
    observed.nextActivation = [];
    try {
      await waitActivated(page, next.href, observed.nextActivation, 8_000);
    } catch (error) {
      observed.activationWait = String(error);
    }
    observed.afterWait = await states(page);
    await page.reload();
    await page.locator('.ck-home-stage').waitFor();
    observed.afterReload = await states(page);
  } catch (error) {
    observed.error = String(error);
  } finally {
    await browser.close();
  }
}
console.log(JSON.stringify(result, null, 2));
