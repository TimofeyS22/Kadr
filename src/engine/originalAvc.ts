import { EncodedPacket, EncodedPacketSink, type Input } from 'mediabunny';
import { ADJUST_KEYS, type Project, type VideoClip } from '../core/types';
import { avcFullRange } from '../core/avc';
import { projectDuration } from '../core/timeline';
import type { MediaReader } from '../storage/reader';
import { openInput } from './source';

// Bound the optional copy by work and bytes, even on the in-memory export target. At 30 fps this allows 10 minutes.
const MAX_DEFAULT_DURATION = 30;
const MAX_SOURCE_FRAMES = 18_000;
const MAX_SOURCE_BYTES = 64 * 2 ** 20;
const MAX_TOP_LEVEL_BOXES = 128;

const ORIGINAL_KEYS = new Set<keyof VideoClip>([
  'id', 'kind', 'assetId', 'start', 'duration', 'in', 'speed', 'transform', 'blend', 'adjust', 'filter', 'chroma',
  'volume', 'muted', 'fadeIn', 'fadeOut', 'audioAssetId', 'audioKey', 'denoise', 'enhance', 'keepPitch', 'voice', 'duck', 'guide',
]);

export function originalAvcAsset(p: Project, width: number, height: number, fps: number, allowLong = false) {
  const visual = p.tracks.filter(track => track.kind !== 'audio' && track.clips.length > 0);
  const track = visual[0];
  const clip = track?.clips[0];
  if (visual.length !== 1 || track.kind !== 'main' || track.hidden || track.clips.length !== 1 || clip?.kind !== 'video') return;
  if (Object.keys(clip).some(key => !ORIGINAL_KEYS.has(key as keyof VideoClip))) return;
  if (clip.start !== 0 || clip.in !== 0 || clip.speed !== 1 || clip.blend !== 'normal' || clip.filter !== null || clip.chroma.enabled
    || ADJUST_KEYS.some(key => clip.adjust[key] !== 0)) return;
  const { x, y, scale, rotation, opacity } = clip.transform;
  if ([x, y, scale, rotation, opacity].some(param => param.k?.length)
    || x.v !== 0 || y.v !== 0 || scale.v !== 1 || rotation.v !== 0 || opacity.v !== 1) return;
  const asset = p.assets[clip.assetId];
  if (asset?.codec !== 'avc' || asset.mime !== 'video/mp4' || asset.width !== width || asset.height !== height
    || asset.fps !== fps || asset.duration !== clip.duration || asset.duration !== projectDuration(p)
    || !(asset.duration >= 1) || (!allowLong && asset.duration > MAX_DEFAULT_DURATION)
    || !(asset.size > 0 && asset.size <= MAX_SOURCE_BYTES)) return;
  const count = Math.round(asset.duration * fps);
  if (!(count > 0 && count <= MAX_SOURCE_FRAMES) || Math.abs(count / fps - asset.duration) > 1e-5) return;
  // Restrict to source files well below the ordinary Standard export budget, including their audio and container.
  if (asset.size * 8 / asset.duration > width * height * 1.25) return;
  return asset;
}

interface Box { name: string; start: number; end: number }

function boxes(bytes: DataView, start: number, end: number): Box[] {
  const result: Box[] = [];
  while (start < end) {
    if (end - start < 8) return [];
    const size = bytes.getUint32(start);
    if (size < 8 || size > end - start) return [];
    const name = String.fromCharCode(...new Uint8Array(bytes.buffer, bytes.byteOffset + start + 4, 4));
    result.push({ name, start: start + 8, end: start + size });
    start += size;
  }
  return result;
}

