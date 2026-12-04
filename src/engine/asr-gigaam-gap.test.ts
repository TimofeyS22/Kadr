import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_GIGAAM_GAP_INPUT } from '../core/gigaam';
import type { AsrRequest, AsrResponse } from './asr.worker';

const tensors: MockTensor[] = [];
class MockTensor {
  constructor(_type: string, readonly data: Float32Array, readonly dims: number[]) { tensors.push(this); }
  dispose = vi.fn();
}
const infer = vi.fn(async () => ({
  log_probs: new MockTensor('float32', new Float32Array([Math.log(0.99), Math.log(0.01)]), [1, 1, 2]),
}));
const load = vi.fn(async () => Object.assign(infer, { dispose: async () => undefined }));
vi.mock('@huggingface/transformers', () => ({
  env: { backends: { onnx: { wasm: {} } }, fetch: globalThis.fetch },
  pipeline: vi.fn(),
  AutoModel: { from_pretrained: load },
  Tensor: MockTensor,
}));

const posted: AsrResponse[] = [];
let onmessage: (event: { data: AsrRequest }) => Promise<void>;
beforeAll(async () => {
  vi.stubGlobal('self', Object.assign(globalThis, {
    location: new URL('http://127.0.0.1/'),
    postMessage: (response: AsrResponse) => posted.push(response),
  }));
  vi.stubGlobal('caches', {
    open: async () => ({ match: async () => new Response('▁слово 0\n<blk> 1\n') }),
  });
  await import('./asr.worker');
  onmessage = (globalThis as unknown as { onmessage: typeof onmessage }).onmessage;
});

const read = async (data: AsrRequest) => {
  await onmessage({ data });
  return posted.at(-1);
};

describe('GigaAM gap inference in the local worker', () => {
  it('uses the loaded session, bounds each run, and disposes input and output tensors', async () => {
    const audio = new Float32Array(320).fill(0.1);
    expect(await read({ type: 'gigaam-gap', audio, id: 1 })).toEqual({ type: 'gigaam-gap', id: 1, words: null });
    expect(load).not.toHaveBeenCalled();
    expect(await read({ type: 'load', model: 'ru', id: 2 })).toEqual({ type: 'ready', id: 2 });
    expect(load).toHaveBeenCalledOnce();
    expect(await read({ type: 'gigaam-gap', audio: new Float32Array(MAX_GIGAAM_GAP_INPUT + 1), id: 3 }))
      .toEqual({ type: 'gigaam-gap', id: 3, words: null });
    expect(await read({ type: 'gigaam-gap', audio: new Float32Array(320), id: 4 }))
      .toEqual({ type: 'gigaam-gap', id: 4, words: [] });
    expect(infer).not.toHaveBeenCalled();
    const result = await read({ type: 'gigaam-gap', audio, id: 5 });
    expect(result).toMatchObject({ type: 'gigaam-gap', id: 5, words: [{ text: 'слово', t0: 0, t1: 0.04 }] });
    expect(result?.type === 'gigaam-gap' && result.words?.[0].posterior).toBeCloseTo(0.99, 6);
    expect(load).toHaveBeenCalledOnce();
    expect(infer).toHaveBeenCalledOnce();
    expect(tensors).toHaveLength(3);
    for (const tensor of tensors) expect(tensor.dispose).toHaveBeenCalledOnce();

    infer.mockRejectedValueOnce(new Error('test failure'));
    expect(await read({ type: 'gigaam-gap', audio, id: 6 })).toMatchObject({ type: 'error', id: 6, message: 'test failure' });
    expect(tensors).toHaveLength(5);
    for (const tensor of tensors) expect(tensor.dispose).toHaveBeenCalledOnce();
  });
});
