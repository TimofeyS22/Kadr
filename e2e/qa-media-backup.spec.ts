// QA matrix Q-4, backup and restore, docs/11 §3.5 (edges) and §3.8 (errors). What editor.spec.ts already proves: the
// round trip (home…), ten forged backups (hostile backups…), damaged clips (S-1-3), zip signatures in a video (V-188),
// the frame size (V-210). Here: an empty project, a 60 s 1080p video, the same backup twice, a cancelled pick, a
// double tap, a device without room and a restore that fails halfway. Persistent contexts: IndexedDB keeps Blobs as
// Safari does (the default WebKit context takes the chunk path, docs/19). There WebKit showed SW-A-4: a stored Blob
// cut out of the picked backup was kept as the whole backup, so every restored file was the zip and nothing played.
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { closeTools, counterAt, errorToasts, exportAs, fx, importFiles, meanAbsDiff, newProject, probe, rgbAt, scrubTo, selectClip, stored, time, toasts, tool, withKadr } from './qa-media-kit';

const back = (page: Page) => page.getByRole('button', { name: 'Back to projects' }).click();
const opens = (page: Page, name: string) => page.getByRole('button', { name: `Open ${name}`, exact: true });
/** The name of the project edited last (the list is newest first). */
const newest = async (page: Page) => (await page.locator('.project-open').first().getAttribute('aria-label'))!.replace(/^Open /, '');

async function saveBackup(page: Page, info: TestInfo, name: string, press: 'click' | 'dblclick' = 'click') {
  const dl = page.waitForEvent('download');
  await page.getByRole('button', { name: `Save a backup of ${name}`, exact: true })[press]();
  const file = info.outputPath(`${Date.now()}-${(await dl).suggestedFilename()}`);
  await (await dl).saveAs(file);
  return file;
}

async function restore(page: Page, file: string | string[]) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await (await chooser).setFiles(file);
}

/** SHA-256 of every file Kadr keeps, as hex, read in the page: whole (b:) or in chunks (c:<id> and its c:<id>:<n>). */
const hashes = (page: Page) => page.evaluate(async () => {
  const db = await new Promise<IDBDatabase>((ok, ko) => { const r = indexedDB.open('kadr'); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
  const ask = <T>(make: (s: IDBObjectStore) => IDBRequest) => new Promise<T>((ok, ko) => {
    const r = make(db.transaction('kv').objectStore('kv'));
    r.onsuccess = () => ok(r.result as T); r.onerror = () => ko(r.error);
  });
  const keys = (await ask<IDBValidKey[]>((s) => s.getAllKeys())).map(String);
  const files: (() => Promise<ArrayBuffer>)[] = [
    ...keys.filter((k) => k.startsWith('b:')).map((k) => async () => (await ask<Blob>((s) => s.get(k))).arrayBuffer()),
    ...keys.filter((k) => /^c:[^:]+$/.test(k)).map((k) => async () => {
      const meta = await ask<{ chunks: number }>((s) => s.get(k));
      const parts: ArrayBuffer[] = [];
      for (let i = 0; i < meta.chunks; i++) parts.push(await ask<ArrayBuffer>((s) => s.get(`${k}:${i}`)));
      return new Blob(parts).arrayBuffer();
    }),
  ];
  const out: string[] = [];
  for (const read of files) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await read()));
    out.push([...d].map((x) => x.toString(16).padStart(2, '0')).join(''));
  }
  db.close();
  return out.sort();
});
const sha = (f: string) => createHash('sha256').update(fs.readFileSync(fx(f))).digest('hex');

async function emptyBackupProject(page: Page) {
  await page.addInitScript(() => localStorage.setItem('kadr.locale', 'en'));
  await newProject(page);
  await back(page);
}