/** Read the movie index only. Copying is restricted to regular MP4 with one plain AVC sample entry. */
async function straightVideo(file: MediaReader) {
  const view = async (start: number, end: number) => {
    const bytes = await file.read(start, end);
    if (bytes.byteLength !== end - start) throw new OriginalAvcMismatch('Incomplete original MP4 index');
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  let index: DataView | undefined;
  let offset = 0;
  let media = 0;
  for (let headers = 0; headers < MAX_TOP_LEVEL_BOXES && offset + 8 <= file.size; headers++) {
    const header = await view(offset, offset + 8);
    const size = header.getUint32(0);
    if (size < 8 || size > file.size - offset) return false;
    const type = header.getUint32(4);
    if (type === 0x6d6f6f76) { // moov
      if (index || size > 2 * 1024 * 1024) return false;
      index = await view(offset + 8, offset + size);
    }
    if (type === 0x6d646174) media++; // mdat
    if (type === 0x6d6f6f66) return false; // moof
    offset += size;
  }
  if (!index || media !== 1 || offset !== file.size) return false;
  const bytes = index;
  const tracks = boxes(bytes, 0, bytes.byteLength).filter(box => box.name === 'trak');
  const inside = (box: Box | undefined) => box ? boxes(bytes, box.start, box.end) : [];
  const video = tracks.filter(track => {
    const children = inside(track);
    const handler = inside(children.find(box => box.name === 'mdia')).find(box => box.name === 'hdlr');
    return handler && handler.end - handler.start >= 12 && bytes.getUint32(handler.start + 8) === 0x76696465; // vide
  });
  if (video.length !== 1) return false;
  const track = inside(video[0]);
  if (track.some(box => box.name === 'edts') || boxes(bytes, 0, bytes.byteLength).some(box => box.name === 'mvex')) return false;
  const mediaInfo = inside(track.find(box => box.name === 'mdia')).find(box => box.name === 'minf');
  const sampleTable = inside(mediaInfo).find(box => box.name === 'stbl');
  const descriptions = inside(sampleTable).find(box => box.name === 'stsd');
  if (!descriptions || descriptions.end - descriptions.start < 8 || bytes.getUint32(descriptions.start + 4) !== 1) return false;
  const entries = boxes(bytes, descriptions.start + 8, descriptions.end);
  const entry = entries[0];
  if (entries.length !== 1 || entry.name !== 'avc1' || entry.end - entry.start < 78) return false;
  const fields = boxes(bytes, entry.start + 78, entry.end);
  if (new Set(fields.map(box => box.name)).size !== fields.length
    || !fields.some(box => box.name === 'avcC') || fields.some(box => !['avcC', 'colr', 'pasp', 'btrt'].includes(box.name))) return false;
  const color = fields.find(box => box.name === 'colr');
  return !!color && color.end - color.start === 11 && bytes.getUint32(color.start) === 0x6e636c78 // nclx
    && bytes.getUint16(color.start + 4) === 1 && bytes.getUint16(color.start + 6) === 1
    && bytes.getUint16(color.start + 8) === 1 && bytes.getUint8(color.start + 10) === 0;
}

function avccBytes(config: VideoDecoderConfig): Uint8Array | undefined {
  const desc = config.description;
  if (!desc) return;
  const bytes = ArrayBuffer.isView(desc) ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength) : new Uint8Array(desc);
  // One SPS and one PPS, 4-byte NAL lengths. Any extension must be 8-bit 4:2:0 without SPS extensions.
  if (bytes.length < 11 || bytes[0] !== 1 || bytes[4] !== 0xff || bytes[5] !== 0xe1) return;
  const spsEnd = 8 + bytes[6] * 256 + bytes[7];
  if (spsEnd + 4 > bytes.length || bytes[8] !== 0x67 || bytes[spsEnd] !== 1 || bytes[spsEnd + 3] !== 0x68) return;
  const ppsEnd = spsEnd + 3 + bytes[spsEnd + 1] * 256 + bytes[spsEnd + 2];
  if (ppsEnd === bytes.length || (ppsEnd + 4 === bytes.length
    && bytes[ppsEnd] === 0xfd && bytes[ppsEnd + 1] === 0xf8 && bytes[ppsEnd + 2] === 0xf8 && bytes[ppsEnd + 3] === 0)) return bytes;
}

