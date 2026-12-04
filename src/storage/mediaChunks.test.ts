import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  refuse: undefined as string | undefined,
}));

vi.mock('idb-keyval', () => ({
  keys: async () => [...db.values.keys()],
  get: async (key: string) => db.values.get(key),
  set: async (key: string, value: unknown) => {
    if (key === db.refuse) throw new DOMException('Full', 'QuotaExceededError');
    db.values.set(key, value);
  },
  del: async (key: string) => { db.values.delete(key); },
  delMany: async (keys: string[]) => { keys.forEach((key) => db.values.delete(key)); },
  promisifyRequest: async (request: Promise<unknown> | { commit: () => void }) =>
    request instanceof Promise ? request : request.commit(),
}));

import { CHUNK } from './chunks';
import { collectOrphans, putMediaPieces } from './db';

type Range = { lower: string; upper: string };
function transaction() {
  const writes = new Map<string, unknown>();
  const removals = new Set<string>();
  const inRange = ({ lower, upper }: Range) => [...db.values.keys()].filter((key) => key >= lower && key <= upper);
  const tx = {
    commit() {
      for (const [key, value] of writes) db.values.set(key, value);
      for (const key of removals) db.values.delete(key);
    },
    abort() { writes.clear(); removals.clear(); },
    objectStore: () => ({
      get: async (key: string) => db.values.get(key),
      getKey: async (key: string | Range) => typeof key === 'string' ? (db.values.has(key) ? key : undefined) : inRange(key)[0],
      getAllKeys: async (range: Range) => inRange(range),
      getAll: async (range: Range) => inRange(range).map((key) => db.values.get(key)),
      add: (value: unknown, key: string) => {
        if (db.values.has(key)) throw new DOMException('Exists', 'ConstraintError');
        writes.set(key, value);
      },
      put: (value: unknown, key: string) => { writes.set(key, value); },
      delete: (key: string) => { removals.add(key); },
      transaction: tx,
    }),
  };
  return tx;
}

const held = new Set<string>();
let beforeGrant: (() => void) | undefined;
type Grant = (lock: { name: string } | null) => Promise<unknown>;
const locks = {
  async request(name: string, options: { ifAvailable?: boolean } | Grant, callback?: Grant) {
    const grant = typeof options === 'function' ? options : callback!;
    if (held.has(name)) {
      if (typeof options !== 'function' && options.ifAvailable) return grant(null);
      throw new Error('The test would wait on a held lock');
    }
    beforeGrant?.();
    held.add(name);
    try { return await grant({ name }); } finally { held.delete(name); }
  },
};

function journal() {
  const values = Object.create(null) as Record<string, string>;
  Object.defineProperties(values, {
    getItem: { value: (key: string) => values[key] ?? null },
    removeItem: { value: (key: string) => { delete values[key]; } },
  });
  return values;
}

