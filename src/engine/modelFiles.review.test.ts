import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  const repo = 'review/model';
  const key = `${repo}/resolve/rev/model.bin`;
  const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
  const partSize = 4;
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const parts = [hash(data.subarray(0, partSize)), hash(data.subarray(partSize))];
  const files = { [key]: { size: data.length, sha256: hash(data), parts } };
  return { key, data, partSize, manifest: { part: partSize, mirror: [`${repo}/`], small: {}, files } };
});

vi.mock('./models.json', () => ({ default: fixture.manifest }));

import { ensureFile, keptFile, missingBytes, setModelHosts } from './modelFiles';
import { WRITE_MS, resetStores } from './modelStore';

const own = 'https://kadr.test/models/';
const ranges = 'https://ranges.test/';

function stubStorage({ stallSecondPart = false, opfs = true } = {}) {
  const cached = new Map<string, Response>();
  const stored = new Map<string, Uint8Array<ArrayBuffer>>();
  const put = vi.fn(async (url: string, body: Response) => {
    if (stallSecondPart && url.endsWith('/1')) return new Promise<void>(() => undefined);
    cached.set(url, body);
  });
  vi.stubGlobal('caches', {
    has: async () => false,
    open: async () => ({ match: async (url: string) => cached.get(url)?.clone(), put }),
  });
  vi.stubGlobal('navigator', !opfs ? {} : {
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async () => ({
          async getFileHandle(name: string, options?: { create: boolean }) {
            if (!options?.create && !stored.has(name)) throw new DOMException('Missing', 'NotFoundError');
            return {
              getFile: async () => new Blob([stored.get(name)!]),
              createSyncAccessHandle: async () => ({
                truncate: () => { stored.delete(name); },
                write: (bytes: Uint8Array<ArrayBuffer>) => { stored.set(name, bytes.slice()); return bytes.length; },
                flush: () => undefined,
                close: () => undefined,
              }),
            };
          },
        }),
      }),
    },
  });
  return { cached, stored, put };
}

function stubPartHosts(firstPart?: (bytes: Uint8Array<ArrayBuffer>) => Response) {
  let sentFirstPart = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range');
    const index = Number(url.split('/').pop());
    if (!url.startsWith(own)) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
      if (!match || Number(match[1]) > Number(match[2])) return new Response(null, { status: 416 });
      return new Response(fixture.data.slice(Number(match[1]), Number(match[2]) + 1), { status: 206 });
    }
    const bytes = fixture.data.slice(index * fixture.partSize, (index + 1) * fixture.partSize);
    if (range) {
      const match = /^bytes=(\d+)-$/.exec(range);
      if (!match || Number(match[1]) >= bytes.length) return new Response(null, { status: 416 });
      return new Response(bytes.subarray(Number(match[1])), { status: 206 });
    }
    if (firstPart && index === 0 && !sentFirstPart) {
      sentFirstPart = true;
      return firstPart(bytes);
    }
    return new Response(bytes);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function streamed(chunks: Uint8Array[], end = (controller: ReadableStreamDefaultController<Uint8Array>) => controller.close()) {
  let next = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (next === chunks.length) end(controller);
      else controller.enqueue(chunks[next++]);
    },
  }, { highWaterMark: 0 }));
}

const disconnected = (controller: ReadableStreamDefaultController<Uint8Array>) => controller.error(new TypeError('Connection lost before EOF'));

async function readFile() {
  const hit = await keptFile(fixture.key);
  return hit && new Uint8Array(await hit.arrayBuffer());
}

