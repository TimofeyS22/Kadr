import { chromium, devices, webkit } from 'playwright';
const BASE = 'http://127.0.0.1:4691/';
const timeout = 20_000;
for (const [engine, device] of [[webkit, devices['iPhone 15']], [chromium, devices['Pixel 7']]]) {
  const browser = await engine.launch();
  try {
    for (const scenario of ['bootstrap', 'resume']) {
      const context = await browser.newContext({ ...device, viewport: { width: 375, height: 812 } });
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem('kadr.tips', '99');
        localStorage.setItem('kadr.locale', 'ru');
        localStorage.setItem('kadr.hint.move', '1');
        localStorage.setItem('kadr.undoMoved.v1', '1');
      });
      await page.goto(BASE);
      await page.getByRole('button', { name: 'Открыть пример' }).click();
      await page.locator('.preview-canvas').waitFor({ timeout });
      if (scenario === 'resume') {
        await page.locator('.tl-scroll').evaluate(el => { el.scrollLeft = 120; });
        await page.waitForFunction(() => Number(document.querySelector('.tl-position').value) > 1.0, undefined, { timeout });
      }
      await page.evaluate(() => {
        const el = document.querySelector('.tl-scroll');
        const input = document.querySelector('.tl-position');
        const play = document.querySelector('.transport .play-btn');
        const settle = { holding: false, trusted: 0, initial: 0, target: 0, writes: [], events: [] };
        Object.defineProperty(window, '__jumpProbe', { value: settle });
        const measure = () => ({ at:performance.now(), x:el.scrollLeft, t:Number(input.value), raw:Number(input.getAttribute('value')),
          playing:play.getAttribute('aria-label'), width:el.clientWidth, max:el.scrollWidth-el.clientWidth });
        settle.measure = measure;
        const scroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft');
        Object.defineProperty(el, 'scrollLeft', {
          get: () => scroll.get.call(el),
          set: (value) => {
            const before = scroll.get.call(el);
            scroll.set.call(el, value);
            settle.writes.push({before, requested:value, ...measure(), stack:new Error().stack?.split('\n').slice(0,5)});
          },
        });
        const afterPlay = (e) => {
          if (!e.composedPath().includes(play)) return;
          window.removeEventListener('click', afterPlay, true);
          requestAnimationFrame(() => {
            settle.initial = Number(input.value);
            settle.target = Math.round(.75 * (el.scrollWidth - el.clientWidth));
            settle.before = measure();
            settle.holding = true;
            el.scrollLeft = settle.target;
            settle.events.push({event:'jump', ...measure()});
          });
        };
        window.addEventListener('click', afterPlay, { capture:true });
        window.addEventListener('scroll', e => {
          if (e.target !== el) return;
          if (settle.holding && e.isTrusted) {
            settle.trusted++;
            e.stopImmediatePropagation();
          }
          if (settle.events.length < 16) settle.events.push({event:'scroll', trusted:e.isTrusted, ...measure()});
        }, { capture:true });
        settle.release = () => {
          settle.holding = false;
          settle.events.push({event:'before synthetic replay', ...measure()});
          el.dispatchEvent(new Event('scroll'));
          settle.events.push({event:'after synthetic replay', ...measure()});
        };
      });
      await page.locator('.transport .play-btn').click();
      await page.waitForFunction(() => {
        const probe=window.__jumpProbe;
        return probe.trusted > 0 && probe.measure().t > probe.initial + .05;
      }, undefined, { timeout });
      await page.evaluate(() => window.__jumpProbe.release());
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const result = await page.evaluate(() => {
        const p=window.__jumpProbe;
        return { scenario: p.initial === 0 ? 'bootstrap' : 'resume', initial:p.initial, requested:p.target, before:p.before,
          trusted:p.trusted, writes:p.writes.slice(0,6), events:p.events, final:p.measure() };
      });
      console.log(engine.name(), scenario, JSON.stringify(result));
      await context.close();
    }
  } finally { await browser.close(); }
}
