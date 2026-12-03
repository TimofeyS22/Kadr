// Verifier E1 (docs/21 §5), audit V-120: the rule the fix added is that a journal made on an older stored revision is
// not replayed over a project saved after it. The original e2e no longer reaches that rule: since S-1-2 every edit is
// journaled and every save clears the journal, so with the rule taken out it stays green (control, 2026-11-14). Here a
// journal of an older revision is left in place by hand, the way a save that failed in the background left it.
import { expect, test, type Page } from '@playwright/test';

async function newProject(page: Page) {
  await page.goto('./');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  await expect(page.locator('.preview-canvas')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('kadr.tips', '99'); localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.undoMoved.v1', '1'); localStorage.setItem('kadr.locale', 'en'); localStorage.setItem('kadr.hint.move', '1');
  });
});

test('a journal made on an older revision is not replayed over a project saved after it (audit V-120)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await newProject(page);
  const title = page.getByRole('textbox', { name: 'Project name' });
  const key = `kadr.journal:${decodeURIComponent(new URL(page.url()).hash.replace(/^#\/p\//, ''))}`;
  const journal = () => page.evaluate((k) => localStorage.getItem(k), key);
  await title.fill('E1');
  // Within the save's debounce the edit is only in the journal: this is what a failed background save leaves behind.
  const stale = await journal();
  expect(stale, 'the edit is journaled before it is saved').toContain('"E1"');
  const base = (JSON.parse(stale!) as { base?: number }).base;
  expect(typeof base, 'the journal says which stored revision it was made on').toBe('number');
  await expect.poll(journal, { timeout: 10_000 }).toBeNull();
  await title.fill('E2'); // a later edit, saved normally on a newer revision
  await expect.poll(journal, { timeout: 10_000 }).toBeNull();
  await page.getByRole('button', { name: 'Back to projects' }).click();
  // Leaving saves the project with its thumbnail first and only then goes Home. On a slow machine a reload before that
  // reopened the project itself, with no «Open E2» to press (SW-E3-6, runs 44389966235, 44409049405, 44421930683).
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  await page.evaluate(([k, j]) => localStorage.setItem(k, j), [key, stale!] as const);
  // The journal is read when a page opens the project from storage: the next visit, after the page that left it died.
  await page.reload();
  await page.getByRole('button', { name: 'Open E2', exact: true }).click();
  await expect(title).toHaveValue('E2'); // with the rule gone, the stale journal of E1 comes back over E2
  await page.waitForTimeout(500);
  await expect(title).toHaveValue('E2');
  expect(errors).toEqual([]);
});

test('a pending journal from the older single-key format still recovers', async ({ page }) => {
  await newProject(page);
  const projectUrl = page.url();
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  const id = decodeURIComponent(new URL(projectUrl).hash.replace(/^#\/p\//, ''));
  await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('kadr');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const project = await new Promise<{ id: string; updatedAt: number }>((resolve, reject) => {
        const request = db.transaction('kv').objectStore('kv').get(`p:${id}`);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      localStorage.setItem('kadr.journal', JSON.stringify({
        seq: (project.updatedAt + 1) * 1000,
        project: { ...project, name: 'Legacy recovered' },
      }));
    } finally { db.close(); }
  }, id);

  await page.goto(projectUrl);
  const title = page.getByRole('textbox', { name: 'Project name' });
  await expect(title).toHaveValue('Legacy recovered');
  expect(await page.evaluate(() => localStorage.getItem('kadr.journal'))).toBeNull();
  await page.reload();
  await expect(title).toHaveValue('Legacy recovered');
});

test('failed saves in two different projects keep both recovery copies', async ({ context, page }) => {
  const peer = await context.newPage();
  await peer.addInitScript(() => localStorage.setItem('kadr.iosFormatCard.v1', '1'));
  await newProject(page);
  const firstUrl = page.url();
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  await newProject(peer);
  const secondUrl = peer.url();
  expect(secondUrl).not.toBe(firstUrl);
  await page.goto(firstUrl);

  for (const [tab, title] of [[page, 'First recovered'], [peer, 'Second recovered']] as const) {
    await tab.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
        if (String(args[1]).startsWith('p:')) throw new DOMException('Disk full', 'QuotaExceededError');
        return put.apply(this, args);
      };
    });
    await tab.getByRole('textbox', { name: 'Project name' }).fill(title);
    await expect(tab.locator('.toast.error').filter({ hasText: 'Could not save' })).toBeVisible();
  }
  await peer.close();
  await page.close();

  const reopened = await context.newPage();
  await reopened.goto(firstUrl);
  await expect(reopened.getByRole('textbox', { name: 'Project name' })).toHaveValue('First recovered');
  await reopened.goto(secondUrl);
  await expect(reopened.getByRole('textbox', { name: 'Project name' })).toHaveValue('Second recovered');
  expect(await reopened.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('kadr.journal:')))).toEqual([]);
});
