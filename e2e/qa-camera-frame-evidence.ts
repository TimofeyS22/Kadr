import type { Page, TestInfo } from '@playwright/test';
import { clearTimeout, setTimeout } from 'node:timers';

export const CAMERA_FRAME_CASE = 'a camera take is the same in the preview, the photo and the video, frame for frame (QA matrix: camera, Q-27)';

type ChunkFacts = { size: number; timecode: number };
type CameraEvidence = {
  audio?: AudioContext;
  source?: MediaStream;
  paints: number;
  events: unknown[];
  chunks: Blob[];
};

declare global {
  interface Window { cameraFrameEvidence?: CameraEvidence }
}

/** Observe the native recorder for the synthetic camera case, without replacing capture or storage. */
export function observeCameraFrames() {
  const evidence: CameraEvidence = window.cameraFrameEvidence = { paints: 0, events: [], chunks: [] };
  const NativeRecorder = window.MediaRecorder;
  window.MediaRecorder = class extends NativeRecorder {
    constructor(input: MediaStream, options?: MediaRecorderOptions) {
      super(input, options);
      const note = (event: string, chunk?: ChunkFacts, error?: string) => {
        const preview = document.querySelector<HTMLVideoElement>('.camera-video');
        evidence.events.push({
          event, time: performance.now(), mime: this.mimeType, state: this.state, chunk, error, paints: evidence.paints,
          previewTime: preview?.currentTime, previewFrames: preview?.getVideoPlaybackQuality?.().totalVideoFrames,
          audio: evidence.audio?.state, audioTime: evidence.audio?.currentTime,
          tracks: input.getTracks().map(({ id, kind, readyState, muted }) => ({
            kind, readyState, muted, source: Boolean(evidence.source?.getTrackById(id)),
          })),
        });
      };
      const start = this.start.bind(this), stop = this.stop.bind(this);
      this.start = (ms) => { note('start called'); start(ms); };
      this.stop = () => { note('stop called'); stop(); };
      this.addEventListener('start', () => note('start'));
      this.addEventListener('stop', () => note('stop'));
      this.addEventListener('error', (event) => note('error', undefined, String((event as Event & { error?: unknown }).error)));
      this.addEventListener('dataavailable', ({ data, timecode }) => {
        note('dataavailable', { size: data.size, timecode });
        if (data.size) evidence.chunks.push(data);
      });
    }
  };
}

function withinEvidenceBudget<T>(work: Promise<T>): Promise<T | undefined> {
  let cancel: () => void = () => undefined;
  const deadline = new Promise<undefined>((resolve) => {
    const timer = setTimeout(resolve, 4000);
    cancel = () => clearTimeout(timer);
  });
  return Promise.race([deadline, work.catch(() => undefined)]).finally(cancel);
}

type Bytes = { type: string; data: string };

async function readCameraBytes(side: 'native' | 'stored'): Promise<Bytes | null> {
  const encode = (blob: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  if (side === 'native') {
    const chunks = window.cameraFrameEvidence?.chunks;
    if (!chunks?.length) return null;
    return { type: chunks[0].type, data: await encode(new Blob(chunks)) };
  }

  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('kadr');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error('Opening the camera evidence database was blocked'));
  });
  const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const kv = () => db.transaction('kv').objectStore('kv');
  try {
    const keys = (await read(kv().getAllKeys())).map(String).filter((key) => /^c:[^:]+$/.test(key));
    if (keys.length !== 1) return null; // the scenario records one clip into a new project
    const key = keys[0];
    const { chunks, size, type } = await read(kv().get(key)) as { chunks: number; size: number; type: string };
    const parts = await Promise.all(Array.from({ length: chunks }, (_, i) => read(kv().get(`${key}:${i}`))));
    if (parts.some((part) => !(part instanceof ArrayBuffer))) throw new Error('A saved chunk is missing');
    const blob = new Blob(parts);
    if (blob.size !== size) throw new Error('The saved chunks do not match the stored size');
    return { type, data: await encode(blob) };
  } finally {
    db.close();
  }
}

/** Attach native and stored bytes separately so an incomplete capture can be distinguished from lost bytes while saving. */
export async function attachCameraFrameEvidence(page: Page, info: TestInfo) {
  if (page.isClosed()) return;
  const facts = await withinEvidenceBudget(page.evaluate(() => {
    const record = window.cameraFrameEvidence;
    if (!record) return undefined;
    return {
      events: record.events, paints: record.paints,
      duration: document.querySelector<HTMLInputElement>('.tl-position')?.max,
      alerts: Array.from(document.querySelectorAll('.camera [role="alert"]'), (element) => element.textContent),
    };
  }));
  if (!facts) return;
  await info.attach('camera-frame-evidence.json', { body: JSON.stringify(facts, null, 2), contentType: 'application/json' });
  await Promise.all((['native', 'stored'] as const).map(async (side) => {
    const work = page.evaluate(readCameraBytes, side).catch((error: unknown) => ({ error: String(error) }));
    const read = await withinEvidenceBudget(work);
    if (read === null) return;
    if (!read || 'error' in read) {
      await info.attach(`camera-${side}-read-error.txt`, { body: read?.error ?? 'The byte snapshot exceeded its diagnostic budget', contentType: 'text/plain' });
      return;
    }
    const extension = read.type.includes('webm') ? 'webm' : 'mp4';
    await info.attach(`camera-${side}.${extension}`, { body: Buffer.from(read.data, 'base64'), contentType: read.type });
  }));
}
