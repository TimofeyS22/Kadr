import { chromium, devices } from 'playwright';
const browser = await chromium.launch({ args: ['--enable-gpu', '--use-angle=metal', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ ...devices['Pixel 7'], viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => console.error(e));
  await page.addInitScript(() => {
    for (const [name, value] of Object.entries({'tips':'99','iosFormatCard.v1':'1','locale':'en','hint.move':'1','iosVideoTip.v3':'1','undoMoved.v1':'1'})) localStorage.setItem('kadr.' + name, value);
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(process.env.KADR_SWB2_URL ?? 'http://127.0.0.1:4227/');
  await button('New project').click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
  await page.locator('.preview-canvas').waitFor();
  await button('Captions').click();
  const srt = page.waitForEvent('filechooser');
  await button('Import .srt or .vtt').click();
  await (await srt).setFiles('fixtures/test_ru.srt');
  const caption = page.locator('.clip-caption');
  await caption.waitFor({ state: 'attached' });
  await button('Done').click();
  await page.keyboard.press('Escape');
  const close = button('Close tools');
  if (await close.isVisible()) await close.click();
  const media = page.waitForEvent('filechooser');
  await button('Media').click();
  await (await media).setFiles(process.env.KADR_SWB2_VIDEO ?? 'fixtures/landscape.mp4');
  await page.locator('.tl-row.main .clip').first().waitFor({ state: 'attached' });
  const fit = page.locator('.ck-frame-fit .ck-ib');
  if (await fit.isVisible()) await fit.click();
  if (await close.isVisible()) await close.click();
  await page.evaluate(async () => {
    const { player } = await import('/src/engine/player.ts');
    const { useEditor } = await import('/src/state/store.ts');
    const { TextRasterizer } = await import('/src/engine/text.ts');
    const { applyCaptionLook } = await import('/src/core/captions.ts');
    const { CAPTION_PRESETS } = await import('/src/core/presets.ts');
    useEditor.getState().commit(project => {
      const caption = project.tracks.flatMap(t => t.clips).find(c => c.kind === 'caption');
      applyCaptionLook(caption, CAPTION_PRESETS.find(preset => preset.id === 'fill'));
    });
    player.seek(1);
    await document.fonts.ready;
    const original = TextRasterizer.prototype.getCaption;
    const originalRender = TextRasterizer.prototype.render;
    const probe = window.swb2 = { samples: [], start: false, renders: 0, player, useEditor };
    TextRasterizer.prototype.getCaption = function(...args) {
      if (!probe.start) return original.apply(this, args);
      const t = performance.now(), before = probe.renders;
      const out = original.apply(this, args);
      probe.samples.push({ start: t, end: performance.now(), raster: probe.renders > before, emphasis: args[0].clip.emphasis });
      return out;
    };
    TextRasterizer.prototype.render = function(...args) {
      if (probe.start) probe.renders++;
      return originalRender.apply(this, args);
    };
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const pctl = (v, p) => [...v].sort((a,b) => a-b)[Math.min(v.length-1,Math.floor(v.length*p))];
  const go = async (style) => {
    await page.evaluate((style) => {
      const { player, useEditor } = window.swb2;
      useEditor.getState().commit(project => {
        const caption = project.tracks.flatMap(t => t.clips).find(c => c.kind === 'caption');
        caption.emphasis = style === 'fill' ? 'fill' : undefined;
      });
      player.text.clear();
      player.seek(0);
    }, style);
    await page.waitForTimeout(750);
    await page.evaluate(() => {
      const probe = window.swb2; probe.samples = []; probe.renders = 0; probe.start = true;
      const data = probe.run = { gaps: [], tasks: [], t0: performance.now(), last: 0, frame0: window.__kadrPerf.drawn };
      data.observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) data.tasks.push({ start:e.startTime, end: e.startTime+e.duration, duration: e.duration }); });
      data.observer.observe({ type: 'longtask' });
      const tick = (t) => {
        if (!probe.start) return;
        if (data.last) data.gaps.push(t - data.last);
        data.last = t;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.locator('.ck-play').click();
    await page.waitForTimeout(4500);
    const run = await page.evaluate(() => {
      const p = window.swb2; p.start = false;
      p.run.observer.disconnect();
      return { samples:p.samples, gaps:p.run.gaps, tasks:p.run.tasks, frames:window.__kadrPerf.drawn-p.run.frame0, t: window.__kadrPerf.last.t };
    });
    const play = page.locator('.ck-play');
    if (await play.getAttribute('aria-label') === 'Pause') await play.click();
    if (run.samples.length === 0 || run.t < 4) throw new Error(`Playback did not measure the caption fixture: ${run.samples.length} samples, t=${run.t}`);
    const dur = (xs) => xs.map(({start,end}) => end-start);
    const stat = xs => ({ p95: pctl(xs,.95), max: pctl(xs,1) });
    const raster = run.samples.filter(s => s.raster);
    console.log(JSON.stringify({ style, frames:run.frames, t:run.t, calls:run.samples.length, emphasis:[...new Set(run.samples.map(s=>s.emphasis))], rasters:raster.length,
      captionMs:stat(dur(run.samples)), rasterMs:stat(dur(raster)), rafMs:stat(run.gaps),
      longTasks:run.tasks.map(task => ({duration:task.duration, caption:run.samples.filter(s => s.start < task.end && s.end > task.start).reduce((a,s)=>a+s.end-s.start,0)})) }));
  };
  await go('static');
  await go('fill');
  await go('static');
} finally {
  await browser.close();
}
