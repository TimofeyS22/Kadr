import { afterEach, expect, it, vi } from 'vitest';
import type { InputAudioTrack } from 'mediabunny';
import { authoredAacBuffers, inspectAacClock } from './aacPacketClock';

const rate = 48000;
const au = 1024;
const mocks = vi.hoisted(() => ({ IsobmffInputFormat: class {} }));
const config = { codec: 'mp4a.40.2', sampleRate: rate, numberOfChannels: 1, description: new Uint8Array([0x11, 0x88]) };

interface Packet {
  timestamp: number;
  duration: number;
  value: number;
  clone(changes: Partial<Packet>): Packet;
  toEncodedAudioChunk(): Packet;
}

function track(lengths: number[]) {
  let start = -au;
  const packets = lengths.map((length, i): Packet => {
    const packet: Packet = {
      timestamp: start / rate, duration: length / rate, value: i,
      clone(changes) { return { ...this, ...changes }; },
      toEncodedAudioChunk() { return this; },
    };
    start += length;
    return packet;
  });
  return {
    id: 1, packets, input: { getFormat: async () => new mocks.IsobmffInputFormat() },
    getCodec: async () => 'aac', getDecoderConfig: async () => config, computeDuration: async () => start / rate,
  } as unknown as InputAudioTrack;
}

vi.mock('./mediabunny', () => ({
  loadMediabunny: async () => ({
    IsobmffInputFormat: mocks.IsobmffInputFormat,
    EncodedPacketSink: class {
      constructor(private readonly track: { packets: Packet[] }) {}
      async *packets() { yield* this.track.packets; }
      async getPacket(time: number) { return this.track.packets.findLast((packet) => packet.timestamp <= time); }
      async getFirstPacket() { return this.track.packets[0]; }
      async getNextPacket(packet: Packet) { return this.track.packets[packet.value + 1]; }
    },
  }),
}));

class Buffer {
  readonly sampleRate = rate;
  readonly numberOfChannels = 1;
  readonly length: number;
  private readonly data: Float32Array;
  constructor({ length }: { length: number }) {
    this.length = length;
    this.data = new Float32Array(length);
  }
  get duration() { return this.length / rate; }
  getChannelData() { return this.data; }
  copyToChannel(source: Float32Array, _channel: number, offset = 0) { this.data.set(source, offset); }
}

class Decoder {
  state = 'configured';
  decodeQueueSize = 0;
  constructor(private readonly hooks: { output(data: unknown): void }) {}
  configure() {}
  decode(packet: Packet) {
    this.hooks.output({
      timestamp: Math.trunc(packet.timestamp * 1e6), numberOfFrames: au, numberOfChannels: 1, sampleRate: rate,
      copyTo(destination: Float32Array) { destination.fill(packet.value); }, close() {},
    });
  }
  async flush() {}
  close() { this.state = 'closed'; }
}

afterEach(() => vi.unstubAllGlobals());

it('uses authored integer positions through a stretched slot, seek and physical short tail', async () => {
  vi.stubGlobal('AudioBuffer', Buffer);
  vi.stubGlobal('AudioDecoder', Decoder);
  expect(await inspectAacClock(track([au, 1000, 1048, 513]))).toBeNull();
  expect(await inspectAacClock(track([au, au, au, 513]))).toBeNull();

  const input = track([au, 2 * au, au, 513]);
  const clock = await inspectAacClock(input);
  expect(clock).toEqual({ config, first: -au, last: 3 * au + 513 });
  expect(await inspectAacClock(input)).toBe(clock);
  if (!clock) throw new Error('Expected an authored clock');
  const from = 1.5 * au;
  const output = await authoredAacBuffers(input, clock, from / rate, Infinity).next();
  const pcm = output.value!.buffer.getChannelData(0);
  expect(output.value!.timestamp).toBe(from / rate);
  expect(pcm).toEqual(Float32Array.from([...Array(512).fill(0), ...Array(au).fill(2), ...Array(513).fill(3)]));
});

it('cancels the pending canonical decoder and produces no samples after abort', async () => {
  vi.stubGlobal('AudioBuffer', Buffer);
  const close = vi.fn();
  const decoding = Promise.withResolvers<void>();
  vi.stubGlobal('AudioDecoder', Decoder);
  const input = track([au, 2 * au, au, 512]);
  const clock = await inspectAacClock(input);
  if (!clock) throw new Error('Expected an authored clock');
  vi.stubGlobal('AudioDecoder', class {
    state = 'configured';
    configure() {}
    decode() { decoding.resolve(); }
    async flush() { await new Promise(() => undefined); }
    close = close;
  });
  const abort = new AbortController();
  const output = authoredAacBuffers(input, clock, 0, Infinity, undefined, abort.signal);
  const pending = output.next();
  await decoding.promise;
  abort.abort();
  await expect(pending).rejects.toHaveProperty('name', 'AbortError');
  await expect(output.next()).resolves.toEqual({ done: true, value: undefined });
  expect(close).toHaveBeenCalledOnce();
});

it('keeps the existing decoder path available when metadata or the initial raw shape cannot be verified', async () => {
  vi.stubGlobal('AudioBuffer', Buffer);
  vi.stubGlobal('AudioDecoder', class extends Decoder { override decode() {} });
  expect(await inspectAacClock(track([au, 2 * au, au, 512]))).toBeNull();

  const failed = { getCodec: async () => { throw new Error('No packet index'); } } as unknown as InputAudioTrack;
  expect(await inspectAacClock(failed)).toBeNull();
  const controller = new AbortController();
  controller.abort();
  await expect(inspectAacClock(failed, controller.signal)).rejects.toBe(controller.signal.reason);
});

it('reuses completed clock metadata across reopened tracks of the same stored resource', async () => {
  vi.stubGlobal('AudioBuffer', Buffer);
  vi.stubGlobal('AudioDecoder', Decoder);
  const normal = track([au, au, au, 512]);
  expect(await inspectAacClock(normal, undefined, 'fixed-stored-aac')).toBeNull();
  const reopened = track([au, au, au, 512]);
  const read = vi.spyOn(reopened, 'getDecoderConfig');
  expect(await inspectAacClock(reopened, undefined, 'fixed-stored-aac')).toBeNull();
  expect(read).not.toHaveBeenCalled();
  const stretched = track([au, 2 * au, au, 512]);
  const clock = await inspectAacClock(stretched, undefined, 'stretched-stored-aac');
  expect(clock).not.toBeNull();
  expect(await inspectAacClock(track([au, 2 * au, au, 512]), undefined, 'stretched-stored-aac')).toBe(clock);
});
