import { describe, expect, it, vi } from 'vitest';
import { createProject, createVideoClip } from '../core/defaults';
import type { Asset, VideoClip } from '../core/types';
import { cleanAvcPacket, originalAvcAsset, tryOriginalAvc } from './originalAvc';

const { openReader, openInput } = vi.hoisted(() => ({ openReader: vi.fn(), openInput: vi.fn() }));
vi.mock('../storage/db', () => ({ openReader, openMedia: openReader }));
vi.mock('./source', () => ({ openInput }));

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

  it('keeps the previous duration limit unless the caller opts in', () => {
    const { p, clip } = project();
    const asset = p.assets[video.id];
    asset.duration = clip.duration = 30;
    expect(originalAvcAsset(p, 1920, 1080, 30)).toBe(asset);

    asset.duration = clip.duration = 36;
    expect(originalAvcAsset(p, 1920, 1080, 30)).toBeUndefined();
    expect(originalAvcAsset(p, 1920, 1080, 30, true)).toBe(asset);
  });

  it('bounds the copy by sample count and source size at a low bitrate', () => {
    const { p, clip } = project();
    const asset = p.assets[video.id];
    asset.duration = clip.duration = 600;
    asset.size = 64 * 2 ** 20;
    expect(originalAvcAsset(p, 1920, 1080, 30, true)).toBe(asset);

    asset.duration = clip.duration = 18_001 / 30;
    expect(originalAvcAsset(p, 1920, 1080, 30, true)).toBeUndefined();

    asset.duration = clip.duration = 600;
    asset.size++;
    expect(originalAvcAsset(p, 1920, 1080, 30, true)).toBeUndefined();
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

function box(type: string, ...fields: Buffer[]): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(8 + fields.reduce((length, part) => length + part.length, 0));
  return Buffer.concat([size, Buffer.from(type), ...fields]);
}

it.each([false, true])('checks a chunked MP4 index for clean aperture before demuxing (clap=%s)', async (aperture) => {
  const { p } = project();
  const color = box('colr', Buffer.from('nclx'), Buffer.from([0, 1, 0, 1, 0, 1, 0]));
  const fields = [box('avcC'), color];
  if (aperture) fields.push(box('clap'));
  const entry = box('avc1', Buffer.alloc(78), ...fields);
  const descriptions = box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry);
  const handler = box('hdlr', Buffer.alloc(8), Buffer.from('vide'));
  const movie = box('moov', box('trak', box('mdia', handler, box('minf', box('stbl', descriptions)))));
  const bytes = Buffer.concat([Buffer.alloc(7), box('mdat', Buffer.alloc(32)), movie]);
  const reader = {
    assetId: video.id, size: bytes.length - 7, type: 'video/mp4',
    read: vi.fn(async (start: number, end: number) => bytes.subarray(start + 7, end + 7)),
  };
  p.assets[video.id].size = reader.size;
  openReader.mockResolvedValueOnce(reader);
  const dispose = vi.fn();
  openInput.mockReset().mockResolvedValueOnce({ getVideoTracks: async () => [], dispose });

  await expect(tryOriginalAvc(p, 1920, 1080, 30)).resolves.toBeUndefined();
  expect(reader.read.mock.calls).toEqual([[0, 8], [40, 48], [48, reader.size]]);
  if (aperture) expect(openInput).not.toHaveBeenCalled();
  else {
    expect(openInput).toHaveBeenCalledExactlyOnceWith(reader);
    expect(dispose).toHaveBeenCalledOnce();
  }
});

it('stops probing a file filled with tiny top-level boxes', async () => {
  const { p } = project();
  const header = box('free');
  const size = header.length * 1000;
  p.assets[video.id].size = size;
  const read = vi.fn(async () => header);
  openReader.mockResolvedValueOnce({ size, read });
  openInput.mockReset();

  await expect(tryOriginalAvc(p, 1920, 1080, 30)).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledTimes(128);
  expect(openInput).not.toHaveBeenCalled();
});
