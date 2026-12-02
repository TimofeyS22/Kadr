// What the preview plays is what the file has, for processed sound (QA matrix Q-22, Q-23 — docs/11 §3.2): «Enhance
// voice» or «Reduce background noise» on one clip and the «Deep» voice effect on another, together.
// The preview is tapped on the audio thread, as in «WYSIWYG for sound» (e2e/editor.spec.ts). The check proves it can
// fail: the same preview against a file without the processing is far off.
import { writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { Project } from '../src/core/types';
import { switchableNetwork } from './network';
import { compareSound } from './soundMatch';
import { audits, decodeErrors, expectedConsole, exportAs, importFiles, newProject, probe, rmsDb, samples, selectClip, sheet, storedProject, tool } from './qa-platform-kit';

const captureSchedule = process.env.KADR_QA_AUDIO_SCHEDULE === '1';

type QuantumGap = { offset: number; previous: number; frame: number };
type TapSamples = { frame: number; d: Float32Array; seq: number; quantumGaps?: QuantumGap[] };
type TapChunk = TapSamples & { context: number; node: number };
type ScheduledBuffer = {
  context: number; now: number; when: number; available: number; stopped?: number;
};

type Tap = {
  chunks: TapChunk[]; rate: number; error: string;
  sources: { context: number; node: number; rate: number }[];
  schedule: ScheduledBuffer[];
};

// The preview tap of e2e/editor.spec.ts («WYSIWYG for sound»), as it is there.
/**
 * Taps the preview mixer on the audio thread: an AudioWorklet sees every 128-sample render quantum of what the
 * realtime context sends to the speakers, numbered, and outputs silence. (A ScriptProcessor runs on the main
 * thread and repeats or drops blocks when it is busy — it made dropouts that were not in the preview.)
 */
async function tapPreviewSound(page: Page) {
  const TAP = `
    registerProcessor('tap', class extends AudioWorkletProcessor {
      constructor() {
        super(); this.buf = new Float32Array(4096); this.n = 0; this.seq = 0;
        this.previous = undefined; this.quantumGaps = undefined;
      }
      process(inputs) {
        const ch = inputs[0];
        if (this.previous !== undefined && currentFrame !== this.previous + 128) {
          (this.quantumGaps ??= []).push({ offset: this.n, previous: this.previous, frame: currentFrame });
        }
        this.previous = currentFrame;
        for (let i = 0; i < 128; i++) this.buf[this.n + i] = ch.length > 1 ? (ch[0][i] + ch[1][i]) / 2 : ch.length ? ch[0][i] : 0;
        this.n += 128;
        if (this.n === 4096) {
          this.port.postMessage({ frame: currentFrame + 128 - 4096, d: this.buf, seq: this.seq++, quantumGaps: this.quantumGaps });
          this.buf = new Float32Array(4096); this.n = 0; this.quantumGaps = undefined;
        }
        return true;
      }
    });`;
  await page.route('**/__tap-worklet.js', (r) => r.fulfill({ contentType: 'text/javascript', body: TAP }));
  await page.addInitScript(({ code, captureSchedule }) => {
    const blob = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const tap: Tap = { chunks: [], rate: 0, error: '', sources: [], schedule: [] };
    const contexts = new WeakMap<AudioContext, number>();
    let nextContext = 0;
    if (captureSchedule) {
      const scheduled = new WeakMap<AudioBufferSourceNode, ScheduledBuffer>();
      const start = AudioBufferSourceNode.prototype.start;
      const stop = AudioBufferSourceNode.prototype.stop;
      AudioBufferSourceNode.prototype.start = function (...args) {
        const now = this.context.currentTime;
        const result = start.apply(this, args);
        const context = this.context instanceof AudioContext ? contexts.get(this.context) : undefined;
        if (context !== undefined && this.buffer) {
          const [when = 0, offset = 0, duration = Infinity] = args;
          const available = Math.min(duration, this.buffer.duration - offset) / this.playbackRate.value;
          const row = { context, now, when, available };
          scheduled.set(this, row);
          tap.schedule.push(row);
        }
        return result;
      };
      AudioBufferSourceNode.prototype.stop = function (...args) {
        const result = stop.apply(this, args);
        const row = scheduled.get(this);
        if (row) row.stopped = Math.max(this.context.currentTime, args[0] ?? 0);
        return result;
      };
    }
    (window as unknown as { __tap: Tap }).__tap = tap;
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...a: unknown[]) => AudioNode;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      const ctx = this.context;
      if (args[0] instanceof AudioDestinationNode && ctx instanceof AudioContext && this instanceof GainNode) {
        const master = this;
        const context = contexts.get(ctx) ?? ++nextContext;
        contexts.set(ctx, context);
        const nodeId = tap.sources.length + 1;
        tap.sources.push({ context, node: nodeId, rate: ctx.sampleRate });
        tap.rate = ctx.sampleRate;
        void ctx.audioWorklet.addModule(new URL('__tap-worklet.js', location.href).href).catch(() => ctx.audioWorklet.addModule(blob)).then(() => {
          const node = new AudioWorkletNode(ctx, 'tap');
          node.port.onmessage = (event: MessageEvent<TapSamples>) =>
            tap.chunks.push({ ...event.data, context, node: nodeId });
          connect.call(master, node);
          connect.call(node, ctx.destination);
          (window as unknown as { __tapNode: AudioNode }).__tapNode = node;
        }, (e: unknown) => { tap.error = String(e); });
      }
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
  }, { code: TAP, captureSchedule });
}

