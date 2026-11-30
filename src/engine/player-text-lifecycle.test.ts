import { afterEach, expect, it, vi } from 'vitest';
import { createProject, createTextClip } from '../core/defaults';
import { Player } from './player';

const frame = vi.hoisted(() => ({ resolve: vi.fn(), draw: vi.fn() }));
vi.mock('./audio', () => ({ AudioEngine: class {}, soundEntries: () => [] }));
vi.mock('./media', () => ({
  MediaPool: class {
    release() {}
    sweep() {}
    trimImages() {}
  },
}));
vi.mock('./compositor', () => ({
  Compositor: class {
    readonly frameMax = 0;
    constructor(readonly canvas: HTMLCanvasElement) {}
    draw() { frame.draw(this.canvas); return []; }
    dispose() {}
    releaseContext() {}
  },
}));
vi.mock('./render', () => ({ resolveDrawables: frame.resolve }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('retires the old text rasterizer after its pending frame, then draws with the reattached preview', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { requestIdleCallback: vi.fn(), setTimeout });
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const canvas = (): HTMLCanvasElement => ({ width: 540, height: 960, isConnected: true } as HTMLCanvasElement);
  const first = canvas(), second = canvas();
  let finishOld: () => void = () => { throw new Error('The first frame never started'); };
  const oldStarted = new Promise<void>((started) => {
    frame.resolve.mockImplementationOnce(() => new Promise((resolve) => {
      finishOld = () => { resolve(new Map()); };
      started();
    }));
  });
  frame.resolve.mockResolvedValueOnce(new Map());

  const preview = new Player();
  preview.attach(first);
  const old = preview.text;
  const disposeOld = vi.spyOn(old, 'dispose');
  preview.setProject(createProject('Text', '9:16'));
  await oldStarted;
  expect(frame.resolve.mock.calls[0][2]).toBe(old);

  preview.detach();
  expect(disposeOld).not.toHaveBeenCalled();
  preview.attach(second);
  const current = preview.text;
  const disposeCurrent = vi.spyOn(current, 'dispose');
  expect(current).not.toBe(old);
  expect(frame.resolve).toHaveBeenCalledTimes(1);

  const rendered = new Promise<void>((resolve) => {
    const off = preview.onFrame(() => { off(); resolve(); });
  });
  finishOld();
  await rendered;

  expect(disposeOld).toHaveBeenCalledTimes(1);
  expect(old.get(createTextClip(0, 'Late font'), Infinity, 540, 960)).toBeNull();
  expect(frame.resolve.mock.calls[1][2]).toBe(current);
  expect(frame.draw.mock.calls).toEqual([[second]]);
  expect(disposeCurrent).not.toHaveBeenCalled();
});
