import { expect, test, type Page } from '@playwright/test';
import { errorToasts, importFiles, newProject, watch } from './qa-media-kit';

const script = /\/assets\/thumbs\.worker-[^/]+\.js$/;
const clip = (page: Page) => page.locator('.tl-row.main .clip');
const pixels = (page: Page) => clip(page).locator('.clip-canvas').evaluate((canvas: HTMLCanvasElement) => {
  const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
  return data?.some((value, index) => index % 4 === 3 && value > 0) ?? false;
});

test('a thumbnail worker denied at startup draws the first film strip without another editor visit', async ({ page, browserName }) => {
  const audit = await watch(page);
  const errors: string[] = [];
  const failures: string[] = [];
  let denied: URL | undefined;
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('requestfailed', (request) => { if (request.url() === denied?.href) failures.push(request.failure()?.errorText ?? ''); });
  await page.route(script, async (route) => {
    if (denied) { await route.continue(); return; }
    denied = new URL(route.request().url());
    await route.abort('accessdenied');
  });
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect(clip(page)).toHaveCount(1);
  await expect.poll(() => failures.length).toBe(1);
  await expect.soft.poll(() => pixels(page), { message: 'the original film strip is painted without leaving the editor', timeout: 5000 }).toBe(true);
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await page.getByRole('button', { name: 'Open Project 1', exact: true }).click();
  await expect(clip(page)).toHaveCount(1);
  await expect.poll(() => pixels(page), { message: 'the reopened project can still draw its film strip' }).toBe(true);
  // The native WebKit diagnostic is expected only for the exact worker request denied by this test.
  const url = denied!;
  expect(errors).toEqual(browserName === 'webkit' ? [`/${url.host}${url.pathname} due to access control checks.`] : []);
  expect(await errorToasts(page)).toEqual([]);
  audit();
});

async function stageBitmap(page: Page, failJob: boolean) {
  await page.addInitScript((failJob) => {
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!/thumbs\.worker/.test(String(url))) return;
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
