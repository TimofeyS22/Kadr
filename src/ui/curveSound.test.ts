import { afterEach, expect, it, vi } from 'vitest';
import { createAudioClip, createProject } from '../core/defaults';
import type { Asset } from '../core/types';
import { prepareClipSound, type PreparedSound } from '../engine/audiofx';
import { useEditor } from '../state/store';
import { deleteBlob } from '../storage/db';
import { updateClipCurve } from './actions';

vi.mock('../engine/audiofx', () => ({ prepareClipSound: vi.fn() }));
vi.mock('../storage/db', async (original) => ({ ...await original<typeof import('../storage/db')>(), deleteBlob: vi.fn() }));

afterEach(() => {
  useEditor.setState(useEditor.getInitialState());
  vi.clearAllMocks();
});

it('keeps speed mode, sound and undo intact when cancelled before a prepared stage can attach', async () => {
  const p = createProject('Curve', '16:9');
  const source: Asset = { id: 'source', kind: 'audio', name: 'source.wav', mime: 'audio/wav', duration: 2, size: 1, width: 0, height: 0, hasAudio: true };
  p.assets.source = source;
  p.assets.pitched = { ...source, id: 'pitched' };
  const clip = { ...createAudioClip(source), speed: 2, duration: 1, denoise: true, audioKey: 'dp2~2', audioAssetId: 'pitched' };
  p.tracks.push({ id: 'audio', kind: 'audio', clips: [clip] });
  useEditor.getState().open(p);
  let finish!: (value: PreparedSound) => void;
  vi.mocked(prepareClipSound).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const controller = new AbortController();

  const editing = updateClipCurve(clip.id, [0.75, 1.25], vi.fn(), controller.signal);
  await vi.waitFor(() => expect(prepareClipSound).toHaveBeenCalledOnce());
  expect(useEditor.getState().project).toBe(p);
  expect(vi.mocked(prepareClipSound).mock.calls[0][1].curve).toEqual([0.75, 1.25]);

  controller.abort();
  finish({ key: 'd~3', assetId: 'new-clean', created: [{ ...source, id: 'new-clean' }], derived: { sync: 2 } });
  await expect(editing).rejects.toMatchObject({ name: 'AbortError' });
  expect(deleteBlob).toHaveBeenCalledExactlyOnceWith('new-clean');
  expect(useEditor.getState().project).toBe(p);
  expect(useEditor.getState().past).toHaveLength(0);
  expect(useEditor.getState().future).toHaveLength(0);
});
