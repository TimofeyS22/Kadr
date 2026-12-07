import { chromium, test, type BrowserContext, type TestInfo } from '@playwright/test';
import { appendFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

type ContextHook = { runAfterCreateBrowserContext: (context: BrowserContext) => void };
type InstrumentedBrowser = { _playwright?: { _instrumentation?: { addListener: (hook: ContextHook) => void } } };
const ERROR_NAMES = /^(Error|TypeError|ReferenceError|RangeError|SyntaxError|URIError|AggregateError|DOMException)$/;
const EVENT_LIMIT = 200;

/** With the pinned Playwright version this is the same context-creation hook used by its trace recorder. */
export function installBrowserConsoleAudit(file: string, dist: string | undefined, baseURL: string | undefined): void {
  const instrumentation = (chromium as unknown as InstrumentedBrowser)._playwright?._instrumentation;
  if (typeof instrumentation?.addListener !== 'function') throw new Error('Playwright console audit context hook is unavailable');
  const assets = new Set(dist ? readdirSync(join(dist, 'assets')).filter((name) => name.endsWith('.js')) : []);
  const base = baseURL ? new URL('assets/', baseURL) : undefined;
  const asset = (url: string) => {
    if (!base) return undefined;
    try {
      const loc = new URL(url);
      if (loc.origin !== base.origin || !loc.pathname.startsWith(base.pathname)) return undefined;
      const name = loc.pathname.slice(base.pathname.length);
      return assets.has(name) ? name : undefined;
    } catch { return undefined; }
  };
  const publicResources = new Map((baseURL ? ['sw.js', 'boot.js', 'share-target.js', 'manifest.webmanifest', 'music/music.json'] : [])
    .map((path) => [new URL(path, baseURL).href, path]));
  const resource = (url: string) => {
    // Drop query and fragment. Only names from this fixed list can appear in the report.
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return publicResources.get(parsed.href);
  };
  const append = (row: object) => appendFileSync(file, JSON.stringify(row) + '\n');
  let sequence = 0;
  instrumentation.addListener({ runAfterCreateBrowserContext(context) {
    let info: TestInfo | undefined;
    try { info = test.info(); } catch { /* The standalone CI probe has no test metadata. */ }
    const engine = context.browser()?.browserType().name() ?? info?.project.use.browserName ?? 'unknown';
    const location = info ? { project: info.project.name, spec: basename(info.file), line: info.line } : {};
    const identity = { engine, context: `${process.env.TEST_WORKER_INDEX ?? 'probe'}:${++sequence}`, ...location };
    append({ ...identity, kind: 'context' });
    let events = 0;
    const record = (event: object) => {
      if (++events <= EVENT_LIMIT) append({ ...identity, ...event });
      else if (events === EVENT_LIMIT + 1) append({ ...identity, kind: 'limit' });
    };

    context.on('console', (message) => {
      const kind = message.type();
      if (kind !== 'error' && kind !== 'warning') return;
      const text = message.text(); // Only fixed classifications leave this process.
      const category = text.startsWith('INFO: Created TensorFlow Lite XNNPACK delegate') ? 'tensorflow-info'
        : /\bodml\.pa\.googleapis\.com\b/.test(text) && /Content Security Policy/i.test(text) ? 'mediapipe-csp'
        : /Content Security Policy/i.test(text) ? 'csp'
        : /does not decode|refused to decode|decoding it natively/i.test(text) ? 'decoder'
        : kind === 'error' ? 'other' : undefined;
      if (!category) return;
      const { url, lineNumber, columnNumber } = message.location();
      const source = asset(url);
      record({ kind: `console-${kind}`, category, ...(source ? { asset: source, lineNumber, columnNumber } : {}) });
    });
    context.on('weberror', (failure) => {
      const error = failure.error();
      const frame = /(?:\s|@|\()(https?:\/\/[^\s)]+):(\d+):(\d+)(?:\)|\n|$)/.exec(error.stack ?? '');
      const source = frame ? asset(frame[1]) : undefined;
      record({ kind: 'uncaught', category: ERROR_NAMES.test(error.name) ? error.name : 'other',
        ...(source && frame ? { asset: source, lineNumber: Number(frame[2]) - 1, columnNumber: Number(frame[3]) - 1 } : {}) });
    });
    context.on('requestfailed', (request) => {
      record({ kind: 'request-failed', asset: asset(request.url()), resource: resource(request.url()) });
    });
    context.on('response', (response) => {
      const status = response.status();
      if (status >= 400) record({ kind: 'http-error', status, asset: asset(response.url()), resource: resource(response.url()) });
    });
  } });
}
