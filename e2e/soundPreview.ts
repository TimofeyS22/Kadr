import { writeFileSync } from 'node:fs';
import { expect, type Page, type TestInfo } from '@playwright/test';

const captureSchedule = process.env.KADR_QA_AUDIO_SCHEDULE === '1';

type QuantumGap = { offset: number; previous: number; frame: number };
const QUANTUM = 128;
const BLOCK = 4096;
// Two coprime periods stay exact with 64 KiB of mono PCM. Their joint phase repeats after 67,100,672 frames.
export const MARKER_PERIODS = [8191, 8192] as const;
const MARKER_CYCLE = MARKER_PERIODS[0] * MARKER_PERIODS[1];

type TransportChunk = { node: number; seq: number; frames: number; markers: number[] };
type TapSamples = { frame: number; d: Float32Array; seq: number; markers: number[]; quantumGaps?: QuantumGap[] };
type TapChunk = TapSamples & { context: number; node: number };
type ScheduledBuffer = {
  context: number; now: number; when: number; available: number; stopped?: number;
};

type Tap = {
  chunks: TapChunk[]; rate: number; error: string;
  sources: { context: number; node: number; rate: number }[];
  schedule: ScheduledBuffer[];
};

/** Validate each quantum against a native ramp carried alongside its PCM, including across messages. */
export function captureError(chunks: readonly TransportChunk[]): string | null {
  const first = chunks[0];
  const anchors = first?.markers.slice(0, 4);
  if (!anchors || !MARKER_PERIODS.every((period, lane) => {
    const value = anchors[lane * 2];
    return Number.isInteger(value) && value >= 1 && value <= period;
  })) return 'missing native marker';
  let frames = 0;
  let previousSeq = first.seq - 1;
  for (const { node, seq, frames: count, markers } of chunks) {
    if (node !== first.node || seq !== previousSeq + 1) return `capture message sequence: node ${node}, seq ${seq}, previous ${previousSeq}`;
    if (count !== BLOCK || markers.length !== BLOCK / QUANTUM * 4) return `incomplete capture message ${seq}`;
    for (let i = 0; i < markers.length; i += 4) {
      if (frames + QUANTUM > MARKER_CYCLE) return 'capture exceeds native marker cycle';
      for (const [lane, period] of MARKER_PERIODS.entries()) {
        const phase = anchors[lane * 2] - 1 + frames;
        const expectedFirst = phase % period + 1;
        const expectedLast = (phase + QUANTUM - 1) % period + 1;
        const first = markers[i + lane * 2], last = markers[i + lane * 2 + 1];
        if (first !== expectedFirst || last !== expectedLast) {
          return `native marker discontinuity at frame ${frames}: lane ${lane}, expected ${expectedFirst}…${expectedLast}, got ${first}…${last}`;
        }
      }
      frames += QUANTUM;
    }
    previousSeq = seq;
  }
  return null;
}

// The preview tap of e2e/editor.spec.ts («WYSIWYG for sound»), as it is there.
/**
 * Taps the preview mixer on the audio thread: an AudioWorklet sees every 128-sample render quantum of what the
 * realtime context sends to the speakers, numbered, and outputs silence. (A ScriptProcessor runs on the main
 * thread and repeats or drops blocks when it is busy — it made dropouts that were not in the preview.)
 */
export const PREVIEW_TAP = `
    registerProcessor('tap', class extends AudioWorkletProcessor {
      constructor() {
        super(); this.buf = new Float32Array(4096); this.n = 0; this.seq = 0;
        this.previous = undefined; this.quantumGaps = undefined; this.markers = [];
      }
      process(inputs) {
        const ch = inputs[0];
        for (let lane = 1; lane <= 2; lane++) {
          const marker = inputs[lane][0];
          this.markers.push(marker?.[0] ?? NaN, marker?.[127] ?? NaN);
        }
        if (this.previous !== undefined && currentFrame !== this.previous + 128) {
          (this.quantumGaps ??= []).push({ offset: this.n, previous: this.previous, frame: currentFrame });
        }
        this.previous = currentFrame;
        for (let i = 0; i < 128; i++) this.buf[this.n + i] = ch.length > 1 ? (ch[0][i] + ch[1][i]) / 2 : ch.length ? ch[0][i] : 0;
        this.n += 128;
        if (this.n === 4096) {
          this.port.postMessage({ frame: currentFrame + 128 - 4096, d: this.buf, seq: this.seq++, markers: this.markers, quantumGaps: this.quantumGaps });
          this.buf = new Float32Array(4096); this.n = 0; this.quantumGaps = undefined; this.markers = [];
        }
        return true;
      }
    });`;

