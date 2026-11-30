// SW-C-3: hold work inside the sink, so its native WritableStream queue still orders writes and close.
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { importFiles, mainClips, newProject, pcmOf, probe, rmsOf } from './qa-video-kit';

const HOLD_MS = 25_000;
const ENCODER_STALL = /video encoder of this device stopped responding/i;
type Operation = 'write' | 'close' | 'getFile';
type SinkEvent = { operation: Operation | 'abort'; phase: 'start' | 'done'; at: number; held: boolean };
type Hold = { operation: Operation; untilReleased?: boolean };
type SinkState = { hold: Hold | null; release: (() => void) | null; opened: number; events: SinkEvent[] };
declare global { interface Window { exportStallTest: SinkState } }

test.beforeEach(async ({ page }) => {
  await page.addInitScript((holdMs) => {
    localStorage.setItem('kadr.tips', '99');
    localStorage.setItem('kadr.locale', 'en');
    localStorage.setItem('kadr.iosFormatCard.v1', '1');
    localStorage.setItem('kadr.hint.move', '1');
    localStorage.setItem('kadr.iosVideoTip.v3', '1');
    localStorage.setItem('kadr.undoMoved.v1', '1');
    localStorage.setItem('kadr.exportPrefs', JSON.stringify({ quick: false }));
    // Headless WebKit has no share sheet. Use the download path in both browsers.
    Object.defineProperty(navigator, 'canShare', { value: undefined });

    const state: SinkState = window.exportStallTest = { hold: null, release: null, opened: 0, events: [] };
    const proto = window.FileSystemFileHandle?.prototype;
    const create = proto?.createWritable;
    if (!proto || !create) return;
    const run = async <T>(operation: SinkEvent['operation'], work: () => Promise<T>) => {
      const hold = state.hold?.operation === operation ? state.hold : null;
      const held = Boolean(hold);
      state.events.push({ operation, phase: 'start', at: performance.now(), held });
      if (hold) {
        state.hold = null;
        if (hold.untilReleased) {
          await new Promise<void>((resolve) => { state.release = resolve; });
          state.release = null;
        } else {
          await new Promise<void>((resolve) => setTimeout(resolve, holdMs));
        }
      }
      const result = await work();
      state.events.push({ operation, phase: 'done', at: performance.now(), held });
      return result;
    };
    const getFile = proto.getFile;
    proto.getFile = function () {
      return this.name.startsWith('export-') ? run('getFile', () => getFile.call(this)) : getFile.call(this);
    };
    proto.createWritable = async function (...args) {
      const real = await create.apply(this, args);
      if (!this.name.startsWith('export-')) return real;
      state.opened++;
      const writer = real.getWriter();
      const stream = new WritableStream<FileSystemWriteChunkType>({
        write: (chunk) => run('write', () => writer.write(chunk)),
        close: () => run('close', () => writer.close()).finally(() => writer.releaseLock()),
        abort: (reason) => run('abort', () => writer.abort(reason)).finally(() => writer.releaseLock()),
      });
      // diskFile probes the stream with one byte and a truncate before acquiring its writer.
      return Object.assign(stream, {
        write: (chunk: FileSystemWriteChunkType) => writer.write(chunk),
        truncate: (size: number) => writer.write({ type: 'truncate', size }),
      }) as FileSystemWritableFileStream;
    };
  }, HOLD_MS);
});

async function nativeStream(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const probe = async () => {
      const name = 'stall-test-capability';
      try {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(name, { create: true });
        try {
          if (typeof handle.createWritable !== 'function') return 'createWritable unavailable';
          const stream = await handle.createWritable();
          try {
            await stream.write(new Uint8Array([42]));
            await stream.truncate(0);
            return 'available';
          } finally {
            await stream.abort().catch(() => undefined);
          }
        } finally {
          await root.removeEntry(name).catch(() => undefined);
        }
      } catch (e) {
        const error = e as Error;
        return `${error.name}: ${error.message}`;
      }
    };
    let timer = 0;
    const timeout = new Promise<string>((resolve) => { timer = window.setTimeout(() => resolve('native stream probe did not finish within 5 s'), 5000); });
    return Promise.race([probe(), timeout]).finally(() => clearTimeout(timer));
  });
}

async function prepareExport(page: Page) {
  await newProject(page, '16:9');
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect(mainClips(page)).toHaveCount(1);
  await page.getByRole('button', { name: 'Export', exact: true }).first().click();
  await page.getByRole('radio', { name: 'Video', exact: true }).click();
  await page.getByRole('radio', { name: 'Small file' }).click();
}