/** Drop all user-data SEI. Anything other than coded slices and advisory access-unit delimiters returns to rendering. */
export function cleanAvcPacket(data: Uint8Array, key: boolean): Uint8Array | undefined {
  const sizes = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const slices: Uint8Array[] = [];
  let length = 0;
  let offset = 0;
  let picture = false;
  while (offset + 5 <= data.length) {
    const end = offset + 4 + sizes.getUint32(offset);
    if (end <= offset + 4 || end > data.length) return;
    const header = data[offset + 4];
    const type = header & 31;
    if (header & 128) return;
    if (type === 1 || type === 5) {
      if ((type === 5) !== key) return;
      const slice = data.subarray(offset, end);
      slices.push(slice);
      length += slice.length;
      picture = true;
    } else if (type !== 9) {
      // Unregistered user-data is advisory and starts with its single-byte SEI type. Other SEI can affect display.
      if (type !== 6 || data[offset + 5] !== 5) return;
      const body = data.subarray(offset + 5, end).filter((byte, i, raw) => !(i >= 2 && byte === 3 && raw[i - 1] === 0 && raw[i - 2] === 0));
      let size = 0;
      let i = 1;
      while (i < body.length && body[i] === 255) { size += 255; i++; }
      size += body[i++];
      if (size < 16 || i + size + 1 !== body.length || body[i + size] !== 128) return;
    }
    offset = end;
  }
  if (!picture || offset !== data.length) return;
  if (length === data.length) return data;
  const cleaned = new Uint8Array(length);
  let next = 0;
  for (const slice of slices) { cleaned.set(slice, next); next += slice.length; }
  return cleaned;
}

export class OriginalAvcMismatch extends Error {}

export interface OriginalAvc {
  input: Input;
  packets: AsyncGenerator<EncodedPacket>;
  config: VideoDecoderConfig;
}

export async function tryOriginalAvc(
  p: Project, width: number, height: number, fps: number, allowLong = false,
): Promise<OriginalAvc | undefined> {
  const asset = originalAvcAsset(p, width, height, fps, allowLong);
  if (!asset) return;
  const count = Math.round(asset.duration * fps);
  const { openReader } = await import('../storage/db');
  const file = await openReader(asset.id);
  if (!file || file.size !== asset.size || !(await straightVideo(file))) return;

  const sourceBytes = file.size;
  const input = await openInput(file);
  let keep = false;
  try {
    const videos = await input.getVideoTracks();
    if (videos.length !== 1) return;
    const track = videos[0];
    const config = await track.getDecoderConfig();
    if (!config || !/^avc1\.(42|4d|64)[0-9a-f]{4}$/i.test(config.codec)) return;
    const avcc = avccBytes(config);
    if (!avcc || avcFullRange(avcc) !== false) return;
    const [matrix, sar, w, h, color] = await Promise.all([
      track.getTransformationMatrix(), track.getPixelAspectRatio(), track.getDisplayWidth(), track.getDisplayHeight(), track.getColorSpace(),
    ]);
    if (matrix.some((value, i) => value !== (i % 4 === 0 ? 1 : 0)) || sar.num !== sar.den || w !== width || h !== height
      || config.codedWidth !== width || config.codedHeight !== height || color.fullRange !== false
      || color.primaries !== 'bt709' || color.matrix !== 'bt709' || color.transfer !== 'bt709') return;
    const sink = new EncodedPacketSink(track);
    async function* read() {
      const seen = new Uint8Array(count);
      let i = 0;
      let remainingBytes = sourceBytes;
      try {
        for await (const packet of sink.packets()) {
          const slot = Math.round(packet.timestamp * fps);
          // Reject sample tables that reference more video bytes than the file contains.
          remainingBytes -= packet.data.byteLength;
          if (remainingBytes < 0) throw new OriginalAvcMismatch('Video packets exceed the original file size');
          const key = packet.type === 'key';
          const data = cleanAvcPacket(packet.data, key);
          if (!data || packet.sideData.alphaByteLength || slot < 0 || slot >= count || seen[slot]
            || Math.abs(slot / fps - packet.timestamp) > 1e-5 || Math.abs(1 / fps - packet.duration) > 1e-5
            || (i === 0 && (!key || slot !== 0))) throw new OriginalAvcMismatch();
          seen[slot] = 1;
          i++;
          yield new EncodedPacket(data, packet.type, packet.timestamp, packet.duration, packet.sequenceNumber);
        }
      } catch (error) {
        throw new OriginalAvcMismatch('Could not validate original video packets', { cause: error });
      }
      if (i !== count) throw new OriginalAvcMismatch();
    }
    keep = true;
    return { input, packets: read(), config: { codec: config.codec, codedWidth: width, codedHeight: height, description: avcc, colorSpace: color } };
  } finally { if (!keep) input.dispose(); }
}
