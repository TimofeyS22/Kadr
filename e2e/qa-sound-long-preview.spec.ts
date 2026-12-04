import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from 'mediabunny';
import { readAacOriginal } from '../src/engine/aacOriginal';
import type { Project, SoundClip } from '../src/core/types';
import { CHUNK } from '../src/storage/chunks';
import { audits, exportAs, fx, importFiles, newProject, probe, putProject, selectClip, sheet, storedProject, toasts, tool } from './qa-platform-kit';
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

function repeatAudio(source: string, duration: number, out: string, channels = 1, repeats = 5) {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-stream_loop', String(repeats), '-i', fx(source), '-t', String(duration),
    '-vn', '-ac', String(channels), '-ar', '48000', '-c:a', 'aac', '-b:a', '160k', out]);
}

// Repeat decoded PCM before encoding, so video edit-list boundaries do not stretch individual AAC packets.
function regularAac(source: string, duration: number, out: string) {
  const pcm = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', fx(source), '-t', String(duration),
    '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], { maxBuffer: 8 << 20 });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', 'pipe:0',
    '-af', `aloop=loop=-1:size=${pcm.length / 2}`, '-t', String(duration), '-c:a', 'aac', '-b:a', '160k', out], { input: pcm });
}

for (const kind of ['processed', 'original'] as const) test(`long ${kind} AAC plays through two native window seams and a later entrance (Q-22, Q-23)`, async ({ page }, info) => {
  test.setTimeout(180_000);
  mkdirSync(info.outputDir, { recursive: true });

  const first = info.outputPath('first.m4a'), later = info.outputPath(kind === 'original' ? 'later.mp4' : 'later.m4a');
  if (kind === 'original') {
    regularAac('speech_en.mp4', 26, first);
    regularAac('eval_ru_live.mp4', 24, later);
  } else {
    repeatAudio('noisy_en.m4a', 26, first);
    repeatAudio('speech_en.mp4', 24, later);
  }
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
  if (kind === 'original') {
    // The usual dropout check starts at 50 ms. Verify the audible source edge independently.
    const decoded = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', first, '-ar', String(rate), '-ac', '1',
      '-f', 'f32le', 'pipe:1'], { maxBuffer: 8 << 20 });
    const samples = new Float32Array(decoded.buffer, decoded.byteOffset, decoded.byteLength / 4);
    let error = 0, energy = 0;
    for (let i = 0; i < Math.round(0.02 * rate); i++) {
      error += (played[same.best + i] - samples[i]) ** 2;
      energy += samples[i] ** 2;
    }
    expect(energy).toBeGreaterThan(0);
    expect(Math.sqrt(error / energy), 'native Play keeps the first 20 ms of authored PCM').toBeLessThan(0.06);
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


async function authoredAacReference(file: string) {
  repeatAudio('speech_en.mp4', 12, file);
  const bytes = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-ignore_editlist', '1', '-i', file,
    '-map', '0:a:0', '-f', 'f32le', 'pipe:1'], { maxBuffer: 8 << 20 });
  const raw = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(readFileSync(file)) });
  const rate = 48_000, frame = 1024;
  const authored = new Float32Array(12 * rate);
  const gaps: [number, number][] = [];
  try {
    const track = await input.getPrimaryAudioTrack();
    expect(await track?.getCodec()).toBe('aac');
    let index = 0;
    for await (const packet of new EncodedPacketSink(track!).packets()) {
      // The reference decodes each AU independently of the MP4 edit list and lays its PCM on the authored integer clock.
      const start = Math.round(packet.timestamp * rate);
      const duration = Math.round(packet.duration * rate);
      const from = Math.max(0, -start);
      const to = Math.min(duration, frame, authored.length - start);
      if (from < to) authored.set(raw.subarray(index * frame + from, index * frame + to), start + from);
      if (duration > frame) gaps.push([start + frame, start + duration]);
      index++;
    }
    expect(raw.length).toBe(index * frame);
    expect(gaps).toEqual([[283648, 284672], [568320, 569344]]);
  } finally { input.dispose(); }
  return { authored, gaps, rate };
}

