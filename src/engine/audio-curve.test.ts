import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createAudioClip, createProject } from '../core/defaults';
import { sourceTime } from '../core/timeline';
import type { Asset } from '../core/types';
import type { AudioWindowMix as Mix, renderAudioWindow as Render } from './audio';
import type { MediaPool } from './media';

type Node = { buffer: AudioBuffer; when: number; offset: number; end: number; rate: number };
let AudioWindowMix: typeof Mix;
let renderAudioWindow: typeof Render;
let now = 0;
const nodes: Node[] = [];

beforeAll(async () => {
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return null; } });
  vi.stubGlobal('self', globalThis);
  vi.stubGlobal('OfflineAudioContext', class {
    get currentTime() { return now; }
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }; }
    createBufferSource() {
      const queued: Node = { buffer: null!, when: 0, offset: 0, end: 0, rate: 1 };
      return {
        buffer: null as AudioBuffer | null, playbackRate: { value: 1 }, connect() {},
        start(when: number, offset: number) {
          Object.assign(queued, { buffer: this.buffer, when, offset, rate: this.playbackRate.value });
          nodes.push(queued);
        },
        stop(end: number) { queued.end = end; },
      };
    }
    startRendering() { return Promise.resolve(null); }
  });
  ({ AudioWindowMix, renderAudioWindow } = await import('./audio'));
});
afterAll(() => vi.unstubAllGlobals());

const asset: Asset = { id: 'tone', kind: 'audio', name: 'tone.wav', mime: 'audio/wav', width: 0, height: 0, duration: 10, size: 1, hasAudio: true };
const clip = { ...createAudioClip(asset), in: 0.125, duration: 3, curve: [0.5, 2, 0.3, 1.5, 1.2] };
const project = createProject('Curve', '16:9');
project.assets[asset.id] = asset;
project.tracks.push({ id: 'audio', kind: 'audio', clips: [clip] });
const render = (parts: { timestamp: number; duration: number; buffer: AudioBuffer }[], after?: () => void) => ({
  audioSink: async () => ({
    async *buffers() { for (const part of parts) { yield part; after?.(); } },
  }),
}) as unknown as MediaPool;

it('uses the table at every scheduled start and midpoint, independently of native buffer size', async () => {
  const from = 0.125, to = 2.875;
  now = 0.371;
  for (const samples of [1024, 96000]) {
    const duration = samples / 48000;
    const parts = Array.from({ length: Math.ceil(asset.duration / duration) }, (_, i) =>
      ({ timestamp: i * duration, duration, buffer: { duration } as AudioBuffer }));
    nodes.length = 0;
    await renderAudioWindow(project, render(parts), from, to, 48000);
    const start = sourceTime(clip, from + now), end = sourceTime(clip, to);
    const activeParts = parts.filter((part) => part.timestamp < end && part.timestamp + part.duration > start);
    expect(nodes.length).toBeLessThanOrEqual(activeParts.length + 255);
    expect(nodes[0].when).toBeCloseTo(now, 10);
    expect(nodes.at(-1)?.end).toBeCloseTo(to - from, 10);
    const starts = new Map(parts.map(({ buffer, timestamp }) => [buffer, timestamp]));
    for (const [i, node] of nodes.entries()) {
      if (i) expect(node.when).toBeCloseTo(nodes[i - 1].end, 10);
      const timestamp = starts.get(node.buffer);
      expect(timestamp).toBeDefined();
      for (const at of [node.when, (node.when + node.end) / 2]) {
        const observed = timestamp! + node.offset + (at - node.when) * node.rate;
        expect(observed).toBeCloseTo(sourceTime(clip, from + at), 9);
      }
    }
  }
  now = 0;
});

it('does not schedule a decoded part that arrives after abort', async () => {
  nodes.length = 0;
  now = 0;
  const abort = new AbortController();
  const first = { duration: 1 } as AudioBuffer, second = { duration: 4 } as AudioBuffer;
  const mix = new AudioWindowMix(project, render([
    { timestamp: 0, duration: 1, buffer: first },
    { timestamp: 1, duration: 4, buffer: second },
  ], () => abort.abort()), 48000, abort.signal, 2);
  try {
    await expect(mix.render(0, 3)).rejects.toMatchObject({ name: 'AbortError' });
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.every((node) => node.buffer === first)).toBe(true);
  } finally { mix.dispose(); }
});