/**
 * The preview, played from the start to the end in real time: what it sent to the speakers. A first short play wakes
 * the audio context (it starts suspended until a tap, which hides any delay); the measured play is the next one, as
 * most are. Right after its tap the page is kept busy for 0.8 s, as a phone is while it opens files and renders: the
 * sound must still start with the picture, not after.
 */
async function playPreviewSound(page: Page, info: TestInfo): Promise<{ played: Float32Array; rate: number }> {
  // From the start: near the end the waking play would end before its Pause (a voice-over leaves the playhead there).
  await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = 0; });
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = 0; });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const tap = (window as unknown as { __tap: Tap }).__tap;
    tap.chunks.length = 0;
    tap.schedule.length = 0;
    window.addEventListener('click', (e) => { // after the app's own handler (React listens on its root)
      // The path, not the target: React has already swapped the Play icon the tap landed on for Pause.
      if (!e.composedPath().some((n) => n instanceof Element && n.classList.contains('play-btn'))) return;
      (window as unknown as { __busy: number }).__busy = ((window as unknown as { __busy?: number }).__busy ?? 0) + 1;
      const until = performance.now() + 800;
      while (performance.now() < until) { /* busy */ }
    });
  });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: 30_000 }); // stopped at the end
  const { b64, rate, gaps, error, count, clock } = await page.evaluate(() => {
    const { chunks, rate, sources, error, schedule } = (window as unknown as { __tap: Tap }).__tap;
    const sequences = new Map<number, number>();
    const sequenceDiscontinuities: { chunk: number; node: number; previousSeq: number; seq: number }[] = [];
    const quantumGaps: ({ chunk: number; node: number } & QuantumGap)[] = [];
    const discontinuities: {
      chunk: number; previous: number; frame: number; delta: number; previousNode: number; node: number;
    }[] = [];
    for (const [chunk, { node, seq, quantumGaps: inChunk }] of chunks.entries()) {
      const previousSeq = sequences.get(node);
      if (previousSeq !== undefined && seq !== previousSeq + 1) sequenceDiscontinuities.push({ chunk, node, previousSeq, seq });
      sequences.set(node, seq);
      for (const gap of inChunk ?? []) quantumGaps.push({ chunk, node, ...gap });
    }
    for (let k = 1; k < chunks.length; k++) {
      const previous = chunks[k - 1].frame, frame = chunks[k].frame;
      if (frame !== previous + 4096) discontinuities.push({
        chunk: k, previous, frame, delta: frame - previous - 4096, previousNode: chunks[k - 1].node, node: chunks[k].node,
      });
    }
    const gaps = discontinuities.length;
    const all = new Float32Array(chunks.length * 4096);
    chunks.forEach((c, k) => all.set(c.d, k * 4096));
    const u = new Uint8Array(all.buffer);
    let s = '';
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
    const clock = { firstFrame: chunks[0]?.frame, schedule, sources, activeNodes: [...sequences.keys()], discontinuities, sequenceDiscontinuities, quantumGaps };
    return { b64: btoa(s), rate, gaps, clock, error, count: chunks.length };
  });
  const report = JSON.stringify({ rate, chunks: count, gaps, error, ...clock });
  if (captureSchedule) writeFileSync(info.outputPath('preview-audio-clock.json'), report);
  await info.attach('preview-audio-clock.json', { body: report, contentType: 'application/json' });
  expect(error, 'the tap worklet loads').toBe('');
  expect(await page.evaluate(() => (window as unknown as { __busy?: number }).__busy), 'the page was kept busy after the tap').toBe(1);
  expect(count, 'the tap heard the preview').toBeGreaterThan(0);
  expect.soft(gaps, 'the tap saw every render quantum').toBe(0);
  const tb = Buffer.from(b64, 'base64');
  return { played: new Float32Array(tb.buffer, tb.byteOffset, tb.byteLength / 4), rate };
}

