import { expect, test, type Page } from '@playwright/test';
import { errorToasts, importFiles, newProject, watch } from './qa-media-kit';

test.use({ serviceWorkers: 'block' });

const script = /\/assets\/thumbs\.worker-[^/]+\.js$/;
const clip = (page: Page) => page.locator('.tl-row.main .clip');
const pixels = (page: Page) => clip(page).locator('.clip-canvas').evaluate((canvas: HTMLCanvasElement) => {
  const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
  return data?.some((value, index) => index % 4 === 3 && value > 0) ?? false;
});

test('a hard reload ends the pending thumbnail worker and the reopened editor starts a new one', async ({ page }) => {
  const audit = await watch(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeWorker = Worker;
    const revoke = URL.revokeObjectURL;
    let thumbURL: string | undefined;
    URL.revokeObjectURL = (url) => {
      if (url === thumbURL) sessionStorage.setItem('test.thumbnail-revoked', 'yes');
      revoke.call(URL, url);
    };
    window.Worker = class extends NativeWorker {
      constructor(private readonly entry: string | URL, options?: WorkerOptions) {
        super(entry, options);
        if (options?.name === 'thumbs.worker') thumbURL = String(entry);
      }
      terminate() {
        if (String(this.entry) === thumbURL) sessionStorage.setItem('test.thumbnail-terminated', 'yes');
        super.terminate();
      }
    };
  });
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let pending = false;
  await page.context().route(script, async (route) => {
    if (!pending) { pending = true; await hold; return; }
    await route.continue();
  });
  try {
    await newProject(page);
    await importFiles(page, 'Media', ['landscape.mp4']);
    await expect.poll(() => pending, { message: 'the first thumbnail worker is waiting for its script' }).toBe(true);
    await page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    expect(await page.evaluate(() => sessionStorage.getItem('test.thumbnail-terminated')),
      'a page going into the back-forward cache keeps its thumbnail work').toBeNull();
    await page.reload();
    expect(await page.evaluate(() => sessionStorage.getItem('test.thumbnail-terminated')),
      'the departing document explicitly terminates the worker before discarding it').toBe('yes');
    expect(await page.evaluate(() => sessionStorage.getItem('test.thumbnail-revoked')),
      'the pending worker bootstrap URL is released').toBe('yes');
    await expect(clip(page)).toHaveCount(1);
    await expect.poll(() => pixels(page), { message: 'the new editor paints the film strip after reload' }).toBe(true);
    expect(errors).toEqual([]);
    expect(await errorToasts(page)).toEqual([]);
    audit();
  } finally { release(); }
});

