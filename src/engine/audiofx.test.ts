// A clip whose file has no sound has no sound to process (SW-D-1). Its settings still ask for some: natural pitch is on
// by default, so 2× on a screen recording asked for a pitch-kept copy of nothing, and the export failed with
// "This clip has no sound" on both engines.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { prepareClipSound as Prepare } from './audiofx';
import { soundAssetId } from '../core/timeline';
import type { Asset, Project, VideoClip } from '../core/types';

let prepareClipSound: typeof Prepare;
beforeAll(async () => {
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return null; } });
  vi.stubGlobal('self', globalThis);
  ({ prepareClipSound } = await import('./audiofx'));
}, 120_000); // the engine's imports take seconds to load on a busy Mac

const silent: Asset = { id: 'a1', kind: 'video', name: 'screen.mp4', duration: 4, width: 640, height: 360, hasAudio: false } as Asset;
const clip = (over: Partial<VideoClip>): VideoClip => ({
  kind: 'video', id: 'c1', assetId: 'a1', start: 0, duration: 2, in: 0, speed: 2, volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
  ...over,
} as VideoClip);
const project = { assets: { a1: silent }, tracks: [] } as unknown as Project;

describe('sound settings on a clip without sound', () => {
  for (const [name, over] of [
    ['2× with natural pitch (the default)', {}],
    ['enhance voice', { speed: 1, enhance: true }],
    ['noise reduction', { speed: 1, denoise: true }],
    ['a voice effect at 1.5×', { speed: 1.5, voice: 'robot' }],
  ] as const) {
    it(`${name}: nothing to make, no error`, async () => {
      const r = await prepareClipSound(project, clip(over as Partial<VideoClip>), () => undefined, new AbortController().signal);
      expect(r.assetId).toBeNull();
      expect(r.created).toEqual([]);
    });
  }
});

it('selects the cached sound matching the key for fixed speed and for a speed curve', async () => {
  const playable = { ...silent, hasAudio: true, derived: { sync: 2, denoise: 'clean', pitch: { dp2: 'pitched' } } };
  const p = { ...project, assets: {
    a1: playable,
    clean: { ...playable, id: 'clean' },
    pitched: { ...playable, id: 'pitched' },
  } };
  const prepare = (over: Partial<VideoClip>) =>
    prepareClipSound(p, clip({ denoise: true, ...over }), () => undefined, new AbortController().signal);

  await expect(prepare({})).resolves.toMatchObject({ key: 'dp2~2', assetId: 'pitched', created: [] });
  await expect(prepare({ curve: [0.75, 1.25] })).resolves.toMatchObject({ key: 'd~3', assetId: 'clean', created: [], derived: { sync: 2 } });

  const saved = clip({ denoise: true, speed: 1, audioKey: 'd~2', audioAssetId: 'pitched' });
  expect(soundAssetId(saved)).toBe(saved.assetId);
  const repaired = await prepare({ speed: 1 });
  expect(repaired).toMatchObject({ key: 'd~3', assetId: 'clean', created: [], derived: { sync: 2, pitch: { dp2: 'pitched' } } });
  expect(soundAssetId({ ...saved, audioKey: repaired.key, audioAssetId: repaired.assetId! })).toBe('clean');
});
