// Where the parts of a speech model are kept on the device, and what happens when a store stops answering (SW-S-2).
//
// The owner, 2026-11-23: in Kadr opened from an iPhone's Home Screen the model's bar «зависла в самом начале», while
// Safari on the same phone had the model in 15 s. The Home Screen app has its own storage, apart from Safari's, and
// every call to it here had no limit: one that never finished left the download standing for ever. Now each call has
// a limit, and a store that does not answer gives way to the next one — the Cache Storage, then the origin's private
// file system, then this session's memory — so the captions are made whatever the storage does. Keeping the model for
// the next time is wanted, not required.

import { own } from '../lib/stage';
import { opfsRoot } from './opfs';

export type StoreName = 'cache' | 'opfs' | 'memory';
/** Of this stage (lib/stage.ts): the candidate at /Kadr/next/ keeps its parts apart from the live site's (V-234). */
export const PARTS_CACHE = own('kadr-model-parts');
const PARTS_DIR = 'kadr-model-parts';
/**
 * The limits are for a store that has hung, never for a slow one: a part (16 MiB) is written and read in well under
 * a second on a phone, and a look-up is a few milliseconds, so a disk ten times slower than any measured is still
 * inside them. Too tight, and a model that IS on the device would be taken for missing and asked from the network —
 * which offline is an error where none was due (the cloud's WebKit is three times slower than the Mac).
 */
export const WRITE_MS = 30_000;
/** Opening a store, looking a part up. */
const QUICK_MS = 20_000;
/** Reading a part back. */
const READ_MS = 60_000;
/** Times in a row a store may fail or not answer before the next store takes over. */
const STRIKES = 2;

/** What a store did not do, as it is logged: «cache stalled → fallback opfs». */
export interface StoreEvent { store: StoreName; op: 'open' | 'look' | 'read' | 'write'; stalled: boolean; next: StoreName | null; message: string }