test('canceling a hard reload keeps the editor able to recover from a thumbnail worker startup failure', async ({ page }) => {
  const audit = await watch(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let deny: (() => Promise<void>) | undefined;
  let workerURL: URL | undefined;
  await page.context().route(script, (route) => {
    if (workerURL) return route.continue();
    workerURL = new URL(route.request().url());
    deny = () => route.abort('accessdenied');
  });
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect.poll(() => !!deny).toBe(true);
  await page.evaluate(() => {
    document.documentElement.dataset.keptEditor = 'yes';
    addEventListener('beforeunload', (event) => {
      event.preventDefault();
      event.returnValue = true;
    }, { once: true });
  });
  const dialog = page.waitForEvent('dialog');
  const reload = page.evaluate(() => location.reload());
  const prompt = await dialog;
  expect(prompt.type()).toBe('beforeunload');
  await prompt.dismiss();
  await reload;
  await deny!();
  await expect.poll(() => pixels(page), { message: 'the editor that stayed paints its original film strip' }).toBe(true);
  await expect(page.locator('html')).toHaveAttribute('data-kept-editor', 'yes');
  expect(errors).toEqual([]);
  expect(await errorToasts(page)).toEqual([]);
  audit();
});

test('a thumbnail worker denied at startup draws the first film strip without another editor visit', async ({ page }) => {
  const audit = await watch(page);
  const errors: string[] = [];
  let aborted = false;
  let denied: URL | undefined;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.context().route(script, async (route) => {
    if (denied) { await route.continue(); return; }
    denied = new URL(route.request().url());
    await route.abort('accessdenied');
    aborted = true;
  });
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect(clip(page)).toHaveCount(1);
  await expect.poll(() => aborted, { message: 'the worker script had a native network denial' }).toBe(true);
  await expect.soft.poll(() => pixels(page), { message: 'the original film strip is painted without leaving the editor', timeout: 5000 }).toBe(true);
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await page.getByRole('button', { name: 'Open Project 1', exact: true }).click();
  await expect(clip(page)).toHaveCount(1);
  await expect.poll(() => pixels(page), { message: 'the reopened project can still draw its film strip' }).toBe(true);
  expect(errors).toEqual([]);
  expect(await errorToasts(page)).toEqual([]);
  audit();
});

test('a thumbnail worker runtime exception remains visible and the film strip recovers', async ({ page, browserName }) => {
  const audit = await watch(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (options?.name !== 'thumbs.worker') return;
        this.addEventListener('error', (event) => {
          document.documentElement.dataset.thumbnailRuntimeError = event.message;
        });
      }
    };
  });
  await page.context().route(script, async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    await route.fulfill({ response, body: `${source}
      addEventListener('message', ({ data }) => {
        if (data.job) throw new Error('Controlled thumbnail worker runtime exception');
      }, { once: true });
    ` });
  }, { times: 1 });
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect.poll(() => pixels(page)).toBe(true);
  const runtimeError = 'Controlled thumbnail worker runtime exception';
  await expect(page.locator('html')).toHaveAttribute('data-thumbnail-runtime-error', new RegExp(runtimeError));
  if (browserName === 'webkit') expect(errors.some((error) => error.includes(runtimeError))).toBe(true);
  await page.evaluate(() => { setTimeout(() => { throw new Error('Controlled page runtime exception'); }, 0); });
  await expect.poll(() => errors).toContain('Controlled page runtime exception');
  expect(await errorToasts(page)).toEqual([]);
  audit();
});

async function stageBitmap(page: Page, failJob: boolean) {
  await page.addInitScript((failJob) => {
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (options?.name !== 'thumbs.worker') return;
        this.addEventListener('message', async (event) => {
          if (!event.isTrusted || !('read' in event.data) || window.thumbBitmapProbe) return;
          event.stopImmediatePropagation();
          const receive = this.onmessage!;
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 2;
          canvas.getContext('2d')!.fillRect(0, 0, 2, 2);
          const bmp = await createImageBitmap(canvas);
          const send = () => receive.call(this, new MessageEvent('message', { data: { id: event.data.id, t: 0, bmp } }));
          window.thumbBitmapProbe = { send, width: () => bmp.width };
          if (failJob) {
            send();
            receive.call(this, new MessageEvent('message', { data: { id: event.data.id, done: true, error: 'Controlled thumbnail decode failure' } }));
          }
        });
      }
    };
  }, failJob);
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect(clip(page)).toHaveCount(1);
}

test('a thumbnail job that fails after posting a bitmap closes that bitmap', async ({ page }) => {
  const audit = await watch(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await stageBitmap(page, true);
  await expect.poll(() => page.evaluate(() => window.thumbBitmapProbe?.width()), {
    message: 'a failed thumbnail job releases its partial bitmap', timeout: 5000,
  }).toBe(0);
  expect(errors).toEqual([]);
  audit();
});

test('a stale thumbnail reply closes its bitmap when the project has already left', async ({ page }) => {
  const audit = await watch(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await stageBitmap(page, false);
  await expect.poll(() => page.evaluate(() => window.thumbBitmapProbe?.width())).toBe(2);
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.getByRole('button', { name: 'Open Project 1', exact: true })).toBeVisible();
  const width = await page.evaluate(() => {
    const reply = window.thumbBitmapProbe!;
    reply.send();
    return reply.width();
  });
  expect(width, 'the old callback closes a reply with no job owner').toBe(0);
  expect(errors).toEqual([]);
  audit();
});

declare global {
  interface Window { thumbBitmapProbe?: { send(): void; width(): number } }
}