test('a double tap packs the project once and another backup can start after the offer', async ({ page }, info) => {
  await emptyBackupProject(page);
  const name = await newest(page);
  const backup = page.getByRole('button', { name: `Save a backup of ${name}`, exact: true });
  const probe = await page.evaluateHandle(() => {
    const state = { projectReads: 0, offers: 0, cancel: () => {} };
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      if (typeof key === 'string' && key.startsWith('p:')) state.projectReads++;
      return get.call(this, key);
    };
    navigator.canShare = () => true;
    navigator.share = () => new Promise<void>((_resolve, reject) => {
      state.offers++;
      state.cancel = () => {
        navigator.canShare = () => false;
        reject(new DOMException('Share canceled', 'AbortError'));
      };
    });
    return state;
  });
  await backup.evaluate((button) => {
    if (!(button instanceof HTMLButtonElement)) throw new Error('Backup action is not a button');
    button.click();
    button.click();
  });
  await expect.poll(() => probe.evaluate((state) => state.offers)).toBeGreaterThan(0);
  expect(await probe.evaluate((state) => state.projectReads), 'the second click does not start another backup').toBe(1);

  await backup.click();
  await probe.evaluate((state) => state.cancel());
  expect(await probe.evaluate((state) => state.projectReads), 'the guard lasts until the offer completes').toBe(1);

  const file = await saveBackup(page, info, name);
  execFileSync('unzip', ['-tq', file]);
  expect(await probe.evaluate((state) => state.projectReads), 'another backup can start afterward').toBe(2);
});

test('a later backup leaves the earlier archive readable until its download takes it', async ({ playwright }, info) => {
  await withKadr(playwright, info, async (page, context) => {
    await emptyBackupProject(page);
    const name = await newest(page);
    const backup = page.getByRole('button', { name: `Save a backup of ${name}`, exact: true });
    const pending = await page.evaluateHandle(() => {
      const state = { url: '', start: () => {} };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (!state.url && this.download.endsWith('.kadr')) {
          state.url = this.href;
          state.start = () => click.call(this);
          return;
        }
        click.call(this);
      };
      return state;
    });
    await backup.click();
    await expect.poll(() => pending.evaluate((state) => !!state.url)).toBe(true);
    expect(await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) if (name.startsWith('backup-')) return true;
      return false;
    }), 'the browser wrote the backup to OPFS').toBe(true);
    const second = await saveBackup(page, info, name);
    execFileSync('unzip', ['-tq', second]);
    const peer = await context.newPage();
    try {
      await peer.addInitScript(() => { Object.defineProperty(navigator, 'canShare', { value: undefined }); });
      await peer.goto('./');
      const third = await saveBackup(peer, info, name);
      execFileSync('unzip', ['-tq', third]);
    } finally { await peer.close(); }
    const archiveSize = await pending.evaluate(async (state) => {
      const response = await fetch(state.url).catch(() => null);
      return response?.ok ? (await response.blob()).size : 0;
    });
    expect(archiveSize, 'the second pack does not remove the file backing the first download URL').toBeGreaterThan(0);
    const download = page.waitForEvent('download');
    await pending.evaluate((state) => state.start());
    const first = info.outputPath('earlier.kadr');
    await (await download).saveAs(first);
    execFileSync('unzip', ['-tq', first]);
    expect(execFileSync('unzip', ['-p', first, 'project.json'])).toEqual(execFileSync('unzip', ['-p', second, 'project.json']));
  });
});

test('deleting another project preserves an offered backup until the download releases it', async ({ playwright }, info) => {
  await withKadr(playwright, info, async (page, context) => {
    await emptyBackupProject(page);
    const archived = await newest(page);
    await newProject(page);
    await back(page);
    const removed = await newest(page);
    expect(removed).not.toBe(archived);

    await page.clock.install();
    const pending = await page.evaluateHandle(() => {
      const state = { url: '', start: () => {} };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (!this.download.endsWith('.kadr')) return click.call(this);
        state.url = this.href;
        state.start = () => click.call(this);
      };
      return state;
    });
    const files = () => page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const name of root.keys()) if (name.startsWith('backup-')) names.push(name);
      return names.sort();
    });
    await page.getByRole('button', { name: `Save a backup of ${archived}`, exact: true }).click();
    await expect.poll(() => pending.evaluate((state) => !!state.url)).toBe(true);
    const active = await files();
    expect(active).toHaveLength(1);
    // An idle file should still be removed by explicit cleanup.
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      await root.getFileHandle('backup-idle.zip', { create: true });
    });

    const peer = await context.newPage();
    try {
      await peer.goto('./');
      await peer.getByRole('button', { name: `Delete ${removed}`, exact: true }).click();
      const confirm = peer.getByRole('dialog', { name: /^Delete “/ });
      await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(opens(peer, removed)).toHaveCount(0);
      expect(await files(), 'deletion removes idle ZIPs and preserves the offered ZIP').toEqual(active);

      const download = page.waitForEvent('download');
      await pending.evaluate((state) => state.start());
      const path = info.outputPath('offered.kadr');
      await (await download).saveAs(path);
      execFileSync('unzip', ['-tq', path]);
      expect(JSON.parse(execFileSync('unzip', ['-p', path, 'project.json'], { encoding: 'utf8' })).name).toBe(archived);
      await page.clock.fastForward(31_000);
      await expect.poll(files, { message: 'deferred cleanup runs when the download offer expires' }).toEqual([]);
    } finally { await peer.close(); }
  });
});

