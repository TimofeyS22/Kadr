import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from '@playwright/test';
import { installBrowserConsoleAudit } from '../e2e/browser-console-audit.ts';

const temp = mkdtempSync(join(tmpdir(), 'kadr-console-audit-'));
const file = join(temp, 'probe.ndjson');
const mark = 'private-console-audit-canary';
try {
  const origin = 'http://kadr.test/';
  installBrowserConsoleAudit(file, undefined, origin);
  for (const browserType of [webkit, chromium]) {
    const browser = await browserType.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const thrown = context.waitForEvent('weberror', { timeout: 5000 });
      await page.evaluate((privateText) => {
        console.error(privateText);
        setTimeout(() => { throw new TypeError(privateText); }, 0);
      }, mark);
      await thrown;
      await page.route(origin + '**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') await route.fulfill({ contentType: 'text/html', body: '<title>Probe</title>' });
        else if (path === '/boot.js') await route.abort('failed');
        else await route.fulfill({ status: 404, body: '' });
      });
      await page.goto(origin);
      const failedRequest = context.waitForEvent('requestfailed');
      await page.evaluate(async (privateText) => {
        for (const path of ['sw.js', 'music/music.json', privateText, 'boot.js']) {
          await fetch(path + '?token=' + privateText).catch(() => undefined);
        }
      }, mark);
      await failedRequest;
      await context.close();
    } finally { await browser.close(); }
  }
  assert.ok(existsSync(file), 'Playwright did not call the browser console audit context hook');
  const text = readFileSync(file, 'utf8');
  assert.ok(!text.includes(mark), 'the console audit must not keep raw private text');
  const events = text.trim().split('\n').map((line) => JSON.parse(line));
  for (const engine of ['webkit', 'chromium']) {
    const rows = events.filter((row) => row.engine === engine);
    assert.deepEqual(rows.slice(0, 3).map((row) => row.kind), ['context', 'console-error', 'uncaught']);
    assert.deepEqual(rows.filter((row) => row.kind === 'http-error').map((row) => row.resource), ['sw.js', 'music/music.json', undefined]);
    assert.ok(rows.some((row) => row.kind === 'request-failed' && row.resource === 'boot.js'));
  }
  console.log('Browser console audit: WebKit and Chromium captured console and uncaught errors without raw text.');
} finally { rmSync(temp, { recursive: true, force: true }); }
