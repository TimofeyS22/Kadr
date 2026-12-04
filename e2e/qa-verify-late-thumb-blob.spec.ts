import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { errorToasts, importFiles, newProject, withKadr } from './qa-media-kit';

test('a queued thumbnail read cannot reach WebKit Blob loading when the backup page leaves (SW-E3-3)', async ({ playwright }, info) => {
  await withKadr(playwright, info, async (page) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await newProject(page);
    await importFiles(page, 'Media', ['counter.mp4']);
    await expect.poll(() => page.evaluate(() => typeof window.__releaseThumbRead)).toBe('function');

    // Q-4 goes back, saves the archived media, then loads home again to make another project.
    await page.getByRole('button', { name: 'Back to projects' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save a backup of Project 1', exact: true }).click();
    const archive = info.outputPath('thumb-read.zip');
    try {
      await (await download).saveAs(archive);
      execFileSync('unzip', ['-tq', archive]);
      const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split('\n');
      expect(entries.filter((entry) => entry.startsWith('media/'))).toHaveLength(1);
    } finally {
      fs.rmSync(archive, { force: true });
    }

    await page.evaluate(() => {
      // A real navigation makes WebKit itself decide whether the native Blob read can start.
      addEventListener('pagehide', (event) => {
        if (!event.isTrusted || event.persisted) return;
        sessionStorage.setItem('test.lateThumbReads', String(window.__releaseThumbRead?.()));
      }, { once: true });
    });
    await page.reload();
    const reads = await page.evaluate(() => sessionStorage.getItem('test.lateThumbReads'));
    expect({ reads, errors }, 'the native pagehide released the queued request without a Blob read or page error')
      .toEqual({ reads: '0', errors: [] });

    await page.getByRole('button', { name: 'Open Project 1', exact: true }).click();
    const strip = page.locator('.tl-row.main .clip .clip-canvas');
    await expect(strip).toBeVisible();
    await expect.poll(() => strip.evaluate((canvas: HTMLCanvasElement) =>
      canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data
        .some((value, index) => index % 4 === 3 && value > 0),
    ), { message: 'the reopened project paints its film strip' }).toBe(true);
    expect(await errorToasts(page)).toEqual([]);
  }, () => {
    if (sessionStorage.getItem('test.lateThumbReads') !== null) return;
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (options?.name !== 'thumbs.worker' && !/thumbs\.worker/.test(String(url))) return;
        this.addEventListener('message', (event) => {
          if (!event.isTrusted || !('read' in event.data) || window.__releaseThumbRead) return;
          event.stopImmediatePropagation();
          window.__releaseThumbRead = () => {
            const arrayBuffer = Blob.prototype.arrayBuffer;
            let reads = 0;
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
          };
        });
      }
    };
  });
});

declare global {
  interface Window {
    __releaseThumbRead?: () => number;
  }
}
