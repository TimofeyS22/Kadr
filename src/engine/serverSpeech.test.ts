import { afterEach, expect, it, vi } from 'vitest';
import type { Project } from '../core/types';
import { transcribeProjectOnServer } from './captions';
import { recognizeOnServer, serverSpeechAvailable } from './serverSpeech';

const { render, dispose } = vi.hoisted(() => ({ render: vi.fn(), dispose: vi.fn() }));
vi.mock('./audio', () => ({ renderAudioWindow: render, soundEntries: () => [] }));
vi.mock('./media', () => ({
  MediaPool: class { dispose = dispose; },
  MediaError: class extends Error {},
}));

const result = {
  language: 'russian',
  words: [{ text: 'Привет', t0: 1.1, t1: 1.5 }],
  speech: [[1.1, 1.5]],
};
const job = { id: 'job01', token: 'token01' };
const queued = () => Response.json(job, { status: 202 });

afterEach(() => {
  render.mockReset();
  dispose.mockReset();
  vi.unstubAllGlobals();
});

it('checks availability without sending audio or authorizing a job', async () => {
  const fetcher = vi.fn(async () => Response.json({
    available: true, model: 'gigaam-v3', language: 'russian',
    maxSeconds: 600, maxBytes: 19_200_044, retentionSeconds: 900,
  }));
  vi.stubGlobal('fetch', fetcher);
  expect(await serverSpeechAvailable(new AbortController().signal)).toBe(true);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/speech/capabilities', expect.objectContaining({ mode: 'same-origin', redirect: 'error' }));
  const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(init.body).toBeUndefined();
  expect(init.method ?? 'GET').toBe('GET');
});

function project(duration: number): Project {
  return {
    assets: { voice: { hasAudio: true }, music: { library: true, hasAudio: true } },
    tracks: [
      { clips: [{ kind: 'video', assetId: 'voice', start: 0, duration }] },
      { clips: [{ kind: 'audio', assetId: 'music', start: 0, duration }] },
    ],
  } as unknown as Project;
}

it('mixes only the requested voice range and sends PCM WAV with timeline timing', async () => {
  const tone = new Float32Array(48000).fill(0.5);
  render.mockResolvedValue({ getChannelData: () => tone });
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      expect(path).toBe('/api/speech/jobs');
      expect(init.headers).toEqual({ 'Content-Type': 'audio/wav' });
      const pcm = new DataView(init.body as ArrayBuffer);
      expect(pcm.byteLength).toBe(64_044);
      expect(pcm.getUint16(22, true)).toBe(1);
      expect(pcm.getUint32(24, true)).toBe(16000);
      expect(pcm.getUint16(34, true)).toBe(16);
      expect(pcm.getInt16(44 + 15999 * 2, true)).toBe(0);
      expect(pcm.getInt16(44 + 16000 * 2, true)).toBe(16384);
      return queued();
    }
    expect(path).toBe('/api/speech/jobs/job01');
    expect(init.headers).toEqual({ Authorization: 'Bearer token01' });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ status: 'done', result });
  });
  vi.stubGlobal('fetch', fetcher);
  const onPhase = vi.fn();
  const tr = await transcribeProjectOnServer(project(2), onPhase, new AbortController().signal, [[1, 2]]);
  expect(tr).toMatchObject({ ...result, ranges: [[1, 2]], engine: 'ru', detected: false });
  expect(render).toHaveBeenCalledTimes(1);
  expect(render.mock.calls[0][0].tracks.flatMap((track: Project['tracks'][number]) => track.clips)).toMatchObject([{ assetId: 'voice' }]);
  expect(render.mock.calls[0].slice(2, 5)).toEqual([1, 2, 48000]);
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(onPhase.mock.calls.flat()).toEqual(['prepare', 'upload', 'queued']);
  expect(fetcher.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['POST', 'GET', 'DELETE']);
});

it('rejects a project beyond the server limit before rendering or uploading', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await expect(transcribeProjectOnServer(project(600.01), vi.fn(), new AbortController().signal, [[0, 1]]))
    .rejects.toThrow('10 minutes');
  expect(render).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it('rejects malformed transcript times and deletes the job', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(queued())
    .mockResolvedValueOnce(Response.json({ status: 'done', result: { ...result, words: [{ text: 'Привет', t0: 0, t1: 3 }] } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetcher);
  await expect(recognizeOnServer(new Float32Array(16000), new AbortController().signal, vi.fn())).rejects.toThrow('unavailable');
  expect(fetcher).toHaveBeenLastCalledWith('/api/speech/jobs/job01', expect.objectContaining({ method: 'DELETE' }));
});

it('cancels the poll and requests deletion with a fresh signal', async () => {
  const ac = new AbortController();
  const fetcher = vi.fn(async (_path: string, init: RequestInit) => {
    if (init.method === 'POST') return queued();
    if (init.method === 'DELETE') {
      expect(init.signal?.aborted).toBe(false);
      return new Response(null, { status: 204 });
    }
    ac.abort();
    init.signal?.throwIfAborted();
    throw new Error('Poll did not abort');
  });
  vi.stubGlobal('fetch', fetcher);
  await expect(recognizeOnServer(new Float32Array(16000), ac.signal, vi.fn())).rejects.toHaveProperty('name', 'AbortError');
  expect(fetcher.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['POST', 'GET', 'DELETE']);
});

it('does not upload on an already cancelled consented run', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await expect(recognizeOnServer(new Float32Array(16000), AbortSignal.abort(), vi.fn())).rejects.toHaveProperty('name', 'AbortError');
  expect(fetcher).not.toHaveBeenCalled();
});
