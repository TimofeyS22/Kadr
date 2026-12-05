import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GIGAAM_FRAME_S, GIGAAM_SR, ctcDecode, gigaamFeatures, parseCtcVocab, recoverGigaamGaps } from './gigaam';

describe('GigaAM features', () => {
  it('match the reference preprocessor (onnx-asr gigaam_v3) to 1e-3', () => {
    const x = Float32Array.from({ length: 1600 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 16000) + 0.1 * Math.sin((2 * Math.PI * 3000 * i) / 16000));
    const { data, frames } = gigaamFeatures(x);
    expect(frames).toBe(9);
    // [mel, frame] → value, computed by onnx_asr.preprocessors.numpy_preprocessor.GigaamPreprocessorNumpy('gigaam_v3').
    const ref: [number, number, number][] = [[0, 0, -9.18102], [5, 0, -6.11349], [10, 3, 5.45951], [25, 5, -10.52658], [40, 8, -9.40218], [63, 4, -8.81761]];
    for (const [m, t, v] of ref) expect(data[m * frames + t]).toBeCloseTo(v, 3);
  });

  it('preserves the direct Fourier transform tensor bit for bit', () => {
    const audio = Float32Array.from({ length: 11 * 160 + 19 }, (_, i) => {
      if (i < 320) return i === 159 ? 0.75 : 0;
      if (i < 640) return (i & 1 ? 1 : -1) / 32;
      if (i < 960) return 0.00003125;
      return (((Math.imul(i, 0x9e3779b9) >>> 16) & 0x7fff) - 0x4000) / 0x8000;
    });
    const { data, frames } = gigaamFeatures(audio);
    expect(frames).toBe(10);
    // Historical DFT with the same impulse, Nyquist tone, near-silence and deterministic broadband signal.
    expect(createHash('sha256').update(new Uint8Array(data.buffer)).digest('hex'))
      .toBe('4e54f0d6a7d31dc2a4b00097693c8bb0f3b79917fb606f510ff5a0fbb4e35a83');
  });

  it('give no frames for audio shorter than one window', () => {
    expect(gigaamFeatures(new Float32Array(100)).frames).toBe(0);
  });
});

describe('CTC decoding', () => {
  const vocab = parseCtcVocab('<unk> 0\n▁ 1\n, 2\n▁при 3\nвет 4\n▁мир 5\n<blk> 6\n');
  /** Log-probs where each frame is sure of one class. */
  const frames = (ids: number[]) => {
    const lp = new Float32Array(ids.length * 7).fill(-20);
    ids.forEach((c, t) => { lp[t * 7 + c] = -0.01; });
    return lp;
  };

  it('reads the vocab and its blank', () => {
    expect(vocab.blank).toBe(6);
    expect(vocab.tokens[3]).toBe('▁при');
  });

  it('collapses repeats, drops blanks and joins pieces into timed words', () => {
    const ids = [6, 3, 3, 6, 4, 2, 6, 6, 5, 5, 6];
    const r = ctcDecode(frames(ids), ids.length, 7, vocab);
    expect(r.words.map((w) => w.text)).toEqual(['привет,', 'мир']);
    expect(r.words[0].t0).toBeCloseTo(1 * GIGAAM_FRAME_S);
    expect(r.words[0].t1).toBeCloseTo(6 * GIGAAM_FRAME_S);
    expect(r.words[1].t0).toBeCloseTo(8 * GIGAAM_FRAME_S);
    expect(r.words[1].t1).toBeCloseTo(10 * GIGAAM_FRAME_S);
    expect(r.chars).toBe(9);
    expect(r.confidence).toBeGreaterThan(0.98);
  });

  it('a repeated token after a blank is a new token, not a repeat', () => {
    const ids = [5, 6, 5];
    expect(ctcDecode(frames(ids), 3, 7, vocab).words.map((w) => w.text)).toEqual(['мир', 'мир']);
  });

  it('punctuation after a lone word start sticks to the word before', () => {
    const ids = [5, 6, 1, 2];
    expect(ctcDecode(frames(ids), 4, 7, vocab).words.map((w) => w.text)).toEqual(['мир,']);
  });

  it('silence gives no words and zero confidence', () => {
    const r = ctcDecode(frames([6, 6, 6]), 3, 7, vocab);
    expect(r.words).toEqual([]);
    expect(r.confidence).toBe(0);
  });

  it('scores each word using repeated non-blank frames and attached punctuation', () => {
    const ids = [5, 5, 6, 1, 2, 6, 3, 4];
    const lp = frames(ids);
    [0.98, 0.6, 0.55, 0.99, 0.91, 0.65, 0.94, 0.98].forEach((posterior, t) => {
      lp[t * 7 + ids[t]] = Math.log(posterior);
    });
    const result = ctcDecode(lp, ids.length, 7, vocab, GIGAAM_FRAME_S, true);
    expect(result.words.map((word) => word.text)).toEqual(['мир,', 'привет']);
    expect(result.wordPosteriors?.[0]).toBeCloseTo((0.98 + 0.6 + 0.99 + 0.91) / 4, 6);
    expect(result.wordPosteriors?.[1]).toBeCloseTo((0.94 + 0.98) / 2, 6);
  });
});

