import { imageSize } from '../core/imageSize';
import { uid } from '../core/defaults';
import { SNIFF_BYTES, animatedImage, sniffMime } from '../core/sniff';
import type { Asset } from '../core/types';
import { within } from '../lib/limits';
import { openReader, putBlob, type TakeWriter } from '../storage/db';
import { MediaMissing } from '../storage/reader';
import { MediaError, probe } from './media';
import { letGo } from '../lib/canvas';

export const MAX_FILE_BYTES = 4 * 1024 ** 3;

export { pickFiles } from '../lib/pickFiles';

/** What the person is told about a file that did go in: its sound does not decode here, or it holds less than it promises. */
export type ImportNote = { kind: 'sound'; error: string } | { kind: 'cut'; kept: number; total: number } | { kind: 'still' } | { kind: 'audio-timing' } | { kind: 'audio-timing-fallback' };

export async function importFile(file: File | Blob, name = (file as File).name ?? 'media', onNote?: (note: ImportNote) => void): Promise<Asset> {
  return saveImport(file, name, onNote);
}

async function saveImport(file: File | Blob, name: string, onNote?: (note: ImportNote) => void, picked = false): Promise<Asset> {
  if (file.size > MAX_FILE_BYTES) throw new MediaError('{name} is larger than 4 GB', { name });
  // The first bytes decide when they are known: a photo without an extension, a video renamed to .jpg.
  const sniffed = sniffMime(new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer()));
  const image = sniffed ? sniffed.startsWith('image/') : isImage(file, name);
  // The stored type is what later decoding goes by (thumbnails, frames), so it must agree.
  if (sniffed && image !== file.type.startsWith('image/')) file = new Blob([file], { type: sniffed });
  if (image) {
    const head = new Uint8Array(await file.slice(0, 512 * 1024).arrayBuffer());
    const size = imageSize(head);
    if (size && size.width * size.height > MAX_IMAGE_PIXELS) throw new MediaError('This image is too large for this device ({mp} megapixels).', { mp: Math.round((size.width * size.height) / 1e6) });
    // A picture that moves comes in as its first frame, and that is said wherever the file was added from (V-227).
    if (animatedImage(head)) onNote?.({ kind: 'still' });
    file = await toDecodableImage(file);
  }
  let normalized: Blob | undefined;
  let timingCorrectionFailed = false;
  const originalAudioMime = picked && (sniffed === 'video/mp4' || sniffed === 'audio/mp4' || sniffed === 'video/quicktime') ? sniffed : undefined;
  const probed = await probe(file, originalAudioMime ? async (input, track, duration) => {
    try {
      const { normalizeImportedAac } = await import('./importAac');
      const correction = await normalizeImportedAac(input, track, file, duration, (bytes) => ensureRoom(bytes, name));
      if (correction instanceof Blob) normalized = correction;
      else if (correction) {
        timingCorrectionFailed = true;
        console.warn('Could not normalize imported AAC timing', correction.error);
      }
    } catch (error) {
      console.warn('Could not normalize imported AAC timing', error);
    }
  } : undefined);
  const stored = normalized ?? file;
  const asset = assetOf(uid(), name, stored, probed, onNote);
  try {
    await ensureRoom(stored.size, name);
    await putBlob(asset.id, stored);
  } catch (error) {
    if (!normalized) throw error;
    console.warn('Could not store the PCM copy of imported AAC', error);
    await ensureRoom(file.size, name);
    await putBlob(asset.id, file);
    onNote?.({ kind: 'audio-timing-fallback' });
    return { ...asset, mime: file.type, size: file.size };
  }
  if (normalized) {
    asset.originalAudioMime = originalAudioMime;
    onNote?.({ kind: 'audio-timing' });
  } else if (timingCorrectionFailed) onNote?.({ kind: 'audio-timing-fallback' });
  return asset;
}

/** The asset a probed file makes; what the person should hear about it goes to `onNote`. */
function assetOf(id: string, name: string, file: { type: string; size: number }, probed: Awaited<ReturnType<typeof probe>>, onNote?: (note: ImportNote) => void): Asset {
  const { soundError, promised, ...info } = probed;
  if (soundError) onNote?.({ kind: 'sound', error: soundError });
  if (promised) onNote?.({ kind: 'cut', kept: info.duration, total: promised });
  return { id, name, mime: file.type, size: file.size, ...info };
}

/**
 * Saves a camera take as the stored file `assetId` (docs/19 ADR-М5): its size, 0 for a take with no bytes. The room is
 * checked first, as for an import: the take's bytes are copied once.
 */
export async function saveTake(take: TakeWriter, assetId: string, name: string, type: string): Promise<number> {
  await ensureRoom(take.bytes, name);
  return take.save(assetId, type);
}

/** A file already in storage (a camera take) as an asset: read through the door by its id, never copied again. */
export async function importStored(assetId: string, name: string, onNote?: (note: ImportNote) => void): Promise<Asset> {
  const media = await openReader(assetId);
  if (!media) throw new MediaMissing();
  return assetOf(assetId, name, media, await probe(media), onNote);
}

/** Past this a picture is refused before decoding: 48 MP phone photos are fine, a 200 MP file takes the tab down. */
const MAX_IMAGE_PIXELS = 120e6;

/** Room kept free beyond the file itself: the project, thumbnails and the browser's own bookkeeping. */
const ROOM_MARGIN = 64 * 2 ** 20;

/**
 * Says before writing when the file will not fit (docs/12 stage 3): a full disk otherwise fails halfway, after the
 * person waited. Where the browser does not say how much room there is, the write itself is the check.
 */
export async function ensureRoom(bytes: number, name: string): Promise<void> {
  const est = await within(navigator.storage?.estimate?.() ?? Promise.resolve(undefined), 2000, () => undefined).catch(() => undefined);
  const free = est?.quota ? est.quota - (est.usage ?? 0) : Infinity;
  if (free < bytes + ROOM_MARGIN) {
    throw new MediaError('Not enough storage on this device for “{name}” ({mb} MB). Delete old projects or free up space, then try again.', { name, mb: Math.ceil(bytes / 1e6) });
  }
}

/** Imports files one by one; failures are reported per file instead of aborting the batch. */
export async function importFiles(
  files: File[], onError: (name: string, e: unknown) => void, onProgress?: (done: number, total: number) => void,
  onNote?: (name: string, note: ImportNote) => void,
): Promise<Asset[]> {
  const out: Asset[] = [];
  for (const [i, f] of files.entries()) {
    onProgress?.(i, files.length);
    try {
      out.push(await saveImport(f, f.name, (note) => onNote?.(f.name, note), true));
    } catch (e) {
      onError(f.name, e);
    }
  }
  return out;
}

const isImage = (f: Blob, name: string) => f.type.startsWith('image/') || /\.(heic|heif|jpe?g|png|webp|avif|gif)$/i.test(name);

/**
 * Photos the canvas pipeline can't decode directly (e.g. HEIC from iPhone on some browsers) are converted to
 * JPEG through an <img> element, which Safari decodes natively.
 */
async function toDecodableImage(file: Blob): Promise<Blob> {
  try {
    (await createImageBitmap(file)).close();
    return file.type ? file : new Blob([file], { type: 'image/jpeg' });
  } catch { /* fall through to <img> */ }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d')!.drawImage(img, 0, 0);
    try {
      return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new MediaError('This image format is not supported'))), 'image/jpeg', 0.92));
    } finally {
      letGo(c); // a photo's full size, up to 48 MP: not left to the collector (audit V-169)
    }
  } catch {
    throw new MediaError('This image format is not supported');
  } finally {
    URL.revokeObjectURL(url);
  }
}