test('a refused project backup retries from one fresh tap and keeps the archive lease', async ({ playwright }, info) => {
  await withKadr(playwright, info, async (page, context) => {
    await emptyBackupProject(page);
    const archived = await newest(page);
    await newProject(page);
    await back(page);
    const removed = await newest(page);
    const probe = await page.evaluateHandle(() => {
      const state = { files: [] as File[], activation: [] as boolean[], finish: () => {} };
      navigator.canShare = () => true;
      navigator.share = (data) => {
        if (data?.files?.[0]) state.files.push(data.files[0]);
        state.activation.push(navigator.userActivation.isActive);
        if (state.files.length !== 2) return Promise.reject(new DOMException('Fresh tap needed', 'NotAllowedError'));
        return new Promise<void>((resolve) => { state.finish = resolve; });
      };
      return state;
    });
    const retry = page.getByRole('dialog', { name: 'Backup ready to save' });
    const save = page.getByRole('button', { name: `Save a backup of ${archived}`, exact: true });
    const files = () => page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const name of root.keys()) if (name.startsWith('backup-')) names.push(name);
      return names.sort();
    });

    await save.click();
    await expect.poll(() => probe.evaluate((state) => state.files.length)).toBe(1);
    await expect(retry).toBeVisible();
    const active = await files();
    expect(active).toHaveLength(1);
    const peer = await context.newPage();
    try {
      await peer.goto('./');
      await peer.getByRole('button', { name: `Delete ${removed}`, exact: true }).click();
      const confirm = peer.getByRole('dialog', { name: /^Delete “/ });
      await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(opens(peer, removed)).toHaveCount(0);
      expect(await files(), 'another tab cannot delete the prepared backup').toEqual(active);

      await retry.getByRole('button', { name: 'Save / Share' }).dblclick();
      await expect(retry.getByRole('button', { name: 'Save / Share' })).toBeDisabled();
      expect(await probe.evaluate((state) => state.activation.slice(1))).toEqual([true]);
      const hashes = await probe.evaluate(async (state) => Promise.all(state.files.map(async (file) =>
        Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))))));
      expect(hashes).toHaveLength(2);
      expect(hashes[0]).toEqual(hashes[1]);
      expect(await files()).toEqual(active);
      await probe.evaluate((state) => state.finish());
      await expect(retry).toBeHidden();
      await expect.poll(files).toEqual([]);

      await save.click();
      await expect(retry).toBeVisible();
      await retry.getByRole('button', { name: 'Cancel' }).click();
      await expect(retry).toBeHidden();
      expect(await probe.evaluate((state) => state.files.length)).toBe(3);
      await expect.poll(() => page.evaluate(async () =>
        (await navigator.locks.query()).held?.some((lock) => lock.name.includes('kadr-opfs-backup:')))).toBe(false);
    } finally { await peer.close(); }
  });
});

