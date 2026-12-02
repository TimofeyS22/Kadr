import { beforeAll, expect, it, vi } from 'vitest';
import type { InputAudioTrack, WrappedAudioBuffer } from 'mediabunny';
import type { Project } from '../core/types';
import type { AudioWindowMix as Mix } from './audio';
import type { MediaPool } from './media';
import { ContinuousSoundSink, NativeSink, ResilientSink, type SoundSink } from './sound';

let AudioWindowMix: typeof Mix;
const scheduledPcm: number[] = [];
beforeAll(async () => {
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return null; } });
  vi.stubGlobal('self', globalThis);
  vi.stubGlobal('OfflineAudioContext', class {
    readonly currentTime = 0;
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }; }
    createBufferSource() {
      return {
        buffer: null as AudioBuffer | null, playbackRate: { value: 1 }, connect() {}, stop() {},
        start() {
          const samples = this.buffer?.getChannelData?.(0);
          if (samples) scheduledPcm.push(samples[0]);
        },
      };
    }
    startRendering() { return Promise.resolve(null); }
  });
  ({ AudioWindowMix } = await import('./audio'));
});

const part = (timestamp: number): WrappedAudioBuffer => ({ timestamp, duration: 1, buffer: { duration: 1 } as AudioBuffer });

it('reuses a trimmed 2× clip decoder across mix windows, then releases it before opening a repeat of the asset', async () => {
  const clip = { kind: 'audio', id: 'first', assetId: 'tone', start: 0, duration: 2.5, in: 0.5, speed: 2, volume: 1, muted: false, fadeIn: 0, fadeOut: 0 };
  const p = { assets: { tone: { hasAudio: true } }, tracks: [{ kind: 'audio', clips: [clip, { ...clip, id: 'repeat', start: 2.5, duration: 1.5, in: 0, speed: 1 }] }] } as unknown as Project;
  const opens: [number, number, number | undefined][] = [];
  const finishes: number[] = [];
  const decoded: number[][] = [];
  const pool = {
    audioSink: vi.fn(async (): Promise<SoundSink> => ({
      async *buffers(start = 0, end = Infinity, nativeWindowSeconds?: number) {
        const n = opens.push([start, end, nativeWindowSeconds]);
        if (n === 2) expect(finishes).toEqual([1]);
        const times: number[] = [];
        decoded.push(times);
        try {
          for (let t = 0; t < end; t++) {
            times.push(t);
            yield part(t);
          }
        } finally {
          finishes.push(n);
        }
      },
    })),
  };
  const mix = new AudioWindowMix(p, pool as unknown as MediaPool, 48_000, new AbortController().signal, 2);
  await mix.render(0, 2);
  expect(opens).toEqual([[0.3, 5.5, 2]]);
  expect(decoded).toEqual([[0, 1, 2, 3, 4]]);
  expect(finishes).toEqual([]);
  await mix.render(2, 4);
  expect(opens).toEqual([[0.3, 5.5, 2], [0, 1.5, 2]]);
  expect(decoded).toEqual([[0, 1, 2, 3, 4, 5], [0, 1]]);
  expect(finishes).toEqual([1, 2]);
  mix.dispose();
  await expect(mix.render(4, 6)).rejects.toHaveProperty('name', 'AbortError');
});

it('renders distinct sources for restored clips sharing an ID and closes their cursors independently', async () => {
  const clip = { kind: 'audio', id: 'shared', assetId: 'left', start: 0, duration: 2, in: 0, speed: 1, volume: 1, muted: false, fadeIn: 0, fadeOut: 0 };
  const p = {
    assets: { left: { hasAudio: true }, right: { hasAudio: true } },
    tracks: [{ kind: 'audio', clips: [clip] }, { kind: 'audio', clips: [{ ...clip, assetId: 'right', duration: 4 }] }],
  } as unknown as Project;
  const opened: string[] = [];
  const closed: string[] = [];
  const pool = {
    audioSink: vi.fn(async (id: string): Promise<SoundSink> => ({
      async *buffers() {
        opened.push(id);
        const pcm = Float32Array.of(id === 'left' ? -0.5 : 0.25);
        const buffer = { duration: 1, getChannelData: () => pcm } as unknown as AudioBuffer;
        try {
          for (let timestamp = 0; timestamp < 5; timestamp++) yield { timestamp, duration: 1, buffer };
        } finally {
          closed.push(id);
        }
      },
    })),
  };
  const mix = new AudioWindowMix(p, pool as unknown as MediaPool, 48_000, new AbortController().signal, 2);
  try {
    await mix.render(0, 1);
    expect(scheduledPcm.splice(0)).toEqual([-0.5, 0.25]);
    expect(pool.audioSink.mock.calls).toEqual([['left'], ['right']]);
    expect(closed).toEqual([]);

    await mix.render(1, 2);
    expect(scheduledPcm.splice(0)).toEqual([-0.5, 0.25]);
    expect(closed).toEqual(['left']);

    await mix.render(2, 3);
    expect(scheduledPcm.splice(0)).toEqual([0.25]);
    expect(opened).toEqual(['left', 'right']);
  } finally {
    mix.dispose();
    scheduledPcm.length = 0;
  }
  await vi.waitFor(() => expect(closed).toEqual(['left', 'right']));
});

