import { describe, expect, it } from 'vitest';
import { createProject, createVideoClip } from '../core/defaults';
import type { Asset, VideoClip } from '../core/types';
import { cleanAvcPacket, originalAvcAsset } from './originalAvc';

const video: Asset = {
  id: 'media', kind: 'video', mime: 'video/mp4', name: 'compact.mp4', codec: 'avc',
  size: 400_000, width: 1920, height: 1080, fps: 30, duration: 3, hasAudio: true,
};

function project() {
  const p = createProject('Example', '16:9');
  const clip = createVideoClip(video);
  p.assets[video.id] = { ...video };
  p.tracks[0].clips.push(clip);
  return { p, clip };
}

describe('original AVC eligibility', () => {
  it('keeps the original picture even when the audio mix was edited', () => {
    const { p, clip } = project();
    clip.volume = 0.4;
    clip.fadeIn = 0.25;
    expect(originalAvcAsset(p, 1920, 1080, 30)).toEqual(video);
  });

  it.each([
    { in: 1 }, { start: 1 }, { speed: 2 }, { duration: 2 },
    { crop: { x: 0.1, y: 0, w: 0.9, h: 1 } }, { flipX: true },
    { privacy: { areas: [], faces: true, style: 'blur' } },
  ] satisfies Partial<VideoClip>[])('renders the composition when a visual edit was made (%o)', edit => {
    const { p, clip } = project();
    Object.assign(clip, edit);
    expect(originalAvcAsset(p, 1920, 1080, 30)).toBeUndefined();
  });

  it('renders when size, rate or source bitrate is unsuitable', () => {
    const { p } = project();
    expect(originalAvcAsset(p, 1280, 720, 30)).toBeUndefined();
    expect(originalAvcAsset(p, 1920, 1080, 60)).toBeUndefined();
    p.assets[video.id].size = 2_000_000;
    expect(originalAvcAsset(p, 1920, 1080, 30)).toBeUndefined();
  });
});

const idr = [0, 0, 0, 2, 0x65, 0x80];
const userData = [0, 0, 0, 20, 6, 5, 16, ...Array<number>(16).fill(42), 0x80];

describe('original AVC packet sanitization', () => {
  it('drops private encoder or camera SEI without changing the coded slice', () => {
    expect(cleanAvcPacket(Uint8Array.from([...userData, ...idr]), true)).toEqual(Uint8Array.from(idr));
  });

  it('rejects unknown SEI, truncated slices and a sync sample without an IDR', () => {
    const registered = [...userData];
    registered[5] = 4;
    expect(cleanAvcPacket(Uint8Array.from([...registered, ...idr]), true)).toBeUndefined();
    expect(cleanAvcPacket(Uint8Array.from(idr.slice(0, -1)), true)).toBeUndefined();
    expect(cleanAvcPacket(Uint8Array.from([0, 0, 0, 2, 0x61, 0x80]), true)).toBeUndefined();
  });
});
