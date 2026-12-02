import { runInNewContext } from 'node:vm';
import { expect, test } from '@playwright/test';
import { captureError, MARKER_PERIODS, PREVIEW_TAP } from './soundPreview';

type Chunk = Parameters<typeof captureError>[0][number];
type Payload = { seq: number; d: Float32Array; markers: number[]; quantumGaps?: unknown[] };
type Fault = 'stale-label' | 'skip-quantum' | 'duplicate-quantum' | 'drop-message' | 'skip-marker-period';

function capture(fault: Fault) {
  const chunks: (Chunk & { quantumGaps?: unknown[] })[] = [];
  let processor: { process(inputs: Float32Array[][]): void } | undefined;
  const scope = {
    currentFrame: 0,
    AudioWorkletProcessor: class {
      port = { postMessage: ({ seq, d, markers, quantumGaps }: Payload) => {
        if (fault === 'drop-message' && seq === 1) return;
        chunks.push({ node: 1, seq, frames: d.length, markers, quantumGaps });
      } };
    },
    registerProcessor: (_: string, Constructor: new () => NonNullable<typeof processor>) => { processor = new Constructor(); },
  };
  runInNewContext(PREVIEW_TAP, scope);
  if (!processor) throw new Error('test tap did not register');

  for (let quantum = 0; quantum < 128; quantum++) {
    if (fault === 'skip-quantum' && quantum === 32) continue;
    const start = quantum * 128;
    const offset = fault === 'duplicate-quantum' && quantum === 32 ? -128 : 0;
    scope.currentFrame = fault === 'stale-label' && quantum === 31 ? start - 128 : start;
    const input = start + offset + (fault === 'skip-marker-period' && quantum >= 32 ? MARKER_PERIODS[1] : 0);
    const markers = MARKER_PERIODS.map((period) => [Float32Array.from({ length: 128 }, (_, i) => (input + i) % period + 1)]);
    processor.process([[Float32Array.from({ length: 128 }, (_, i) => (input + i) / 32768)], ...markers]);
  }
  return chunks;
}

test('capture accepts stale worklet labels with contiguous native input', () => {
  const chunks = capture('stale-label');
  expect(chunks[0].quantumGaps).toEqual([{ offset: 3968, previous: 3840, frame: 3840 }]);
  expect(chunks[1].quantumGaps).toEqual([{ offset: 0, previous: 3840, frame: 4096 }]);
  expect(captureError(chunks)).toBeNull();
});

test('capture rejects a missed quantum', () => {
  expect(captureError(capture('skip-quantum'))).toContain('native marker discontinuity at frame 4096');
});

test('capture rejects a duplicated quantum at constant PCM length', () => {
  const chunks = capture('duplicate-quantum');
  expect(chunks.map(({ frames }) => frames)).toEqual([4096, 4096, 4096, 4096]);
  expect(captureError(chunks)).toContain('native marker discontinuity at frame 4096');
});

test('capture rejects a missing sequenced message', () => {
  expect(captureError(capture('drop-message'))).toContain('capture message sequence');
});

test('capture rejects a jump of one entire marker period', () => {
  expect(captureError(capture('skip-marker-period'))).toContain('native marker discontinuity at frame 4096: lane 0');
});
