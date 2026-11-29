// Evidence for a client already controlled by live, using only a new fixture project on the local server.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, devices, webkit } from 'playwright';

const live = process.argv[2];
const next = new URL('next/', live).href;
const name = 'Live project before next';
const result = {};
const projectKey = (page) => decodeURIComponent(new URL(page.url()).hash.replace(/^#\/p\//, ''));

async function candidateController(page) {
  const deadline = Date.now() + 30_000;
  let active = false;
  while (Date.now() < deadline) {
    active = await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations())
      .some((r) => new URL(r.scope).pathname === '/Kadr/next/' && r.active?.state === 'activated'));
    if (active) break;
    await delay(250);
  }
  assert.ok(active, 'the candidate worker activated before reload');
  await page.reload();
  await page.waitForFunction(() => /\/Kadr\/next\/sw\.js$/.test(navigator.serviceWorker.controller?.scriptURL ?? ''));
  return page.evaluate(() => ({ url: location.href, controller: navigator.serviceWorker.controller?.scriptURL }));
}

async function snapshot(page, id) {
  return page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('kadr');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('kv').objectStore('kv').get(`p:${id}`);
        request.onsuccess = () => {
          const p = request.result;
          resolve(p ? { id, name: p.name, assets: Object.keys(p.assets).sort(), tracks: p.tracks } : null);
        };
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }, id);
}

for (const [engine, type, device] of [['webkit', webkit, 'iPhone 15'], ['chromium', chromium, 'Pixel 7']]) {
  const browser = await type.launch();
  try {
    const page = await browser.newPage({ ...devices[device] });
    page.setDefaultTimeout(30_000);
    await page.addInitScript(() => {
      const values = { 'kadr.locale': 'en', 'kadr.tips': '99', 'kadr.iosFormatCard.v1': '1', 'kadr.hint.move': '1', 'kadr.undoMoved.v1': '1' };
      for (const prefix of ['', 'next:']) {
        for (const [key, value] of Object.entries(values)) {
          if (localStorage.getItem(prefix + key) === null) localStorage.setItem(prefix + key, value);
        }
      }
    });

    await page.goto(live);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => /\/Kadr\/sw\.js$/.test(navigator.serviceWorker.controller?.scriptURL ?? ''));
    const liveEntry = await page.locator('script[type=module][src]').getAttribute('src');
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await page.locator('.aspect-card', { hasText: '9:16' }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Media', exact: true }).click();
    await (await chooser).setFiles('fixtures/photo.png');
    await page.locator('.tl-row.main .clip').waitFor();
    const id = projectKey(page);
    await page.getByRole('textbox', { name: 'Project name' }).fill(name);
    await page.getByRole('button', { name: 'Back to projects' }).click();
    const open = page.getByRole('button', { name: `Open ${name}`, exact: true });
    await open.waitFor();
    const before = await snapshot(page, id);
    assert.ok(before?.assets.length, 'the pre-existing project has saved media');

    const nav = await page.goto(next);
    await page.getByRole('button', { name: 'New project', exact: true }).waitFor();
    await page.getByText('Loading…', { exact: true }).waitFor({ state: 'hidden' });
    const observed = await page.evaluate(async () => {
      const cachesWithStageFiles = [];
      for (const cacheName of await caches.keys()) {
        const cache = await caches.open(cacheName);
        const files = (await cache.keys()).map((request) => new URL(request.url).pathname);
        const stageFiles = files.filter((path) => path.startsWith('/Kadr/next/'));
        cachesWithStageFiles.push({ cacheName, stageCount: stageFiles.length, sample: stageFiles.slice(0, 3) });
      }
      return {
        url: location.href,
        marker: document.querySelector('.ck-home-stage')?.textContent ?? null,
        noindex: document.querySelector('meta[name=robots]')?.getAttribute('content') ?? null,
        entry: document.querySelector('script[type=module][src]')?.getAttribute('src') ?? null,
        controller: navigator.serviceWorker.controller?.scriptURL ?? null,
        scopes: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope).sort(),
        projects: [...document.querySelectorAll('.project-open')].map((item) => item.getAttribute('aria-label')),
        cachesWithStageFiles,
      };
    });
    result[engine] = { liveEntry, response: { status: nav?.status(), fromServiceWorker: nav?.fromServiceWorker() }, observed };
    if (observed.marker) {
      result[engine].afterReload = await candidateController(page);
    } else {
      const alternative = new URL(next);
      alternative.hostname = 'localhost'; // A different origin in the same browser profile, with the identical candidate bytes.
      const alternateNav = await page.goto(alternative.href);
      await page.locator('.ck-home-stage').waitFor();
      await page.getByText('Loading…', { exact: true }).waitFor({ state: 'hidden' });
      const alternateHome = await page.evaluate(async () => ({
        marker: document.querySelector('.ck-home-stage')?.textContent ?? null,
        entry: document.querySelector('script[type=module][src]')?.getAttribute('src') ?? null,
        noindex: document.querySelector('meta[name=robots]')?.getAttribute('content') ?? null,
        scopes: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope).sort(),
        projects: document.querySelectorAll('.project-open').length,
      }));
      assert.equal(alternateHome.projects, 0);
      assert.equal(alternateHome.noindex, 'noindex');
      result[engine].separateOrigin = { response: { status: alternateNav?.status(), fromServiceWorker: alternateNav?.fromServiceWorker() }, home: alternateHome };
      result[engine].separateOrigin.afterReload = await candidateController(page);
    }

    await page.goto(live);
    await open.click();
    await page.locator('.preview-canvas').waitFor();
    const after = await snapshot(page, id);
    assert.equal(projectKey(page), id);
    assert.deepEqual(after, before);
    result[engine].originalProject = { before, after, reopened: true };
  } catch (error) {
    result[engine] = { ...result[engine], error: String(error) };
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

console.log(JSON.stringify(result, null, 2));