const startExport = (page: Page) => page.getByRole('button', { name: /^Export video/ });
const ready = (page: Page) => page.getByText(/Ready: .* MB/);
const failed = (page: Page) => page.locator('.error-text', { hasText: 'Export failed:' });
const stateOf = (page: Page) => page.evaluate(() => {
  const { opened, events } = window.exportStallTest;
  return { opened, events };
});
test.afterEach(async ({ page }, info) => {
  if (info.status === info.expectedStatus || page.isClosed()) return;
  const evidence = await page.evaluate(() => ({
    at: performance.now(),
    opened: window.exportStallTest?.opened,
    events: window.exportStallTest?.events,
    waitingFor: window.exportStallTest?.hold,
    held: Boolean(window.exportStallTest?.release),
    errors: [...document.querySelectorAll('.error-text')].map((el) => el.textContent),
  }));
  await info.attach('export-sink-state.json', { body: JSON.stringify(evidence), contentType: 'application/json' });
});
const holdSink = (page: Page, hold: Hold) => page.evaluate((next) => { window.exportStallTest.hold = next; }, hold);

async function terminal(page: Page, timeout = 60_000) {
  await expect(ready(page).or(failed(page))).toBeVisible({ timeout });
  const at = await page.evaluate(() => performance.now());
  const error = await failed(page).isVisible() ? await failed(page).innerText() : null;
  return { at, error };
}

for (const end of ['deadline', 'abort'] as const) {
  test(`getFile after close ends on ${end} while the file is still pending (SW-C-3)`, async ({ page, browserName }, info) => {
    const capability = await openForTest(page, browserName);
    if (capability !== 'available') {
      await startExport(page).click();
      expect((await terminal(page)).error).toBeNull();
      expect((await stateOf(page)).events).toEqual([]);
      await checkFile(page, info);
      return;
    }

    await holdSink(page, { operation: 'getFile', untilReleased: true });
    await startExport(page).click();
    await expect.poll(() => page.evaluate(() => Boolean(window.exportStallTest.release))).toBe(true);
    const { events } = await stateOf(page);
    const close = events.find((e) => e.operation === 'close' && e.phase === 'done');
    const started = events.find((e) => e.operation === 'getFile' && e.phase === 'start' && e.held);
    expect(close?.at).toBeLessThanOrEqual(started!.at);
    console.log(JSON.stringify({ browserName, end, events }));

    if (end === 'deadline') {
      const result = await terminal(page, 35_000);
      const elapsed = result.at - started!.at;
      console.log(JSON.stringify({ browserName, end, elapsed, result }));
      expect(result.error).toMatch(/browser’s storage does not answer/);
      expect(elapsed).toBeGreaterThanOrEqual(30_000);
      expect(elapsed).toBeLessThan(35_000);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
    } else {
      const clicked = Date.now();
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(startExport(page)).toBeVisible({ timeout: 10_000 });
      expect(await failed(page).isVisible()).toBe(false);
      console.log(JSON.stringify({ browserName, end, cancelledIn: Date.now() - clicked }));
    }

    expect(await page.evaluate(() => Boolean(window.exportStallTest.release))).toBe(true);
    await startExport(page).click();
    expect((await terminal(page)).error).toBeNull();
    expect(await page.evaluate(() => Boolean(window.exportStallTest.release))).toBe(true);
    await checkFile(page, info);
    await page.evaluate(() => window.exportStallTest.release?.());
  });
}

async function checkFile(page: Page, info: TestInfo) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save / Share' }).click();
  const download = await pending;
  const file = info.outputPath(download.suggestedFilename());
  await download.saveAs(file);
  const media = probe(file);
  const duration = Number(media.format.duration);
  const frames = Number(media.streams.find((s) => s.codec_type === 'video')?.nb_read_frames);
  const tone = rmsOf(pcmOf(file), 4 * 8000, 5 * 8000);
  console.log(JSON.stringify({ duration, frames, tone, streams: media.streams }));
  expect(media.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video']);
  expect(frames).toBe(180);
  expect(Math.abs(duration - 6)).toBeLessThan(0.1);
  expect(tone, 'the end of the video still has its tone').toBeGreaterThan(0.03);
}

async function openForTest(page: Page, browserName: string) {
  await prepareExport(page);
  const capability = await nativeStream(page);
  if (browserName === 'chromium') expect(capability, 'native file stream on Chromium').toBe('available');
  return capability;
}

