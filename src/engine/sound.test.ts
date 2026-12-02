import type { InputAudioTrack } from 'mediabunny';
import { expect, it, vi } from 'vitest';
import { loadMediabunny } from './mediabunny';
import { ResilientSink } from './sound';

vi.mock('./mediabunny', () => ({ loadMediabunny: vi.fn() }));

it('cancels a native preview decode with the caller’s reason before opening WebCodecs', async () => {
  const controller = new AbortController();
  const reason = new Error('The playback position changed');
  let rejectDuration!: (error: Error) => void;
  const duration = new Promise<number>((_resolve, reject) => { rejectDuration = reject; });
  const track = { computeDuration: () => duration } as InputAudioTrack;
  const pending = new ResilientSink(track, controller.signal).buffers().next();
  controller.abort(reason);
  rejectDuration(new Error('The abandoned input closed'));
  await expect(pending).rejects.toBe(reason);
  expect(loadMediabunny).not.toHaveBeenCalled();
});
