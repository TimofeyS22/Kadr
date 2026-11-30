import { expect, test } from '@playwright/test';
import type { Project } from '../src/core/types';
import { audits, exportAs, importFiles, newProject, probe, putProject, storedProject } from './qa-platform-kit';

audits();

test('Settings cancels export while the shared real model is warming, and a later export can use it', async ({ page }, info) => {
  await page.addInitScript(() => {
    const seen = { warm: 0, held: false, masks: 0, files: 0, release: () => {} };
    Object.assign(window, { warmProbe: seen });
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      private readonly warm = new Set<number>();
      private readonly masks = new Set<number>();
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', (event) => {
          const data = event.data as { id?: number; error?: unknown; mask?: unknown };
          if (data.id === undefined) return;
          if (this.masks.delete(data.id) && data.mask) seen.masks++;
          if (!this.warm.delete(data.id) || data.error) return;
          event.stopImmediatePropagation();
          seen.held = true;
          seen.release = () => {
            seen.held = false;
            this.dispatchEvent(new MessageEvent('message', { data }));
          };
        });
      }
      override postMessage(message: { op?: string; model?: string; id: number }, options?: Transferable[] | StructuredSerializeOptions): void {
        if (message.op === 'warm' && message.model === 'segmenter') { seen.warm++; this.warm.add(message.id); }
        if (message.op === 'mask') this.masks.add(message.id);
        Reflect.apply(NativeWorker.prototype.postMessage, this, [message, options]);
      }
    };
    const get = FileSystemDirectoryHandle.prototype.getFileHandle;
    FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) {
      if (name.startsWith('export-') && options?.create) seen.files++;
      return get.call(this, name, options);
    };
  });
  const data = () => page.evaluate(() => {
    const { warm, held, masks, files } = (window as unknown as {
      warmProbe: { warm: number; held: boolean; masks: number; files: number };
    }).warmProbe;
    return { warm, held, masks, files };
  });
  await newProject(page);
  await importFiles(page, 'Media', ['person.jpg']);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await expect.poll(async () => (await storedProject<Project>(page))?.tracks[0].clips.length).toBe(1);
  await putProject<Project>(page, (p) => {
    const c = p.tracks[0].clips[0];
    if (c.kind !== 'image') throw new Error('expected an image');
    c.removeBg = true;
  });
  await expect.poll(async () => (await data()).held, { timeout: 30_000 }).toBe(true);
  await page.getByRole('button', { name: 'Export' }).first().click();
  await page.getByRole('radio', { name: 'Small file' }).click();
  await page.getByRole('button', { name: 'Export video' }).click();
  await expect(page.getByText(/keep this screen open/)).toBeVisible();
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('button', { name: 'Export video' })).toBeVisible({ timeout: 5000 });
  expect(await data()).toMatchObject({ held: true, warm: 1, files: 0 });
  await page.getByRole('button', { name: 'Done' }).click();
  await page.evaluate(() => (window as unknown as { warmProbe: { release(): void } }).warmProbe.release());
  await expect.poll(async () => (await data()).masks).toBeGreaterThan(0);
  const file = await exportAs(page, info, 'Video');
  expect(probe(file).duration).toBeGreaterThan(2.8);
  expect(await data()).toMatchObject({ held: false, warm: 1 });
});
