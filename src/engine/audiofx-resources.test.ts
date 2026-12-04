import { SOUND_SYNC, soundAssetId, soundStageVersion } from '../core/timeline';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Rnnoise } from '@shiguredo/rnnoise-wasm';
import { getFirstEncodableAudioCodec } from 'mediabunny';
import type { Asset, AudioClip, Project } from '../core/types';
import { deleteBlob } from '../storage/db';
import { renderAudioWindow } from './audio';
import { prepareClipSound } from './audiofx';
import { encoderDelay } from './encoderDelay';
import { importFile } from './importer';

const io = vi.hoisted(() => ({ releasePool: vi.fn(), destroyNoise: vi.fn(), makeOutput: vi.fn(), finalize: vi.fn() }));
vi.mock('@shiguredo/rnnoise-wasm', () => ({ Rnnoise: { load: vi.fn() } }));
vi.mock('mediabunny', () => ({
  getFirstEncodableAudioCodec: vi.fn(),
  AudioBufferSource: class { add() {} close() {} },
  Mp4OutputFormat: class {},
  WebMOutputFormat: class {},
  Output: class {
    constructor(readonly options: { target: { blob(type: string): Blob } }) { io.makeOutput(); }
    get target() { return this.options.target; }
    addAudioTrack() {}
    start() {}
    finalize() { io.finalize(); }
    async cancel() {}
  },
}));
vi.mock('./memTarget', () => ({ MemoryTarget: class { blob(type: string) { return new Blob([], { type }); } } }));
vi.mock('./soundBitrate', () => ({ soundQuality: () => 64000 }));
vi.mock('./encoderDelay', () => ({ encoderDelay: vi.fn() }));
vi.mock('./media', () => ({
  MediaError: Error,
  MediaPool: class {
    hasAuthoredAudioClock() { return Promise.resolve(true); }
    dispose() { io.releasePool(); }
  },
}));
vi.mock('./audio', () => ({ renderAudioWindow: vi.fn() }));
vi.mock('./importer', () => ({ importFile: vi.fn() }));
vi.mock('../storage/db', () => ({ deleteBlob: vi.fn() }));

const source: Asset = { id: 'original', kind: 'audio', name: 'Speech', mime: 'audio/mp4', duration: 0.04, size: 10, width: 0, height: 0, hasAudio: true };
const clean: Asset = { ...source, id: 'made-clean' };
const clip: AudioClip = { kind: 'audio', id: 'clip', assetId: source.id, start: 0, duration: source.duration, in: 0, speed: 1, volume: 1, muted: false, fadeIn: 0, fadeOut: 0, denoise: true };
const project = () => ({ assets: { [source.id]: { ...source } }, tracks: [] }) as unknown as Project;
const ignoreProgress = () => undefined;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('AudioBuffer', class { copyToChannel() {} });
  vi.mocked(Rnnoise.load).mockResolvedValue({
    frameSize: 480,
    createDenoiseState: () => ({ processFrame: () => 0, destroy: io.destroyNoise }),
  } as unknown as Awaited<ReturnType<typeof Rnnoise.load>>);
  vi.mocked(getFirstEncodableAudioCodec).mockResolvedValue('aac');
  vi.mocked(encoderDelay).mockResolvedValue(0);
  vi.mocked(renderAudioWindow).mockResolvedValue({ getChannelData: () => new Float32Array(1920) } as unknown as AudioBuffer);
  vi.mocked(importFile).mockResolvedValue(clean);
  vi.mocked(deleteBlob).mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

it('releases RNNoise state when the first encoder is unavailable', async () => {
  vi.mocked(getFirstEncodableAudioCodec).mockResolvedValue(null);
  await expect(prepareClipSound(project(), clip, ignoreProgress, new AbortController().signal)).rejects.toThrow('cannot encode audio');

  expect(io.destroyNoise).toHaveBeenCalledTimes(1);
  expect(renderAudioWindow).not.toHaveBeenCalled();
  expect(importFile).not.toHaveBeenCalled();
});

it('does not make an output before the encoder preflight completes', async () => {
  const failure = new Error('Encoder delay probe failed');
  vi.mocked(encoderDelay).mockRejectedValue(failure);
  await expect(prepareClipSound(project(), clip, ignoreProgress, new AbortController().signal)).rejects.toBe(failure);

  expect(io.makeOutput).not.toHaveBeenCalled();
  expect(io.destroyNoise).toHaveBeenCalledTimes(1);
});