test('AAC keeps authored gaps on one sample clock in preview, export and seek (Q-22, Q-23)', async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const file = info.outputPath('stretched.m4a');
  const { authored, gaps, rate } = await authoredAacReference(file);
  await slowRealtimeAAC(page);
  await tapPreviewSound(page);
  await newProject(page);
  await importFiles(page, 'Audio', [file]);
  await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
  await expect.poll(async () => {
    const p = await storedProject<Project>(page);
    const clip = p?.tracks.flatMap((track) => track.clips).find((item) => item.kind === 'audio');
    return clip && p.assets[clip.assetId]?.mime;
  }).toBe('audio/wav');
  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();
  const arm = () => page.evaluate(() => {
    window.slowPreviewAAC = true;
    window.previewWindows = [];
  });
  const disarm = () => page.evaluate(() => {
    window.slowPreviewAAC = false;
    const windows = window.previewWindows ?? [];
    delete window.previewWindows;
    return windows;
  });
  const first = await playPreviewSound(page, info, arm);
  const batches = await disarm();
  const exported = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);

  const windows = [['before the gaps', 1, 4], ['between the gaps', 6, 8], ['middle of the file', 9.8, 10.2], ['after the second gap', 11.87, 11.99]] as const;
  const { best } = compareSound(first.played, authored, rate, windows);
  const measure = (name: string, pcm: Float32Array, reference: Float32Array, points: readonly (readonly [string, number, number])[]) => {
    const result = compareSound(pcm, reference, rate, points);
    console.log(`Authored AAC ${name} (${info.project.name}): ${result.header} | ${result.rows.join(' | ')}`);
    expect.soft(pcm.length - result.best, `${name} reaches the authored end`).toBeGreaterThan(reference.length - rate / 4);
    expect.soft(result.drops, `${name} delivers all non-silent blocks`).toEqual([]);
    for (const { name: point, gain, rest, shiftMs } of result.stats) {
      expect.soft(Math.abs(gain - 1), `${name} level, ${point}`).toBeLessThan(0.03);
      expect.soft(rest, `${name} PCM, ${point}`).toBeLessThan(0.06);
      expect.soft(Math.abs(shiftMs) * rate / 1000, `${name} phase, ${point}`).toBeLessThanOrEqual(1);
    }
    return result.best;
  };
  expect(first.rate).toBe(rate);
  expect.soft(batches, 'imported PCM bypasses native AAC remux').toEqual([]);
  measure('preview', first.played, authored, windows);
  measure('export', exported, authored, windows);
  for (const [from, to] of gaps) {
    const silence = first.played.subarray(best + from + 1, best + to - 1);
    expect.soft(silence).toHaveLength(to - from - 2);
    expect.soft(Math.max(...silence.map(Math.abs)), `authored gap at ${from / rate}s`).toBeLessThan(1e-6);
  }
  for (const [name, begin, end] of [['true head', 0, 960], ['true tail', authored.length - 960, authored.length]] as const) {
    let residual = 0, energy = 0;
    for (let i = begin; i < end; i++) {
      residual += (first.played[best + i] - authored[i]) ** 2;
      energy += authored[i] ** 2;
    }
    expect.soft(Math.sqrt(residual / energy), name).toBeLessThan(0.06);
  }

  const seek = 5.8;
  const resumed = await playPreviewSound(page, info, arm, seek);
  await disarm();
  measure('seek', resumed.played, authored.subarray(Math.round(seek * rate)), [
    ['after seeking across the first gap', 0.3, 1.4], ['after the second gap', 6.07, 6.19],
  ]);
});

