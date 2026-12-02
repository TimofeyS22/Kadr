import type { InputAudioTrack } from 'mediabunny';
import { expect, it, vi } from 'vitest';
import { loadMediabunny } from './mediabunny';
import { NativeSink, ResilientSink } from './sound';

vi.mock('./mediabunny', () => ({ loadMediabunny: vi.fn() }));

it('cancels a native preview decode with the caller’s reason before opening WebCodecs', async () => {
  const controller = new AbortController();
  const reason = new Error('The playback position changed');
  let rejectDuration!: (error: Error) => void;
  const duration = new Promise<number>((_resolve, reject) => { rejectDuration = reject; });
  const track = { computeDuration: () => duration } as InputAudioTrack;
  const pending = new ResilientSink(track, { signal: controller.signal, waitForSource: async () => undefined }).buffers().next();
  controller.abort(reason);
  rejectDuration(new Error('The abandoned input closed'));
  await expect(pending).rejects.toBe(reason);
  expect(loadMediabunny).not.toHaveBeenCalled();
});

class TestAudioBuffer {
  readonly length: number;
  readonly numberOfChannels = 1;
  readonly sampleRate = 10;
  readonly duration: number;
  private readonly samples: Float32Array;

  constructor({ length }: { length: number }) {
    this.length = length;
    this.samples = new Float32Array(length);
    this.duration = length / this.sampleRate;
  }

  getChannelData() { return this.samples; }
  copyToChannel(samples: Float32Array, _channel = 0, offset = 0) { this.samples.set(samples, offset); }
}

it('resumes WebCodecs at a failed native preview window without replaying overlap', async () => {
  vi.stubGlobal('AudioBuffer', TestAudioBuffer);
  const buffer = (samples: number[]) => {
    const b = new TestAudioBuffer({ length: samples.length });
    b.getChannelData().set(samples);
    return b as unknown as AudioBuffer;
  };
  const native = vi.spyOn(NativeSink.prototype, 'buffers').mockImplementation(async function* () {
    yield { buffer: buffer([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), timestamp: 0, duration: 1 };
    throw new Error('Second native window failed');
  });
  const fallback = vi.fn(async function* () {
    yield { buffer: buffer([8, 9, 10]), timestamp: 0.7, duration: 0.3 };
    yield { buffer: buffer([10, 11, 12]), timestamp: 0.9, duration: 0.3 };
  });
  vi.mocked(loadMediabunny).mockResolvedValueOnce({
    AudioBufferSink: class { buffers = fallback; },
  } as unknown as Awaited<ReturnType<typeof loadMediabunny>>);
  try {
    const sink = new ResilientSink({} as InputAudioTrack, { signal: new AbortController().signal, waitForSource: async () => undefined });
    const played = [];
    for await (const part of sink.buffers(0, 1.2)) played.push(part);
    expect(fallback).toHaveBeenCalledWith(0.9, 1.2);
    expect(played.map((part) => [part.timestamp, [...part.buffer.getChannelData(0)]])).toEqual([
      [0, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]], [1, [11, 12]],
    ]);
  } finally {
    native.mockRestore();
    vi.unstubAllGlobals();
  }
});


it('decodes two preview windows and aborts a waiting third before opening it', async () => {
  vi.stubGlobal('AudioBuffer', TestAudioBuffer);
  const controller = new AbortController();
  const reason = new Error('Seek');
  let allow!: () => void;
  const waitForSource = vi.fn(() => new Promise<void>((resolve) => { allow = resolve; }));
  const track = { computeDuration: async () => 26 } as InputAudioTrack;
  const sink = new NativeSink(track);
  const native = vi.spyOn(sink as unknown as { decode(): Promise<unknown> }, 'decode').mockImplementation(async () => ({
    buffer: new TestAudioBuffer({ length: 100 }),
    timestamp: native.mock.calls.length === 1 ? 0 : 10,
    first: native.mock.calls.length === 1 ? 0 : 10,
  }));
  const stream = sink.buffers(0, 26, 10, { signal: controller.signal, waitForSource });
  try {
    for (let i = 0; i < 10; i++) {
      const row = await stream.next();
      expect(row.value).toMatchObject({ timestamp: i * 2, duration: 2, previewWindow: true });
    }
    const waiting = stream.next();
    void waiting.catch(() => undefined);
    expect(waitForSource).toHaveBeenCalledExactlyOnceWith(10);
    expect(native).toHaveBeenCalledTimes(2);
    controller.abort(reason);
    allow();
    await expect(waiting).rejects.toBe(reason);
    expect(native).toHaveBeenCalledTimes(2);
  } finally {
    controller.abort(reason);
    allow?.();
    await stream.return();
    vi.unstubAllGlobals();
  }
});