export async function tapPreviewSound(page: Page) {
  await page.route('**/__tap-worklet.js', (r) => r.fulfill({ contentType: 'text/javascript', body: PREVIEW_TAP }));
  await page.addInitScript(({ code, captureSchedule, markerPeriods }) => {
    const blob = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const tap: Tap = { chunks: [], rate: 0, error: '', sources: [], schedule: [] };
    const contexts = new WeakMap<AudioContext, number>();
    let nextContext = 0;
    const startAudioBuffer = AudioBufferSourceNode.prototype.start;
    if (captureSchedule) {
      const scheduled = new WeakMap<AudioBufferSourceNode, ScheduledBuffer>();
      const stop = AudioBufferSourceNode.prototype.stop;
      AudioBufferSourceNode.prototype.start = function (...args) {
        const now = this.context.currentTime;
        const result = startAudioBuffer.apply(this, args);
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
          const node = new AudioWorkletNode(ctx, 'tap', { numberOfInputs: markerPeriods.length + 1 });
          // Native same-rate PCM stays sample-exact, unlike a float AudioParam ramp.
          for (const [lane, period] of markerPeriods.entries()) {
            const clock = ctx.createBufferSource();
            const buffer = ctx.createBuffer(1, period, ctx.sampleRate);
            const samples = buffer.getChannelData(0);
            for (let i = 0; i < period; i++) samples[i] = i + 1;
            clock.buffer = buffer;
            clock.loop = true;
            connect.call(clock, node, 0, lane + 1);
            startAudioBuffer.call(clock, 0);
          }
          node.port.onmessage = (event: MessageEvent<TapSamples>) =>
            tap.chunks.push({ ...event.data, context, node: nodeId });
          connect.call(master, node);
          connect.call(node, ctx.destination);
          (window as unknown as { __tapNode: AudioNode }).__tapNode = node;
        }, (e: unknown) => { tap.error = String(e); });
      }
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
  }, { code: PREVIEW_TAP, captureSchedule, markerPeriods: MARKER_PERIODS });
}

/**
 * The preview, played from the start to the end in real time: what it sent to the speakers. A first short play wakes
 * the audio context (it starts suspended until a tap, which hides any delay); the measured play is the next one, as
 * most are. Right after its tap the page is kept busy for 0.8 s, as a phone is while it opens files and renders: the
 * sound must still start with the picture, not after.
 */
export async function playPreviewSound(page: Page, info: TestInfo, beforeMeasuredPlay?: () => Promise<void>, from = 0): Promise<{ played: Float32Array; rate: number }> {
  // From the start: near the end the waking play would end before its Pause (a voice-over leaves the playhead there).
  await page.locator('.tl-scroll').evaluate((el, seconds) => { el.scrollLeft = seconds * 60; }, from);
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.locator('.tl-scroll').evaluate((el, seconds) => { el.scrollLeft = seconds * 60; }, from);
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const tap = (window as unknown as { __tap: Tap }).__tap;
    tap.chunks.length = 0;
    tap.schedule.length = 0;
    const state = window as unknown as { __busy: number };
    state.__busy = 0;
    const blockPlay = (e: MouseEvent) => { // after the app's own handler (React listens on its root)
      // The path: React has already swapped the Play icon the tap landed on for Pause.
      if (!e.composedPath().some((n) => n instanceof Element && n.classList.contains('play-btn'))) return;
      window.removeEventListener('click', blockPlay);
      state.__busy++;
      const until = performance.now() + 800;
      while (performance.now() < until) { /* busy */ }
    };
    window.addEventListener('click', blockPlay);
  });
  await beforeMeasuredPlay?.();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: 30_000 }); // stopped at the end
  const { b64, rate, error, count, clock, transport } = await page.evaluate(() => {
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
    const transport = chunks.map(({ node, seq, d, markers }) => ({ node, seq, frames: d.length, markers }));
    return { b64: btoa(s), rate, clock: { gaps, ...clock }, error, count: chunks.length, transport };
  });
  const transportError = captureError(transport);
  const report = JSON.stringify({ rate, chunks: count, error, ...clock, transportError });
  const name = from === 0 ? 'preview-audio-clock.json' : `preview-audio-clock-${from}s.json`;
  if (captureSchedule) writeFileSync(info.outputPath(name), report);
  await info.attach(name, { body: report, contentType: 'application/json' });
  expect(error, 'the tap worklet loads').toBe('');
  expect(await page.evaluate(() => (window as unknown as { __busy?: number }).__busy), 'the page was kept busy after the tap').toBe(1);
  expect(count, 'the tap heard the preview').toBeGreaterThan(0);
  expect.soft(transportError, 'the tap saw every render quantum and message').toBeNull();
  const tb = Buffer.from(b64, 'base64');
  return { played: new Float32Array(tb.buffer, tb.byteOffset, tb.byteLength / 4), rate };
}

/** The exported sound at the preview's rate, (L + R) / 2 like the tap: ffmpeg's own `-ac 1` sums stereo at 0.707 each. */
export async function exportedSound(file: string, rate: number): Promise<Float32Array> {
  const { execFileSync } = await import('node:child_process');
  const eb = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-af', 'pan=mono|c0=0.5*c0+0.5*c1', '-ar', String(rate), '-f', 'f32le', '-'], { maxBuffer: 64 << 20 });
  return new Float32Array(eb.buffer, eb.byteOffset, eb.byteLength / 4);
}

