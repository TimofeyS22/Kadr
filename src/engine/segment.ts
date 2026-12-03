// Person segmentation for "Remove background": MediaPipe selfie segmenter (on device, ~250 KB model). It runs in the
// vision worker (audit V-167): the mask read back from the GPU held up the page's thread every frame.
import type { ImageSegmenter } from '@mediapipe/tasks-vision';
import type { SegMask } from './text';
import { modelLoad } from './modelLoad';
import { askVision, bitmapAt, releasePersonWorker, runtimeBytes, visionFiles, visionWorker } from './vision';
import { loadPersonDetector, loadSegmenter, personConfidence, personSeen } from './visionCore';
import type { Got } from './watchedFetch';

/** On the page, where no worker can run it (vision.ts). */
let segmenter: Promise<ImageSegmenter> | null = null;
/** In the worker: loaded once, with the same time limit and offline message as on the page. */
let warmed: Promise<unknown> | null = null;
/** Who hears the runtime's download while the segmenter loads (SW-L-3); each piece also keeps the load alive. */
const ears = new Set<(g: Got) => void>();
const tell = (alive: () => void) => (g: Got) => { alive(); ears.forEach((f) => f(g)); };

function getSegmenter(): Promise<ImageSegmenter> {
  segmenter ??= modelLoad(async (alive) => loadSegmenter(visionFiles('page'), await runtimeBytes('page', tell(alive))), (late) => late.close());
  segmenter.catch(() => { segmenter = null; });
  return segmenter;
}

/** Loads the model ahead of time (e.g. when the user turns the feature on); `progress` hears the runtime's download. */
export function warmSegmenter(progress?: (g: Got) => void): Promise<unknown> {
  if (progress) ears.add(progress);
  const w = visionWorker('segmenter');
  let p: Promise<unknown>;
  if (!w) p = getSegmenter();
  else {
    // A model that arrives after the limit stays in the worker, ready for the next try.
    warmed ??= modelLoad(async (alive) => askVision(w, { op: 'warm', model: 'segmenter', runtime: await runtimeBytes('worker', tell(alive)) }), () => undefined);
    warmed.catch(() => { warmed = null; });
    p = warmed;
  }
  return progress ? p.finally(() => ears.delete(progress)) : p;
}

/**
 * The segmenter reads 256×256 and answers at the size of the picture it is given: a 1080p frame came back as a
 * 1920×1080 mask, read back from the GPU, turned into bytes, smoothed on the page's thread, sent and uploaded to WebGL —
 * 2 M pixels a frame for an answer scaled up from 256 (SW-L-1). The worker gets the picture at most this big on its
 * long side, and the compositor scales the mask up as MediaPipe did.
 */
const MASK_SIDE = 512;

/** The worker's answer for a copy of `image`, or undefined when there is no worker (any more): the page answers then. */
async function maskInWorker(image: TexImageSource) {
  if (!visionWorker('segmenter')) return undefined;
  await warmSegmenter();
  const w = visionWorker('segmenter');
  return w ? askVision(w, { op: 'mask', image: await bitmapAt(image, MASK_SIDE) }) : undefined;
}

const cache = new Map<string, SegMask>();
const previous = new Map<string, { t: number; w: number; h: number; data: Uint8Array }>();

/**
 * Video frames (keys `clipId:time:…`): blend with the previous frame's mask so the cut-out edge doesn't shimmer
 * (docs/05 M4). Only consecutive frames (≤ 0.1 s apart) blend, so a seek never drags in a stale mask; playback
 * and export both run frames in order, so they get the same result.
 */
function smoothInTime(key: string, data: Uint8Array, w: number, h: number): void {
  const [clip, ts] = key.split(':');
  const t = Number(ts);
  if (!clip || !Number.isFinite(t)) return;
  const p = previous.get(clip);
  if (p && p.w === w && p.h === h && t > p.t && t - p.t <= 0.1) {
    for (let i = 0; i < data.length; i++) data[i] = Math.round(data[i] * 0.65 + p.data[i] * 0.35);
  }
  previous.set(clip, { t, w, h, data });
  if (previous.size > 8) previous.delete(previous.keys().next().value!);
}

type PersonCheck = (image: ImageBitmap) => Promise<boolean>;
let personChecks = 0;

/** The classifier is needed just while checking a clip. Release its WASM heap before creating rendering masks. */
export async function withPersonDetector<T>(
  progress: (g: Got) => void,
  check: (ready: Promise<PersonCheck>) => Promise<T>,
): Promise<T> {
  const worker = visionWorker('person');
  const where = worker ? 'worker' : 'page';
  const runtime = (alive: () => void) => runtimeBytes(where, (g) => { alive(); progress(g); });
  if (worker) {
    personChecks++;
    try {
      const loaded = modelLoad(async (alive) => askVision(worker, { op: 'warm', model: 'person', runtime: await runtime(alive) }), () => undefined);
      return await check(loaded.then((): PersonCheck => async (image) => {
        const out = await askVision(worker, { op: 'person', image: await bitmapAt(image, MASK_SIDE) });
        if (!('person' in out)) throw new Error('Unexpected response from the Cutout person check');
        return out.person;
      }));
    } finally {
      if (--personChecks === 0) releasePersonWorker(worker);
    }
  }
  const loaded = modelLoad(async (alive) => loadPersonDetector(visionFiles(where), await runtime(alive)), (late) => late.close());
  try {
    return await check(loaded.then((detector): PersonCheck => async (image) => {
      const sample = await bitmapAt(image, MASK_SIDE);
      try {
        return personSeen(detector, sample);
      } finally {
        sample.close();
      }
    }));
  } finally {
    void loaded.then((detector) => detector.close(), () => undefined);
  }
}

/** Person mask for an image; `key` identifies the exact frame so paused previews don't recompute. */
export async function personMask(key: string, image: TexImageSource): Promise<SegMask | null> {
  const hit = cache.get(key);
  if (hit) return hit;
  const out = await maskInWorker(image);
  const m = out && 'mask' in out ? out.mask : personConfidence(await getSegmenter(), image);
  if (!m) return null;
  smoothInTime(key, m.data, m.w, m.h);
  const mask: SegMask = { data: m.data, w: m.w, h: m.h, key };
  cache.set(key, mask);
  if (cache.size > 12) cache.delete(cache.keys().next().value!);
  return mask;
}
