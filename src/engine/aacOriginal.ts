import type { StoredMedia } from '../storage/chunks';

const HEADER_SIZE = 8;
const RIFF = 0x52494646;
const WAVE = 0x57415645;
const ORIGINAL = 0x6b616163; // kaac
export const MAX_AAC_SOURCE_BYTES = 8 * 1024 ** 2;

/** Keep the picked file in an opaque RIFF chunk. Ordinary WAVE readers skip it, including older builds. */
export async function attachAacOriginal(wave: Blob, original: Blob): Promise<Blob> {
  const header = new DataView(await wave.slice(0, 12).arrayBuffer());
  if (header.byteLength !== 12 || header.getUint32(0) !== RIFF || header.getUint32(8) !== WAVE
    || header.getUint32(4, true) !== wave.size - HEADER_SIZE || wave.size % 2) {
    throw new Error('Unexpected WAVE header');
  }
  if (!original.size || original.size > MAX_AAC_SOURCE_BYTES) throw new Error('Invalid original AAC size');
  const chunk = new DataView(new ArrayBuffer(HEADER_SIZE));
  chunk.setUint32(0, ORIGINAL);
  chunk.setUint32(4, original.size, true);
  const padding = original.size % 2;
  header.setUint32(4, header.getUint32(4, true) + HEADER_SIZE + original.size + padding, true);
  return new Blob([header.buffer, wave.slice(12), chunk.buffer, original, new Uint8Array(padding)], { type: 'audio/wav' });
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