test('AAC keeps its original bytes and the processed clock in a restored backup (Q-22, Q-23)', async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const file = info.outputPath('stretched.m4a');
  const { authored, rate } = await authoredAacReference(file);
  const clip = page.locator('.tl-row.audio .clip').first();
  const saved = async () => {
    const project = await storedProject<Project>(page);
    const audio = project?.tracks.flatMap((track) => track.clips).find((item) => item.kind === 'audio');
    const pcm = audio && project.assets[audio.assetId];
    return { audio, pcm };
  };
  const applyDeep = async () => {
    await selectClip(page, clip);
    await tool(page, 'Voice').click();
    const deep = sheet(page).getByRole('radio', { name: 'Deep', exact: true });
    await deep.click();
    await expect(deep).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect.poll(async () => (await saved()).audio?.audioAssetId).toBeTruthy();
  };

  await newProject(page);
  await importFiles(page, 'Audio', [file]);
  await expect(clip).toBeVisible();
  await expect.poll(async () => (await saved()).pcm?.mime).toBe('audio/wav');
  await applyDeep();
  const before = await saved();
  expect(before.pcm?.duration).toBe(12);
  expect(before.pcm?.originalAudioMime).toMatch(/^(audio|video)\/mp4$/);
  const processed = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);

  const name = await page.getByRole('textbox', { name: 'Project name' }).inputValue();
  await page.getByRole('button', { name: 'Back to projects' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: `Save a backup of ${name}`, exact: true }).click();
  const archive = info.outputPath('normalized.kadr');
  await (await download).saveAs(archive);
  const entries = unzipSync(readFileSync(archive));
  const wav = entries[`media/${before.pcm!.id}`] as Uint8Array<ArrayBuffer>;
  const original = await readAacOriginal(new Blob([wav]), before.pcm!.originalAudioMime!);
  expect(Buffer.from(await original!.arrayBuffer())).toEqual(readFileSync(file));

  // Compare every persisted sample with the reference, including the boundaries between WebCodecs batches.
  const storedPcm = info.outputPath('stored.wav');
  writeFileSync(storedPcm, wav);
  const raw = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', storedPcm, '-f', 'f32le', 'pipe:1'], { maxBuffer: 8 << 20 });
  const measured = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / Float32Array.BYTES_PER_ELEMENT);
  expect(measured.length).toBe(authored.length);
  let peakError = 0;
  for (let i = 0; i < measured.length; i++) peakError = Math.max(peakError, Math.abs(measured[i] - authored[i]));
  console.log(`Persisted authored PCM (${info.project.name}): ${measured.length} samples, peak error ${peakError}`);
  expect(peakError).toBeLessThan(0.0001);

  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await (await chooser).setFiles(archive);
  await expect(clip).toBeVisible();
  await expect.poll(async () => (await saved()).pcm?.id).not.toBe(before.pcm?.id);
  const after = await saved();
  expect(after.pcm?.originalAudioMime).toBe(before.pcm?.originalAudioMime);
  expect(after.audio?.audioAssetId).toBeTruthy();
  expect(after.audio?.audioAssetId).not.toBe(before.audio?.audioAssetId);
  const restored = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
  expect(restored.length).toBe(processed.length);
  expect(restored.every((sample, i) => sample === processed[i])).toBe(true);
});

test('AAC keeps the original and explains recovery when correction cannot fit (Q-22, Q-23)', async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const regular = info.outputPath('regular.m4a'), stretched = info.outputPath('stretched.m4a');
  regularAac('speech_en.mp4', 8, regular);
  repeatAudio('speech_en.mp4', 12, stretched);
  await newProject(page);
  const injectedQuota = await page.evaluate(async () => {
    // The original files fit with the 64 MiB reserve. The corrected 12 s PCM copy needs over 2 MiB more.
    Object.defineProperty(Object.getPrototypeOf(navigator.storage), 'estimate', {
      value: async () => ({ quota: 65 * 1024 ** 2, usage: 0 }),
    });
    return (await navigator.storage.estimate()).quota;
  });
  expect(injectedQuota).toBe(65 * 1024 ** 2);
  const audio = page.locator('.tl-row.audio .clip');
  const warnings = async () => (await toasts(page)).filter((note) => note.includes('try adding a WAV copy'));
  await importFiles(page, 'Audio', [regular]);
  await expect(audio).toHaveCount(1);
  expect(await warnings()).toEqual([]);
  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();
  await importFiles(page, 'Audio', [stretched]);
  await expect(audio).toHaveCount(2);
  await expect.poll(warnings).toEqual([expect.stringContaining('stretched.m4a')]);
  await expect.poll(async () => {
    const p = await storedProject<Project>(page);
    const original = p && Object.values(p.assets).find((asset) => asset.name === 'stretched.m4a');
    return original && { size: original.size, corrected: !!original.originalAudioMime };
  }).toEqual({ size: readFileSync(stretched).byteLength, corrected: false });
});

