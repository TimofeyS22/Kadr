import { expect, it } from 'vitest';
import { createAudioClip, createCaptionClip, createProject, createVideoClip } from './defaults';
import { buildFrame } from './frame';
import { CAPTION_PRESETS } from './presets';
import { repairBackup } from './restore';
import { mainTrack, rateAt } from './timeline';
import type { Asset } from './types';

const sound: Asset = { id: 'voice', kind: 'audio', name: 'voice.m4a', mime: 'audio/mp4', size: 64, duration: 4, width: 0, height: 0, hasAudio: true };

it('restores a muted audio track without making its recording audible', () => {
  const project = createProject('Voice edit', '9:16');
  project.assets[sound.id] = { ...sound };
  const clip = createAudioClip(sound);
  project.tracks.push({ id: 'recordings', kind: 'audio', muted: true, clips: [clip] });

  expect(repairBackup(project)).toBe(0);
  expect(project.tracks.find((track) => track.id === 'recordings')).toMatchObject({ muted: true, clips: [{ id: clip.id, assetId: sound.id }] });
});

it('restores both ends of a two-point video speed ramp', () => {
  const project = createProject('Ramped shot', '9:16');
  const asset: Asset = { id: 'shot', kind: 'video', name: 'shot.mp4', mime: 'video/mp4', size: 160, duration: 10, width: 720, height: 1280, hasAudio: false };
  project.assets[asset.id] = asset;
  mainTrack(project).clips.push({ ...createVideoClip(asset), duration: 4, in: 1, curve: [0.5, 2] });

  expect(repairBackup(project)).toBe(0);
  const [clip] = mainTrack(project).clips;
  if (clip?.kind !== 'video') throw new Error('The restored shot is missing');
  expect(rateAt(clip, 0)).toBeCloseTo(0.5);
  expect(rateAt(clip, 4)).toBeCloseTo(2);
});

it('restores the chosen active-word color on timed captions', () => {
  const project = createProject('Subtitles', '9:16');
  const clip = createCaptionClip([
    { text: 'Keep', t0: 1, t1: 1.4 }, { text: 'speaking', t0: 1.4, t1: 1.9 },
  ], { ...CAPTION_PRESETS[0], highlight: '#07d9bc' });
  project.tracks.push({ id: 'captions', kind: 'overlay', clips: [clip] });

  expect(repairBackup(project)).toBe(0);
  const frame = buildFrame(project, 1.2);
  expect(frame.layers.map((layer) => layer.source)).toContainEqual(expect.objectContaining({
    kind: 'caption', words: ['Keep', 'speaking'], active: 0, clip: expect.objectContaining({ highlight: '#07d9bc' }),
  }));
});

it('drops a frozen audio clip while retaining its source and the playable clip beside it', () => {
  const project = createProject('Trimmed recording', '9:16');
  project.assets[sound.id] = { ...sound };
  const valid = createAudioClip(sound, 4);
  project.tracks.push({ id: 'recordings', kind: 'audio', clips: [{ ...createAudioClip(sound), speed: 0 }, valid] });

  expect(repairBackup(project)).toBe(1);
  expect(project.assets[sound.id]).toMatchObject({ duration: 4, hasAudio: true });
  expect(project.tracks.find((track) => track.id === 'recordings')?.clips).toEqual([valid]);
});
