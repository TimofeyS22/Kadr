import type { StoredMedia } from '../storage/chunks';

const HEADER_SIZE = 8;
const RIFF = 0x52494646;
const WAVE = 0x57415645;
const ORIGINAL = 0x6b616163; // kaac
export const MAX_AAC_SOURCE_BYTES = 8 * 1024 ** 2;

const WAVE_HEADER_SIZE = 58;
const ORIGINAL_PIECE = 64 * 1024;

export function aacWaveSize(pcmBytes: number, originalBytes: number): number {
  return WAVE_HEADER_SIZE + pcmBytes + HEADER_SIZE + originalBytes + originalBytes % 2;
}

/** Float32 WAVE with a known final length, so the header can be written before streaming the PCM. */
export function aacWaveHeader(frames: number, channels: number, rate: number, originalBytes: number): ArrayBuffer {
  if (originalBytes <= 0 || originalBytes > MAX_AAC_SOURCE_BYTES) throw new Error('Invalid original AAC size');
  const stride = channels * Float32Array.BYTES_PER_ELEMENT;
  const bytes = frames * stride;
  const header = new DataView(new ArrayBuffer(WAVE_HEADER_SIZE));
  header.setUint32(0, RIFF);
  header.setUint32(4, aacWaveSize(bytes, originalBytes) - HEADER_SIZE, true);
  header.setUint32(8, WAVE);
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 18, true);
  header.setUint16(20, 3, true); // IEEE float
  header.setUint16(22, channels, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * stride, true);
  header.setUint16(32, stride, true);
  header.setUint16(34, 32, true);
  header.setUint32(38, 0x66616374); // fact
  header.setUint32(42, 4, true);
  header.setUint32(46, frames, true);
  header.setUint32(50, 0x64617461); // data
  header.setUint32(54, bytes, true);
  return header.buffer;
}

/** Ordinary WAVE readers skip this opaque RIFF chunk, including older builds. */
export async function* aacOriginalParts(original: Blob): AsyncGenerator<ArrayBuffer> {
  const header = new DataView(new ArrayBuffer(HEADER_SIZE));
  header.setUint32(0, ORIGINAL);
  header.setUint32(4, original.size, true);
  yield header.buffer;
  for (let at = 0; at < original.size; at += ORIGINAL_PIECE) yield await original.slice(at, at + ORIGINAL_PIECE).arrayBuffer();
  if (original.size % 2) yield new ArrayBuffer(1);
}

/** Reads an original from a normalized source, validating RIFF chunk boundaries before making a slice. */
export async function readAacOriginal(blob: StoredMedia, type: string): Promise<Blob | undefined> {
  if (blob.size < 12 || !['audio/mp4', 'video/mp4', 'video/quicktime'].includes(type)) return;
  const read = async (start: number, end: number) => {
    if (blob instanceof Blob) return new DataView(await blob.slice(start, end).arrayBuffer());
    const bytes = await blob.read(start, end);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  const header = await read(0, 12);
  if (header.getUint32(0) !== RIFF || header.getUint32(8) !== WAVE || header.getUint32(4, true) !== blob.size - HEADER_SIZE) return;
  // Generated files have only the standard PCM headers plus our final chunk.
  let offset = 12;
  for (let i = 0; i < 16 && offset + HEADER_SIZE <= blob.size; i++) {
    const chunk = await read(offset, offset + HEADER_SIZE);
    const data = offset + HEADER_SIZE;
    const size = chunk.getUint32(4, true);
    const end = data + size + size % 2;
    if (end > blob.size) return;
    if (chunk.getUint32(0) === ORIGINAL) {
      if (!size || size > MAX_AAC_SOURCE_BYTES || end !== blob.size) return;
      return blob instanceof Blob
        ? blob.slice(data, data + size, type)
        : new Blob([await blob.read(data, data + size)], { type });
    }
    offset = end;
  }
}
