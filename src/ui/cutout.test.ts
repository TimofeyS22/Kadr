import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProject, createVideoClip } from '../core/defaults';
import type { Asset } from '../core/types';
import { captureFrame } from '../engine/media';
import { withPersonDetector, warmSegmenter } from '../engine/segment';
import { useEditor } from '../state/store';
import { toggleCutout } from './actions';

vi.mock('../engine/media', async (original) => ({
  ...await original<typeof import('../engine/media')>(),
  captureFrame: vi.fn(),
}));
vi.mock('../engine/segment', () => ({ withPersonDetector: vi.fn(), warmSegmenter: vi.fn() }));
const hasPerson = vi.fn<(image: ImageBitmap) => Promise<boolean>>();

const commit = vi.fn();
const toast = vi.fn();
const close = vi.fn();
const bitmap = { close } as unknown as ImageBitmap;

beforeEach(() => {
  vi.resetAllMocks();
  const asset: Asset = { id: 'video', kind: 'video', name: 'video.mp4', mime: 'video/mp4', size: 100, duration: 5, width: 1080, height: 1920, hasAudio: false };
  const project = createProject('Cutout', '9:16');
  const clip = createVideoClip(asset);
  project.assets[asset.id] = asset;
  project.tracks[0].clips.push(clip);
  useEditor.setState({ project, selection: clip.id, busy: null, commit, toast });
  vi.mocked(warmSegmenter).mockResolvedValue(undefined);
  vi.mocked(withPersonDetector).mockImplementation((_, check) => check(Promise.resolve(hasPerson)));
  vi.mocked(captureFrame).mockResolvedValue(new Blob());
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
});

afterEach(() => {
  useEditor.setState(useEditor.getInitialState());
  vi.unstubAllGlobals();
});

it('releases the sampled video bitmap when Cutout inference fails', async () => {
  hasPerson.mockRejectedValue(new Error('Inference stopped'));
  await toggleCutout();

  expect(hasPerson).toHaveBeenCalledWith(bitmap);
  expect(close).toHaveBeenCalledTimes(1);
  expect(captureFrame).toHaveBeenCalledTimes(1);
  expect(commit).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Details'), 'error');
});

it('keeps the video bitmap available until inference settles and does not apply a cancelled cutout', async () => {
  const pending = Promise.withResolvers<boolean>();
  hasPerson.mockReturnValue(pending.promise);
  const applying = toggleCutout();
  await vi.waitFor(() => expect(hasPerson).toHaveBeenCalledWith(bitmap));
  useEditor.getState().busy?.cancel?.();
  expect(close).not.toHaveBeenCalled();

  pending.resolve(true);
  await applying;

  expect(close).toHaveBeenCalledTimes(1);
  expect(captureFrame).toHaveBeenCalledTimes(1);
  expect(commit).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});

it('releases each sampled bitmap and applies Cutout when a later frame has a person', async () => {
  const laterClose = vi.fn();
  const laterBitmap = { close: laterClose } as unknown as ImageBitmap;
  vi.mocked(createImageBitmap).mockResolvedValueOnce(bitmap).mockResolvedValueOnce(laterBitmap);
  hasPerson.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await toggleCutout();

  expect(captureFrame).toHaveBeenNthCalledWith(1, 'video', 0.5);
  expect(captureFrame).toHaveBeenNthCalledWith(2, 'video', 2.5);
  expect(captureFrame).toHaveBeenCalledTimes(2);
  expect(hasPerson).toHaveBeenNthCalledWith(1, bitmap);
  expect(hasPerson).toHaveBeenNthCalledWith(2, laterBitmap);
  expect(close).toHaveBeenCalledTimes(1);
  expect(laterClose).toHaveBeenCalledTimes(1);
  expect(commit).toHaveBeenCalledTimes(1);
});

it('cancels the Cutout model load before capturing a frame', async () => {
  const pending = Promise.withResolvers<typeof hasPerson>();
  vi.mocked(withPersonDetector).mockImplementation((_, check) => check(pending.promise));
  const applying = toggleCutout();
  await vi.waitFor(() => expect(withPersonDetector).toHaveBeenCalled());
  useEditor.getState().busy?.cancel?.();
  await applying;
  pending.resolve(hasPerson);

  expect(captureFrame).not.toHaveBeenCalled();
  expect(warmSegmenter).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});