describe('GigaAM gap input limits', () => {
  it('leaves a gap alone when a previously accepted word lies within its interior', async () => {
    const speech: [number, number][] = [[0, 1], [6, 8]];
    const words = [{ text: 'слово', t0: 4, t1: 4.2 }];
    const result = await recoverGigaamGaps(new Float32Array(40 * GIGAAM_SR), [[0, 40]], speech, words, async () => {
      throw new Error('an occupied gap must not be read again');
    }, new AbortController().signal);
    expect(result).toEqual({ words, speech });
  });

  it.each([[100, 35, [6]], [100, 100, [6, 6, 6]], [100, 16, [3]]])(
    'caps retries of a %i s timeline and a %i s selection in samples, including context',
    async (duration, selected, expected) => {
      const short: [number, number][] = [[0, 0.5], [2.5, 3], [9, 10], [14, 16]];
      const adjacent: [number, number][] = [[0, 1], [6, 7], [12, 13], [18, 19], [24, 25]];
      const chunks: number[] = [];
      await recoverGigaamGaps(new Float32Array(duration * GIGAAM_SR), [[0, selected]], selected === 16 ? short : adjacent, [],
        async (chunk) => { chunks.push(chunk.length); return []; }, new AbortController().signal);
      expect(chunks).toEqual(expected.map((seconds) => seconds * GIGAAM_SR));
    },
  );

  it('clamps both context edges to a selected range and keeps boundary punctuation within the gap', async () => {
    const result = await recoverGigaamGaps(new Float32Array(40 * GIGAAM_SR), [[7.75, 12.25], [20, 40]], [[7.8, 8], [12, 12.2]], [], async (chunk) => {
      expect(chunk.length).toBe(4.5 * GIGAAM_SR);
      return [
        { text: 'до', t0: 0, t1: 0.2, posterior: 1 },
        { text: 'раз', t0: 0.2, t1: 1, posterior: 0.99 },
        { text: 'два', t0: 2, t1: 3, posterior: 0.99 },
        { text: 'три.', t0: 4, t1: 4.5, posterior: 0.99 },
      ];
    }, new AbortController().signal);
    expect(result.words.map((word) => [word.text, word.t0, word.t1])).toEqual([
      ['раз', 8, 8.75], ['два', 9.75, 10.75], ['три.', 11.75, 12],
    ]);
  });

  it('checks cancellation before moving on to another gap', async () => {
    const controller = new AbortController();
    let runs = 0;
    await expect(recoverGigaamGaps(new Float32Array(40 * GIGAAM_SR), [[0, 40]], [[0, 1], [3, 4], [6, 7]], [], async () => {
      runs++;
      controller.abort();
      return [];
    }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(runs).toBe(1);
  });
});
