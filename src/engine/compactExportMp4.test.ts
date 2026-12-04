import { afterEach, describe, expect, it, vi } from 'vitest';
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

afterEach(() => vi.restoreAllMocks());

for (const kind of ['stco', 'co64'] as const) {
  it(`removes reservation padding and rebases ${kind} while preserving fast start and media bytes`, async () => {
    const offset = ftyp.length + moov(kind, 0).length + 8;
    const input = mp4(ftyp, moov(kind, offset + free.length), free, mdat);
    const output = await compactExportMp4(input);
    expect(output.size).toBe(input.size - free.length);
    expect(output.type).toBe(input.type);
    expect(new Uint8Array(await output.arrayBuffer()))
      .toEqual(new Uint8Array(await mp4(ftyp, moov(kind, offset), mdat).arrayBuffer()));
  });
}

it('compacts a large MP4 with a long index using only bounded header reads', async () => {
  const indexPart = box('mvhd', new Uint8Array(33 * 1024));
  const mediaBlock = new Blob([new Uint8Array(64 * 1024)]);
  const media = new Blob([...Array<Blob>(256).fill(mediaBlock), Uint8Array.of(17, 26, 35, 44)]);
  const mediaHeader = new Uint8Array([...u32(media.size + 8), ...new TextEncoder().encode('mdat')]);
  const indexBytes = moov('stco', 0, indexPart).length;
  const offset = ftyp.length + indexBytes + mediaHeader.length;
  const input = mp4(ftyp, moov('stco', offset + free.length, indexPart), free, mediaHeader, media);
  const nativeArrayBuffer = Blob.prototype.arrayBuffer;
  const reads: number[] = [];
  vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(function (this: Blob) {
    reads.push(this.size);
    return nativeArrayBuffer.call(this);
  });

  const output = await compactExportMp4(input);

  expect(output.size).toBe(input.size - free.length);
  expect(reads).toEqual([8, 8, indexBytes + 8, 8]);
  const prefix = mp4(ftyp, moov('stco', offset, indexPart), mediaHeader);
  expect(new Uint8Array(await output.slice(0, prefix.size).arrayBuffer()))
    .toEqual(new Uint8Array(await prefix.arrayBuffer()));
  expect(new Uint8Array(await output.slice(-4).arrayBuffer()))
    .toEqual(new Uint8Array(await media.slice(-4).arrayBuffer()));
});

it('preserves an extended mdat header and rebases its co64 offsets', async () => {
  const media = Uint8Array.of(17, 26, 35, 44);
  const extendedMdat = new Uint8Array([
    ...u32(1), ...new TextEncoder().encode('mdat'), ...u32(0), ...u32(16 + media.length), ...media,
  ]);
  const offset = ftyp.length + moov('co64', 0).length + 16;
  const input = mp4(ftyp, moov('co64', offset + free.length), free, extendedMdat);
  const output = await compactExportMp4(input);
  expect(output.size).toBe(input.size - free.length);
  expect(new Uint8Array(await output.arrayBuffer()))
    .toEqual(new Uint8Array(await mp4(ftyp, moov('co64', offset), extendedMdat).arrayBuffer()));
});

describe('MP4 layout fallback', () => {
  it('keeps the original when an offset is outside media or the index layout is unknown', async () => {
    const invalid = mp4(ftyp, moov('stco', 1), free, mdat);
    const offset = ftyp.length + moov('stco', 0, box('meta')).length + free.length + 8;
    const unknown = mp4(ftyp, moov('stco', offset, box('meta')), free, mdat);
    expect(await compactExportMp4(invalid)).toBe(invalid);
    expect(await compactExportMp4(unknown)).toBe(unknown);
  });

  it('returns the original when reading a header stalls and ignores the late result', async () => {
    vi.useFakeTimers();
    try {
      const input = mp4(ftyp, mdat);
      const afterStall = await input.slice(0, 8).arrayBuffer();
      const stalled = new Blob();
      let finishRead!: (header: ArrayBuffer) => void;
      vi.spyOn(stalled, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finishRead = resolve; }));
      const slices = vi.spyOn(input, 'slice').mockReturnValueOnce(stalled);
      const pending = compactExportMp4(input);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toBe(input);
      finishRead(afterStall);
      await vi.advanceTimersByTimeAsync(0);
      expect(slices).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops reading an index after the export is cancelled', async () => {
    const input = mp4(ftyp, mdat);
    const header = input.slice(0, 8);
    const slices = vi.spyOn(input, 'slice').mockReturnValueOnce(header);
    const controller = new AbortController();
    const pending = compactExportMp4(input, controller.signal);
    controller.abort();
    expect(await pending).toBe(input);
    expect(slices).toHaveBeenCalledTimes(1);
  });

  it('keeps already-compacted files and skips indexes over 1 MiB', async () => {
    const withoutPadding = mp4(ftyp, moov('stco', 1), mdat);
    const indexPart = box('mvhd', new Uint8Array(1024 * 1024));
    const offset = ftyp.length + moov('stco', 0, indexPart).length + free.length + 8;
    const largeIndex = mp4(ftyp, moov('stco', offset, indexPart), free, mdat);
    const slices = vi.spyOn(largeIndex, 'slice');
    expect(await compactExportMp4(withoutPadding)).toBe(withoutPadding);
    expect(await compactExportMp4(largeIndex)).toBe(largeIndex);
    expect(slices.mock.calls).toEqual([[0, 8], [ftyp.length, ftyp.length + 8]]);
  });
});
