import { expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => {
  const state = { renderers: 0 };
  const writable = new WritableStream();
  const diskFile = vi.fn(async () => ({ writable, file: vi.fn(), drop: vi.fn() }));
  const warmSegmenter = vi.fn<() => Promise<void>>();
  const start = vi.fn(async () => { throw new Error('test stopped before encoding'); });
  Object.assign(globalThis, {
    document: {
      createElement: () => ({ width: 0, height: 0 }),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
    self: globalThis,
    window: globalThis,
  });
  return { state, writable, diskFile, warmSegmenter, start };
});

vi.mock('mediabunny', async (original) => ({
  ...await original<typeof import('mediabunny')>(),
  getFirstEncodableVideoCodec: async () => 'avc',
  getFirstEncodableAudioCodec: async () => null,
  CanvasSource: class { close() { /* no encoder */ } },
  Output: class {
    state = 'pending';
    addVideoTrack() { /* no muxer */ }
    start = probe.start;
    async cancel() { /* no muxer */ }
  },
}));
vi.mock('./media', () => ({
  MediaError: class extends Error {},
  MediaPool: class { dispose() { /* no media opened */ } },
}));
vi.mock('./compositor', () => ({
  GPU_LOST: 'gpu lost',
  Compositor: class {
    constructor() { probe.state.renderers++; }
    dispose() { probe.state.renderers--; }
  },
}));
vi.mock('./render', () => ({ resolveDrawables: vi.fn() }));
vi.mock('./segment', () => ({ warmSegmenter: probe.warmSegmenter }));
vi.mock('./faces', () => ({ warmFaces: vi.fn() }));
vi.mock('./opfs', () => ({ diskFile: probe.diskFile }));
vi.mock('./audio', () => ({ AudioWindowMix: class { dispose() { /* no audio opened */ } }, soundEntries: () => [] }));

import { createImageClip, createProject } from '../core/defaults';
import { insertMain } from '../core/timeline';
import type { Asset } from '../core/types';
import { exportProject } from './exporter';

it('cancels the export while the shared cutout model is still preparing', async () => {
  const p = createProject('Cutout', '16:9');
  const asset: Asset = { kind: 'image', id: 'photo', name: 'photo', mime: 'image/png', size: 1, width: 720, height: 480, duration: 0, hasAudio: false };
  p.assets[asset.id] = asset;
  insertMain(p, { ...createImageClip(asset), removeBg: true }, 0);
  let finishWarmup!: () => void;
  const sharedModel = new Promise<void>((resolve) => { finishWarmup = resolve; });
  probe.warmSegmenter.mockReturnValue(sharedModel);
  const controller = new AbortController();
  let errorName: string | undefined;
  const result = exportProject(p, { resolution: 720, fps: 30, quality: 'standard' }, vi.fn(), controller.signal)
    .catch((error: Error) => { errorName = error.name; });
  try {
    await vi.waitFor(() => expect(probe.warmSegmenter).toHaveBeenCalledTimes(1));
    controller.abort();
    // Drain the abort microtasks while the model is still pending.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect({
      errorName,
      fileOpened: probe.diskFile.mock.calls.length,
      writerLocked: probe.writable.locked,
      liveRenderers: probe.state.renderers,
    }).toEqual({ errorName: 'AbortError', fileOpened: 0, writerLocked: false, liveRenderers: 0 });
  } finally {
    finishWarmup();
    await sharedModel;
    await result;
  }
  expect(probe.start).not.toHaveBeenCalled();
});
