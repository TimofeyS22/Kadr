import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PREVIEW_TAP, startupCoverage } from './soundPreview';

const rate = 1_000;
const click = 5_000;
const buffer = (when: number, available: number, now = 5, stopped?: number) => ({ context: 1, now, when, available, offset: 0, stopped });

describe('preview startup diagnostics', () => {
  it('counts audio scheduled before a late worklet capture without double counting overlapping sources', () => {
    expect(startupCoverage(rate, click, 5_320, [buffer(5.05, 1), buffer(5.2, 0.4)])).toEqual({
      firstCaptureOffset: 320,
      firstScheduledOffset: 50,
      scheduledBeforeFirstCapture: 270,
      scheduleGapCount: 1,
      scheduleGaps: [[0, 50]],
    });
  });

  it('shows uncovered intervals when the tap was already capturing and the source arrived late', () => {
    expect(startupCoverage(rate, click, 4_970, [buffer(5.05, 1, 5.32, 5.5), buffer(5.63, 1)])).toEqual({
      firstCaptureOffset: -30,
      firstScheduledOffset: 320,
      scheduledBeforeFirstCapture: 0,
      scheduleGapCount: 2,
      scheduleGaps: [[0, 320], [500, 630]],
    });
  });

  it('leaves the capture offset unknown until a first chunk actually arrives', () => {
    expect(startupCoverage(rate, click, undefined, [])).toEqual({
      firstCaptureOffset: null,
      firstScheduledOffset: null,
      scheduledBeforeFirstCapture: null,
      scheduleGapCount: 1,
      scheduleGaps: [[0, rate]],
    });
  });
});

it('reports the actual first quantum even when the last quantum label is stale', () => {
  const seen: { frame: number; firstQuantumFrame: number }[] = [];
  let worklet: { process(inputs: Float32Array[][]): void } | undefined;
  const sandbox = {
    currentFrame: 256,
    AudioWorkletProcessor: class {
      port = { postMessage: (message: (typeof seen)[number]) => seen.push(message) };
    },
    registerProcessor: (_name: string, Processor: new () => NonNullable<typeof worklet>) => { worklet = new Processor(); },
  };
  runInNewContext(PREVIEW_TAP, sandbox);
  if (!worklet) throw new Error('test tap did not register');
  const silence = new Float32Array(128);
  for (let quantum = 0; quantum < 32; quantum++) {
    sandbox.currentFrame = 256 + Math.min(quantum, 30) * 128;
    worklet.process([[silence], [silence], [silence]]);
  }
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ frame: 128, firstQuantumFrame: 256 });
});
