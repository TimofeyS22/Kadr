import type { CaptionWord } from '../core/types';
import { MediaError } from './media';

const API = '/api/speech';
export const SPEECH_SAMPLE_RATE = 16000;
export const SERVER_SPEECH_MAX_SECONDS = 600;
const WAV_HEADER = 44;
const MAX_BYTES = WAV_HEADER + SERVER_SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE * 2;
const WAIT_MS = 12 * 60_000;
const REQUEST_MS = 30_000;
const POLL_INTERVAL_MS = 1500;

export type ServerSpeechPhase = 'upload' | 'queued' | 'running';
interface SpeechResult { words: CaptionWord[]; language: 'russian'; speech: [number, number][] }
interface Job { id: string; token: string }

const unavailable = () => new MediaError('Server recognition is unavailable. Try again or choose On this device.');
const busy = () => new MediaError('The recognition server is busy. Try again in a minute or choose On this device.');
const timedOut = () => new MediaError('Server recognition timed out. Try again or choose On this device.');
export const serverSpeechTooLong = () => new MediaError('Server recognition supports projects up to 10 minutes. Choose On this device for longer projects.');

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;

const requestOptions: RequestInit = { mode: 'same-origin', redirect: 'error', cache: 'no-store', credentials: 'omit' };

async function request<T>(
  path: string, init: RequestInit, signal: AbortSignal | undefined, timeout: number,
  read: (response: Response) => T | Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const stop = () => controller.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await read(await fetch(path, { ...requestOptions, ...init, signal: controller.signal }));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

export async function serverSpeechAvailable(signal: AbortSignal): Promise<boolean> {
  try {
    return await request(`${API}/capabilities`, {}, signal, 5000, async (response) => {
      if (!response.ok) return false;
      const data = record(await response.json());
      return data?.available === true && data.model === 'gigaam-v3' && data.language === 'russian'
        && data.maxSeconds === SERVER_SPEECH_MAX_SECONDS && data.maxBytes === MAX_BYTES && data.retentionSeconds === 900;
    });
  } catch {
    return false;
  }
}

function wav(audio: Float32Array): ArrayBuffer {
  const pcmBytes = audio.length * 2;
  const bytes = new ArrayBuffer(WAV_HEADER + pcmBytes);
  const view = new DataView(bytes);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SPEECH_SAMPLE_RATE, true);
  view.setUint32(28, SPEECH_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, pcmBytes, true);
  for (let i = 0; i < audio.length; i++) {
    const sample = Math.max(-1, Math.min(1, audio[i]));
    view.setInt16(WAV_HEADER + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return bytes;
}

function speechResult(value: unknown, duration: number): SpeechResult {
  const data = record(value);
  if (data?.language !== 'russian' || !Array.isArray(data.words) || !Array.isArray(data.speech)) throw unavailable();
  const span = (a: unknown, b: unknown): [number, number] => {
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b) || a < 0 || a >= b || b > duration) {
      throw unavailable();
    }
    return [a, b];
  };
  return {
    language: 'russian',
    words: data.words.map((value: unknown) => {
      const word = record(value);
      if (typeof word?.text !== 'string' || !word.text.trim()) throw unavailable();
      const [t0, t1] = span(word.t0, word.t1);
      return { text: word.text, t0, t1 };
    }),
    speech: data.speech.map((value: unknown) => {
      if (!Array.isArray(value) || value.length !== 2) throw unavailable();
      return span(value[0], value[1]);
    }),
  };
}

function waitForPoll(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) { signal.removeEventListener('abort', stop); stop(); }
  });
}

/** Starts one explicitly authorized upload. The token exists only until this run returns. */
export async function recognizeOnServer(
  audio: Float32Array, signal: AbortSignal, onPhase: (phase: ServerSpeechPhase) => void,
): Promise<SpeechResult> {
  const duration = audio.length / SPEECH_SAMPLE_RATE;
  if (duration > SERVER_SPEECH_MAX_SECONDS) throw serverSpeechTooLong();
  if (!audio.length) throw unavailable();
  signal.throwIfAborted();
  let job: Job | undefined;
  try {
    onPhase('upload');
    await request(`${API}/jobs`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav(audio) }, signal, 120_000, async (response) => {
      if (response.status === 429) throw busy();
      if (response.status === 408) throw timedOut();
      if (response.status === 503 && record(await response.json().catch(() => null))?.error === 'queue_full') throw busy();
      if (response.status !== 202) throw unavailable();
      const data = record(await response.json());
      if (typeof data?.id !== 'string' || !/^[\w-]{1,128}$/.test(data.id)
        || typeof data.token !== 'string' || !/^[\w-]{1,256}$/.test(data.token)) throw unavailable();
      job = { id: data.id, token: data.token };
    });
    if (!job) throw unavailable();
    const path = `${API}/jobs/${job.id}`;
    const headers = { Authorization: `Bearer ${job.token}`, Prefer: 'wait=4' };
    const deadline = performance.now() + WAIT_MS;
    onPhase('queued');
    for (;;) {
      const started = performance.now();
      const remaining = deadline - started;
      if (remaining <= 0) throw timedOut();
      const data = await request(path, { headers }, signal, Math.min(REQUEST_MS, remaining), async (response) => {
        if (!response.ok) throw unavailable();
        return record(await response.json());
      });
      if (data?.status === 'done') return speechResult(data.result, duration);
      if (data?.status === 'error' && data.error === 'queue_timed_out') throw busy();
      if (data?.status === 'error' && data.error === 'recognition_timed_out') throw timedOut();
      if (data?.status !== 'queued' && data?.status !== 'running') throw unavailable();
      onPhase(data.status);
      const delay = Math.min(deadline, started + POLL_INTERVAL_MS) - performance.now();
      if (delay > 0) await waitForPoll(signal, delay);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MediaError) throw error;
    throw unavailable();
  } finally {
    if (job) {
      void request(`${API}/jobs/${job.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${job.token}` } },
        undefined, 5000, () => undefined).catch(() => undefined); // server expiry covers interrupted cleanup
    }
  }
}
