import { describe, expect, it, vi } from 'vitest';
import { compactExportMp4 } from './compactExportMp4';

const u32 = (value: number) => {
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, value);
  return data;
};

function box(type: string, ...parts: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const size = 8 + parts.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(size);
  result.set(u32(size));
  result.set(new TextEncoder().encode(type), 4);
  let at = 8;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}

const ftyp = box('ftyp', new TextEncoder().encode('isom'));
const free = box('free', new Uint8Array(64));
const mdat = box('mdat', Uint8Array.of(1, 2, 3, 4));

function moov(kind: 'stco' | 'co64', offset: number, extra?: Uint8Array<ArrayBuffer>) {
  const entry = kind === 'stco' ? [u32(offset)] : [u32(0), u32(offset)];
  const table = box(kind, u32(0), u32(1), ...entry);
  const track = box('trak', box('mdia', box('minf', box('stbl', table))));
  return box('moov', track, ...(extra ? [extra] : []));
}

const mp4 = (...parts: BlobPart[]) => new Blob(parts, { type: 'video/mp4' });

for (const kind of ['stco', 'co64'] as const) {
  it(`removes reservation padding and rebases ${kind} while preserving fast start and media bytes`, async () => {
    const offset = ftyp.length + moov(kind, 0).length + 8;
    const input = mp4(ftyp, moov(kind, offset + free.length), free, mdat);
    const output = await compactExportMp4(input);
    expect(output.size).toBe(input.size - free.length);
    expect(output.type).toBe(input.type);
    expect(await output.arrayBuffer()).toEqual(await mp4(ftyp, moov(kind, offset), mdat).arrayBuffer());
  });
}

describe('MP4 layout fallback', () => {
  it('keeps the original when an offset is outside media or the index layout is unknown', async () => {
    const invalid = mp4(ftyp, moov('stco', 1), free, mdat);
    const offset = ftyp.length + moov('stco', 0, box('meta')).length + free.length + 8;
    const unknown = mp4(ftyp, moov('stco', offset, box('meta')), free, mdat);
    expect(await compactExportMp4(invalid)).toBe(invalid);
    expect(await compactExportMp4(unknown)).toBe(unknown);
  });

  it('returns the original when reading a header stalls', async () => {
    vi.useFakeTimers();
    try {
      const input = mp4(ftyp, mdat);
      const stalled = new Blob();
      vi.spyOn(stalled, 'arrayBuffer').mockImplementation(() => new Promise(() => {}));
      vi.spyOn(input, 'slice').mockReturnValue(stalled);
      const pending = compactExportMp4(input);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toBe(input);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps already-compacted and larger files', async () => {
    const withoutPadding = mp4(ftyp, moov('stco', 1), mdat);
    const large = mp4(ftyp, moov('stco', 1), free, mdat);
    Object.defineProperty(large, 'size', { value: 16 * 1024 * 1024 + 1 });
    expect(await compactExportMp4(withoutPadding)).toBe(withoutPadding);
    expect(await compactExportMp4(large)).toBe(large);
  });
});