test('AAC preserves the authored stereo clock across storage chunks (Q-22, Q-23)', async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const file = info.outputPath('long-stretched.m4a');
  const rate = 48000, channels = 2, seconds = 46, unit = 1024;
  repeatAudio('speech_en.mp4', seconds, file, channels, 8);
  const source = readFileSync(file);
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(source) });
  const samples = seconds * rate * channels;
  const pcm = (path: string, inputOptions: string[] = []) => {
    const raw = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...inputOptions, '-i', path, '-f', 'f32le', 'pipe:1'], { maxBuffer: 24 << 20 });
    return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / Float32Array.BYTES_PER_ELEMENT);
  };
  const decoded = pcm(file, ['-ignore_editlist', '1']);
  const reference = new Float32Array(samples);
  let index = 0;
  const gaps: [number, number][] = [];
  try {
    const track = await input.getPrimaryAudioTrack();
    expect(await track?.getCodec()).toBe('aac');
    for await (const packet of new EncodedPacketSink(track!).packets(undefined, undefined, { metadataOnly: true })) {
      const start = Math.round(packet.timestamp * rate);
      const duration = Math.round(packet.duration * rate);
      const from = Math.max(0, -start), to = Math.min(duration, unit, seconds * rate - start);
      if (from < to) reference.set(decoded.subarray((index * unit + from) * channels, (index * unit + to) * channels), (start + from) * channels);
      if (duration > unit) gaps.push([(start + unit) * channels, (start + duration) * channels]);
      index++;
    }
  } finally { input.dispose(); }
  expect(gaps).toHaveLength(7);
  expect(decoded.length).toBe(index * unit * channels);
  expect(reference.byteLength).toBeGreaterThan(CHUNK);

  await tapPreviewSound(page);
  await newProject(page);
  await importFiles(page, 'Audio', [file]);
  await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
  const savedAsset = async () => {
    const project = await storedProject<Project>(page);
    return Object.values(project?.assets ?? {}).find(({ name }) => name === 'long-stretched.m4a');
  };
  await expect.poll(async () => (await savedAsset())?.mime, { message: 'the long irregular source was normalized' }).toBe('audio/wav');
  const asset = await savedAsset();
  expect(asset?.duration).toBe(seconds);

  const seek = 42;
  const seam = CHUNK / Float32Array.BYTES_PER_ELEMENT; // the actual split is within the header size of this index
  const seamAt = seam / (channels * rate) - seek;
  const excerpt = Float32Array.from({ length: (seconds - seek) * rate }, (_, frame) => {
    const i = (seek * rate + frame) * channels;
    return (reference[i] + reference[i + 1]) / 2;
  });
  const windows = [['before the seam', 0.3, 1.2], ['across the seam', seamAt - 0.2, seamAt + 0.2], ['after the seam', 2.3, 3.8]] as const;
  const measure = (name: string, signal: Float32Array) => {
    const match = compareSound(signal, excerpt, rate, windows);
    console.log(`Long stereo AAC ${name} (${info.project.name}): ${match.header} | ${match.rows.join(' | ')}`);
    expect.soft(signal.length - match.best, `${name} reaches the authored end`).toBeGreaterThan(excerpt.length - rate / 4);
    expect.soft(match.drops, `${name} dropouts`).toEqual([]);
    for (const { name: point, gain, rest, shiftMs } of match.stats) {
      expect.soft(Math.abs(gain - 1), `${name} level, ${point}`).toBeLessThan(0.03);
      expect.soft(rest, `${name} PCM, ${point}`).toBeLessThan(0.06);
      expect.soft(Math.abs(shiftMs) * rate / 1000, `${name} phase, ${point}`).toBeLessThanOrEqual(1);
    }
    return match.best;
  };
  const audio = await playPreviewSound(page, info, async () => {
    await expect(page.locator('.time b')).toHaveText('0:42.0');
  }, seek);
  expect(audio.rate).toBe(rate);
  const beginning = measure('preview after seeking', audio.played);
  const interrupted = audio.played.slice();
  interrupted.fill(0, beginning + Math.round((seamAt - 0.05) * rate), beginning + Math.round((seamAt + 0.05) * rate));
  const dropouts = compareSound(interrupted, excerpt, rate, windows).drops;
  expect(dropouts.some((time) => Math.abs(time - seamAt) < 0.05), 'a 100 ms interruption at the seam fails the dropout check').toBe(true);

  // Put the four seconds at the start of the project so the audio-only export reads the same range.
  await putProject<Project>(page, (project) => {
    const clip = project.tracks.flatMap((track) => track.clips).find((entry) => entry.kind === 'audio');
    if (!clip) throw new Error('The imported audio clip is absent');
    Object.assign(clip, { start: 0, in: seek, duration: seconds - seek });
  });
  const exported = await exportAs(page, info, 'Audio', { loudness: false });
  const format = probe(exported);
  expect(format.audio).toMatchObject({ codec: 'aac', sampleRate: rate, channels });
  expect(Math.abs(format.duration - (seconds - seek))).toBeLessThan(0.06);
  measure('trimmed export', await exportedSound(exported, rate));

  const name = await page.getByRole('textbox', { name: 'Project name' }).inputValue();
  await page.getByRole('button', { name: 'Back to projects' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: `Save a backup of ${name}`, exact: true }).click();
  const archive = info.outputPath('long-normalized.kadr');
  await (await download).saveAs(archive);
  const wav = unzipSync(readFileSync(archive))[`media/${asset!.id}`] as Uint8Array<ArrayBuffer>;
  const original = await readAacOriginal(new Blob([wav]), asset!.originalAudioMime!);
  expect(Buffer.from(await original!.arrayBuffer())).toEqual(source);

  const path = info.outputPath('long-normalized.wav');
  writeFileSync(path, wav);
  const measured = pcm(path);
  expect(measured.length).toBe(reference.length);
  let peakError = 0, energy = 0, residual = 0;
  for (let i = 0; i < measured.length; i++) {
    const error = measured[i] - reference[i];
    peakError = Math.max(peakError, Math.abs(error));
    energy += reference[i] ** 2;
    residual += error ** 2;
  }
  const rms = Math.sqrt(residual / energy);
  // The continuous WebKit and FFmpeg decoders can differ inside an access unit.
  // Keep strict peak checks where a misplaced sample would expose a trim or storage boundary error.
  const half = 2048;
  const peak = (from: number, to: number, offset = 0) => {
    let error = 0;
    for (let i = from; i < to; i++) error = Math.max(error, Math.abs(measured[i] - reference[i + offset]));
    return error;
  };
  for (const [name, from, to] of [['head', 0, 2 * half], ['storage seam', seam - half, seam + half], ['tail', samples - 2 * half, samples]] as const) {
    expect.soft(peak(from, to), name).toBeLessThan(0.0001);
  }
  const displaced = peak(seam - half, seam + half, channels);
  expect(displaced, 'a one-frame displacement fails the storage seam limit').toBeGreaterThan(0.0001);
  for (const [from, to] of gaps) expect.soft(measured.subarray(from, to).every((value) => value === 0), `gap at ${from / channels / rate}s`).toBe(true);
  console.log(`Long stereo AAC (${info.project.name}): ${gaps.length} gaps, ${measured.length} samples, peak error ${peakError}, relative RMS error ${rms}, displaced seam peak ${displaced}`);
  expect(peakError).toBeLessThan(0.0005);
  expect(rms).toBeLessThan(0.0001);
});