/** The exported sound at the preview's rate, (L + R) / 2 like the tap: ffmpeg's own `-ac 1` sums stereo at 0.707 each. */
async function exportedSound(file: string, rate: number): Promise<Float32Array> {
  const { execFileSync } = await import('node:child_process');
  const eb = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-af', 'pan=mono|c0=0.5*c0+0.5*c1', '-ar', String(rate), '-f', 'f32le', '-'], { maxBuffer: 64 << 20 });
  return new Float32Array(eb.buffer, eb.byteOffset, eb.byteLength / 4);
}

audits();
// The tap is test equipment: WebKit loads its worklet from a routed URL the app's CSP would refuse (as in editor.spec).
test.use({ bypassCSP: true, serviceWorkers: 'block' });

for (const [processing, label] of [['Enhance voice', 'enhanced voice'], ['Reduce background noise', 'noise reduction']] as const) {
  test(`${label} under a «Deep» voice: the preview plays the processed sound the file has, at its time and level (Q-22, Q-23)`, async ({ page }, info) => {
    test.setTimeout(600_000);
    await tapPreviewSound(page);
    await newProject(page);
    await importFiles(page, 'Audio', ['noisy_en.m4a']); // 7.9 s of speech in noise; on an empty project it keeps its length
    const noisy = page.locator('.tl-row.audio .clip').first();
    await expect(noisy).toHaveCount(1);
    await selectClip(page, noisy);
    await tool(page, 'Volume').click();
    await page.getByRole('switch', { name: processing }).check();
    await expect(page.getByRole('switch', { name: processing })).toBeChecked({ timeout: 180_000 });
    await page.getByRole('button', { name: 'Done' }).click();
    await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = 0; });
    const close = page.getByRole('button', { name: 'Close tools' });
    if (await close.isVisible()) await close.click();
    await importFiles(page, 'Media', ['speech_en.mp4']); // 5.9 s of speech
    const speech = page.locator('.tl-row.main .clip').first();
    await expect(speech).toHaveCount(1);
    await selectClip(page, speech);
    await tool(page, 'Voice').click();
    await sheet(page).getByRole('radio', { name: 'Deep', exact: true }).click();
    await expect(sheet(page).getByRole('radio', { name: 'Deep', exact: true })).toHaveAttribute('aria-checked', 'true', { timeout: 180_000 });
    await page.getByRole('button', { name: 'Done' }).click();
    if (await close.isVisible()) await close.click();

    const { played, rate } = await playPreviewSound(page, info);
    // Both processed sounds play together over the 5.9 s of speech (the file is as long as the video).
    const windows = [[`Deep speech over ${label}`, 0.2, 2.8], ['…and on to the end of the speech', 2.8, 5.5]] as const;
    const processed = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
    const same = compareSound(played, processed, rate, windows);
    console.log(`WYSIWYG processed sound (${info.project.name}): ${same.header}\n${same.rows.join('\n')}`);
    expect(played.length - same.best, 'the preview played to the end').toBeGreaterThan(processed.length - rate / 2);
    expect.soft(same.drops, 'the sound starts with the picture and plays without dropouts').toEqual([]);
    for (const { name, gain, rest } of same.stats) {
      expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
      expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
    }
    // The measure tells processed from plain: undo both, and the file no longer matches what was played.
    await page.getByRole('button', { name: 'Undo' }).click();
    await page.getByRole('button', { name: 'Undo' }).click();
    const plain = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
    const other = compareSound(played, plain, rate, windows);
    console.log(`…against the plain file: ${other.rows.join(' | ')}`);
    expect(Math.min(...other.stats.map((s) => s.rest)), 'the plain file is far from the processed preview').toBeGreaterThan(0.2);
  });
}

