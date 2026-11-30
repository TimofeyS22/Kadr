import { chromium, devices, webkit } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const build = process.argv[2];
const base = 'http://127.0.0.1:4693/';
const fixture = resolve(process.env.BACKUP_FIXTURE ?? '.e2e-out/backup-ci/ci-long-backup.kadr');
const timeout = 20_000;

for (const [engine, device] of [[chromium, devices['Pixel 7']], [webkit, devices['iPhone 15']]]) {
  for (const branch of ['early', 'ready']) {
    const dir = await mkdtemp(join(tmpdir(), 'kadr-backup-readiness-'));
    const context = await engine.launchPersistentContext(dir, { ...device, serviceWorkers: 'block', acceptDownloads: true });
    try {
      const page = context.pages()[0] ?? await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem('kadr.tips', '99');
        localStorage.setItem('kadr.iosFormatCard.v1', '1');
        localStorage.setItem('kadr.locale', 'en');
        localStorage.setItem('kadr.hint.move', '1');
        const q = window.q4Probe = { armed: false, held: false, events: [] };
        const Original = window.ResizeObserver;
        window.ResizeObserver = class extends Original {
          constructor(callback) {
            super((entries, observer) => {
              if (q.armed && entries.some(({ target }) => target.matches('.tl-scroll'))) {
                q.deliverResize = () => {
                  q.armed = false;
                  q.events.push({ kind: 'deliver ResizeObserver', ...q.snap() });
                  callback(entries, observer);
                };
              } else callback(entries, observer);
            });
          }
        };
      });
      await page.goto(base);
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
      await (await chooser).setFiles(fixture);
      const clips = page.locator('.tl-row.main .clip');
      await clips.nth(1).waitFor({ timeout });
      await page.getByRole('button', { name: 'Back to projects' }).click();
      await page.evaluate(() => { window.q4Probe.armed = true; });
      await page.getByRole('button', { name: 'Open Project 1 (restored)', exact: true }).click();
      await clips.nth(1).waitFor({ state: 'attached', timeout });
      await page.waitForFunction(() => Boolean(window.q4Probe.deliverResize), undefined, { timeout });
      const before = await page.evaluate(() => {
        const el = document.querySelector('.tl-scroll');
        const first = el.querySelector('.tl-row.main .clip');
        const q = window.q4Probe;
        q.snap = () => ({
          ts: performance.now(), x: el.scrollLeft, width: el.clientWidth, content: el.scrollWidth, pad: first.offsetLeft,
          time: document.querySelector('.time b').textContent, playing: document.querySelector('.play-btn').getAttribute('aria-label'),
        });
        const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft');
        Object.defineProperty(el, 'scrollLeft', {
          get: () => native.get.call(el),
          set: (requested) => {
            const from = native.get.call(el);
            native.set.call(el, requested);
            q.events.push({ kind: 'scrollLeft write', from, requested, ...q.snap(),
              stack: new Error().stack?.split('\n').slice(0, 5) });
          },
        });
        window.addEventListener('scroll', (event) => {
          if (event.target !== el) return;
          q.events.push({ kind: 'scroll event', trusted: event.isTrusted, held: q.held, ...q.snap() });
          if (q.held && event.isTrusted) event.stopImmediatePropagation();
        }, { capture: true });
        q.replay = () => {
          q.held = false;
          q.events.push({ kind: 'before replay', ...q.snap() });
          el.dispatchEvent(new Event('scroll'));
        };
        q.write = () => { el.scrollLeft = 45 * 60; return q.snap(); };
        return q.snap();
      });
      if (before.pad !== 0 || before.x !== 0 || before.time !== '0:00.0' || before.playing !== 'Play') {
        throw new Error('invalid paused and unmeasured timeline before control ' + JSON.stringify(before));
      }
      const geometryReady = () => page.waitForFunction(() => {
        const s = window.q4Probe.snap();
        return s.width > 0 && s.pad === Math.round(s.width / 2);
      }, undefined, { timeout });
      let written;
      if (branch === 'early') {
        written = await page.evaluate(() => { window.q4Probe.held = true; return window.q4Probe.write(); });
        await page.waitForFunction(() => window.q4Probe.events.some((e) => e.kind === 'scroll event' && e.trusted && e.held && e.x === 2700), undefined, { timeout });
        await page.evaluate(() => window.q4Probe.deliverResize());
        await geometryReady();
        await page.evaluate(() => window.q4Probe.replay());
      } else {
        await page.evaluate(() => window.q4Probe.deliverResize());
        await geometryReady();
        written = await page.evaluate(() => window.q4Probe.write());
        await page.waitForFunction(() => {
          const p = window.__kadrPerf;
          return document.querySelector('.time b').textContent === '0:45.0' && p?.last.exact && Math.abs(p.last.t - 45) < 0.1;
        }, undefined, { timeout });
      }
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const result = await page.evaluate(() => ({
        final: window.q4Probe.snap(), events: window.q4Probe.events, lastFrame: window.__kadrPerf?.last,
      }));
      console.log(JSON.stringify({ build, engine: engine.name(), branch, before, written, ...result }));
      if (written.x !== 2700 || result.final.time !== (branch === 'early' ? '0:00.0' : '0:45.0')) {
        throw new Error('control did not produce the expected geometry/position');
      }
    } finally {
      await context.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
}
