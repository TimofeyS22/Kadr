import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect, fixture, sleep } from '../../../scripts/l5-session.mjs';

const url = process.argv[2];
if (!url) throw new Error('Supply the HTTPS URL of the build to measure.');
const out = resolve(process.env.L5_OUT ?? join(tmpdir(), 'kadr-karaoke-iphone'));
mkdirSync(out, { recursive: true });
const video = join(out, 'landscape-1080.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', process.env.KADR_SWB2_VIDEO ?? fixture('landscape.mp4'),
  '-vf', 'scale=1920:1080', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'copy', video]);

// Existing limits from CLAUDE.md §5 (1080p preview) and qa-speed.spec.ts (a caption drawing).
const budget = { minFps: 30, maxRasterMs: 16 };
const phone = await connect({ url, out });
try {
  if (process.env.L5_CANDIDATE) {
    await phone.home();
    const stage = await phone.js("return document.querySelector('[data-stage=next]')?.textContent");
    if (!stage?.includes(process.env.L5_CANDIDATE)) throw new Error(`Unexpected candidate: ${stage}`);
  }
  await phone.fresh([]);
  await phone.tap('Captions');
  await phone.push('test_ru.srt');
  await phone.tap('Import .srt or .vtt');
  await phone.waitFor('the imported captions', () => phone.count('.clip-caption'), 30_000);
  await phone.tap('Done');
  await phone.closeTools();
  await phone.push(video);
  await phone.tap('Media');
  await phone.waitFor('the imported video', () => phone.count('.tl-row.main .clip'), 60_000);
  if (await phone.count('.ck-frame-fit .ck-ib')) await phone.js("document.querySelector('.ck-frame-fit .ck-ib').click()");
  await phone.closeTools();

  const setup = await phone.jsAsync(`
    const done = arguments[arguments.length - 1];
    (async () => {
      // The app has already loaded its entry module. Discover the exports by their behavior so this also works
      // with minified production builds, where the generated export names differ on each build.
      const assets = performance.getEntriesByType('resource').map(e => e.name);
      const load = async name => {
        const url = assets.find(url => new URL(url).pathname.split('/').pop()?.startsWith(name + '-') && url.endsWith('.js'));
        if (!url) return [];
        return Object.values(await import(url));
      };
      const player = (await load('player')).find(x => x?.text?.getCaption && typeof x.seek === 'function');
      const hasEditorStore = x => typeof x?.getState === 'function' && typeof x.getState()?.commit === 'function';
      const useEditor = (await load('suggestedTextInput')).find(hasEditorStore) ?? (await load('focus')).find(hasEditorStore);
      if (!player || !useEditor) throw new Error('Could not find the loaded player and editor store');
      const text = Object.getPrototypeOf(player.text);
      const getCaption = text.getCaption;
      const render = text.render;
      if (typeof render !== 'function') throw new Error('Could not find the caption rasterization method');
      const probe = window.swb2 = { player, useEditor, samples: null, renders: 0 };
      text.getCaption = function(...args) {
        if (!probe.samples) return getCaption.apply(this, args);
        const t = performance.now(), before = probe.renders;
        const drawing = getCaption.apply(this, args);
        probe.samples.push({ ms: performance.now() - t, raster: probe.renders > before, fill: args[0].fill,
          emphasis: args[0].clip.emphasis });
        return drawing;
      };
      text.render = function(...args) {
        if (probe.samples) probe.renders++;
        return render.apply(this, args);
      };
      const p = useEditor.getState().project;
      const ids = p.tracks.flatMap(t => t.clips).filter(c => c.kind === 'caption').map(c => c.id);
      if (ids.length !== 1) throw new Error('Expected exactly one caption track clip');
      return { userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight], project: p.id };
    })().then(done, e => done({ error: String(e) }));
  `);
  if (setup.error) throw new Error(setup.error);

  await phone.tap('Captions');
  await phone.tap('Fill');
  await phone.tap('Done');
  await phone.closeTools();
  await phone.jsAsync("document.fonts.ready.then(() => arguments[arguments.length - 1](true))");

  const results = [];
  for (const style of ['color', 'fill', 'color', 'fill', 'color', 'fill']) {
    await phone.js(`
      const { player, useEditor } = window.swb2;
      if (player.playing) throw new Error('Previous playback still active');
      useEditor.getState().commit(project => {
        const clip = project.tracks.flatMap(t => t.clips).find(c => c.kind === 'caption');
        if (clip.preset !== 'fill' || !clip.highlight) throw new Error('Fill preset was not applied');
        clip.emphasis = arguments[0];
      });
      player.text.clear();
      player.seek(0);
    `, style);
    await sleep(750);
    await phone.js(`
      const probe = window.swb2, perf = window.__kadrPerf;
      const run = probe.run = { gaps: [], drawn: perf.drawn, tasksBefore: perf.longTasks.length };
      let previous;
      function frame(t) {
        if (!probe.samples) return;
        if (previous != null) run.gaps.push(t - previous);
        previous = t;
        requestAnimationFrame(frame);
      }
      probe.samples = [];
      probe.renders = 0;
      requestAnimationFrame(frame);
    `);
    await phone.pressSpace('.ck-play');
    await sleep(4500);
    const run = await phone.js(`
      const probe = window.swb2, { player, run, samples } = probe, perf = window.__kadrPerf;
      probe.samples = null;
      const result = { samples, gaps: run.gaps, t: perf.last.t, canvas: [player.canvas.width, player.canvas.height],
        frames: perf.drawn - run.drawn, longTasks: perf.longTasks.slice(run.tasksBefore), playing: player.playing,
        audio: player.audio.ctx?.state ?? null };
      player.pause();
      return result;
    `);
    if (run.t < 4 || !run.samples.length || run.samples.some(sample => sample.emphasis !== style)) {
      throw new Error(`Incomplete playback at ${run.t}s for ${style}: ${run.samples.length} caption calls, ` +
        `audio ${run.audio}, player ${run.playing ? 'playing' : 'paused'}`);
    }
    const stats = xs => {
      const sorted = xs.slice().sort((a, b) => a - b);
      return { p95: sorted[Math.floor((sorted.length - 1) * 0.95)], max: sorted.at(-1) };
    };
    const rasters = run.samples.filter(x => x.raster);
    if (!rasters.length || !run.gaps.length) throw new Error('Missing rasterizations or animation frames');
    if (style === 'fill' && !rasters.some(x => x.fill > 0 && x.fill < 1)) throw new Error('No gradual fill frame was rasterized');
    const result = { style, frames: run.frames, seconds: run.t, fps: run.frames / run.t, canvas: run.canvas,
      calls: run.samples.length, rasters: rasters.length, captionMs: stats(run.samples.map(x => x.ms)),
      rasterMs: stats(rasters.map(x => x.ms)), rafMs: stats(run.gaps), longTasks: run.longTasks };
    results.push(result);
    console.log(JSON.stringify(result));
  }
  const page = await phone.page();
  const report = { url, setup, budget, capabilities: phone.session.capabilities, results, errors: page.errors, toasts: page.toasts };
  writeFileSync(join(out, 'karaoke.json'), JSON.stringify(report, null, 2) + '\n');
  if (page.errors.length || page.toasts.length) throw new Error(JSON.stringify({ errors: page.errors, toasts: page.toasts }));
  const misses = results.filter(r => r.style === 'fill' && (r.fps < budget.minFps || r.rasterMs.max > budget.maxRasterMs));
  if (misses.length) throw new Error(`${misses.length} fill runs missed the playback or rasterization budget`);
} finally {
  await phone.close();
}