test('declining an all-projects share records nothing, and a refused share records success only after retry', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'the all-projects backup action is in the Safari advice');
  await emptyBackupProject(page);
  const all = page.getByRole('button', { name: 'Save a backup', exact: true });
  const single = page.getByRole('button', { name: `Save a backup of ${await newest(page)}`, exact: true });
  const filename = 'Chetko — all projects.kadr';
  const probe = await page.evaluateHandle((allFilename) => {
    const state = { offers: [] as string[], saves: 0, finish: (_reason?: string) => {} };
    const push = Array.prototype.push;
    Array.prototype.push = function (...items: unknown[]) {
      if (items.some((item) => typeof item === 'object' && item && 'name' in item && item.name === 'backup_saved')) state.saves++;
      return push.apply(this, items);
    };
    navigator.canShare = () => true;
    navigator.share = (data) => new Promise<void>((resolve, reject) => {
      const name = data?.files?.[0]?.name ?? '';
      state.offers.push(name);
      if (name === allFilename) state.finish = (reason) => {
        if (reason) reject(new DOMException('Share did not complete', reason));
        else resolve();
      };
    });
    return state;
  }, filename);
  const outcome = () => probe.evaluate((state) => ({ marker: localStorage.getItem('kadr.allCopied'), saves: state.saves }));
  const retry = page.getByRole('dialog', { name: 'Backup ready to save' });
  await all.click();
  await expect.poll(() => probe.evaluate((state) => state.offers)).toEqual([filename]);
  await single.click();
  await probe.evaluate((state) => state.finish('AbortError'));
  await expect(retry).toBeHidden();
  expect(await outcome()).toEqual({ marker: null, saves: 0 });

  await all.click();
  await expect.poll(() => probe.evaluate((state) => state.offers)).toEqual([filename, filename]);
  await probe.evaluate((state) => state.finish('NotAllowedError'));
  await expect(retry).toBeVisible();
  expect(await outcome()).toEqual({ marker: null, saves: 0 });

  await retry.getByRole('button', { name: 'Save / Share' }).click();
  await expect.poll(() => probe.evaluate((state) => state.offers)).toEqual([filename, filename, filename]);
  await probe.evaluate((state) => state.finish());
  await expect(retry).toBeHidden();
  await expect.poll(outcome).toEqual({ marker: '1', saves: 1 });
});

test('a partial all-projects archive does not set the copied marker, and a missing project reports why', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'the all-projects backup action is in the Safari advice');
  await emptyBackupProject(page);
  await newProject(page);
  const missingId = new URL(page.url()).hash.split('/').at(-1)!;
  await back(page);
  const missing = await newest(page);
  const probe = await page.evaluateHandle((id) => {
    const state = { offers: 0 };
    navigator.canShare = () => true;
    navigator.share = async () => { state.offers++; };
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) { return get.call(this, key === `p:${id}` ? 'p:missing-test-project' : key); };
    return state;
  }, missingId);
  await page.getByRole('button', { name: `Save a backup of ${missing}`, exact: true }).click();
  await expect(page.getByText('Could not read “' + missing + '” for the backup.')).toBeVisible();
  expect(await probe.evaluate((state) => state.offers)).toBe(0);
  await page.getByRole('button', { name: 'Save a backup', exact: true }).click();
  await expect(page.getByText('1 projects could not be read and are missing from the backup.')).toBeVisible();
  await expect.poll(() => probe.evaluate((state) => state.offers)).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem('kadr.allCopied'))).toBeNull();
});