describe('speech model review', () => {
  beforeEach(() => {
    vi.stubGlobal('self', { location: { origin: 'https://kadr.test' } });
    setModelHosts({ own, ranges });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetStores();
  });

  it('reads both checked parts of a model downloaded through a working cache', async () => {
    stubStorage();
    stubPartHosts();
    await ensureFile(fixture.key, () => undefined);
    expect(await readFile()).toEqual(fixture.data);
  });

  it.each([true, false])('SW-S-2: can restart offline in the same worker after a mid-file write stall (OPFS: %s)', async (opfs) => {
    vi.useFakeTimers();
    const { cached, stored, put } = stubStorage({ stallSecondPart: true, opfs });
    const fetch = stubPartHosts();
    const load = ensureFile(fixture.key, () => undefined);
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(2 * WRITE_MS + 1_000);
    await load;
    expect(put).toHaveBeenCalledTimes(3);
    expect(cached.size).toBe(1);
    expect(stored.size).toBe(opfs ? 1 : 0);
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockImplementation(async () => { throw new TypeError('Offline'); });
    expect(await readFile()).toEqual(fixture.data);
    expect(await missingBytes('review/model')).toBe(opfs ? 0 : fixture.data.length - fixture.partSize);
    await ensureFile(fixture.key, () => undefined);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('cancels a pending Cache write without retries or fallback (OPFS: %s)', async (opfs) => {
    vi.useFakeTimers();
    const { cached, stored, put } = stubStorage({ stallSecondPart: true, opfs });
    stubPartHosts();
    const abort = new AbortController();
    let outcome: string | undefined;
    const load = ensureFile(fixture.key, () => undefined, abort.signal).then(
      () => { outcome = 'complete'; },
      (error: Error) => { outcome = error.name; },
    );
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    abort.abort();
    await vi.advanceTimersByTimeAsync(100);
    const promptOutcome = outcome;

    // Leave enough time for any mistaken retries or fallback to run.
    await vi.advanceTimersByTimeAsync(2 * WRITE_MS + 1_000);
    await load;
    expect({ promptOutcome, outcome, writes: put.mock.calls.length, cached: cached.size, opfs: stored.size, whole: await readFile() })
      .toEqual({ promptOutcome: 'AbortError', outcome: 'AbortError', writes: 2, cached: 1, opfs: 0, whole: undefined });
  });

  it('SW-S-3: can finish when the connection fails after the full part but before EOF', async () => {
    vi.useFakeTimers();
    stubStorage();
    const fetch = stubPartHosts((bytes) => streamed([bytes], disconnected));
    const load = ensureFile(fixture.key, () => undefined).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(20_000);
    const error = await load;
    const invalidRanges = fetch.mock.calls.flatMap(([url, init]) => {
      const range = new Headers(init?.headers).get('range');
      const start = fixture.partSize;
      return range === (url.startsWith(own) ? `bytes=${start}-` : `bytes=${start}-${start - 1}`) ? [range] : [];
    });
    expect({ error, kept: await readFile(), invalidRanges }).toEqual({ error: undefined, kept: fixture.data, invalidRanges: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('resumes a short response from the last received byte', async () => {
    vi.useFakeTimers();
    stubStorage();
    const fetch = stubPartHosts((bytes) => new Response(bytes.subarray(0, bytes.length - 1)));
    const load = ensureFile(fixture.key, () => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    await load;
    expect(await readFile()).toEqual(fixture.data);
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('range')).toBe(`bytes=${fixture.partSize - 1}-`);
  });

  it.each([
    ['wrong hash and a transport failure', (bytes: Uint8Array<ArrayBuffer>) => streamed([bytes.map((byte) => byte ^ 1)], disconnected)],
    ['extra bytes after the full part', (bytes: Uint8Array<ArrayBuffer>) => streamed([bytes, new Uint8Array([99])])],
  ] as const)('rejects %s before writing a part, then retries it from the start', async (_name, body) => {
    vi.useFakeTimers();
    const { put } = stubStorage();
    const fetch = stubPartHosts(body);
    const load = ensureFile(fixture.key, () => undefined);
    await vi.waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    await load;
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('range')).toBe(`bytes=0-${fixture.partSize - 1}`);
    expect(put).toHaveBeenCalledTimes(2);
    expect(await readFile()).toEqual(fixture.data);
  });

  it.each([disconnected, (controller: ReadableStreamDefaultController<Uint8Array>) => controller.close()])('does not write a fully received part after cancellation', async (end) => {
    const { put } = stubStorage();
    const abort = new AbortController();
    const fetch = stubPartHosts((bytes) => streamed([bytes], (controller) => { abort.abort(); end(controller); }));
    await expect(ensureFile(fixture.key, () => undefined, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(put).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects an oversized whole-file fallback even after receiving all expected bytes', async () => {
    vi.useFakeTimers();
    const { put } = stubStorage();
    setModelHosts({ own: null, ranges });
    const fetch = vi.fn().mockImplementationOnce(() => new Response(fixture.data))
      .mockImplementationOnce(() => streamed([fixture.data, new Uint8Array([99])]))
      .mockImplementation(() => new Response(fixture.data));
    vi.stubGlobal('fetch', fetch);
    const load = ensureFile(fixture.key, () => undefined);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3), { timeout: 3_000 });
    await load;
    expect(put).toHaveBeenCalledTimes(2);
    expect(await readFile()).toEqual(fixture.data);
  });
});
