import { expect, it } from 'vitest';
import { createAudioClip } from './defaults';
import { expectedAudioKey, soundAssetId, sourceSpan, timelineTimeOf } from './timeline';
import type { Asset } from './types';

const source: Asset = {
  id: 'source', kind: 'audio', name: 'voice.wav', mime: 'audio/wav', size: 20,
  duration: 20, width: 0, height: 0, hasAudio: true,
};
const clip = () => ({ ...createAudioClip(source, 8), duration: 4, in: 3, speed: 2 });
const ramp = () => ({ ...clip(), curve: [0.5, 2] });

it('maps source samples on a trimmed 2× clip to their timeline positions', () => {
  expect(timelineTimeOf(clip(), 6)).toBe(9.5);
});

it('places curved audio preroll using the rate at the leading edge', () => {
  const c = ramp();
  expect(timelineTimeOf(c, c.in - 1.5)).toBeCloseTo(6.5, 8);
});

it('places curved audio after the end using the rate at the trailing edge', () => {
  const c = ramp();
  expect(timelineTimeOf(c, c.in + sourceSpan(c) + 2.5)).toBeCloseTo(12.625, 8);
});

it('selects a derived audio file only while it matches the current voice setting', () => {
  const robot = { ...clip(), speed: 1, voice: 'robot' as const };
  const processed = { ...robot, audioAssetId: 'robot-output', audioKey: expectedAudioKey(robot) };
  expect(soundAssetId(processed)).toBe('robot-output');
  expect(soundAssetId({ ...processed, voice: 'deep' })).toBe(source.id);
  expect(soundAssetId({ ...processed, voice: undefined })).toBe(source.id);
});
