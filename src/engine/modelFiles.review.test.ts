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

import { ensureFile, keptFile, setModelHosts } from './modelFiles';
import { WRITE_MS, resetStores } from './modelStore';

const own = 'https://kadr.test/models/';
const ranges = 'https://ranges.test/';

function stubStorage(stallSecondPart: boolean) {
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
  vi.stubGlobal('navigator', {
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

function stubPartHosts(failAfterFirstPart = false) {
  let interrupted = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range');
    const index = Number(url.split('/').pop());
    if (!url.startsWith(own)) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
      if (!match || Number(match[1]) > Number(match[2])) return new Response(null, { status: 416 });
      return new Response(fixture.data.slice(Number(match[1]), Number(match[2]) + 1), { status: 206 });
    }
    const bytes = fixture.data.slice(index * fixture.partSize, (index + 1) * fixture.partSize);
    if (range === `bytes=${bytes.length}-`) return new Response(null, { status: 416 });
    if (failAfterFirstPart && index === 0 && !interrupted) {
      let sent = false;
      interrupted = true;
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent) controller.error(new TypeError('Connection lost before EOF'));
          else { controller.enqueue(bytes); sent = true; }
        },
      }));
    }
    return new Response(bytes);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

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
    stubStorage(false);
    stubPartHosts();
    await ensureFile(fixture.key, () => undefined);
    expect(await readFile()).toEqual(fixture.data);
  });

  // These assertions describe the intended behavior and are red on 486f7fb.
  it.fails('SW-S-2: can read a whole model when the cache stops writing after its first part', async () => {
    vi.useFakeTimers();
    const { cached, stored, put } = stubStorage(true);
    const fetch = stubPartHosts();
    const load = ensureFile(fixture.key, () => undefined);
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(2 * WRITE_MS + 1_000);
    await load;
    expect(put).toHaveBeenCalledTimes(3);
    expect(cached.size).toBe(1);
    expect(stored.size).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await readFile()).toEqual(fixture.data);
  });

  it.fails('SW-S-3: can finish when the connection fails after the full part but before EOF', async () => {
    vi.useFakeTimers();
    stubStorage(false);
    const fetch = stubPartHosts(true);
    const load = ensureFile(fixture.key, () => undefined).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(20_000);
    const error = await load;
    const invalidRanges = fetch.mock.calls.flatMap(([url, init]) => {
      const range = new Headers(init?.headers).get('range');
      const start = fixture.partSize;
      return range === (url.startsWith(own) ? `bytes=${start}-` : `bytes=${start}-${start - 1}`) ? [range] : [];
    });
    expect({ error, kept: await readFile(), invalidRanges }).toEqual({ error: undefined, kept: fixture.data, invalidRanges: [] });
  });
});