async function applyVoiceEffect(page: Page, effect: string) {
  await selectClip(page, page.locator('.tl-row.audio .clip').first());
  await tool(page, 'Voice').click();
  const choice = sheet(page).getByRole('radio', { name: effect, exact: true });
  await choice.click();
  await expect(choice).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Done' }).click();
}

for (const effect of ['Robot', 'Chipmunk']) {
  test(`voice DSP parity: ${effect} matches the exported audio (Q-23)`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await tapPreviewSound(page);
    await newProject(page);
    await importFiles(page, 'Audio', ['speech_en.mp4']);
    await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
    await applyVoiceEffect(page, effect);
    const close = page.getByRole('button', { name: 'Close tools' });
    if (await close.isVisible()) await close.click();

    const { played, rate } = await playPreviewSound(page, info);
    const exportSound = async () => exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
    const processed = await exportSound();
    const windows = [['start of the speech', 0.2, 2.8], ['rest of the speech', 2.8, 5.5]] as const;
    const same = compareSound(played, processed, rate, windows);
    console.log(`${effect} (${info.project.name}): ${same.header}\n${same.rows.join('\n')}`);
    expect(played.length - same.best).toBeGreaterThan(processed.length - rate / 2);
    expect.soft(same.drops).toEqual([]);
    for (const { name, gain, rest } of same.stats) {
      expect.soft(Math.abs(gain - 1), `level, ${name}`).toBeLessThan(0.03);
      expect.soft(rest, `left over, ${name}`).toBeLessThan(0.06);
    }
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    const plain = compareSound(played, await exportSound(), rate, windows);
    console.log(`${effect} against the plain file: ${plain.rows.join(' | ')}`);
    expect(Math.min(...plain.stats.map(({ rest }) => rest))).toBeGreaterThan(0.2);
  });
}

test.describe('first voice effect offline', () => {
  test.use({ bypassCSP: false, serviceWorkers: 'allow' });

  test('a new project applies its first voice effect and exports offline (Q-23)', async ({ page, context, baseURL, browserName }, info) => {
    test.setTimeout(120_000);
    test.skip(!baseURL?.startsWith('http://'), 'the network is taken away through a local proxy (e2e/network.ts)');
    expectedConsole(/Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|WebKit encountered an internal error|Load failed|FetchEvent/);
    const net = await switchableNetwork(baseURL!);
    try {
      await page.goto(net.url);
      await page.evaluate(async () => { await navigator.serviceWorker.ready; });
      await page.reload();
      await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
      net.off();
      if (browserName === 'chromium') await context.setOffline(true);
      await page.reload();
      await page.getByRole('button', { name: 'New project' }).click();
      await page.locator('.aspect-card', { hasText: '9:16' }).click();
      await importFiles(page, 'Audio', ['speech_en.mp4']);
      await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
      const savedAudio = async () => (await storedProject<Project>(page))?.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'audio');
      await expect.poll(async () => {
        const c = await savedAudio();
        return !!c && !c.voice && !c.audioAssetId;
      }).toBe(true);
      const exportAudio = () => exportAs(page, info, 'Audio', { loudness: false });
      const plainFile = await exportAudio();
      const plain = samples(plainFile);

      await applyVoiceEffect(page, 'Robot');
      await expect.poll(async () => {
        const c = await savedAudio();
        return { voice: c?.voice, derived: !!c?.audioAssetId };
      }).toEqual({ voice: 'robot', derived: true });
      const effectFile = await exportAudio();
      expect(decodeErrors(effectFile)).toBe('');
      expect(probe(effectFile)).toEqual(probe(plainFile));
      const processed = samples(effectFile);
      expect(processed.length).toBe(plain.length);
      expect(rmsDb(processed, 0.5, 5)).toBeGreaterThan(-40);
      let error = 0, energy = 0;
      for (let i = 0; i < processed.length; i++) {
        error += (processed[i] - plain[i]) ** 2;
        energy += processed[i] ** 2;
      }
      const residual = Math.sqrt(error / energy);
      console.log(`First offline voice (${info.project.name}): ${processed.length} PCM samples, plain residual ${residual.toFixed(3)}`);
      expect(residual).toBeGreaterThan(0.2);
    } finally {
      await context.setOffline(false);
      await net.close();
    }
  });
});
