import { describe, expect, it } from 'vitest';
import { evalAnim } from './anim';
import { createAudioClip, createImageClip, createProject, createTextClip } from './defaults';
import { toBase64 } from './lut';
import { dropDamagedClips, repairBackup } from './restore';
import type { Asset, Project } from './types';

const photo: Asset = { id: 'a1', kind: 'image', name: 'p.png', mime: 'image/png', size: 1, duration: 0, width: 100, height: 100, hasAudio: false } as Asset;

function project(): Project {
  const p = createProject('Test', '9:16');
  p.assets[photo.id] = photo;
  p.tracks[0].clips.push(createImageClip(photo, 0, 3), createImageClip(photo, 3, 3));
  p.tracks.push({ id: 'o', kind: 'overlay', clips: [createTextClip(0, 'Hi')] });
  return p;
}

describe('dropDamagedClips (a backup is not trusted)', () => {
  it('keeps a whole project as it is', () => {
    const p = project(), before = JSON.stringify(p);
    expect(dropDamagedClips(p)).toBe(0);
    expect(JSON.stringify(p)).toBe(before);
  });

  it('keeps the generated word fitting opt-in without enabling it for other titles', () => {
    const p = project();
    const [legacy] = p.tracks[1].clips;
    const generated = Object.assign(createTextClip(1, 'Видеоредактор'), { fitLongWords: true as const });
    const invalid = Object.assign(createTextClip(2, 'Invalid flag'), { fitLongWords: 'true' as unknown as true });
    p.tracks[1].clips.push(generated, invalid);
    expect(dropDamagedClips(p)).toBe(0);
    expect(generated.fitLongWords).toBe(true);
    expect(legacy).not.toHaveProperty('fitLongWords');
    expect(invalid).not.toHaveProperty('fitLongWords');
  });

  it('leaves out clips with impossible times, unknown kinds and missing parts, and counts them', () => {
    const p = project();
    const main = p.tracks[0].clips as unknown as Record<string, unknown>[];
    main[0].duration = -5;
    delete main[1].start;
    main.push({ kind: 'hologram', id: 'h' }, null as never, { ...main[1], start: 0, duration: Number.NaN } as never);
    const text = p.tracks[1].clips[0] as unknown as Record<string, unknown>;
    text.style = null;
    expect(dropDamagedClips(p)).toBe(6);
    expect(p.tracks.every((t) => t.clips.length === 0)).toBe(true);
  });

  it('leaves out a track of an unknown kind with its clips, and a clip without its look', () => {
    const p = project();
    p.tracks.push({ id: 'x', kind: 'text' as never, clips: [createTextClip(0, 'A'), createTextClip(1, 'B')] });
    delete (p.tracks[0].clips[0] as unknown as Record<string, unknown>).adjust;
    expect(dropDamagedClips(p)).toBe(3);
    expect(p.tracks.map((t) => t.kind)).toEqual(['main', 'overlay']);
    expect(p.tracks[0].clips).toHaveLength(1);
  });
});

