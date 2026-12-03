import { expect, it } from 'vitest';
import { createImageClip, createProject, createVideoClip } from './defaults';
import { seedOf } from './effects';
import { buildFrame } from './frame';
import { toBase64 } from './lut';
import { dropDamagedClips, repairBackup } from './restore';
import type { Asset, Look } from './types';

it.each(['image', 'video'] as const)('keeps every %s Look field through restore and frame construction', (kind) => {
  const asset: Asset = { id: 'asset', kind, name: 'Clip', mime: kind === 'image' ? 'image/png' : 'video/mp4', size: 1, duration: kind === 'image' ? 0 : 3, width: 100, height: 100, hasAudio: false };
  const p = createProject('Look', '9:16');
  p.assets[asset.id] = asset;
  const lut = { name: 'LUT', size: 2, data: toBase64(new Uint8Array(24)) };
  p.luts = { color: lut };
  const c = kind === 'image' ? createImageClip(asset, 0, 3) : createVideoClip(asset);
  const look = {
    adjust: { ...c.adjust, exposure: 0.2, saturation: 0.1 },
    filter: { id: 'vivid', intensity: 0.5 },
    chroma: { enabled: true, color: '#00ff00', similarity: 0.4, smoothness: 0.2 },
    crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.6 },
    mask: { shape: 'circle', x: 0.4, y: 0.5, w: 0.6, h: 0.7, rotation: 10, feather: 0.1, roundness: 0.2, invert: true },
    effect: { id: 'vhs', amount: 0.25 },
    lut: { id: 'color', intensity: 0.75 },
    privacy: { faces: true, areas: [{ x: { v: 0.25 }, y: { v: 0.6 }, w: 0.15, h: 0.2 }], style: 'pixelate' },
    removeBg: true,
    flipX: true,
    flipY: true,
  } satisfies Required<Look>;
  Object.assign(c, look);
  p.tracks[0].clips.push(c);

  const before = structuredClone(p);
  expect(repairBackup(p)).toBe(0);
  expect(p).toEqual(before);

  const [layer] = buildFrame(p, 0.5).layers;
  expect(layer).toMatchObject({
    chroma: look.chroma,
    crop: look.crop,
    mask: look.mask,
    fx: { code: 2, amount: 0.25, time: 0.5, seed: seedOf(c.id) },
    lut: { id: 'color', lut, intensity: 0.75 },
    privacy: { faces: true, pixelate: true, areas: [[0.25, 0.6, 0.15, 0.2]] },
    removeBg: true,
    flip: [1, 1],
  });
  expect(layer.adjust?.exposure).toBe(0.2);
  expect(layer.adjust?.saturation).toBeCloseTo(0.275);
  expect(layer.adjust?.contrast).toBeCloseTo(0.06);

  c.flipX = false;
  expect(buildFrame(p, 0.5).layers[0].flip).toEqual([0, 1]);
  c.flipX = true;
  c.flipY = false;
  expect(buildFrame(p, 0.5).layers[0].flip).toEqual([1, 0]);

  c.lut = { id: 'missing', intensity: 0.75 };
  expect(dropDamagedClips(p)).toBe(0);
  expect(c.lut).toEqual({ id: 'missing', intensity: 0.75 });
  expect(repairBackup(p)).toBe(0);
  expect(c.lut).toBeUndefined();
  expect(buildFrame(p, 0.5).layers[0].lut).toBeNull();
});

it('projects canvas fill and the optional blurred layer for the shared frame', () => {
  const p = createProject('Background', '9:16');
  const asset: Asset = { id: 'photo', kind: 'image', name: 'Photo', mime: 'image/png', size: 1, duration: 0, width: 100, height: 100, hasAudio: false };
  p.assets[asset.id] = asset;
  p.tracks[0].clips.push(createImageClip(asset, 0, 3));
  p.settings.background = { mode: 'color', color: '#123456' };
  const color = buildFrame(p, 0.5);
  expect(color.background).toBe('#123456');
  expect(color.layers.map(({ id }) => id)).not.toContain('__bg');

  p.settings.background.mode = 'blur';
  const blur = buildFrame(p, 0.5);
  expect(blur.background).toBe('#123456');
  expect(blur.layers[0]).toMatchObject({ id: '__bg', fit: 'cover', blur: true, selectable: false });
  expect(blur.layers.slice(1)).toEqual(color.layers);
});