it.each([
  { name: 'negative priming and a shortened tail', frames: [1024, 1024, 768], irregular: false, more: false },
  { name: 'a shortened packet before the tail', frames: [1024, 1024, 768, 1024], irregular: true, more: true },
  { name: 'a stretched interior packet', frames: [1024, 2048, 1024], irregular: true, more: false },
  { name: 'a stretched last packet', frames: [1024, 1024, 2048], irregular: true, more: false },
])('checks AAC timing before the native remux for $name', async ({ frames, irregular, more }) => {
  const rate = 48_000;
  let sample = -1024;
  const packets = frames.map((length, index) => {
    const packet = { timestamp: sample / rate, duration: length / rate, index };
    sample += length;
    return { ...packet, clone: vi.fn((changes: Partial<typeof packet>) => ({ ...packet, ...changes })) };
  });
  vi.mocked(loadMediabunny).mockResolvedValueOnce({
    EncodedPacketSink: class {
      async getPacket() { return packets[0]; }
      async getNextPacket(packet: { index: number }) { return packets[packet.index + 1]; }
    },
  } as unknown as Awaited<ReturnType<typeof loadMediabunny>>);
  const track = { computeDuration: async () => sample / rate, getCodec: async () => 'aac',
    getDecoderConfig: async () => ({ sampleRate: rate }) } as InputAudioTrack;
  const opened = new Error('native remux reached');
  vi.stubGlobal('OfflineAudioContext', class { constructor() { throw opened; } });
  try {
    const sink = new NativeSink(track);
    const end = more ? packets.at(-1)!.timestamp : 1;
    const result = sink.buffers(0, end, 10, { signal: new AbortController().signal, waitForSource: async () => undefined }).next();
    if (irregular) {
      await expect(result).rejects.toThrow('Irregular AAC packet clock');
      expect(packets.some((packet) => packet.clone.mock.calls.length > 0)).toBe(false);
    } else {
      await expect(result).rejects.toBe(opened);
      expect(packets.at(-1)!.clone).toHaveBeenCalledExactlyOnceWith({ duration: 1024 / rate });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['prefix', 'gap', 'tail'] as const)('checks that a native preview window covers the authored %s', async (scenario) => {
  vi.stubGlobal('AudioBuffer', TestAudioBuffer);
  const whole = new TestAudioBuffer({ length: scenario === 'tail' ? 18 : 19 });
  whole.getChannelData().fill(6);
  const track = { computeDuration: async () => 2 } as InputAudioTrack;
  const sink = new NativeSink(track);
  vi.spyOn(sink as unknown as { decode(): Promise<unknown> }, 'decode').mockResolvedValue({
    buffer: whole, timestamp: 0.1, first: -0.1,
  });
  const closed = vi.fn();
  const head = new TestAudioBuffer({ length: 2 });
  head.getChannelData().set([2, 5]);
  vi.mocked(loadMediabunny).mockResolvedValue({
    AudioBufferSink: class {
      async *buffers() {
        try {
          yield { buffer: head, timestamp: scenario === 'gap' ? 0.1 : -0.1, duration: 0.2 };
        } finally {
          closed();
        }
      }
    },
  } as unknown as Awaited<ReturnType<typeof loadMediabunny>>);
  const stream = sink.buffers(0, 2, 10, { signal: new AbortController().signal, waitForSource: async () => undefined });
  try {
    if (scenario === 'prefix') {
      const { value } = await stream.next();
      expect(value).toMatchObject({ timestamp: 0, duration: 2, previewWindow: true });
      expect([...(value as { buffer: AudioBuffer }).buffer.getChannelData(0)]).toEqual([5, ...new Array<number>(19).fill(6)]);
    } else {
      await expect(stream.next()).rejects.toThrow(scenario === 'gap' ? 'Incomplete native audio prefix' : 'Incomplete native audio window');
    }
    expect(closed).toHaveBeenCalledTimes(scenario === 'tail' ? 0 : 1);
  } finally {
    await stream.return();
    vi.mocked(loadMediabunny).mockReset();
    vi.unstubAllGlobals();
  }
});
