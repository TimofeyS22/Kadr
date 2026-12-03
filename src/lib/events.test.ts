import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const pathname = '/api/reliability/v1/count';
const consent = 'kadr.reliability.optin';
const pending = 'kadr.reliability.pending.';
let sent: { url: string; init: RequestInit }[];
let held: Set<string>;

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
  held = new Set();
  vi.stubGlobal('navigator', {
    userAgent, platform, maxTouchPoints, webdriver,
    locks: { request: async (name: string, ...args: unknown[]) => {
      const current = held;
      const callback = args.at(-1) as (lock: object | null) => Promise<void>;
      if (current.has(name)) return callback(null);
      current.add(name);
      try { await callback({}); } finally { current.delete(name); }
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
const bodies = () => sent.map(({ init }) => JSON.parse(String(init.body)));

beforeEach(() => page());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('sends only coarse aggregate keys and a complete denominator for enrolled attempts', async () => {
  const events = await load();
  const day = new Date().toISOString().slice(0, 10);
  expect(events.setStatsOptIn(true)).toBe(true);
  const exported = events.startReliability('export');
  const captions = events.startReliability('captions');
  const reel = events.startReliability('reel');
  const imported = events.startReliability('import');
  exported('succeeded');
  captions('failed');
  reel('cancelled');
  imported('failed');
  await Promise.resolve();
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
  events.setStatsOptIn(false);
  expect(localStorage.getItem(consent)).toBe('1');
  events.startReliability('export')('succeeded');
  events.sendAbandoned();
  expect(sent).toEqual([]);
});

it('requires explicit consent, stops at revocation, and never enrolls an existing attempt retroactively', async () => {
  const events = await load();
  const oldExport = events.startReliability('export');
  expect(sent).toEqual([]);
  events.setStatsOptIn(true);
  oldExport('succeeded');
  expect(sent).toEqual([]);
  const captions = events.startReliability('captions');
  expect(sent).toHaveLength(1);
  expect(events.setStatsOptIn(false)).toBe(false);
  expect(Object.keys(localStorage).some((key) => key.startsWith(pending))).toBe(false);
  events.setStatsOptIn(true);
  captions('failed');
  await Promise.resolve();
  expect(sent).toHaveLength(1);
});

it('recovers interrupted attempts once and skips a different tab’s running attempts', async () => {
  let events = await load();
  events.setStatsOptIn(true);
  events.startReliability('export');
  events.startReliability('captions')('succeeded');
  events = await load();
  events.sendAbandoned();
  expect(bodies().map((body) => body.outcome)).toEqual(['started', 'started', 'succeeded']);
  held = new Set(); // Closing or reloading a tab releases its Web Locks.
  events.sendAbandoned();
  events.sendAbandoned();
  expect(bodies().map((body) => [body.operation, body.outcome])).toEqual([
    ['export', 'started'], ['captions', 'started'], ['captions', 'succeeded'], ['export', 'interrupted'],
  ]);
});

it.each([
  { userAgent: 'Mozilla iPhone', maxTouchPoints: 5 },
  { userAgent: 'Mozilla iPad', maxTouchPoints: 5 },
  { userAgent: 'Mozilla Macintosh', platform: 'MacIntel', maxTouchPoints: 5 },
  { userAgent: 'Mozilla Android', platform: 'Linux', maxTouchPoints: 5 },
  { userAgent: 'Mozilla Macintosh', pointer: 'coarse' },
])('offers no switch and sends no counts outside a fine-pointer desktop (%j)', async (config) => {
  page(config);
  const events = await load();
  localStorage.setItem(consent, '1');
  expect(events.sinkConfig()).toBe(false);
  events.startReliability('export')('succeeded');
  events.sendAbandoned();
  expect(sent).toEqual([]);
});

it('does not recover mobile attempts recorded by an older build', async () => {
  const events = await load();
  events.setStatsOptIn(true);
  localStorage.setItem(`${pending}mobile`, JSON.stringify({
    day: new Date().toISOString().slice(0, 10), operation: 'export', device: 'iphone',
  }));
  events.sendAbandoned();
  expect(sent).toEqual([]);
  expect(localStorage.getItem(`${pending}mobile`)).toBeNull();
});