for (const operation of ['write', 'close'] as const) {
  test(`a slow export file ${operation} preserves the whole video (SW-C-3)`, async ({ page, browserName }, info) => {
    const capability = await openForTest(page, browserName);
    if (capability === 'available') await holdSink(page, { operation });
    await startExport(page).click();
    const result = await terminal(page);
    const { opened, events } = await stateOf(page);
    console.log(JSON.stringify({ browserName, operation, capability, result, opened, events }));

    if (capability === 'available') {
      expect(opened).toBe(1);
      const started = events.find((e) => e.phase === 'start' && e.held);
      const finished = events.find((e) => e.phase === 'done' && e.held);
      expect(started?.operation, 'the selected sink operation was actually held').toBe(operation);
      expect(result.error ?? '', `elapsed ${Math.round(result.at - started!.at)} ms since the sink operation began`).not.toMatch(ENCODER_STALL);
      expect(result.error).toBeNull();
      expect(finished?.at).toBeGreaterThanOrEqual(started!.at + HOLD_MS);
      const closeStart = events.find((e) => e.operation === 'close' && e.phase === 'start');
      const closeDone = events.find((e) => e.operation === 'close' && e.phase === 'done');
      const writesDone = events.filter((e) => e.operation === 'write' && e.phase === 'done');
      expect(writesDone.length).toBeGreaterThan(0);
      expect(closeStart?.at, 'close starts after the queued writes').toBeGreaterThanOrEqual(writesDone.at(-1)!.at);
      expect(closeDone?.at, 'Ready comes after close').toBeLessThanOrEqual(result.at);
    } else {
      expect(events, 'the unavailable file stream falls back to memory').toEqual([]);
      expect(result.error).toBeNull();
    }
    await checkFile(page, info);
  });
}

test('a pending file write ends on deadline or abort and another export can complete (SW-C-3)', async ({ page, browserName }, info) => {
  const capability = await openForTest(page, browserName);
  if (capability !== 'available') {
    await startExport(page).click();
    expect((await terminal(page)).error).toBeNull();
    expect((await stateOf(page)).events).toEqual([]);
    console.log(JSON.stringify({ browserName, capability, path: 'memory' }));
    await checkFile(page, info);
    return;
  }

  for (const end of ['deadline', 'abort'] as const) {
    await holdSink(page, { operation: 'write', untilReleased: true });
    await startExport(page).click();
    await expect.poll(() => page.evaluate(() => Boolean(window.exportStallTest.release))).toBe(true);
    if (end === 'deadline') {
      const result = await terminal(page);
      const { events } = await stateOf(page);
      const began = events.find((e) => e.operation === 'write' && e.phase === 'start' && e.held)!;
      const elapsed = result.at - began.at;
      console.log(JSON.stringify({ browserName, end, elapsed, result, events }));
      expect(result.error).toMatch(/browser’s storage does not answer/);
      expect(elapsed).toBeGreaterThanOrEqual(30_000);
      expect(elapsed).toBeLessThan(35_000);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
    } else {
      const started = Date.now();
      // Settings uses the same AbortController as Cancel, and stays in the sheet to show when the run has settled.
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(startExport(page)).toBeVisible({ timeout: 10_000 });
      expect(await ready(page).isVisible()).toBe(false);
      expect(await failed(page).isVisible()).toBe(false);
      console.log(JSON.stringify({ browserName, end, elapsed: Date.now() - started }));
    }
    const previous = await stateOf(page);
    await startExport(page).click();
    expect((await terminal(page)).error).toBeNull();
    const retry = await stateOf(page);
    expect(retry.opened).toBe(previous.opened + 1);
    expect(retry.events.slice(previous.events.length).some((e) => e.operation === 'close' && e.phase === 'done')).toBe(true);
    expect(retry.events.filter((e) => e.held && e.phase === 'done')).toHaveLength(0);
    await checkFile(page, info);
    expect(await page.evaluate(() => Boolean(window.exportStallTest.release))).toBe(true);
    console.log(JSON.stringify({ browserName, end, retry: 'file saved while the previous writer was still held', opened: retry.opened }));

    const aborts = retry.events.filter((e) => e.operation === 'abort' && e.phase === 'done').length;
    await page.evaluate(() => window.exportStallTest.release?.());
    await expect.poll(async () => (await stateOf(page)).events.filter((e) => e.operation === 'abort' && e.phase === 'done').length).toBe(aborts + 1);
    if (end === 'deadline') {
      await page.getByRole('button', { name: 'Export again', exact: true }).click();
      await page.evaluate(() => { window.exportStallTest.events = []; });
    }
  }
});
