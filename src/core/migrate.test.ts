// A project saved by a newer Kadr, opened by an older one (V-239: after a rollback of the site, or in a tab that has not
// updated yet). Its fields from the newer format would be dropped by the next save, so it is refused, not migrated down.
import { describe, expect, it } from 'vitest';
import { createProject, defaultAdjust } from './defaults';
import { ProjectTooNew, migrateProject } from './migrate';
import { SCHEMA_VERSION, type Project } from './types';

describe('a project from a newer version (V-239)', () => {
  it('is refused with words a person can act on, and is left as it was', () => {
    const p = { ...createProject('Newer', '9:16'), version: SCHEMA_VERSION + 1, futureField: { kept: true } } as Project & { futureField: unknown };
    const before = JSON.stringify(p);
    expect(() => migrateProject(p)).toThrow(ProjectTooNew);
    expect(() => migrateProject(p)).toThrow(expect.objectContaining({
      name: 'ProjectTooNew',
      message: expect.stringMatching(/newer version.*reload.*open it again/i),
    }));
    expect(JSON.stringify(p), 'nothing is changed, the version least of all').toBe(before);
  });

  it('a project of this version or an earlier one still opens', () => {
    for (const version of [undefined, 1, SCHEMA_VERSION]) {
      const p = { ...createProject('Old', '9:16'), version } as unknown as Project;
      expect(() => migrateProject(p)).not.toThrow();
      expect(p.version).toBe(SCHEMA_VERSION);
    }
  });
  it('opens a legacy project whose version was stored as text', () => {
    const p = { ...createProject('Legacy', '9:16'), version: String(SCHEMA_VERSION + 1) };
    // Only a numeric version can establish that the writer uses a future schema.
    expect(() => migrateProject(p as unknown as Project)).not.toThrow();
    expect(p.version).toBe(SCHEMA_VERSION);
  });
});

