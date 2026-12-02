import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';
import type { Project, SoundClip } from '../src/core/types';
import { audits, exportAs, fx, importFiles, newProject, selectClip, sheet, storedProject, tool } from './qa-platform-kit';
import { compareSound } from './soundMatch';
import { exportedSound, playPreviewSound, tapPreviewSound } from './soundPreview';

audits();
test.use({ bypassCSP: true, serviceWorkers: 'block' });

declare global {
  interface Window {
    slowPreviewAAC?: boolean;
    previewWindows?: number[];
    holdPreviewWindows?: (() => void)[];
    previewStarts?: number;
    previewBudget?: {
      nodes: Map<AudioBufferSourceNode, number>;
      peakNodes: number;
      peakFrames: number;
      delay?: { from: number; until: number; hit: boolean };
    };
  }
}

/** Every codec callback still delivers its actual PCM, but under the queued throughput of the reproduced AAC path. */
async function slowRealtimeAAC(page: Page) {
  await page.addInitScript(() => {
    const decode = OfflineAudioContext.prototype.decodeAudioData;
    OfflineAudioContext.prototype.decodeAudioData = function (data, ...callbacks) {
      const measured = window.previewWindows, held = window.holdPreviewWindows;
      const decoded = decode.call(this, data, ...callbacks);
      if (!measured && !held) return decoded;
      return decoded.then(async (result) => {
        measured?.push(result.duration);
        if (held) await new Promise<void>((release) => held.push(release));
        return result;
      });
    };
    const timeout = window.setTimeout.bind(window);
    window.setTimeout = function (callback, ms, ...args) {
      const delay = window.previewBudget?.delay, now = performance.now();
      if (ms === 100 && delay && now >= delay.from && now < delay.until) {
        delay.hit = true;
        return timeout(callback, delay.until - now, ...args);
      }
      return timeout(callback, ms, ...args);
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      if (!(this.context instanceof AudioContext)) return;
      if (window.previewStarts !== undefined) window.previewStarts++;
      const budget = window.previewBudget;
      if (!budget || !this.buffer) return;
      budget.nodes.set(this, this.buffer.length);
      this.addEventListener('ended', () => budget.nodes.delete(this), { once: true });
      budget.peakNodes = Math.max(budget.peakNodes, budget.nodes.size);
      budget.peakFrames = Math.max(budget.peakFrames, [...budget.nodes.values()].reduce((sum, size) => sum + size, 0));
      // Model the measured WebKit stall by delaying the scheduler's 100 ms wakes, with rendering still running.
      const from = performance.now() + 4000;
      budget.delay ??= { from, until: from + 3500, hit: false };
    };
    const Native = window.AudioDecoder;
    if (!Native) return;
    window.AudioDecoder = class extends Native {
      private slow = false;
      private pending = 0;
      private frames: AudioData[] = [];
      private timer?: number;
      constructor(init: AudioDecoderInit) {
        super({ ...init, output: (frame) => {
          if (!this.slow) { init.output(frame); return; }
          this.frames.push(frame);
          if (this.timer !== undefined) return;
          const send = () => {
            const next = this.frames.shift();
            if (next) { this.pending--; init.output(next); }
            this.timer = this.frames.length ? window.setTimeout(send, 45) : undefined;
          };
          this.timer = window.setTimeout(send, 45);
        } });
      }
      override configure(config: AudioDecoderConfig) {
        this.slow = !!window.slowPreviewAAC && config.codec.startsWith('mp4a.');
        super.configure(config);
      }
      override get decodeQueueSize() { return this.slow ? this.pending : super.decodeQueueSize; }
      override decode(chunk: EncodedAudioChunk) {
        super.decode(chunk);
        if (this.slow) this.pending++;
      }
      override close() {
        clearTimeout(this.timer);
        for (const frame of this.frames) frame.close();
        this.frames = [];
        super.close();
      }
    };
  });
}

function repeatAudio(source: string, duration: number, out: string) {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-stream_loop', '5', '-i', fx(source), '-t', String(duration),
    '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'aac', '-b:a', '160k', out]);
}

