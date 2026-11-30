import { chromium, webkit, devices } from 'playwright';
const url = 'http://127.0.0.1:4682/';
for (const [engine, device] of [[chromium, devices['Pixel 7']], [webkit,devices['iPhone 15']]]) {
  const browser = await engine.launch();
  const context = await browser.newContext(device);
  const observations = [];
  context.on('request', request => {
    if (request.url() !== new URL('sw.js', url).href) return;
    const entry = { method:request.method(), resourceType:request.resourceType(), worker: request.serviceWorker()?.url(), provisional: request.headers() };
    observations.push(entry);
    void request.allHeaders().then(headers => { entry.raw = headers; }, e => { entry.error = e.message; });
  });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(1500);
  const stage = await page.evaluate(async () => ({ controller: navigator.serviceWorker.controller?.scriptURL, registrations: (await navigator.serviceWorker.getRegistrations()).map(r => [r.installing?.state,r.waiting?.state,r.active?.state]) }));
  await page.reload();
  await page.waitForTimeout(1200);
  console.log(engine.name(), 'before_close', JSON.stringify({stage,observations}));
  await context.close();
  console.log(engine.name(), 'after_close', JSON.stringify({observations}));
  await browser.close();
}
