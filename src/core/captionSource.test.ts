import { describe, expect, it } from 'vitest';
import { captionSource } from './captions';
import { createAudioClip, createProject, createVideoClip } from './defaults';
import { buildTemplate } from './templates';
import { SOUND_SYNC, expectedAudioKey, soundAssetId } from './timeline';
import type { Asset, AudioClip, Project } from './types';

const asset = (id: string, extra: Partial<Asset> = {}): Asset => ({
  id, kind: 'audio', name: id, mime: 'audio/mp4', size: 1, duration: 10, width: 0, height: 0, hasAudio: true, ...extra,
});

/** A talking video on the main track and the given clips on an audio track. */
function project(assets: Asset[], clips: (p: Project) => AudioClip[]): Project {
  const p = createProject('t', '9:16', 0);
  const video = asset('talk', { kind: 'video', mime: 'video/mp4', width: 720, height: 1280 });
  p.assets = Object.fromEntries([video, ...assets].map((a) => [a.id, a]));
  p.tracks[0].clips.push(createVideoClip(video));
  p.tracks.push({ id: 'aud', kind: 'audio', clips: clips(p) });
  return p;
}
const heard = (p: Project) => captionSource(p).tracks.flatMap((t) => t.clips.map((c) => (c.kind === 'audio' || c.kind === 'video' ? c.assetId : '')));

describe('what captions listen to (v1.4.1)', () => {
  it('leaves out library music, ducked music and guide tracks; keeps the voice', () => {
    const lib = asset('lib', { library: { id: 'x', title: 'Calm', artist: 'A', license: 'CC0', licenseUrl: '', source: '' } });
    const song = asset('song'), guide = asset('trend'), voice = asset('voiceover');
    const p = project([lib, song, guide, voice], (q) => [
      createAudioClip(q.assets.lib),
      { ...createAudioClip(q.assets.song), duck: 0.7 },
      { ...createAudioClip(q.assets.trend), guide: true },
      createAudioClip(q.assets.voiceover),
    ]);
    expect(heard(p)).toEqual(['talk', 'voiceover']);
    expect(p.tracks[1].clips).toHaveLength(4); // the project itself is untouched
  });

  it('keeps template music out of recognition after ducking is turned off', () => {
    const p = createProject('Template', '9:16');
    const video = asset('talk', { kind: 'video', mime: 'video/mp4', width: 720, height: 1280 });
    const music = asset('backing');
    p.assets = { talk: video, backing: music };
    buildTemplate(p, 'vlog', [video], music);
    const track = p.tracks.find((t) => t.kind === 'audio')!;
    const clip = track.clips[0] as AudioClip;
    clip.duck = 0;
    expect(captionSource(p).tracks.find((t) => t.kind === 'audio')?.clips).toEqual([]);
    expect(track.clips).toEqual([clip]);
    expect(clip.duck).toBe(0);
  });

  it('keeps music when the only other source merely touches the requested part', () => {
    const music = asset('music', { duration: 12 });
    const p = project([music], () => [{ ...createAudioClip(music), duck: 0.5 }]);
    expect(heard(p)).toEqual(['talk']);
    expect(captionSource(p, [[10, 12]])).toBe(p);
    expect(captionSource(p, [[9, 12]]).tracks[1].clips).toEqual([]);
  });

  it('keeps narration before voice effects and excludes generated SFX, regardless of the imported file name', () => {
    const voice = asset('voiceover', { derived: { denoise: 'clean', sync: SOUND_SYNC } });
    const chime = asset('effect', { name: 'Chime.wav', soundEffect: true });
    const sameName = asset('picked', { name: 'Chime.wav' });
    const p = project([voice, chime, sameName, asset('clean'), asset('robot')], (q) => {
      const fx: AudioClip = { ...createAudioClip(q.assets.voiceover), denoise: true, speed: 1.5, voice: 'robot', audioAssetId: 'robot' };
      fx.audioKey = expectedAudioKey(fx);
      return [fx, createAudioClip(q.assets.effect), createAudioClip(q.assets.picked)];
    });
    const before = JSON.stringify(p);
    const clips = captionSource(p).tracks[1].clips as AudioClip[];
    expect(clips.map((clip) => soundAssetId(clip, p))).toEqual(['clean', 'picked']);
    expect(clips[0]).toMatchObject({ speed: 1.5, start: 0, duration: 10, volume: 1 });
    expect(soundAssetId(p.tracks[1].clips[0] as AudioClip)).toBe('robot');
    expect(JSON.stringify(p)).toBe(before);
  });

  it('excludes a generated effect and guide even when the remaining music is the only audible source', () => {
    const p = project([asset('music'), asset('effect', { soundEffect: true }), asset('guide')], (q) => [
      { ...createAudioClip(q.assets.music), duck: 0.5 },
      createAudioClip(q.assets.effect),
      { ...createAudioClip(q.assets.guide), guide: true },
    ]);
    p.tracks[0].muted = true;
    expect(heard(p)).toEqual(['talk', 'music']);
    expect(captionSource(p).tracks[0].muted).toBe(true);
  });

  it('returns the same project when there is no background sound', () => {
    const p = project([asset('voiceover')], (q) => [createAudioClip(q.assets.voiceover)]);
    expect(captionSource(p)).toBe(p);
  });

  it('keeps the whole mix when the music is all there is to hear (a muted video under a song)', () => {
    const p = project([asset('song')], (q) => [{ ...createAudioClip(q.assets.song), duck: 0.5 }]);
    const video = p.tracks[0].clips[0];
    if (video.kind === 'video') video.muted = true;
    expect(captionSource(p)).toBe(p);
  });
});
