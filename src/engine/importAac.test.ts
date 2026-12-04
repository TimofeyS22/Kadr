import type { Input, InputAudioTrack } from 'mediabunny';
import { MP4 } from 'mediabunny';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeImportedAac } from './importAac';
import { readAacOriginal } from './aacOriginal';

const table = vi.hoisted(() => ({ packets: [] as { timestamp: number; duration: number }[] }));
vi.mock('mediabunny', async (original) => ({
  ...await original<typeof import('mediabunny')>(),
  EncodedPacketSink: class {
    async *packets() {
      for (const packet of table.packets) yield {
        ...packet,
        clone: ({ timestamp }: { timestamp: number }) => ({
          toEncodedAudioChunk: () => ({ timestamp: Math.round(timestamp * 1e6) }),
        }),
      };
    }
  },
}));

const rate = 48000;
const track = {
  getCodec: async () => 'aac',
  getDecoderConfig: async () => ({ codec: 'mp4a.40.2', sampleRate: rate, numberOfChannels: 1, description: Uint8Array.of(0x11, 0x88) }),
} as unknown as InputAudioTrack;
const input = {
  getFormat: async () => MP4,
  getAudioTracks: async () => [track],
} as Input;

function stubDecoding() {
  const close = vi.fn();
  const flush = vi.fn(async () => undefined);
  vi.stubGlobal('AudioDecoder', class {
    state = 'configured';
    constructor(private readonly init: AudioDecoderInit) {}
    configure() {}
    decode({ timestamp }: EncodedAudioChunk) {
      this.init.output({
        timestamp, sampleRate: rate, numberOfChannels: 1, numberOfFrames: 1024,
        copyTo: (out: Float32Array) => out.fill(timestamp ? -0.5 : 0.25), close() {},
      } as unknown as AudioData);
    }
    close = close;
    flush = flush;
  });
  return { close, flush };
}

describe('normalization admission', () => {
  beforeEach(() => vi.stubGlobal('AudioDecoder', class {}));
  afterEach(() => vi.unstubAllGlobals());

  it('reports insufficient room after proving stretched AAC timing', async () => {
    table.packets = [{ timestamp: 0, duration: 2048 / rate }, { timestamp: 2048 / rate, duration: 1024 / rate }];
    const error = new Error('No room');
    const checkRoom = vi.fn(async () => { throw error; });
    const saveWave = vi.fn(async () => 0);
    const result = await normalizeImportedAac(input, track, new Blob(['audio']), 3072 / rate, checkRoom, saveWave);
    expect(result).toEqual({ error });
    expect(checkRoom).toHaveBeenCalledOnce();
    expect(saveWave).not.toHaveBeenCalled();
  });

  it('streams a gap larger than the old PCM limit in pieces with an exact end and original', async () => {
    const span = 4608 * 1024, length = span + 1024;
    const decoder = stubDecoding();
    table.packets = [{ timestamp: 0, duration: span / rate }, { timestamp: span / rate, duration: 1024 / rate }];
    const checkRoom = vi.fn(async () => undefined);
    const original = new Blob(['audio']);
    const parts: ArrayBuffer[] = [];
    const result = await normalizeImportedAac(input, track, original, length / rate, checkRoom, async (pieces) => {
      let size = 0;
      for await (const part of pieces) {
        expect(part.byteLength).toBeLessThanOrEqual(64 * 1024);
        parts.push(part);
        size += part.byteLength;
      }
      return size;
    });
    const file = new Blob(parts);
    expect(result).toEqual({ size: file.size });
    expect(checkRoom).toHaveBeenCalledWith(file.size);
    expect(decoder.close).toHaveBeenCalledOnce();
    expect(decoder.flush).toHaveBeenCalledOnce();
    const at = async (frame: number) => {
      const offset = 58 + frame * 4;
      return new DataView(await file.slice(offset, offset + 4).arrayBuffer()).getFloat32(0, true);
    };
    expect(await at(0)).toBe(0.25);
    expect(await at(1023)).toBe(0.25);
    expect(await at(1024)).toBe(0);
    expect(await at(span - 1)).toBe(0);
    expect(await at(span)).toBe(-0.5);
    expect(await at(length - 1)).toBe(-0.5);
    expect(await (await readAacOriginal(file, 'audio/mp4'))?.text()).toBe('audio');
  });

  it('closes the continuous decoder when storage stops consuming PCM', async () => {
    const decoder = stubDecoding();
    table.packets = [{ timestamp: 0, duration: 2048 / rate }, { timestamp: 2048 / rate, duration: 1024 / rate }];
    const error = new Error('Storage was interrupted');
    const result = await normalizeImportedAac(input, track, new Blob(['audio']), 3072 / rate, async () => undefined, async (pieces) => {
      for await (const piece of pieces) {
        if (piece.byteLength === 4096) throw error;
      }
      throw new Error('No PCM reached storage');
    });
    expect(result).toEqual({ error });
    expect(decoder.close).toHaveBeenCalledOnce();
    expect(decoder.flush).not.toHaveBeenCalled();
  });

  it('keeps regular and unconfirmed packet tables outside correction', async () => {
    const checkRoom = vi.fn(async () => undefined);
    const saveWave = vi.fn(async () => 0);
    for (const firstDuration of [1024, 2047]) {
      table.packets = [{ timestamp: 0, duration: firstDuration / rate }, { timestamp: firstDuration / rate, duration: 1024 / rate }];
      expect(await normalizeImportedAac(input, track, new Blob(['audio']), (firstDuration + 1024) / rate, checkRoom, saveWave)).toBeUndefined();
    }
    expect(checkRoom).not.toHaveBeenCalled();
    expect(saveWave).not.toHaveBeenCalled();
  });
});
