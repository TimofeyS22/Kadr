import { expect, test } from '@playwright/test';

test('the home sweep removes only abandoned marked media chunks', async ({ context, page }) => {
  const writer = await context.newPage();
  try {
    // Keep the writer on the app's origin without loading Home or participating in the app's tab coordination.
    await writer.route('**/kadr-e2e-media-sweep', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Media fixture</title>' }));
    await writer.goto('./kadr-e2e-media-sweep');
    const kept = ['c:active:0', 'c:legacy:0', 'pending-media:active'];
    const abandoned = ['c:abandoned:0', 'c:abandoned:1', 'pending-media:abandoned'];
    await writer.evaluate(async (keys) => {
      await new Promise<void>((resolve, reject) => {
        void navigator.locks.request('kadr-media-write:active', () => {
          resolve();
          // A tab holding this lock is still writing. Closing the fixture page releases it.
          return new Promise<void>(() => undefined);
        }).catch(reject);
      });
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('kadr');
        request.onupgradeneeded = () => request.result.createObjectStore('kv');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction('kv', 'readwrite');
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        const store = transaction.objectStore('kv');
        for (const key of keys) store.add(key.startsWith('pending-media:') ? true : new ArrayBuffer(4), key);
      });
      Object.assign(window, {
        fixtureMediaKeys: () => new Promise<IDBValidKey[]>((resolve, reject) => {
          const request = db.transaction('kv').objectStore('kv').getAllKeys();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        }),
      });
    }, [...kept, ...abandoned]);
    const savedKeys = () => writer.evaluate(() =>
      (window as Window & { fixtureMediaKeys: () => Promise<IDBValidKey[]> }).fixtureMediaKeys());
    expect(await savedKeys()).toEqual([...kept, ...abandoned].sort());

    await page.goto('./');
    await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
    await expect.poll(savedKeys, { message: 'Home removes the abandoned write and preserves the active write and legacy fragment' }).toEqual(kept);
    expect(await writer.evaluate(async () => (await navigator.locks.query()).held?.some(({ name }) => name === 'kadr-media-write:active'))).toBe(true);
  } finally {
    await writer.close();
  }
});
