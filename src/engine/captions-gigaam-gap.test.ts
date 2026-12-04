import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProject } from '../core/defaults';
import type { AsrRequest, AsrResponse } from './asr.worker';

vi.mock('./audio', () => ({
  renderAudioWindow: (_p: unknown, _pool: unknown, from: number, to: number, sr: number) => ({
    getChannelData: () => new Float32Array(Math.round((to - from) * sr)).fill(0.25),
  }),
}));
vi.mock('./modelFiles', async (importOriginal) => ({
  ...await importOriginal<typeof import('./modelFiles')>(),
  missingBytes: async () => 0,
}));
vi.mock('../core/timeline', async (importOriginal) => ({
  ...await importOriginal<typeof import('../core/timeline')>(),
  projectDuration: () => 25,
}));
vi.mock('../lib/wakeLock', () => ({ keepAwake: () => () => undefined }));

let captions: typeof import('./captions');
let requests: AsrRequest[];
const baseWords = [{ text: 'до', t0: 0.6, t1: 0.8 }, { text: 'после', t0: 5.3, t1: 5.5 }];
const phrase = ['слышно', 'ещё', 'слова'].map((text, i) => ({ text, t0: 0.6 + i * 0.52, t1: 0.84 + i * 0.52, posterior: 0.97 }));
let gapWords: typeof phrase;
let firstWords: typeof baseWords;
let vadTraces: readonly [number, number][][];
let gapError: boolean;
let stallGap: boolean;
let terminations: number;

class MockWorker extends EventTarget {
  terminate() { terminations++; }
  postMessage(msg: AsrRequest) {
    requests.push(msg);
    let response: AsrResponse;
    if (msg.type === 'load') response = { type: 'ready', id: msg.id };
    else if (msg.type === 'vad') {
      const probs = new Float32Array(msg.audio.length / 512);
      for (const [from, to] of vadTraces[requests.filter((r) => r.type === 'vad').length - 1] ?? []) probs.fill(0.95, from, to);
      response = { type: 'vad', id: msg.id, probs };
    } else if (msg.type === 'transcribe') response = { type: 'result', id: msg.id, words: firstWords };
    else {
      expect(msg.type).toBe('gigaam-gap');
      if (stallGap) return;
      response = gapError
        ? { type: 'error', id: msg.id, message: 'test inference error', heap: { capMb: null, mb: null, refused: [] } }
        : { type: 'gigaam-gap', id: msg.id, words: gapWords };
    }
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: response })));
  }
}

beforeAll(async () => {
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return null; } });
  vi.stubGlobal('self', globalThis);
  vi.stubGlobal('Worker', MockWorker);
  captions = await import('./captions');
});
beforeEach(() => {
  requests = [];
  gapWords = phrase;
  firstWords = baseWords;
  vadTraces = [[[40, 65], [200, 225]]];
  gapError = false;
  stallGap = false;
  terminations = 0;
});
afterEach(() => captions.releaseSpeechModel());

const run = (model: 'ru' | 'ru-fast' | 'base' = 'ru', ranges: [number, number][] | null = null, signal = new AbortController().signal) =>
  captions.transcribeProject(createProject('masked speech', '9:16'), model, model === 'base' ? 'english' : 'russian',
    () => undefined, signal, { agreed: model, ask: async () => false }, ranges);
const gaps = () => requests.filter((r) => r.type === 'gigaam-gap');

describe('local masked GigaAM speech (O-13-5)', () => {
  it('adds only an interior phrase while preserving accepted words and stays on the loaded model', async () => {
    gapWords = [];
    const baseline = await run();
    expect(baseline.words.map((w) => w.text)).toEqual(['до', 'после']);
    gapWords = [{ text: 'до', t0: 0, t1: 0.2, posterior: 1 }, ...phrase, { text: 'после', t0: 3.4, t1: 3.6, posterior: 1 }];
    requests = [];
    const fetches = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network use'));
    try {
      const result = await run();
      expect(result.words.map((w) => w.text)).toEqual(['до', 'слышно', 'ещё', 'слова', 'после']);
      expect([result.words[0], result.words[4]]).toEqual(baseline.words);
      const recovered = result.words.slice(1, 4);
      expect(recovered[0].t0).toBeCloseTo(2.98, 6);
      expect(recovered[2].t1).toBeCloseTo(4.26, 6);
      expect(result.speech).toEqual([baseline.speech[0], [recovered[0].t0, recovered[2].t1], baseline.speech[1]]);
      expect(requests.map((r) => r.type)).toEqual(['load', 'vad', 'transcribe', 'gigaam-gap']);
      expect(fetches).not.toHaveBeenCalled();
    } finally { fetches.mockRestore(); }
  });

  it.each([
    ['two words', phrase.slice(0, 2)],
    ['a low-confidence word', phrase.map((w, i) => i === 1 ? { ...w, posterior: 0.79 } : w)],
    ['a low-confidence phrase', phrase.map((w) => ({ ...w, posterior: 0.89 }))],
  ])('keeps the original timings for %s', async (_label, words) => {
    gapWords = words;
    expect((await run()).words.map((w) => w.text)).toEqual(['до', 'после']);
    expect(gaps()).toHaveLength(1);
  });

  it('keeps the primary result when the optional inference fails', async () => {
    gapError = true;
    expect((await run()).words.map((w) => w.text)).toEqual(['до', 'после']);
    expect(gaps()).toHaveLength(1);
  });

  it('returns the primary result and retires a stalled optional worker', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      stallGap = true;
      const result = run();
      await vi.advanceTimersByTimeAsync(0);
      expect(gaps()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await result).words.map((w) => w.text)).toEqual(['до', 'после']);
      expect(terminations).toBe(1);
    } finally { captions.releaseSpeechModel(); vi.useRealTimers(); }
  });

  it('propagates cancellation immediately while an optional reply is pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      stallGap = true;
      const controller = new AbortController();
      const result = run('ru', null, controller.signal);
      const cancelled = expect(result).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(0);
      expect(gaps()).toHaveLength(1);
      controller.abort();
      await cancelled;
      expect(terminations).toBe(0);
    } finally { captions.releaseSpeechModel(); vi.useRealTimers(); }
  });

  it('skips gaps between selected ranges', async () => {
    vadTraces = [[[40, 65]], [[13, 37]]];
    await run('ru', [[0, 3], [6, 12]]);
    expect(gaps()).toHaveLength(0);
  });

  it('narrows a gap around words extending in from adjacent speech', async () => {
    firstWords = [{ text: 'до', t0: 1.8, t1: 2.6 }, { text: 'и', t0: 2.65, t1: 2.7 }, { text: 'после', t0: 4.9, t1: 5.6 }];
    gapWords = [{ text: 'до', t0: 0.4, t1: 0.65, posterior: 1 }, ...phrase,
      { text: 'после', t0: 2.7, t1: 3.2, posterior: 1 }];
    const result = await run();
    expect(result.words.map((word) => word.text)).toEqual(['до', 'и', 'слышно', 'ещё', 'слова', 'после']);
    expect(result.words[0].t1).toBeCloseTo(3.08, 6);
    expect(result.words[2].t0).toBeGreaterThan(result.words[1].t1);
    expect(result.words[4].t1).toBeLessThan(result.words[5].t0);
    expect(gaps()).toHaveLength(1);
  });

  it('never retries on FastConformer or Whisper', async () => {
    await run('ru-fast');
    await run('base');
    expect(gaps()).toHaveLength(0);
  });
});
