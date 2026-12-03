import { expect, it } from 'vitest';
import { evalAnim } from './anim';
import { createAudioClip, createCaptionClip, createImageClip, createProject } from './defaults';
import { CAPTION_PRESETS } from './presets';
import { repairBackup } from './restore';
import type { Asset } from './types';

const image: Asset = { id: 'photo', kind: 'image', name: 'Photo', mime: 'image/png', size: 1, duration: 0, width: 100, height: 100, hasAudio: false };
const audio: Asset = { id: 'sound', kind: 'audio', name: 'Sound', mime: 'audio/mp4', size: 1, duration: 5, width: 0, height: 0, hasAudio: true };

it('retains the chosen export rate and blurred canvas after restoring a backup', () => {
  const project = createProject('Canvas', '16:9');
  Object.assign(project.settings, { fps: 24, fpsSet: false, background: { mode: 'blur', color: '#123abc' } });

  expect(repairBackup(project)).toBe(0);
  expect(project.settings.fps).toBe(24);
  expect(project.settings.fpsSet).toBe(false);
  expect(project.settings.background, 'the restored canvas keeps its blurred background').toEqual({ mode: 'blur', color: '#123abc' });
});

it('restores audio while retaining zero and full ducking settings', () => {
  const project = createProject('Mix', '9:16');
  project.assets[audio.id] = { ...audio };
  const quiet = createAudioClip(audio), music = createAudioClip(audio, 5), malformed = createAudioClip(audio, 10);
  Object.assign(quiet, { volume: 0, muted: false, keepPitch: false, duck: 0 });
  music.duck = 1;
  Object.assign(malformed, { muted: 'false', guide: 'false', duck: 1.1, curve: [1, 0] });
  project.tracks.push({ id: 'audio', kind: 'audio', clips: [quiet, music, malformed] });

  expect(repairBackup(project)).toBe(0);
  expect(project.tracks.at(-1)?.clips).toHaveLength(3);
  expect(quiet).toMatchObject({ volume: 0, muted: false, keepPitch: false, duck: 0 });
  expect(music.duck, 'maximum ducking remains selected').toBe(1);
  expect(malformed.muted).toBe(false);
  expect(malformed).not.toHaveProperty('guide');
  expect(malformed).not.toHaveProperty('duck');
  expect(malformed).not.toHaveProperty('curve');
});

it('keeps usable privacy areas and discards a zero-width area', () => {
  const project = createProject('Privacy', '9:16');
  project.assets[image.id] = { ...image };
  const clip = createImageClip(image);
  const usable = { x: { v: 0 }, y: { v: 0.25 }, w: 0.2, h: 0.3 };
  clip.privacy = { faces: false, style: 'pixelate', areas: [{ ...usable, w: 0 }, usable] };
  project.tracks[0].clips.push(clip);

  expect(repairBackup(project)).toBe(0);
  expect(project.tracks[0].clips[0]?.id).toBe(clip.id);
  expect(clip.privacy?.areas, 'an unusable privacy area does not remove its usable neighbor').toEqual([usable]);
  expect(clip.privacy).toMatchObject({ faces: false, style: 'pixelate' });
});

it('retains a zero-duration caption word and drops a caption containing no usable words', () => {
  const project = createProject('Captions', '9:16');
  const valid = [{ t0: 0, t1: 0, text: 'Start' }, { t0: 0.5, t1: 1, text: 'here' }];
  const caption = createCaptionClip(valid, CAPTION_PRESETS[0]);
  const empty = createCaptionClip(valid, CAPTION_PRESETS[0]);
  Object.assign(caption, { wordsPerPage: 1, highlight: 12, reveal: 'false', words: [...caption.words, { t0: 1, t1: 0.5, text: 'broken' }] });
  empty.words = [{ t0: 1, t1: 0.5, text: 'broken' }];
  project.tracks.push({ id: 'captions', kind: 'overlay', clips: [caption, empty] });

  expect(repairBackup(project)).toBe(1);
  expect(project.tracks.at(-1)?.clips.map((clip) => clip.id)).toEqual([caption.id]);
  expect(caption.words, 'the first word remains on the original one-word page').toEqual(valid);
  expect(caption.wordsPerPage).toBe(1);
  expect(caption.highlight).toBeNull();
  expect(caption).not.toHaveProperty('reveal');
});

it('restores animation playback after discarding a broken keyframe', () => {
  const project = createProject('Animation', '9:16');
  project.assets[image.id] = { ...image };
  const clip = createImageClip(image);
  Object.assign(clip.transform.x, {
    k: [{ t: 2, v: 20 }, { t: 'broken', v: 30 }, { t: 0, v: 0, e: 'linear' }],
  });
  project.tracks[0].clips.push(clip);

  expect(repairBackup(project)).toBe(0);
  expect(clip.transform.x.k).toHaveLength(2);
  expect(evalAnim(clip.transform.x, 1), 'the restored clip interpolates between its retained keyframes').toBe(10);
});