it.each([false, true])('rolls back its new asset when a later voice effect fails (cleanup rejects: %s)', async (cleanupRejects) => {
  const p = project();
  vi.mocked(getFirstEncodableAudioCodec).mockResolvedValueOnce('aac').mockResolvedValueOnce(null);
  const cleanupError = new Error('Could not delete');
  if (cleanupRejects) vi.mocked(deleteBlob).mockRejectedValue(cleanupError);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await expect(prepareClipSound(p, { ...clip, voice: 'robot' }, ignoreProgress, new AbortController().signal)).rejects.toThrow('cannot encode audio');
    if (cleanupRejects) expect(warn).toHaveBeenCalledWith(expect.any(String), cleanupError);
  } finally {
    warn.mockRestore();
  }

  expect(io.releasePool).toHaveBeenCalledTimes(1);
  expect(io.destroyNoise).toHaveBeenCalledTimes(1);
  expect(importFile).toHaveBeenCalledTimes(1);
  expect(io.finalize).toHaveBeenCalledTimes(1);
  expect(deleteBlob).toHaveBeenCalledExactlyOnceWith(clean.id);
  expect(Object.keys(p.assets)).toEqual([source.id]);
});

it('rolls back a stored result if Cancel arrives during the last import', async () => {
  const controller = new AbortController();
  vi.mocked(importFile).mockImplementationOnce(async () => { controller.abort(); return clean; });
  await expect(prepareClipSound(project(), clip, ignoreProgress, controller.signal)).rejects.toHaveProperty('name', 'AbortError');

  expect(io.releasePool).toHaveBeenCalledTimes(1);
  expect(io.destroyNoise).toHaveBeenCalledTimes(1);
  expect(deleteBlob).toHaveBeenCalledExactlyOnceWith(clean.id);
});

it('reuses the completed effect on repeat without allocating another decoder or noise state', async () => {
  const p = project();
  const signal = new AbortController().signal;
  const first = await prepareClipSound(p, clip, ignoreProgress, signal);
  expect(first.created).toEqual([clean]);
  expect(io.releasePool).toHaveBeenCalledTimes(1);
  expect(io.destroyNoise).toHaveBeenCalledTimes(1);
  p.assets[source.id].derived = first.derived;
  p.assets[clean.id] = clean;

  const repeat = await prepareClipSound(p, clip, ignoreProgress, signal);
  expect(repeat.assetId).toBe(clean.id);
  expect(repeat.created).toEqual([]);
  expect(Rnnoise.load).toHaveBeenCalledTimes(1);
  expect(renderAudioWindow).toHaveBeenCalledTimes(1);
  expect(importFile).toHaveBeenCalledTimes(1);
  expect(io.finalize).toHaveBeenCalledTimes(1);
  expect(deleteBlob).not.toHaveBeenCalled();
});

it('keeps the previously stored clean track and deletes only the new enhancement after an effect failure', async () => {
  const p = project();
  const cached = { ...source, id: 'cached-before-this-job' };
  const made = { ...source, id: 'new-enhancement' };
  p.assets[cached.id] = cached;
  p.assets[source.id].derived = { sync: SOUND_SYNC, denoise: cached.id, pitch: {}, voice: {} };
  const before = structuredClone(p.assets);
  vi.mocked(getFirstEncodableAudioCodec).mockResolvedValueOnce('aac').mockResolvedValueOnce(null);
  vi.mocked(importFile).mockResolvedValueOnce(made);

  await expect(prepareClipSound(p, { ...clip, enhance: true, voice: 'robot' }, ignoreProgress, new AbortController().signal)).rejects.toThrow('cannot encode audio');

  expect(Rnnoise.load).not.toHaveBeenCalled();
  expect(importFile).toHaveBeenCalledTimes(1);
  expect(p.assets).toEqual(before);
  expect(deleteBlob).toHaveBeenCalledExactlyOnceWith(made.id);
});

it('rebuilds a legacy effect for the authored source and reuses the rebuilt stage', async () => {
  const p = project();
  const cached = { ...source, id: 'legacy-clock-clean' };
  p.assets[cached.id] = cached;
  const original = p.assets[source.id];
  original.derived = { sync: SOUND_SYNC, denoise: cached.id };
  const attached = { ...clip, audioKey: 'd~3', audioAssetId: cached.id };
  expect(soundAssetId(attached, p)).toBe(cached.id);
  original.audioClock = 'authored-aac';
  expect(soundAssetId(attached, p)).toBe(original.id);

  const signal = new AbortController().signal;
  const repaired = await prepareClipSound(p, attached, ignoreProgress, signal);
  expect(repaired).toMatchObject({ key: 'd~4', assetId: clean.id, created: [clean], derived: { sync: soundStageVersion(original) } });
  expect(renderAudioWindow).toHaveBeenCalledOnce();
  expect(p.assets[cached.id]).toBe(cached);
  p.assets[clean.id] = clean;
  original.derived = repaired.derived;
  expect(soundAssetId({ ...attached, audioKey: repaired.key, audioAssetId: repaired.assetId ?? undefined }, p)).toBe(clean.id);
  await expect(prepareClipSound(p, attached, ignoreProgress, signal)).resolves.toMatchObject({ assetId: clean.id, created: [] });
  expect(renderAudioWindow).toHaveBeenCalledOnce();
});
