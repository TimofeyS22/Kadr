import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const pathname = '/api/reliability/v2/count';
const consent = 'kadr.reliability.optin.v2';
const pending = 'kadr.reliability.pending.v2.';
let sent: { url: string; init: RequestInit }[];
let held: Map<string, Promise<void>>;

function page({ sink = true, webdriver = false, pointer = 'fine', userAgent = 'Macintosh', platform = 'MacIntel', maxTouchPoints = 0 } = {}) {
  const values: Record<string, string> = {};
  const storage = {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => { values[key] = value; },
    removeItem: (key: string) => { delete values[key]; },
  };
  vi.stubGlobal('localStorage', Object.assign(values, storage));
  vi.stubGlobal('document', { querySelector: () => sink ? {} : null });
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === `(pointer: ${pointer})` }));
  held = new Map();
  vi.stubGlobal('navigator', {
    userAgent, platform, maxTouchPoints, webdriver,
    locks: { request: async (name: string, ...args: unknown[]) => {
      const current = held;
      const previous = current.get(name);
      const callback = args.at(-1) as (lock: object | null) => Promise<void>;
      if (previous && (args[0] as LockOptions)?.ifAvailable) return callback(null);
      let release = () => {};
      const gate = new Promise<void>((complete) => { release = complete; });
      current.set(name, gate);
      if (previous) await previous;
      try { return await callback({}); }
      finally {
        if (current.get(name) === gate) current.delete(name);
        release();
      }
    } },
  });
  sent = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return Promise.resolve(new Response(null, { status: 204 }));
  });
}
async function load() {
  vi.resetModules();
  return import('./events');
}
const flush = () => new Promise<void>((done) => setTimeout(done, 0));
const bodies = () => sent.map(({ init }) => JSON.parse(String(init.body)));

beforeEach(() => page());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('sends only coarse aggregate keys and a complete denominator for enrolled attempts', async () => {
  const events = await load();
  const day = new Date().toISOString().slice(0, 10);
  expect(await events.setStatsOptIn(true)).toBe(true);
  const exported = events.startReliability('export');
  const captions = events.startReliability('captions');
  const reel = events.startReliability('reel');
  const imported = events.startReliability('import');
  exported('succeeded');
  captions('failed');
  reel('cancelled');
  imported('failed');
  await flush();
  expect(bodies()).toEqual([
    ['export', 'started'], ['captions', 'started'], ['reel', 'started'], ['import', 'started'],
    ['export', 'succeeded'], ['captions', 'failed'], ['reel', 'cancelled'], ['import', 'failed'],
  ].map(([operation, outcome]) => ({ day, device: 'desktop', operation, outcome })));
  expect(sent.every(({ url }) => url === pathname)).toBe(true);
  expect(sent[0].init).toMatchObject({
    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
  });
});

it.each([{ sink: false }, { webdriver: true }])('suppresses disabled builds and browsers under automation (%j)', async (config) => {
  page(config);
  const events = await load();
  localStorage.setItem(consent, '1');
  events.startReliability('export')('succeeded');
  expect(sent).toEqual([]);
});

it('a staging build cannot send or change production consent', async () => {
  vi.stubEnv('VITE_STAGE', 'next');
  const events = await load();
  localStorage.setItem(consent, '1');
  expect(events.sinkConfig()).toBe(false);
  expect(events.statsOptedIn()).toBe(false);
  await events.setStatsOptIn(false);
  expect(localStorage.getItem(consent)).toBe('1');
  events.startReliability('export')('succeeded');
  events.sendAbandoned();
  expect(sent).toEqual([]);
});

it('requires explicit consent, stops at revocation, and never enrolls an existing attempt retroactively', async () => {
  const events = await load();
  const oldExport = events.startReliability('export');
  expect(sent).toEqual([]);
  await events.setStatsOptIn(true);
  oldExport('succeeded');
  expect(sent).toEqual([]);
  const captions = events.startReliability('captions');
  await flush();
  expect(sent).toHaveLength(1);
  expect(await events.setStatsOptIn(false)).toBe(false);
  expect(Object.keys(localStorage).some((key) => key.startsWith(pending))).toBe(false);
  await events.setStatsOptIn(true);
  captions('failed');
  await flush();
  expect(sent).toHaveLength(1);
});

it('recovers interrupted attempts once and skips a different tab’s running attempts', async () => {
  let events = await load();
  await events.setStatsOptIn(true);
  events.startReliability('export');
  events.startReliability('captions')('succeeded');
  await flush();
  events = await load();
  events.sendAbandoned();
  expect(bodies().map((body) => body.outcome)).toEqual(['started', 'started', 'succeeded']);
  held = new Map(); // Closing or reloading a tab releases its Web Locks.
  events.sendAbandoned();
  events.sendAbandoned();
  await flush();
  expect(bodies().map((body) => [body.operation, body.outcome])).toEqual([
    ['export', 'started'], ['captions', 'started'], ['captions', 'succeeded'], ['export', 'interrupted'],
  ]);
});

it.each([
  [{ userAgent: 'Mozilla iPhone', maxTouchPoints: 5 }, 'iphone'],
  [{ userAgent: 'Mozilla iPad', maxTouchPoints: 5 }, 'ipad'],
  [{ userAgent: 'Mozilla Macintosh', platform: 'MacIntel', maxTouchPoints: 5 }, 'ipad'],
  [{ userAgent: 'Mozilla Android', platform: 'Linux', maxTouchPoints: 5 }, 'android'],
  [{ userAgent: 'Mozilla Windows', platform: 'Win32', pointer: 'coarse' }, 'desktop'],
] as const)('reports only a coarse device category after a fresh opt-in (%j)', async (config, device) => {
  page(config);
  const events = await load();
  expect(events.sinkConfig()).toBe(true);
  events.startReliability('export')('succeeded');
  expect(sent).toEqual([]);
  await events.setStatsOptIn(true);
  events.startReliability('export')('succeeded');
  await flush();
  expect(bodies().map((body) => [body.device, body.outcome])).toEqual([[device, 'started'], [device, 'succeeded']]);
});

it('ignores consent and pending records from the previous collection', async () => {
  const events = await load();
  localStorage.setItem('kadr.reliability.optin', '1');
  localStorage.setItem('kadr.reliability.pending.old', JSON.stringify({
    day: new Date().toISOString().slice(0, 10), operation: 'export', device: 'desktop',
  }));
  expect(events.statsOptedIn()).toBe(false);
  events.startReliability('export')('succeeded');
  await events.setStatsOptIn(true);
  events.sendAbandoned();
  await flush();
  expect(sent).toEqual([]);
});

it('re-checks the consent token when queued work acquires a lock', async () => {
  const events = await load();
  await events.setStatsOptIn(true);
  let release = () => {};
  const gate = new Promise<void>((complete) => { release = complete; });
  void navigator.locks.request(consent, () => gate);
  const withdrawal = events.setStatsOptIn(false);
  const renewed = events.setStatsOptIn(true);
  events.startReliability('import')('succeeded');
  release();
  await withdrawal;
  await renewed;
  await flush();
  expect(sent).toEqual([]);
});