describe('repairBackup (the rest of a backup is not trusted either)', () => {
  const lut = (size: number, bytes = size ** 3 * 3) => ({ name: 'L', size, data: toBase64(new Uint8Array(bytes)) });

  it('keeps a whole project as it is, with a LUT and a font', () => {
    const p = project();
    p.luts = { good: lut(2) };
    p.fonts = { f: { name: 'Mine', blobId: 'b' } };
    (p.tracks[0].clips[0] as { lut?: unknown }).lut = { id: 'good', intensity: 0.5 };
    const before = JSON.stringify(p);
    expect(repairBackup(p)).toBe(0);
    expect(JSON.stringify(p)).toBe(before);
  });

  it('restores motion from valid keyframes stored out of chronological order', () => {
    const p = project();
    const clip = createImageClip(photo, 0, 3);
    const first = { t: 0, v: 0, e: 'linear' } as const;
    const middle = { t: 1, v: 10, e: 'in' } as const;
    const last = { t: 2, v: 20, e: 'hold' } as const;
    const unordered = [last, first, middle];
    const ordered = [first, middle, last];
    clip.transform.x.k = unordered;
    clip.transform.y.k = ordered;
    p.tracks[0].clips = [clip];

    expect(repairBackup(p)).toBe(0);
    expect(evalAnim(clip.transform.x, 0.5), 'the clip moves between its first two keyframes').toBe(5);
    expect(evalAnim(clip.transform.x, 1.5)).toBe(12.5);
    expect(clip.transform.x.k).toEqual(ordered);
    expect(unordered).toEqual([last, first, middle]);
    expect(clip.transform.y.k).toBe(ordered);
  });

  it('preserves valid outlines and copy offsets, including zero and false', () => {
    const p = project();
    const clip = createTextClip(0, 'Outline and copies');
    Object.assign(clip.style, {
      stroke: { color: '#222222', width: 0 },
      outline2: { color: '#333333', width: 0.1 },
      copies: [
        { color: '#333333', x: -0.5, y: 0, depth: false },
        { color: '#444444', x: 0, y: 0.5, depth: true },
        { color: '#555555', x: 0.25, y: -0.25 },
      ],
    });
    p.tracks[1].clips = [clip];
    const before = JSON.stringify(p);

    expect(repairBackup(p)).toBe(0);
    expect(JSON.stringify(p)).toBe(before);
  });

  it('discards a broken outline and broken copies while keeping the text and usable copy fields', () => {
    const p = project();
    const clip = createTextClip(0, 'Keep this text');
    const noCopies = createTextClip(0, 'Keep this too');
    Object.assign(clip.style, {
      stroke: { color: '#222222', width: '0.1' },
      outline2: { color: null, width: 0.1 },
      copies: [
        null,
        { color: '#333333', x: 0.1, y: '0.2' },
        { color: 123, x: 0.1, y: 0 },
        { color: '#444444', x: 0, y: -0.2, depth: 'true' },
        { color: '#555555', x: -0.3, y: 0, depth: false },
      ],
    });
    Object.assign(noCopies.style, { copies: { color: '#333333', x: 0, y: 0 } });
    p.tracks[1].clips = [clip, noCopies];

    expect(repairBackup(p)).toBe(0);
    expect(p.tracks[1].clips.map((item) => item.id)).toEqual([clip.id, noCopies.id]);
    expect(clip.text).toBe('Keep this text');
    expect(clip.style.stroke).toBeNull();
    expect(clip.style).not.toHaveProperty('outline2');
    expect(clip.style.copies).toEqual([
      { color: '#444444', x: 0, y: -0.2 },
      { color: '#555555', x: -0.3, y: 0, depth: false },
    ]);
    expect(noCopies.style).not.toHaveProperty('copies');
  });

  it('keeps the audio when a restored voice effect is unknown', () => {
    const p = project();
    const audio: Asset = { ...photo, id: 'audio', kind: 'audio', width: 0, height: 0, duration: 8, hasAudio: true };
    p.assets[audio.id] = audio;
    const known = createAudioClip(audio);
    const unknown = createAudioClip(audio);
    known.voice = 'robot';
    Object.assign(unknown, { voice: 'unrecognized-effect' });
    p.tracks.push({ id: 'sound', kind: 'audio', clips: [known, unknown] });

    expect(repairBackup(p)).toBe(0);
    expect(p.tracks.at(-1)?.clips).toEqual([known, unknown]);
    expect(known.voice).toBe('robot');
    expect(unknown).not.toHaveProperty('voice');
  });

  it('preserves an explicit frame-rate choice and discards a malformed flag', () => {
    const valid = project();
    Object.assign(valid.settings, { fps: 30, fpsSet: true });
    repairBackup(valid);
    expect(valid.settings.fpsSet).toBe(true);

    const malformed = project();
    Object.assign(malformed.settings, { fps: 30, fpsSet: 'true' });
    repairBackup(malformed);
    expect(malformed.settings).not.toHaveProperty('fpsSet');
  });

  it('keeps a text background but discards a non-boolean per-line setting', () => {
    const p = project();
    const clip = createTextClip(0, 'First line\nSecond line');
    Object.assign(clip.style, {
      background: { color: '#222222', opacity: 0.8, padding: 0.2, radius: 0.3, lines: 'false' },
    });
    p.tracks[1].clips = [clip];

    expect(repairBackup(p)).toBe(0);
    expect(p.tracks[1].clips).toHaveLength(1);
    expect(clip.style.background).toEqual({ color: '#222222', opacity: 0.8, padding: 0.2, radius: 0.3 });
  });

  it('makes the canvas one the app can make', () => {
    const p = project();
    Object.assign(p.settings, { aspect: '7:3', width: 100_000, height: -1, fps: 0, background: { mode: 'disco', color: 'url(x)' } });
    repairBackup(p);
    expect(p.settings).toEqual({ aspect: '9:16', width: 1080, height: 1920, fps: 30, background: { mode: 'color', color: '#000000' } });
  });

  it('leaves out LUTs that do not decode or do not fit their size, and the looks that point at them', () => {
    const p = project();
    p.luts = { bad: { name: 'x', size: 33, data: 'not base64 at all!' }, short: lut(4, 10), huge: lut(65), good: lut(3) };
    const [a, b] = p.tracks[0].clips as { lut?: unknown }[];
    a.lut = { id: 'bad', intensity: 1 };
    b.lut = { id: 'good', intensity: Number.NaN };
    expect(repairBackup(p)).toBe(3);
    expect(Object.keys(p.luts)).toEqual(['good']);
    expect(a.lut).toBeUndefined();
    expect(b.lut).toBeUndefined();
  });

  it('discards a damaged beat grid while retaining the audio and other valid beat grids', () => {
    const p = project();
    const audio = { ...photo, kind: 'audio' as const, width: 0, height: 0, duration: 8, hasAudio: true };
    p.assets.valid = { ...audio, id: 'valid', beats: { bpm: 120, times: [0.5, 1] } };
    p.assets.damaged = { ...audio, id: 'damaged', beats: { bpm: 120, times: [0.5, null] as never } };

    expect(repairBackup(p)).toBe(0);
    expect(p.assets.valid.beats).toEqual({ bpm: 120, times: [0.5, 1] });
    expect(p.assets.damaged).toMatchObject({ id: 'damaged', kind: 'audio', duration: 8 });
    expect(p.assets.damaged.beats).toBeUndefined();
  });

  it('leaves out media with impossible numbers (their clips go with them later) and fonts without a file', () => {
    const p = project();
    p.assets.v = { ...photo, id: 'v', kind: 'video', duration: -1 };
    p.assets.z = { ...photo, id: 'z', width: 0 };
    p.assets.w = { ...photo, id: 'other' };
    p.fonts = { f: { name: 'Mine' } as never };
    repairBackup(p);
    expect(Object.keys(p.assets)).toEqual([photo.id]);
    expect(p.fonts).toEqual({});
  });
});
