import type { Input, InputAudioTrack } from 'mediabunny';
import { MP4 } from 'mediabunny';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeImportedAac } from './importAac';

const table = vi.hoisted(() => ({ packets: [] as { timestamp: number; duration: number }[] }));
vi.mock('mediabunny', async (original) => ({
  ...await original<typeof import('mediabunny')>(),
  EncodedPacketSink: class {
    async *packets() {
      yield* table.packets;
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

describe('normalization admission', () => {
  beforeEach(() => vi.stubGlobal('AudioDecoder', class {}));
  afterEach(() => vi.unstubAllGlobals());

  it('reports insufficient room after proving stretched AAC timing', async () => {
    table.packets = [{ timestamp: 0, duration: 2048 / rate }, { timestamp: 2048 / rate, duration: 1024 / rate }];
    const error = new Error('No room');
    const checkRoom = vi.fn(async () => { throw error; });
    const result = await normalizeImportedAac(input, track, new Blob(['audio']), 3072 / rate, checkRoom);
    expect(result).toEqual({ error });
    expect(checkRoom).toHaveBeenCalledOnce();
  });

  it('keeps regular and unconfirmed packet tables outside correction', async () => {
    const checkRoom = vi.fn(async () => undefined);
    for (const firstDuration of [1024, 2047]) {
      table.packets = [{ timestamp: 0, duration: firstDuration / rate }, { timestamp: firstDuration / rate, duration: 1024 / rate }];
      expect(await normalizeImportedAac(input, track, new Blob(['audio']), (firstDuration + 1024) / rate, checkRoom)).toBeUndefined();
    }
    expect(checkRoom).not.toHaveBeenCalled();
  });
});