describe('projects that predate clip settings', () => {
  it('fills the settings needed to open each legacy clip kind and keeps its content', () => {
    const oldStyle = { font: 'inter', size: 0.06, color: '#ffffff' };
    const words = [{ t0: 0, t1: 1, text: 'Original' }];
    const tracks = [
      { id: 'main', kind: 'main', clips: [{ id: 'video', kind: 'video', assetId: 'movie', start: 0, duration: 2 }, { id: 'photo', kind: 'image', assetId: 'photo', start: 2, duration: 3 }] },
      { id: 'audio', kind: 'audio', clips: [{ id: 'sound', kind: 'audio', assetId: 'song', start: 0, duration: 5 }] },
      { id: 'overlay', kind: 'overlay', clips: [{ id: 'title', kind: 'text', text: 'Title', start: 0, duration: 2, style: { ...oldStyle } }, { id: 'captions', kind: 'caption', words, start: 1, duration: 1, style: { ...oldStyle } }] },
    ];
    const assets = {
      movie: { id: 'movie', kind: 'video', name: 'movie.mp4', mime: 'video/mp4', size: 1200, duration: 2, width: 720, height: 1280, hasAudio: true },
      photo: { id: 'photo', kind: 'image', name: 'photo.png', mime: 'image/png', size: 400, duration: 0, width: 720, height: 1280, hasAudio: false },
      song: { id: 'song', kind: 'audio', name: 'song.m4a', mime: 'audio/mp4', size: 800, duration: 5, width: 0, height: 0, hasAudio: true },
    };
    const beforeAssets = structuredClone(assets);
    const p = { ...createProject('Old', '9:16'), version: undefined, tracks, assets };
    migrateProject(p as unknown as Project);
    expect(p.version).toBe(SCHEMA_VERSION);
    expect(p.assets).toEqual(beforeAssets);

    const framing = { transform: { x: { v: 0 }, y: { v: 0 }, scale: { v: 1 }, rotation: { v: 0 }, opacity: { v: 1 } }, blend: 'normal' };
    const look = { filter: null, adjust: defaultAdjust(), chroma: { enabled: false, color: '#00ff00', similarity: 0.3, smoothness: 0.1 } };
    const sound = { in: 0, speed: 1, volume: 1, muted: false, fadeIn: 0, fadeOut: 0 };
    const style = { ...oldStyle, weight: 700, italic: false, align: 'center', stroke: null, background: null, shadow: false };
    const noAnimation = { type: 'none', duration: 0.3 };
    expect(tracks[0].clips).toEqual([
      { id: 'video', kind: 'video', assetId: 'movie', start: 0, duration: 2, ...framing, ...look, ...sound },
      { id: 'photo', kind: 'image', assetId: 'photo', start: 2, duration: 3, ...framing, ...look },
    ]);
    expect(tracks[1].clips).toEqual([{ id: 'sound', kind: 'audio', assetId: 'song', start: 0, duration: 5, ...sound }]);
    expect(tracks[2].clips).toEqual([
      { id: 'title', kind: 'text', text: 'Title', start: 0, duration: 2, ...framing, style, animIn: noAnimation, animOut: noAnimation },
      { id: 'captions', kind: 'caption', words: [{ t0: 0, t1: 1, text: 'Original' }], start: 1, duration: 1, ...framing, style, highlight: null, wordsPerPage: 4 },
    ]);
    const saved = structuredClone(p);
    migrateProject(p as unknown as Project);
    expect(p).toEqual(saved);
  });

  it('completes partial settings without overwriting user values, including zero and false', () => {
    const transform = { x: { v: -0.2 }, opacity: { v: 0 } };
    const video = {
      id: 'video', kind: 'video', assetId: 'movie', in: 3, speed: 2, volume: 0, muted: false, fadeIn: 0, fadeOut: 0.4,
      adjust: { exposure: 0, saturation: -0.4 }, chroma: { enabled: false, similarity: 0, smoothness: 0 },
      filter: { id: 'warm', intensity: 0 }, transform, blend: 'multiply',
    };
    const title = {
      kind: 'text', text: 'Keep me', animIn: { type: 'rise', duration: 0.5 },
      style: { font: 'inter', size: 0.05, color: '#eeffee', weight: 400, italic: false, align: 'left', stroke: null, background: null, shadow: false },
    };
    const caption = { kind: 'caption', words: [{ t0: 0, t1: 1, text: 'Keep me too' }], wordsPerPage: 1, highlight: '#ffcc00' };
    const p = { ...createProject('Old', '9:16'), tracks: [{ clips: [video, title, caption] }] };
    const before = structuredClone(p);
    migrateProject(p as unknown as Project);

    expect(p).toMatchObject(before);
    expect(video.adjust).toEqual({ ...defaultAdjust(), exposure: 0, saturation: -0.4 });
    expect(video.chroma).toEqual({ enabled: false, color: '#00ff00', similarity: 0, smoothness: 0 });
    expect(video.transform).toEqual({ x: { v: -0.2 }, y: { v: 0 }, scale: { v: 1 }, rotation: { v: 0 }, opacity: { v: 0 } });
    expect(title).toHaveProperty('animOut', { type: 'none', duration: 0.3 });
  });

  it('leaves malformed containers for backup repair while migrating valid siblings', () => {
    const strayClip: unknown[] = [];
    const damaged = { kind: 'video', adjust: null, chroma: [], transform: false };
    const image = { kind: 'image' };
    const clips = [null, strayClip, 7, damaged, image];
    const tracks = [null, [], true, {}, { clips: 'invalid' }, { clips }];
    const p = { ...createProject('Old', '9:16'), tracks };
    const before = structuredClone(p);
    expect(() => migrateProject(p as unknown as Project)).not.toThrow();
    expect(p).toMatchObject(before);
    expect(Reflect.ownKeys(strayClip)).toEqual(['length']);
    expect(damaged).toMatchObject({ adjust: null, chroma: [], transform: false });
    expect(image).toMatchObject({ filter: null, transform: { scale: { v: 1 } }, blend: 'normal' });

    const missingTracks = { ...createProject('Old', '9:16'), tracks: null };
    expect(() => migrateProject(missingTracks as unknown as Project)).not.toThrow();
    expect(missingTracks.tracks).toBeNull();
  });
});