for (const kind of ['processed', 'original'] as const) test(`long ${kind} AAC plays through two native window seams and a later entrance (Q-22, Q-23)`, async ({ page }, info) => {
  test.setTimeout(180_000);
  mkdirSync(info.outputDir, { recursive: true });

  const first = info.outputPath('first.m4a'), later = info.outputPath(kind === 'original' ? 'later.mp4' : 'later.m4a');
  repeatAudio(kind === 'original' ? 'speech_en.mp4' : 'noisy_en.m4a', 26, first);
  repeatAudio(kind === 'original' ? 'eval_ru_live.mp4' : 'speech_en.mp4', 24, later);
  await slowRealtimeAAC(page);
  await tapPreviewSound(page);
  await newProject(page);
  await importFiles(page, 'Audio', [first]);
  const audio = page.locator('.tl-row.audio .clip');
  await expect(audio).toHaveCount(1);
  const close = page.getByRole('button', { name: 'Close tools' });
  if (kind === 'processed') {
    await selectClip(page, audio.first());
    await tool(page, 'Volume').click();
    await page.getByRole('switch', { name: 'Enhance voice' }).check();
    await expect(page.getByRole('switch', { name: 'Enhance voice' })).toBeChecked();
    await page.getByRole('button', { name: 'Done' }).click();
  }
  if (await close.isVisible()) await close.click();
  await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = 2.4 * 60; });
  await expect(page.locator('.time b')).toHaveText('0:02.4');
  await importFiles(page, 'Audio', [later]);
  await expect(audio).toHaveCount(2);
  if (kind === 'processed') {
    await selectClip(page, audio.last());
    await tool(page, 'Voice').click();
    await sheet(page).getByRole('radio', { name: 'Deep', exact: true }).click();
    await expect(sheet(page).getByRole('radio', { name: 'Deep', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Done' }).click();
  }
  if (await close.isVisible()) await close.click();

  await expect.poll(async () => {
    const p = await storedProject<Project>(page);
    return p.tracks.flatMap((track) => track.clips).filter((clip): clip is SoundClip => clip.kind === 'audio')
      .map((clip) => {
        const asset = p.assets[kind === 'processed' ? clip.audioAssetId ?? '' : clip.assetId];
        return {
          start: Math.round(1000 * clip.start), mime: asset?.mime,
          long: (asset?.duration ?? 0) > 20, derived: !!clip.audioAssetId,
        };
      });
  }).toEqual(kind === 'processed'
    ? [{ start: 0, mime: 'audio/mp4', long: true, derived: true }, { start: 2400, mime: 'audio/mp4', long: true, derived: true }]
    : [{ start: 0, mime: 'audio/x-m4a', long: true, derived: false }, { start: 2400, mime: 'video/mp4', long: true, derived: false }]);

  const { played, rate } = await playPreviewSound(page, info, () => page.evaluate(() => {
    window.slowPreviewAAC = true;
    window.previewWindows = [];
    window.previewBudget = { nodes: new Map(), peakNodes: 0, peakFrames: 0 };
  }));
  const batches = await page.evaluate(() => {
    window.slowPreviewAAC = false;
    const result = window.previewWindows;
    delete window.previewWindows;
    return result ?? [];
  });
  const exported = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
  const windows = [
    ['first clip', 0.25, 2.1], ['late entrance', 2.25, 3.2],
    ['first clip, seam 1', 9.7, 10.3], ['second clip, seam 1', 12.1, 12.7],
    ['first clip, seam 2', 19.7, 20.3], ['second clip, seam 2', 22.1, 22.7], ['tail', 24.7, 25.7],
  ] as const;
  const same = compareSound(played, exported, rate, windows);
  console.log(`Long ${kind} AAC (${info.project.name}): ${same.header}\n${same.rows.join('\n')}`);
  expect(played.length - same.best).toBeGreaterThan(exported.length - rate / 2);
  expect(same.drops.length, 'the long preview plays through both seams and the later entrance without dropouts').toBe(0);
  for (const { name, gain, rest } of same.stats) {
    expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
    expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
  }
  expect(batches, 'three decoded windows for each clip').toHaveLength(6);
  expect(Math.max(...batches), 'ten seconds plus preroll and the boundary AAC packets').toBeLessThan(10.15);
  await expect.poll(() => page.evaluate(() => window.previewBudget?.nodes.size)).toBe(0);
  const budget = await page.evaluate(() => {
    const { peakNodes, peakFrames, delay } = window.previewBudget!;
    delete window.previewBudget;
    return { peakNodes, peakFrames, delayed: delay?.hit };
  });
  expect(budget.delayed, 'a scheduling wake was delayed while Web Audio kept running').toBe(true);
  expect(budget.peakNodes, 'at most two windows of five sources per clip').toBeLessThanOrEqual(20);
  expect(budget.peakFrames, 'at most forty seconds of mono PCM in active sources').toBeLessThanOrEqual(rate * 40);
  console.log(`Native preview budget (${info.project.name}): six windows, max ${Math.max(...batches).toFixed(3)} s, ${budget.peakNodes} sources, ${budget.peakFrames} samples`);

  const seek = 11;
  await page.locator('.tl-scroll').evaluate((el, seconds) => { el.scrollLeft = seconds * 60; }, seek);
  await expect(page.locator('.time b')).toHaveText('0:11.0');
  await page.evaluate(() => {
    window.holdPreviewWindows = [];
    window.previewStarts = 0;
  });
  const play = page.getByRole('button', { name: 'Play', exact: true });
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  try {
    await play.click();
    await expect.poll(() => page.evaluate(() => window.holdPreviewWindows?.length), { timeout: 10_000 }).toBe(2);
    await pause.click();
  } finally {
    await page.evaluate(() => {
      for (const release of window.holdPreviewWindows ?? []) release();
      delete window.holdPreviewWindows;
    });
  }
  const staleStarts = await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const result = window.previewStarts;
    delete window.previewStarts;
    return result;
  });
  expect(staleStarts, 'cancelled decode windows never reach the audio destination').toBe(0);

  const restarted = await playPreviewSound(page, info, undefined, seek);
  const fromSeek = exported.subarray(seek * rate);
  const resumed = compareSound(restarted.played, fromSeek, rate, [
    ['first frames after the seek', 0.1, 0.8], ['first restarted seam', 9.5, 10.1], ['end after restart', 13.5, 14.5],
  ]);
  console.log(`Long ${kind} AAC after seeking (${info.project.name}): ${resumed.header}
${resumed.rows.join('\n')}`);
  expect(restarted.played.length - resumed.best).toBeGreaterThan(fromSeek.length - rate / 2);
  expect(resumed.drops.length, 'playback from the seek reaches the end without dropouts').toBe(0);
  for (const { name, gain, rest } of resumed.stats) {
    expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
    expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
  }
});