interface Store {
  name: StoreName;
  has(id: string, size: number): Promise<boolean>;
  read(id: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  write(id: string, bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<void>;
  /** Removes every part whose id starts with `prefix`. */
  drop(prefix: string): Promise<void>;
}

class Stalled extends Error {}
const cancelled = () => new DOMException('Cancelled', 'AbortError');
const throwIfCancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw cancelled(); };

/** Bounds the wait for `p`. Cancelling the wait leaves the native operation free to settle. */
function limited<T>(p: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    cancel = () => reject(cancelled());
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => reject(new Stalled(`${what} did not answer for ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, stop]).finally(() => {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
  });
}

const partUrl = (id: string) => new URL(`/__kadr-model-parts/${id}`, self.location.origin).href;

let opened: Promise<Cache> | null = null;
const cacheStore: Store = {
  name: 'cache',
  async has(id, size) {
    const hit = await (await open()).match(partUrl(id));
    return !!hit && Number(hit.headers.get('content-length')) === size;
  },
  async read(id) {
    const hit = await (await open()).match(partUrl(id));
    return hit ? new Uint8Array(await hit.arrayBuffer()) : undefined;
  },
  async write(id, bytes, signal) {
    const cache = await open();
    throwIfCancelled(signal);
    await cache.put(partUrl(id), new Response(bytes, { headers: { 'content-length': String(bytes.byteLength), 'content-type': 'application/octet-stream' } }));
  },
  async drop(prefix) {
    const cache = await open();
    const at = partUrl(prefix);
    await Promise.all((await cache.keys()).filter((r) => r.url.startsWith(at)).map((r) => cache.delete(r)));
  },
};
function open(): Promise<Cache> {
  opened ??= caches.open(PARTS_CACHE);
  opened.catch(() => { opened = null; });
  return opened;
}

type SyncHandle = { truncate(n: number): void; write(b: Uint8Array, o: { at: number }): number; flush(): void; close(): void };
const fileName = (id: string) => encodeURIComponent(id);
const dir = async () => (await opfsRoot()).getDirectoryHandle(PARTS_DIR, { create: true });
const missing = (e: unknown) => (e as Error).name === 'NotFoundError';
const opfsStore: Store = {
  name: 'opfs',
  async has(id, size) {
    try { return (await (await (await dir()).getFileHandle(fileName(id))).getFile()).size === size; } catch (e) { if (missing(e)) return false; throw e; }
  },
  async read(id) {
    try { return new Uint8Array(await (await (await (await dir()).getFileHandle(fileName(id))).getFile()).arrayBuffer()); } catch (e) { if (missing(e)) return undefined; throw e; }
  },
  async write(id, bytes, signal) {
    const directory = await dir();
    throwIfCancelled(signal);
    const handle = await directory.getFileHandle(fileName(id), { create: true });
    throwIfCancelled(signal);
    // In a worker the synchronous handle (WebKit has had it far longer than createWritable); on a page the stream.
    const sync = (handle as unknown as { createSyncAccessHandle?: () => Promise<SyncHandle> }).createSyncAccessHandle;
    if (sync && typeof document === 'undefined') {
      const h = await sync.call(handle);
      try { throwIfCancelled(signal); h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); } finally { h.close(); }
      return;
    }
    const w = await handle.createWritable();
    try {
      throwIfCancelled(signal);
      await w.write(bytes);
      throwIfCancelled(signal);
      await w.close();
    } catch (e) {
      if (signal?.aborted) void w.abort().catch(() => undefined);
      throw e;
    }
  },
  async drop(prefix) {
    const d = await dir();
    const at = fileName(prefix);
    for await (const name of (d as unknown as { keys(): AsyncIterable<string> }).keys()) if (name.startsWith(at)) await d.removeEntry(name).catch(() => undefined);
  },
};

const held = new Map<string, Uint8Array<ArrayBuffer>>();
const memoryStore: Store = {
  name: 'memory',
  has: async (id, size) => held.get(id)?.byteLength === size,
  read: async (id) => held.get(id),
  write: async (id, bytes) => { held.set(id, bytes); },
  drop: async (prefix) => { for (const id of held.keys()) if (id.startsWith(prefix)) held.delete(id); },
};

/** A store that stopped accepting parts may still be able to read the parts it already kept. */
const unreadable = new Set<StoreName>();
const unwritable = new Set<StoreName>();
let listener: ((e: StoreEvent) => void) | null = null;
/** Told of every store that failed or was given up on (the speech worker passes it to the page's log). */
export const onStoreEvent = (fn: ((e: StoreEvent) => void) | null) => { listener = fn; };

/** Stores still available for the requested use. `keeps`: only the ones that outlive the session. */
function stores(use: 'read' | 'write' = 'read', keeps = false): Store[] {
  const all: Store[] = [];
  if (typeof caches !== 'undefined') all.push(cacheStore);
  if (typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function') all.push(opfsStore);
  if (!keeps) all.push(memoryStore);
  return all.filter((s) => !unreadable.has(s.name) && (use === 'read' || !unwritable.has(s.name)));
}

/** Notes that `s` did not do `op`; `giveUp` takes it out of use. */
function failed(s: Store, op: StoreEvent['op'], e: unknown, giveUp: boolean): void {
  const use = op === 'write' ? 'write' : 'read';
  if (giveUp) (use === 'write' ? unwritable : unreadable).add(s.name);
  const next = giveUp ? stores(use)[0]?.name ?? null : null;
  const stalled = e instanceof Stalled;
  const message = `${s.name} ${stalled ? 'stalled' : 'failed'}${next ? ` → fallback ${next}` : ''}: ${op}, ${(e as Error).message}`;
  console.warn(`model parts: ${message}`);
  listener?.({ store: s.name, op, stalled, next, message });
}

/** A failure that another store cannot help with: the device is out of room, and they share it. */
const noRoom = (e: unknown) => (e as Error).name === 'QuotaExceededError';

const operations = { look: 'looking a part up', read: 'reading a part', write: 'writing a part' };

/** Tries `op` twice before giving up on this use of `s`. Returns undefined if both tries fail. */
async function asked<T>(s: Store, op: keyof typeof operations, ms: number, run: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  for (let attempt = 1; ; attempt++) {
    throwIfCancelled(signal);
    try {
      const result = await limited(run(), ms, `${s.name}: ${operations[op]}`, signal);
      throwIfCancelled(signal);
      return result;
    } catch (e) {
      throwIfCancelled(signal);
      if (op === 'write' && noRoom(e)) throw e;
      const giveUp = attempt >= STRIKES;
      failed(s, op, e, giveUp);
      if (giveUp) return undefined;
    }
  }
}

/** The store that keeps part `id` whole, if any does. A store that does not answer twice is given up on. */
export async function partStore(id: string, size: number, keeps = false): Promise<StoreName | null> {
  for (const s of stores('read', keeps)) if (await asked(s, 'look', QUICK_MS, () => s.has(id, size))) return s.name;
  return null;
}

/** Part `id` from the store that keeps it, or undefined. */
export async function readPart(id: string, size: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  for (const s of stores()) {
    const bytes = await asked(s, 'read', READ_MS, () => s.read(id));
    if (bytes?.byteLength === size) return bytes;
  }
  return undefined;
}

/**
 * Keeps part `id` in the first store that takes it, and says which. A store whose write fails or does not finish
 * gets a second try (a blip is not a broken store); after two in a row the next store takes over for good. The last
 * one is this session's memory. Rejects if the device is out of room or this write was cancelled.
 */
export async function writePart(id: string, bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<StoreName> {
  for (;;) {
    const s = stores('write')[0];
    const wrote = await asked(s, 'write', WRITE_MS, async () => { await s.write(id, bytes, signal); return true; }, signal);
    if (wrote) return s.name;
  }
}

/** Removes the parts whose ids start with `prefix` from every store. Never throws. */
export async function dropParts(prefix: string): Promise<void> {
  for (const s of stores()) await limited(s.drop(prefix), QUICK_MS, `${s.name}: removing parts`).catch(() => undefined);
}

/**
 * A named Cache Storage for the small files of a model (configs, vocabularies), with the same limit: a cache that
 * does not open, look up or write in time is done without from then on — the file comes from the network, checked,
 * as on a first visit. These are the first calls of a load: with no limit, a storage that did not answer left the
 * bar at its very start.
 */
export function smallCache(name: string): { match(url: string): Promise<Response | undefined>; put(url: string, res: Response): Promise<void> } {
  let cache: Promise<Cache> | null = typeof caches === 'undefined' ? null : caches.open(name);
  cache?.catch(() => { cache = null; });
  const gone = (op: StoreEvent['op'], e: unknown) => {
    cache = null;
    const stalled = e instanceof Stalled;
    const message = `cache ${stalled ? 'stalled' : 'failed'}: small files, ${op}, ${(e as Error).message}`;
    console.warn(`model parts: ${message}`);
    listener?.({ store: 'cache', op, stalled, next: null, message });
  };
  return {
    async match(url) {
      if (!cache) return undefined;
      try { return await limited(cache.then((c) => c.match(url)), QUICK_MS, 'cache: looking a small file up'); } catch (e) { gone('look', e); return undefined; }
    },
    async put(url, res) {
      if (!cache) return;
      try { await limited(cache.then((c) => c.put(url, res)), QUICK_MS, 'cache: writing a small file'); } catch (e) { if (e instanceof Stalled) gone('write', e); }
    },
  };
}

/** `p`, or undefined when it fails or does not answer in time: for a look into storage that may be done without. */
export const within = <T>(p: Promise<T>, what: string): Promise<T | undefined> => limited(p, QUICK_MS, what).catch(() => undefined);

/** For tests: every store in use again, nothing held in memory. */
export function resetStores(): void {
  unreadable.clear();
  unwritable.clear();
  held.clear();
  opened = null;
}
