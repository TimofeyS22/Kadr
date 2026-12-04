import { describe, expect, it } from 'vitest';
import { aacOriginalParts, aacWaveHeader, aacWaveSize, MAX_AAC_SOURCE_BYTES, readAacOriginal } from './aacOriginal';

const wave = new Blob([Uint8Array.of(
  82, 73, 70, 70, 38, 0, 0, 0, 87, 65, 86, 69, 102, 109, 116, 32, 16, 0, 0, 0,
  1, 0, 1, 0, 128, 187, 0, 0, 0, 119, 1, 0, 2, 0, 16, 0, 100, 97, 116, 97,
  2, 0, 0, 0, 5, 0,
)], { type: 'audio/wav' });

async function pack(original: Blob) {
  const frames = 1, channels = 1, rate = 48_000;
  const pcm = new Float32Array([0.25]);
  const parts: ArrayBuffer[] = [aacWaveHeader(frames, channels, rate, original.size), pcm.buffer];
  for await (const part of aacOriginalParts(original)) parts.push(part);
  return new Blob(parts, { type: 'audio/wav' });
}

describe('original AAC inside the WAVE source', () => {
  it('keeps odd source bytes and adds the padding required by RIFF', async () => {
    const source = Uint8Array.of(9, 20, 31);
    const packed = await pack(new Blob([source]));
    const header = new DataView(await packed.slice(0, 8).arrayBuffer());
    expect(header.getUint32(4, true)).toBe(packed.size - 8);
    expect(packed.size).toBe(aacWaveSize(4, source.length));
    expect(new Uint8Array(await packed.slice(-1).arrayBuffer())).toEqual(Uint8Array.of(0));
    const original = await readAacOriginal(packed, 'audio/mp4');
    expect(original?.type).toBe('audio/mp4');
    expect(new Uint8Array(await original!.arrayBuffer())).toEqual(source);
    const chunked = {
      type: 'audio/wav',
      size: packed.size,
      read: async (start: number, end: number) => new Uint8Array(await packed.slice(start, end).arrayBuffer()),
    };
    expect(new Uint8Array(await (await readAacOriginal(chunked, 'audio/mp4'))!.arrayBuffer())).toEqual(source);
  });

  it('does not extract from plain or truncated WAVE and caps the original size', async () => {
    const packed = await pack(new Blob(['aac']));
    expect(await readAacOriginal(wave, 'audio/mp4')).toBeUndefined();
    expect(await readAacOriginal(packed.slice(0, -1), 'audio/mp4')).toBeUndefined();
    const oversized = new Blob([new Uint8Array(MAX_AAC_SOURCE_BYTES + 1)]);
    await expect(pack(oversized)).rejects.toThrow('Invalid original AAC size');
  });
});
