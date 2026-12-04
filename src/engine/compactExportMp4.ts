import { within } from '../lib/limits';

// The fast-start muxer reserves room to write moov before streamed media. Keep the streamed file and
// skip the unused reservation in the download. Only the index and box headers need to be read.
const MAX_MOOV_BYTES = 1024 * 1024;
const INDEX_READ_MS = 1000;
const HEADER_BYTES = 8;

const containerChildren: Readonly<Record<string, readonly string[]>> = {
  moov: ['mvhd', 'trak'],
  trak: ['tkhd', 'edts', 'mdia'],
  mdia: ['mdhd', 'hdlr', 'minf'],
  minf: ['vmhd', 'smhd', 'dinf', 'stbl'],
  stbl: ['stsd', 'stts', 'ctts', 'stsc', 'stsz', 'stss', 'sgpd', 'sbgp', 'stco', 'co64'],
};

type Box = { type: string; start: number; end: number };
type Media = { payloadStart: number; end: number };

function boxType(view: DataView, start: number): string {
  return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + start + 4, 4));
}

function box(view: DataView, start: number): Box | undefined {
  if (start + HEADER_BYTES > view.byteLength) return;
  const size = view.getUint32(start);
  if (size < HEADER_BYTES) return; // This only handles the muxer's small, 32-bit box headers.
  return { type: boxType(view, start), start, end: start + size };
}

function patchOffsets(view: DataView, table: Box, media: Media, removed: number): boolean {
  const width = table.type === 'stco' ? 4 : 8;
  const start = table.start + HEADER_BYTES;
  if (start + 8 > table.end || view.getUint32(start) !== 0) return false;
  const count = view.getUint32(start + 4);
  if (!count || start + 8 + count * width !== table.end) return false;
  for (let cursor = start + 8; cursor < table.end; cursor += width) {
    const offset = width === 4 ? view.getUint32(cursor) : Number(view.getBigUint64(cursor));
    if (offset < media.payloadStart || offset >= media.end) return false;
    if (width === 4) view.setUint32(cursor, offset - removed);
    else view.setBigUint64(cursor, BigInt(offset - removed));
  }
  return true;
}

function patchContainer(view: DataView, parent: Box, media: Media, removed: number): boolean {
  const allowed = containerChildren[parent.type];
  let nested = 0;
  for (let at = parent.start + HEADER_BYTES; at < parent.end;) {
    const child = box(view, at);
    if (!child || child.end > parent.end || !allowed.includes(child.type)) return false;
    if (Object.hasOwn(containerChildren, child.type)) {
      if (!patchContainer(view, child, media, removed)) return false;
      nested++;
    }
    if (child.type === 'stco' || child.type === 'co64') {
      if (!patchOffsets(view, child, media, removed)) return false;
      nested++;
    }
    at = child.end;
  }
  return parent.type === 'moov' ? nested > 0 : nested === 1;
}

/** Only for video files made by our muxer. Read the bounded index and never materialize encoded samples. */
export function compactExportMp4(file: Blob, signal?: AbortSignal): Promise<Blob> {
  if (file.type !== 'video/mp4' || !Number.isSafeInteger(file.size) || signal?.aborted) return Promise.resolve(file);
  let expired = false;
  return within(compact(file, () => !expired && !signal?.aborted), INDEX_READ_MS, () => {
    expired = true;
    return file;
  });
}

async function compact(file: Blob, active: () => boolean): Promise<Blob> {
  const read = async (start: number, length: number) => {
    if (!active() || start + length > file.size) return;
    const data = await file.slice(start, start + length).arrayBuffer();
    if (active() && data.byteLength === length) return new DataView(data);
  };
  try {
    const first = await read(0, HEADER_BYTES);
    const ftyp = first && box(first, 0);
    if (ftyp?.type !== 'ftyp' || ftyp.end > 128) return file;
    const second = await read(ftyp.end, HEADER_BYTES);
    const index = second && box(second, 0);
    if (index?.type !== 'moov' || index.end > MAX_MOOV_BYTES) return file;
    const view = await read(ftyp.end, index.end + HEADER_BYTES);
    if (!view) return file;
    const padding = box(view, index.end);
    if (padding?.type !== 'free') return file;
    const mediaStart = ftyp.end + padding.end;
    const header = await read(mediaStart, HEADER_BYTES);
    if (!header || boxType(header, 0) !== 'mdat') return file;
    const size = header.getUint32(0);
    let payloadStart = mediaStart + HEADER_BYTES;
    const mediaSize = file.size - mediaStart;
    if (size === 1) {
      const extendedSize = await read(payloadStart, HEADER_BYTES);
      if (!extendedSize || extendedSize.getBigUint64(0) !== BigInt(mediaSize)) return file;
      payloadStart += HEADER_BYTES;
    } else if (size !== mediaSize) return file;
    if (!active() || payloadStart >= file.size) return file;
    const removed = padding.end - padding.start;
    if (!patchContainer(view, index, { payloadStart, end: file.size }, removed)) return file;
    return new Blob([file.slice(0, ftyp.end), new Uint8Array(view.buffer, 0, index.end), file.slice(mediaStart)], { type: file.type });
  } catch (e) {
    if (active()) console.warn('the finished MP4 index could not be compacted', e);
    return file;
  }
}