beforeEach(() => {
  db.values.clear();
  db.refuse = undefined;
  held.clear();
  beforeGrant = undefined;
  vi.stubGlobal('localStorage', journal());
  vi.stubGlobal('IDBKeyRange', { bound: (lower: string, upper: string) => ({ lower, upper }) });
  vi.stubGlobal('indexedDB', {
    open() {
      const request = { result: { transaction }, onsuccess: () => undefined };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const pending = (id: string) => `pending-media:${id}`;
const partial = (id: string) => {
  db.values.set(pending(id), true);
  db.values.set(`c:${id}:0`, new ArrayBuffer(1));
};

describe('abandoned chunked media writes', () => {
  it('cleans only a marked partial write whose tab closed', async () => {
    partial('gone');
    db.values.set('c:gone:1', new ArrayBuffer(1));
    db.values.set('c:legacy:0', new ArrayBuffer(1));
    const recovered = await collectOrphans();
    expect([...db.values.keys()]).toEqual(['c:legacy:0']);
    expect(recovered).toBe(1);
    expect(await collectOrphans()).toBe(0);
  });

  it('leaves an active writer alone and publishes completion after the last byte', async () => {
    async function* pieces() {
      yield new ArrayBuffer(CHUNK);
      expect(held.has('kadr-media-write:live')).toBe(true);
      expect(db.values.has(pending('live'))).toBe(true);
      expect(await collectOrphans()).toBe(0);
      expect(db.values.has('c:live:0')).toBe(true);
      yield new ArrayBuffer(3);
    }
    expect(await putMediaPieces('live', 'audio/wav', pieces())).toBe(CHUNK + 3);
    expect(db.values.get('c:live')).toEqual({ type: 'audio/wav', size: CHUNK + 3, chunks: 2 });
    expect(db.values.has(pending('live'))).toBe(false);
    expect(held.size).toBe(0);
  });

  it('never recovers marked chunks when Web Locks are unavailable', async () => {
    Reflect.deleteProperty(navigator, 'locks');
    partial('unverifiable');
    expect(await collectOrphans()).toBe(0);
    expect(db.values.has(pending('unverifiable'))).toBe(true);
    expect(db.values.has('c:unverifiable:0')).toBe(true);
    const pieces = async function* () { yield new ArrayBuffer(3); };
    expect(await putMediaPieces('no-lock', 'audio/wav', pieces())).toBe(3);
    expect(db.values.has(pending('no-lock'))).toBe(false);
  });

  it('rechecks completion and references after taking the lock', async () => {
    for (const id of ['complete', 'blob', 'project', 'journal']) partial(id);
    beforeGrant = () => {
      db.values.set('c:complete', { type: 'audio/wav', size: 1, chunks: 1 });
      db.values.set('b:blob', new Blob(['already saved']));
      db.values.set('p:saved', { assets: { project: {} } });
      localStorage['kadr.journal:draft'] = JSON.stringify({ seq: 1, project: { id: 'draft', assets: { journal: {} } } });
    };
    expect(await collectOrphans()).toBe(0);
    for (const id of ['complete', 'blob', 'project', 'journal']) expect(db.values.has(`c:${id}:0`)).toBe(true);
    expect(localStorage.getItem('kadr.journal:draft')).not.toBeNull();
  });

  it('checks the candidate journal by its logical name', async () => {
    vi.stubEnv('VITE_STAGE', 'next');
    vi.resetModules();
    class TestStorage {
      getItem(key: string): string | null {
        const value: unknown = Reflect.get(this, key);
        return typeof value === 'string' ? value : null;
      }
      setItem(key: string, value: string): void { Reflect.set(this, key, value); }
      removeItem(key: string): void { Reflect.deleteProperty(this, key); }
    }
    vi.stubGlobal('Storage', TestStorage);
    vi.stubGlobal('localStorage', new TestStorage());
    await import('../lib/stageStorage');
    const candidate = await import('./db');
    localStorage.setItem('kadr.journal:draft', JSON.stringify({ seq: 1, project: { id: 'draft', assets: { kept: {} } } }));
    expect(Object.keys(localStorage)).toEqual(['next:kadr.journal:draft']);
    partial('kept');
    expect(await candidate.collectOrphans()).toBe(0);
    expect(db.values.has('c:kept:0')).toBe(true);
    expect(localStorage.getItem('kadr.journal:draft')).not.toBeNull();
  });

  it('ignores markers with malformed asset ids', async () => {
    const ids = ['x:other', 'x'.repeat(65)];
    for (const id of ids) partial(id);
    const request = vi.spyOn(locks, 'request');
    try {
      expect(await collectOrphans()).toBe(0);
      expect(request).not.toHaveBeenCalled();
      for (const id of ids) expect(db.values.has(`c:${id}:0`)).toBe(true);
    } finally { request.mockRestore(); }
  });

  it('keeps the parts if the journals are unreadable', async () => {
    partial('unknown');
    localStorage['kadr.journal:unknown'] = '{';
    expect(await collectOrphans()).toBe(0);
    expect(db.values.has(pending('unknown'))).toBe(true);
    expect(db.values.has('c:unknown:0')).toBe(true);
  });

  it('removes its committed pieces and unlocks after a quota interruption', async () => {
    db.refuse = 'c:full:1';
    const pieces = async function* () { yield new ArrayBuffer(CHUNK); yield new ArrayBuffer(3); };
    await expect(putMediaPieces('full', 'audio/wav', pieces())).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect([...db.values.keys()]).toEqual([]);
    expect(held.size).toBe(0);
  });
});