test('backup edges: an empty project and a 60 s 1080p video come back whole; the same backup twice gives two projects with their own media; a cancelled pick and a double tap change nothing (QA matrix Q-4)', async ({ playwright }, info) => {
  test.setTimeout(600_000);
  await withKadr(playwright, info, async (page) => {
    // A big project: a 60 s 1080p video (60 MB) and a photo. Made first: with two projects listed, the home screen's
    // "New project" is under the second one's buttons (SW-A-3, lane U), and this test is about backups.
    await newProject(page);
    await importFiles(page, 'Media', ['long_1.mp4', 'photo.png']);
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(2, { timeout: 120_000 });
    await page.waitForTimeout(1500); // autosave
    await back(page);
    const name = await newest(page);
    expect(name).toBe('Project 1');
    const big = await saveBackup(page, info, name);
    expect(fs.statSync(big).size, 'the video and the photo are in the backup').toBeGreaterThan(fs.statSync(fx('long_1.mp4')).size + fs.statSync(fx('photo.png')).size);
    execFileSync('unzip', ['-tq', big]); // a whole zip

    // An empty project: its backup restores as an empty project, not as an error.
    await newProject(page);
    await back(page);
    await expect(opens(page, 'Project 2')).toBeVisible();
    const empty = await saveBackup(page, info, 'Project 2');
    await restore(page, empty);
    await expect(page.locator('.preview-canvas')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.tl-row .clip')).toHaveCount(0);
    await back(page);
    await expect(opens(page, 'Project 2 (restored)')).toBeVisible();

    // A cancelled pick: no busy line left behind, no project, nothing said.
    const listed = await page.locator('.project-open').count();
    await restore(page, []);
    await expect(page.getByRole('button', { name: 'Restore backup' })).toBeVisible();
    await page.waitForTimeout(1000);
    expect(await page.locator('.project-open').count()).toBe(listed);

    // Restored twice: two projects, each with its own copy of every file, byte for byte.
    await restore(page, big);
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(2, { timeout: 120_000 });
    await back(page);
    await restore(page, big);
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(2, { timeout: 120_000 });
    await back(page);
    await expect(opens(page, `${name} (restored)`)).toHaveCount(2);
    const want = [sha('long_1.mp4'), sha('photo.png')];
    expect(await hashes(page), 'three copies of each file: the project and its two restores').toEqual([...want, ...want, ...want].sort());

    // One restore deleted: the other keeps its media, plays at 0:45 and its frame is drawn.
    await page.getByRole('button', { name: `Delete ${name} (restored)`, exact: true }).first().click();
    await page.getByRole('dialog', { name: /^Delete “/ }).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(opens(page, `${name} (restored)`)).toHaveCount(1);
    expect(await hashes(page)).toEqual([...want, ...want].sort());
    await opens(page, `${name} (restored)`).click();
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(2, { timeout: 60_000 });
    const drawn = () => page.evaluate(() => (window as unknown as { __kadrPerf: { drawn: number; last: { t: number; exact: boolean } } }).__kadrPerf);
    const timeline = page.locator('.tl-scroll');
    // The clips attach before the viewport measurement places the first clip under the playhead.
    await expect.poll(() => timeline.evaluate((el) => {
      const first = el.querySelector<HTMLElement>('.tl-row.main .clip');
      return el.clientWidth > 0 && first?.offsetLeft === Math.round(el.clientWidth / 2);
    }), { message: 'the restored timeline has measured its viewport' }).toBe(true);
    await timeline.evaluate((el) => { el.scrollLeft = 45 * 60; });
    await expect.poll(() => time(page)).toBe('0:45.0');
    await expect.poll(async () => { const p = await drawn(); return p.last.exact && Math.abs(p.last.t - 45) < 0.1; }, { message: 'the exact frame at 0:45', timeout: 60_000 }).toBe(true);
    await back(page);

    // The single-flight test above checks duplicate offers. Here the real download must finish and make a whole ZIP.
    const double = await saveBackup(page, info, name, 'dblclick');
    expect(fs.statSync(double).size).toBe(fs.statSync(big).size);
    execFileSync('unzip', ['-tq', double]);
    expect(await errorToasts(page), 'no error is shown').toEqual([]);
  });
});

test('a restored project exports the same video as the project it was saved from; the restore is no step to undo, an edit after it is one (QA matrix Q-4, §3.1–3.3)', async ({ playwright }, info) => {
  test.setTimeout(420_000);
  await withKadr(playwright, info, async (page) => {
    const main = page.locator('.tl-row.main .clip');
    const undo = page.getByRole('button', { name: 'Undo' });
    await newProject(page);
    await importFiles(page, 'Media', ['counter.mp4', 'photo.png']); // 6 s, frame N written in binary; a 3 s photo
    await expect(main).toHaveCount(2, { timeout: 60_000 });
    await closeTools(page);
    const original = await exportAs(page, info, 'Video', 'Export video');
    await page.waitForTimeout(1500); // autosave
    await back(page);
    const file = await saveBackup(page, info, 'Project 1');
    await restore(page, file);
    await expect(main).toHaveCount(2, { timeout: 60_000 });
    await expect(undo, 'a restored project starts with nothing to undo').toBeDisabled();
    const restored = await exportAs(page, info, 'Video', 'Export video');
    const [a, b] = [probe(original), probe(restored)];
    const rows = [`duration ${a.format.duration} → ${b.format.duration}`];
    expect(b.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video']);
    expect(Math.abs(Number(b.format.duration) - Number(a.format.duration)), 'as long as the original').toBeLessThan(0.05);
    for (const k of [0, 45, 179]) {
      const [was, is] = [counterAt(original, k), counterAt(restored, k)];
      rows.push(`frame ${k}: ${was} → ${is}`);
      expect.soft(is, `video frame ${k}`).toBe(k);
      expect.soft(was, `the original's frame ${k}`).toBe(k);
    }
    const photoDiff = meanAbsDiff(rgbAt(original, 225), rgbAt(restored, 225));
    rows.push(`the photo at 7.5 s: mean difference ${photoDiff.toFixed(2)}`);
    expect.soft(photoDiff, 'the photo, as it was').toBeLessThan(1);
    console.log(`restored export (${info.project.name}): ${rows.join('; ')}`);
    // An edit after the restore is one step, and undoing it leaves the restored project as it came.
    await scrubTo(page, 3, '0:03.0');
    await selectClip(main.first());
    await tool(page, 'Split').click();
    await expect(main).toHaveCount(3);
    await closeTools(page);
    await undo.click();
    await expect(main).toHaveCount(2);
    await expect(undo).toBeDisabled();
    expect(await errorToasts(page), 'no error is shown').toEqual([]);
  });
});

test('a restore without room says so before writing, and one that fails halfway takes its files back: the device keeps what it had (QA matrix Q-4)', async ({ playwright }, info) => {
  test.setTimeout(300_000);
  await withKadr(playwright, info, async (page) => {
    await newProject(page);
    await importFiles(page, 'Media', ['landscape.mp4', 'photo.png']);
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(2, { timeout: 60_000 });
    await page.waitForTimeout(1500); // autosave
    await back(page);
    const file = await saveBackup(page, info, 'Project 1');
    const before = await stored(page);
    expect(before.length).toBeGreaterThan(0);

    // The device is almost full: said before a byte is written, nothing stored, no project.
    await page.evaluate(() => { StorageManager.prototype.estimate = async () => ({ usage: 1_000_000_000, quota: 1_010_000_000 }); });
    await restore(page, file);
    await expect.poll(() => errorToasts(page)).toContainEqual(expect.stringMatching(/Could not restore: Not enough storage on this device for “Project 1”/));
    await expect(page.getByRole('button', { name: 'Restore backup' })).toBeVisible();
    expect(await stored(page), 'nothing was written').toEqual(before);
    await expect(page.locator('.project-open')).toHaveCount(1);

    // Room is said to be there, but the disk fills on the second file: the first one written goes again.
    await page.evaluate(() => {
      StorageManager.prototype.estimate = async () => ({ usage: 0, quota: 10e9 });
      const put = IDBObjectStore.prototype.put;
      let files = 0;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
        if (typeof key === 'string' && /^[bc]:[^:]+$/.test(key) && ++files === 2) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return put.call(this, value, key);
      };
    });
    await restore(page, file);
    await expect.poll(() => errorToasts(page)).toContainEqual(expect.stringMatching(/Could not restore:/));
    await expect(page.getByRole('button', { name: 'Restore backup' })).toBeVisible();
    await expect.poll(() => stored(page), { message: 'the file written before the disk filled is gone again' }).toEqual(before);
    await expect(page.locator('.project-open')).toHaveCount(1);
    const said = [...await errorToasts(page), ...await toasts(page)].join('\n');
    expect(said, 'the person is told it is about storage').toMatch(/storage|space|quota/i);
  });
});

// The owner's iPhone, 2026-11-23: in the Kadr on the Home Screen the projects made in Safari were not there — that app
// keeps its own storage — and moving them took one backup per project. Safari's note on the Home Screen now saves a
// copy of every project in one file, and «Restore backup» brings all of them back (SW-A-22). Two persistent profiles
// stand for Safari and the Home Screen app.
test('every project goes from Safari to the Home Screen app in one file: saved from the note, restored as all of them (SW-A-22)', async ({ playwright }, info) => {
  test.skip(!info.project.name.includes('webkit'), 'the note is Safari on the iPhone’s');
  test.setTimeout(300_000);
  let file = '';
  await withKadr(playwright, info, async (page) => {
    await newProject(page);
    await importFiles(page, 'Media', ['landscape.mp4']);
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
    await page.getByRole('textbox', { name: 'Project name' }).fill('Sea');
    await page.waitForTimeout(1500); // autosave
    await back(page);
    await newProject(page);
    await importFiles(page, 'Media', ['photo.png']);
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
    await page.getByRole('textbox', { name: 'Project name' }).fill('Photo');
    await page.waitForTimeout(1500);
    await back(page);
    await expect(page.locator('.project-open')).toHaveCount(2);
    const dl = page.waitForEvent('download');
    await page.getByRole('note').filter({ hasText: 'Edit full screen' }).getByRole('button', { name: 'Save a backup' }).click();
    file = info.outputPath(`all-${(await dl).suggestedFilename()}`);
    await (await dl).saveAs(file);
    execFileSync('unzip', ['-tq', file]);
    const names = execFileSync('unzip', ['-Z1', file]).toString().trim().split('\n').sort();
    expect(names.filter((n) => n.endsWith('project.json'))).toEqual(['projects/0/project.json', 'projects/1/project.json']);
  });
  await withKadr(playwright, info, async (page) => {
    await page.goto('./');
    await expect(page.locator('.project-open')).toHaveCount(0); // a storage of its own, as the Home Screen app's
    await restore(page, file);
    await expect(page.locator('.project-open')).toHaveCount(2, { timeout: 60_000 });
    for (const name of ['Sea (restored)', 'Photo (restored)']) await expect(opens(page, name)).toBeVisible();
    expect(await toasts(page)).toContain('Projects restored: 2');
    await opens(page, 'Sea (restored)').click();
    await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
    await expect(page.locator('.preview-canvas')).toBeVisible();
    expect(await errorToasts(page)).toEqual([]);
  });
});

test('leaving the editor stops queued thumbnail reads before a page reload', async ({ playwright }, info) => {
  await withKadr(playwright, info, async (page) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await newProject(page);
    await importFiles(page, 'Media', ['long_1.mp4']);
    await expect.poll(() => page.evaluate(() => window.__lateThumbRead?.held === true)).toBe(true);
    await back(page);
    await expect(opens(page, 'Project 1')).toBeVisible();
    expect(await page.evaluate(() => window.__lateThumbRead?.release()), 'the old thumbnail worker starts no new blob reads').toBe(0);
    await opens(page, 'Project 1').click();
    await expect.poll(() => page.evaluate(() => {
      const perf = (window as unknown as { __kadrPerf: { marks: Record<string, number> } }).__kadrPerf;
      return Object.keys(perf.marks).some((mark) => mark.startsWith('thumbs:'));
    }), { message: 'the reopened project renders its film strip' }).toBe(true);
    expect(errors).toEqual([]);
  }, () => {
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (options?.name !== 'thumbs.worker') return;
        this.addEventListener('message', (event) => {
          if (!event.isTrusted || !('read' in event.data) || window.__lateThumbRead) return;
          // Deliver a real worker request after the project closes, when WebKit was still opening its stored Blob.
          event.stopImmediatePropagation();
          window.__lateThumbRead = {
            held: true,
            release: () => {
              let reads = 0;
              const arrayBuffer = Blob.prototype.arrayBuffer;
              Blob.prototype.arrayBuffer = function () {
                reads++;
                return arrayBuffer.call(this);
              };
              try {
                this.dispatchEvent(new MessageEvent('message', { data: event.data }));
                return reads;
              } finally {
                Blob.prototype.arrayBuffer = arrayBuffer;
              }
            },
          };
        });
      }
    };
  });
});

declare global {
  interface Window {
    __lateThumbRead?: { held: boolean; release(): number };
  }
}