it('requests decoder return without waiting and discards a buffer that arrives after close', async () => {
  let resolve!: (result: IteratorResult<WrappedAudioBuffer, void>) => void;
  const next = new Promise<IteratorResult<WrappedAudioBuffer, void>>((r) => { resolve = r; });
  const end = vi.fn(() => new Promise(() => undefined));
  const sink = { buffers: () => ({ next: () => next, return: end }) } as unknown as SoundSink;
  const cursor = new ContinuousSoundSink(sink, 4);
  const pending = cursor.buffers(0, 2).next();
  cursor.close();
  expect(end).toHaveBeenCalledOnce();
  resolve({ done: false, value: part(0) });
  await expect(pending).resolves.toEqual({ done: true, value: undefined });
  await expect(cursor.buffers(2, 4).next()).resolves.toEqual({ done: true, value: undefined });
});

it('limits native fallback to the export window plus preroll throughout a long clip', async () => {
  class TestAudioBuffer {
    readonly length: number;
    readonly numberOfChannels = 1;
    readonly sampleRate = 10;
    constructor({ length }: { length: number }) { this.length = length; }
    get duration() { return this.length / this.sampleRate; }
    getChannelData() { return new Float32Array(this.length); }
    copyToChannel() {}
  }
  const originalAudioBuffer = globalThis.AudioBuffer;
  vi.stubGlobal('AudioBuffer', TestAudioBuffer);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const decoder = vi.spyOn(NativeSink.prototype as unknown as {
    decode(from: number, to: number): Promise<{ buffer: AudioBuffer; timestamp: number }>;
  }, 'decode').mockImplementation(async (from, to) => ({
    buffer: new TestAudioBuffer({ length: Math.round((to - from) * 10) }) as unknown as AudioBuffer, timestamp: from,
  }));

  try {
    const end = 24.5;
    // The fake track cannot open a Mediabunny AudioBufferSink, so ResilientSink takes its real native fallback branch.
    const track = { computeDuration: async () => end } as unknown as InputAudioTrack;
    const cursor = new ContinuousSoundSink(new ResilientSink(track), end, 2);
    const output: [number, number][] = [];
    for (let from = 0; from < end; from += 2) {
      const to = Math.min(end, from + 2);
      for await (const { timestamp, duration } of cursor.buffers(Math.max(0, from - 0.2), to)) output.push([timestamp, duration]);
    }
    expect(warning).toHaveBeenCalledOnce();
    expect(decoder.mock.calls).toHaveLength(13);
    expect(decoder.mock.calls.every(([from, to]) => to - from <= 2.1 + 1e-8)).toBe(true);
    expect(output).toEqual([...Array.from({ length: 12 }, (_, i) => [i * 2, 2]), [24, 0.5]]);
  } finally {
    decoder.mockRestore();
    warning.mockRestore();
    vi.stubGlobal('AudioBuffer', originalAudioBuffer);
  }
});

it('reuses clip envelopes within an export pass and releases them on dispose', async () => {
  const clip = { kind: 'audio', id: 'fade', assetId: 'tone', start: 0, duration: 4, in: 0, speed: 1, volume: 1, muted: false, fadeIn: 4, fadeOut: 0 };
  const p = { assets: { tone: { hasAudio: true } }, tracks: [{ kind: 'audio', clips: [clip] }] } as unknown as Project;
  const pool = {
    async audioSink() {
      return { async *buffers() { for (let t = 0; t < 4; t++) yield part(t); } };
    },
  } as unknown as MediaPool;
  const makeMix = () => new AudioWindowMix(p, pool, 48_000, new AbortController().signal, 2);
  const knots = vi.spyOn(await import('./audioEnvelope'), 'envelopeKnots');
  const first = makeMix(), next = makeMix();
  try {
    await first.render(0, 2);
    await first.render(2, 4);
    expect(knots).toHaveBeenCalledTimes(1);
    first.dispose();
    await expect(first.render(0, 2)).rejects.toHaveProperty('name', 'AbortError');
    await next.render(0, 2);
    expect(knots).toHaveBeenCalledTimes(2);
  } finally {
    first.dispose();
    next.dispose();
    knots.mockRestore();
  }
});
