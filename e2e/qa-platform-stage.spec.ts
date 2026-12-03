// V-234, V-249: the candidate shares the live site's origin and sits in its next/ folder.
// Run with STAGE=1 and E2E_URL set to the live build URL.
import { expect, test, type Page } from '@playwright/test';
import { audits, fx } from './qa-platform-kit';

const live = new URL(process.env.E2E_URL ?? 'http://localhost:4191/');
if (!live.pathname.endsWith('/')) live.pathname += '/';
const next = new URL('next/', live);
const mark = (page: Page) => page.locator('.home-foot .ck-home-stage');

audits({ sameOrigin: live.origin });

test.beforeEach(async ({ request }) => {
  const page = await request.get(next.href);
  expect(page.ok(), 'the configured live URL must have a deployed next/ candidate').toBe(true);
  expect(await page.text()).toContain('<meta name="robots" content="noindex" />');
});

// Seed the candidate's test settings directly, without copying live data or resetting its chosen language.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const defaults = {
      'next:kadr.locale': 'en', 'next:kadr.tips': '99', 'next:kadr.iosFormatCard.v1': '1',
      'next:kadr.undoMoved.v1': '1', 'next:kadr.hint.move': '1',
    };
    for (const [key, value] of Object.entries(defaults)) {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    }
  });
});

/** A project with a photo, made on the build at `url`; `n` projects are listed then. */
async function projectAt(page: Page, url: string, n: number) {
  await page.goto(url);
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  await expect(page.locator('.preview-canvas')).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Media', exact: true }).click();
  await (await chooser).setFiles(fx('photo.png'));
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.locator('.project-card')).toHaveCount(n);
}

/** The live site with its service worker in control. */
async function liveUnderItsWorker(page: Page) {
  await page.goto(live.href);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null)).toBe(new URL('sw.js', live).href);
}

test('the live site\'s worker leaves the candidate alone: a page under /next/ is the candidate\'s build, and none of its files goes into the live caches (V-234)', async ({ page }) => {
  test.setTimeout(120_000);
  await liveUnderItsWorker(page);
  await page.goto(next.href);
  await expect(mark(page), 'the candidate\'s Home, not the live shell the worker keeps').toBeVisible();
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname).sort()))
    .toEqual([live.pathname, next.pathname].sort());
  const inLive = await page.evaluate(async (candidatePath) => {
    const out: string[] = [];
    for (const name of await caches.keys()) {
      if (name.startsWith('next:') || name.endsWith(candidatePath)) continue; // the candidate's own
      for (const r of await (await caches.open(name)).keys()) if (new URL(r.url).pathname.startsWith(candidatePath)) out.push(`${name}: ${r.url}`);
    }
    return out;
  }, next.pathname);
  expect(inLive, 'files of the candidate in the live site\'s caches').toEqual([]);
});

test('activating the live worker preserves the candidate precache (V-234)', async ({ page }) => {
  const candidatePrecache = () => page.evaluate(async (candidatePath) => {
    const names = (await caches.keys()).filter((name) => name.includes('-precache-') && name.endsWith(candidatePath));
    return (await Promise.all(names.map(async (name) => {
      const cache = await caches.open(name);
      return (await cache.keys()).map((request) => request.url);
    }))).flat().sort();
  }, next.pathname);

  await page.goto(next.href);
  await page.evaluate(() => navigator.serviceWorker.ready);
  const before = await candidatePrecache();
  expect(before.some((url) => new URL(url).pathname === new URL('index.html', next).pathname)).toBe(true);

  await liveUnderItsWorker(page);
  const after = await candidatePrecache();
  expect(after.length, 'activating live must keep the candidate shell and assets').toBe(before.length);
  expect(after).toEqual(before);
});

test('a project made on the candidate is not on the live site, nor the other way; nor a setting (V-234)', async ({ page }) => {
  test.setTimeout(180_000);
  await projectAt(page, live.href, 1);
  await page.goto(next.href);
  await expect(page.getByRole('heading', { name: 'No projects yet' }), 'the candidate loaded without the live project').toBeVisible();
  await expect(page.locator('.project-card')).toHaveCount(0);
  await projectAt(page, next.href, 1);
  await page.goto(live.href);
  await expect(page.locator('.project-card'), 'the candidate\'s is not on the live site').toHaveCount(1);
  // A setting: the candidate's language is its own.
  await page.goto(next.href);
  await page.getByRole('radio', { name: 'RU' }).click();
  await expect(page.getByRole('button', { name: 'Новый проект' })).toBeVisible();
  // Read the underlying keys before the next page's test setup can seed the live locale again.
  expect(await page.evaluate(() => ({
    live: localStorage['kadr.locale'], candidate: localStorage['next:kadr.locale'],
  }))).toEqual({ live: 'en', candidate: 'ru' });
  await page.goto(live.href);
  await expect(page.getByRole('button', { name: 'New project' }), 'the live site keeps its own language').toBeVisible();
  const names = await page.evaluate(async () => (indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name).sort() : null));
  if (names) expect(names).toEqual(expect.arrayContaining(['kadr', 'next:kadr']));
});

test('the candidate\'s mark and noindex are on the candidate only, on its task pages too (V-234)', async ({ page, request }) => {
  await page.goto(live.href);
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  await expect(mark(page)).toHaveCount(0);
  expect(await page.locator('meta[name="robots"]').count()).toBe(0);
  await page.goto(next.href);
  await expect(mark(page)).toHaveText(/^ · next · \w{7}$/);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
  const sitemap = await request.get(new URL('sitemap.xml', live).href);
  const task = Array.from((await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g), ([, location]) => new URL(location).pathname)
    .filter((pathname) => pathname.startsWith(live.pathname))
    .map((pathname) => pathname.slice(live.pathname.length))
    .find((pathname) => /^(?:ru|en)\/.+/.test(pathname));
  expect(task, 'a task page of the live site').toBeTruthy();
  expect(await (await request.get(new URL(task!, live).href)).text()).not.toContain('name="robots"');
  expect(await (await request.get(new URL(task!, next).href)).text()).toContain('<meta name="robots" content="noindex" />');
  // A file that is not there comes as the app's page on a static host with a fallback: no sitemap is what matters.
  expect(await (await request.get(new URL('sitemap.xml', next).href)).text(), 'no sitemap of its own').not.toContain('<urlset');
});