test('AAC falls back to the original if a later PCM chunk cannot be stored (Q-22, Q-23)', async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const file = info.outputPath('long-stretched.m4a');
  repeatAudio('speech_en.mp4', 46, file, 2, 8);
  await newProject(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (typeof key === 'string' && /^c:[^:]+:1$/.test(key)) {
        IDBObjectStore.prototype.put = put;
        sessionStorage.setItem('kadr.rejectedPcmChunk', key);
        throw new DOMException('Injected PCM write failure', 'QuotaExceededError');
      }
      return put.call(this, value, key);
    };
  });
  await importFiles(page, 'Audio', [file]);
  await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
  await expect.poll(() => toasts(page)).toEqual(expect.arrayContaining([expect.stringContaining('try adding a WAV copy')]));
  const original = await page.evaluate(async () => {
    const key = sessionStorage.getItem('kadr.rejectedPcmChunk');
    const id = key?.split(':')[1];
    if (!id) throw new Error('No later PCM chunk reached the injected write failure');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('kadr');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const store = db.transaction('kv').objectStore('kv');
    const read = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const [blob, meta, chunk, all] = await Promise.all([
      read(store.get(`b:${id}`)) as Promise<Blob | undefined>,
      read(store.get(`c:${id}`)) as Promise<{ type: string; chunks: number } | undefined>,
      read(store.get(`c:${id}:0`)) as Promise<ArrayBuffer | undefined>,
      read(store.getAllKeys()),
    ]);
    db.close();
    const bytes = blob ? await blob.arrayBuffer() : chunk!;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return {
      digest: Array.from(digest),
      type: blob?.type ?? meta?.type,
      direct: !!blob,
      chunks: meta?.chunks,
      storedKeys: all.filter((item) => typeof item === 'string' && (item === `c:${id}` || item.startsWith(`c:${id}:`))).length,
    };
  });
  expect(original.type).not.toBe('audio/wav');
  expect(original.chunks).toBe(original.direct ? undefined : 1);
  expect(original.storedKeys).toBe(original.direct ? 0 : 2);
  expect(Buffer.from(original.digest)).toEqual(createHash('sha256').update(readFileSync(file)).digest());

  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();
  await importFiles(page, 'Audio', [file]);
  await expect(page.locator('.tl-row.audio .clip')).toHaveCount(2);
  await expect.poll(async () => {
    const p = await storedProject<Project>(page);
    return Object.values(p?.assets ?? {}).map((asset) => !!asset.originalAudioMime).sort();
  }).toEqual([false, true]);
});
