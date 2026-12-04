// The preview follows the sound that is heard, not the sound being computed (audit V-157): in Bluetooth headphones the
// two are 150–300 ms apart, and the picture ran ahead of its sound.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AudioEngine as Engine } from './audio';
import { expectedAudioKey, timelineTimeOf } from '../core/timeline';
import type { Project, SoundClip } from '../core/types';
import type { MediaPool } from './media';
import type { PreviewAudio } from './sound';

// The engine's imports reach code that makes canvases at load; Node has none.
let AudioEngine: typeof Engine;
beforeAll(async () => {
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return null; } });
  vi.stubGlobal('self', globalThis);
  ({ AudioEngine } = await import('./audio'));
});

type Clock = { currentTime: number; outputLatency?: number; baseLatency?: number; getOutputTimestamp?: () => AudioTimestamp };
/** An engine playing from timeline second 2, started when the context was at 5 s, now at `ctx.currentTime`. */
function playing(ctx: Clock, startCtx = 5): Engine {
  const e = new AudioEngine();
  Object.assign(e as unknown as { ctx: Clock; startTl: number; startCtx: number }, { ctx, startTl: 2, startCtx });
  return e;
}

describe('the audible clock', () => {
  it('Bluetooth headphones: the output timestamp says what is heard, 250 ms behind what is computed', () => {
    const e = playing({ currentTime: 10, outputLatency: 0.25, getOutputTimestamp: () => ({ contextTime: 9.75, performanceTime: performance.now() }) });
    expect(e.now()).toBeCloseTo(7, 3);
    expect(e.heard()).toBeCloseTo(6.75, 2);
  });

  it("the timestamp is moved on to this moment on the page's clock", () => {
    const e = playing({ currentTime: 10, getOutputTimestamp: () => ({ contextTime: 9.5, performanceTime: performance.now() - 200 }) });
    expect(e.heard()).toBeCloseTo(6.7, 1);
  });

  it('without a timestamp (or before the device played anything) the reported latencies are taken off', () => {
    expect(playing({ currentTime: 10, outputLatency: 0.2, baseLatency: 0.01 }).heard()).toBeCloseTo(6.79, 3);
    expect(playing({ currentTime: 10, outputLatency: 0.2, getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }) }).heard()).toBeCloseTo(6.8, 3);
  });

  it('never ahead of what is computed, never before the start, and held while the sound is primed', () => {
    expect(playing({ currentTime: 10, getOutputTimestamp: () => ({ contextTime: 12, performanceTime: performance.now() }) }).heard()).toBeCloseTo(7, 3);
    expect(playing({ currentTime: 5.1, outputLatency: 0.3 }).heard()).toBe(2);
    expect(playing({ currentTime: 10, outputLatency: 0.3 }, Infinity).heard()).toBe(2);
  });

  it('a stamp on a broken clock is not believed: the picture does not freeze, the reported latency is used', () => {
    const ahead = { contextTime: 9.8, performanceTime: performance.now() + 5000 };
    expect(playing({ currentTime: 10, outputLatency: 0.2, getOutputTimestamp: () => ahead }).heard()).toBeCloseTo(6.8, 3);
  });

  it('a wired speaker barely moves: 20 ms', () => {
    expect(playing({ currentTime: 10, outputLatency: 0.02 }).heard()).toBeCloseTo(6.98, 3);
  });
});

it.each([{ curve: undefined }, { curve: [0.5, 1, 2] }])('admits native windows on the mapped source clock (0.25× with curve $curve)', async ({ curve }) => {
  vi.useFakeTimers();
  try {
    const ctx = { currentTime: 0 };
    const engine = new AudioEngine();
    Object.assign(engine, { ctx, master: {} });
    const clip = {
      kind: 'audio', id: 'clip', assetId: 'original', audioAssetId: 'processed',
      start: 3, in: 0, speed: 0.25, duration: 104, curve, keepPitch: false, enhance: true,
      volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
    } as SoundClip;
    const c = { ...clip, audioKey: expectedAudioKey(clip) };
    const p = {
      tracks: [{ kind: 'audio', clips: [c] }],
      assets: { processed: { hasAudio: true, mime: 'audio/mp4', duration: 26 } },
    } as unknown as Project;
    const audioSink = vi.fn(async (_id: string, _preview?: PreviewAudio) => null);
    engine.start(p, clip.start, { audioSink } as unknown as MediaPool, true);
    await vi.advanceTimersByTimeAsync(0);

    const preview = audioSink.mock.calls[0][1];
    expect(preview).toBeDefined();
    const opens = vi.fn();
    const waiting = preview!.waitForSource(10).then(opens);
    const boundary = 0.05 + timelineTimeOf(clip, 10) - clip.start;
    if (curve) expect(boundary).not.toBeCloseTo(40.05);
    else expect(boundary).toBeCloseTo(40.05);
    ctx.currentTime = boundary - 0.01;
    await vi.advanceTimersByTimeAsync(100);
    expect(opens).not.toHaveBeenCalled();
    ctx.currentTime = boundary + 0.01;
    await vi.advanceTimersByTimeAsync(100);
    await waiting;
    expect(opens).toHaveBeenCalledTimes(1);
    engine.stop();
    expect(preview!.signal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('uses absolute live levels with duplicate clip IDs, including later sources, and releases them on Stop', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioScheduledSourceNode', class {});
  const makeGain = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  });
  const master = makeGain();
  const ctx = { currentTime: 0, createGain: vi.fn(makeGain) };
  const makeClip = (id: string, start: number, assetId = id) => ({
    id, kind: 'audio', assetId, start, duration: 1, in: 0, speed: 1,
    volume: 1, muted: false, fadeIn: 0.1, fadeOut: 0.1,
  }) as SoundClip;
  const clips = [makeClip('ended', 0), makeClip('live', 2), makeClip('live', 6, 'later'), makeClip('aborted', 10)];
  const p = {
    tracks: [{ kind: 'audio', clips }],
    assets: Object.fromEntries(clips.map((clip) => [clip.assetId, { hasAudio: true }])),
  } as unknown as Project;
  const sink = { async *buffers() { /* No PCM is needed to exercise the two gain stages. */ } };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const audioSink = vi.fn(async (id: string) => {
    if (id === 'aborted') await pending;
    return sink;
  });
  const engine = new AudioEngine();
  Object.assign(engine, { ctx, master });
  const entries = (live: number, later: number) => clips.map((clip, i) => ({
    clip: { ...clip, volume: [1, live, later, 1][i] }, fadeIn: 0.1, fadeOut: 0.1, duck: 0,
  }));
  try {
    engine.start(p, 2, { audioSink } as unknown as MediaPool, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.createGain).toHaveBeenCalledTimes(2);
    const [envelope, level] = ctx.createGain.mock.results.map((r) => r.value);
    expect(envelope.connect).toHaveBeenCalledWith(level);
    expect(level.connect).toHaveBeenCalledWith(master);

    ctx.currentTime = 0.2;
    engine.updateVolumes(entries(0.75, 0.5));
    ctx.currentTime = 0.4;
    engine.updateVolumes(entries(0.6, 0.3));
    expect(level.gain.setValueAtTime.mock.calls).toEqual([[0.75, 0.2], [0.6, 0.4]]);
    expect(envelope.gain.setValueAtTime).toHaveBeenCalledTimes(1);

    ctx.currentTime = 3;
    await vi.advanceTimersByTimeAsync(100);
    expect(ctx.createGain).toHaveBeenCalledTimes(4);
    expect(ctx.createGain.mock.results[3].value.gain.value).toBe(0.3);

    ctx.currentTime = 8;
    await vi.advanceTimersByTimeAsync(100);
    expect(audioSink.mock.calls.map(([id]) => id)).toEqual(['live', 'later', 'aborted']);
    engine.stop();
    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(ctx.createGain).toHaveBeenCalledTimes(4);
    for (const { value } of ctx.createGain.mock.results) expect(value.disconnect).toHaveBeenCalledTimes(1);
    engine.updateVolumes(entries(0.2, 0.4));
    expect(level.gain.setValueAtTime).toHaveBeenCalledTimes(2);
  } finally {
    engine.stop();
    release();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('cancels just the muted slot, reopens on the shared clock, and discards an aborted decode', async () => {
  vi.useFakeTimers();
  class Source {
    buffer?: AudioBuffer;
    playbackRate = { value: 1 };
    connect = vi.fn();
    disconnect = vi.fn();
    start = vi.fn();
    stop = vi.fn();
  }
  vi.stubGlobal('AudioScheduledSourceNode', Source);
  const makeGain = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  });
  const master = makeGain();
  const ctx = { currentTime: 0, createGain: vi.fn(makeGain), createBufferSource: vi.fn(() => new Source()) };
  const makeClip = (assetId: string, muted: boolean) => ({
    id: 'repeated', kind: 'audio', assetId, start: 0, duration: 12, in: 0, speed: 1,
    volume: 1, muted, fadeIn: 0, fadeOut: 0,
  }) as SoundClip;
  const backing = makeClip('backing', false), target = makeClip('target', true);
  const project = {
    tracks: [{ kind: 'audio', clips: [target, backing] }],
    assets: { backing: { hasAudio: true }, target: { hasAudio: true } },
  } as unknown as Project;
  const chunks = { async *buffers() { yield { buffer: { duration: 8 } as AudioBuffer, timestamp: 0, duration: 8 }; } };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  const audioSink = vi.fn(async (id: string, _preview?: PreviewAudio) => {
    if (id === 'target' && ++attempts > 1) await pending;
    return chunks;
  });
  const engine = new AudioEngine();
  Object.assign(engine, { ctx, master });
  const entries = (clips: SoundClip[]) => clips.map((clip) => ({ clip, fadeIn: 0, fadeOut: 0, duck: 0 }));
  try {
    engine.start(project, 0, { audioSink } as unknown as MediaPool, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(audioSink.mock.calls.map(([id]) => id)).toEqual(['backing']);
    const primary = ctx.createBufferSource.mock.results[0].value;
    expect(primary.start).toHaveBeenCalledExactlyOnceWith(0.05, 0);

    ctx.currentTime = 3.05;
    const audible = { ...target, muted: false, volume: 0.5 };
    engine.updateAudibility(project, entries([audible, backing]), [undefined, 0]);
    await vi.advanceTimersByTimeAsync(0);
    const branch = ctx.createBufferSource.mock.results[1].value;
    expect(branch.start).toHaveBeenCalledExactlyOnceWith(3.05, 3);
    expect(ctx.createGain.mock.results[3].value.gain.value).toBe(0.5);

    engine.updateAudibility(project, entries([backing]), [1]);
    expect(branch.disconnect).toHaveBeenCalledOnce();
    expect(branch.stop).toHaveBeenLastCalledWith();
    expect(audioSink.mock.calls[1][1]?.signal.aborted).toBe(true);
    expect(primary.disconnect).not.toHaveBeenCalled();

    engine.updateAudibility(project, entries([audible, backing]), [undefined, 0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(audioSink.mock.calls[2][1]?.signal.aborted).toBe(false);
    engine.stop();
    expect(primary.disconnect).toHaveBeenCalledOnce();
    expect(audioSink.mock.calls[2][1]?.signal.aborted).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(2);
  } finally {
    engine.stop();
    release();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('applies the newest envelope at the current clock and ignores a superseded duck map', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioScheduledSourceNode', class {});
  const makeGain = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  });
  const master = makeGain();
  const ctx = { currentTime: 0, createGain: vi.fn(makeGain) };
  const makeClip = (assetId: string) => ({
    id: assetId, kind: 'audio', assetId, start: 0, duration: 12, in: 0, speed: 1, volume: 1,
    muted: false, fadeIn: 0, fadeOut: 0,
  }) as SoundClip;
  const speaker = makeClip('speaker'), music = makeClip('music');
  const projectWith = (bed: SoundClip) => ({
    tracks: [{ kind: 'audio', clips: [speaker, bed] }],
    assets: { speaker: { hasAudio: true }, music: { hasAudio: true } },
  }) as unknown as Project;
  const entries = (bed: SoundClip) => [speaker, bed].map((clip) => ({ clip, fadeIn: 0, fadeOut: clip.fadeOut, duck: clip.duck ?? 0 }));
  let release!: (peaks: Float32Array) => void;
  const wave = new Promise<Float32Array>((resolve) => { release = resolve; });
  const peaks = new Float32Array(12 * 50 + 1).fill(0.25);
  const waveform = vi.spyOn(await import('./media'), 'waveform').mockReturnValueOnce(wave);
  const audioSink = vi.fn(async () => ({ async *buffers() { /* Only automation is observed in this test. */ } }));
  const engine = new AudioEngine();
  Object.assign(engine, { ctx, master });
  try {
    engine.start(projectWith(music), 0, { audioSink } as unknown as MediaPool, true);
    await vi.advanceTimersByTimeAsync(0);
    const gain = ctx.createGain.mock.results[2].value.gain;
    ctx.currentTime = 8.05;
    const faded = { ...music, fadeOut: 5 };
    engine.updateEnvelopes(projectWith(faded), entries(faded), false);
    expect(gain.cancelScheduledValues).toHaveBeenLastCalledWith(8.05);
    expect(gain.setValueAtTime).toHaveBeenLastCalledWith(0.8, 8.05);
    expect(gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 12.05);

    const ducked = { ...faded, duck: 0.6 };
    engine.updateEnvelopes(projectWith(ducked), entries(ducked), true);
    expect(waveform).toHaveBeenCalledExactlyOnceWith('speaker');
    expect(gain.setValueAtTime).toHaveBeenCalledTimes(2);
    ctx.currentTime = 9.05;
    engine.updateEnvelopes(projectWith(faded), entries(faded), true);
    expect(gain.setValueAtTime).toHaveBeenLastCalledWith(0.6, 9.05);
    release(peaks);
    await vi.advanceTimersByTimeAsync(0);
    expect(gain.setValueAtTime).toHaveBeenCalledTimes(3);
    expect(audioSink).toHaveBeenCalledTimes(2);
    expect(ctx.createGain).toHaveBeenCalledTimes(4);
  } finally {
    engine.stop();
    release(peaks);
    waveform.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('starts late audio at the interpolated gain and skips automation if the clip already ended', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioScheduledSourceNode', class {});
  const makeGain = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  });
  const master = makeGain();
  const ctx = { currentTime: 0, createGain: vi.fn(makeGain) };
  const makeClip = (assetId: string, duration: number) => ({
    id: assetId, kind: 'audio', assetId, start: 0, duration, in: 0, speed: 1, volume: 1,
    muted: false, fadeIn: 0, fadeOut: 5,
  }) as SoundClip;
  const playing = makeClip('playing', 12), expired = makeClip('expired', 7);
  const p = {
    tracks: [{ kind: 'audio', clips: [playing, expired] }],
    assets: { playing: { hasAudio: true }, expired: { hasAudio: true } },
  } as unknown as Project;
  let release!: () => void;
  const pending = new Promise<void>((ready) => { release = ready; });
  const drain = vi.fn();
  const pool = {
    async audioSink() {
      await pending;
      return { async *buffers() { drain(); } };
    },
  } as unknown as MediaPool;
  const engine = new AudioEngine();
  Object.assign(engine, { ctx, master });
  try {
    engine.start(p, 0, pool);
    await vi.advanceTimersByTimeAsync(0);
    ctx.currentTime = 8.05;
    release();
    await vi.advanceTimersByTimeAsync(0);
    const [active, , ended] = ctx.createGain.mock.results.map(({ value }) => value.gain);
    expect(active.setValueAtTime).toHaveBeenCalledExactlyOnceWith(0.8, 8.05);
    expect(active.linearRampToValueAtTime).toHaveBeenCalledExactlyOnceWith(0, 12.05);
    expect(ended.setValueAtTime).not.toHaveBeenCalled();
    expect(drain).toHaveBeenCalledTimes(2);
  } finally {
    engine.stop();
    release();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('keeps the original source through successive split mappings and releases it on mute', async () => {
  vi.useFakeTimers();
  class Source {
    buffer?: AudioBuffer;
    playbackRate = { value: 1 };
    connect = vi.fn();
    disconnect = vi.fn();
    start = vi.fn();
    stop = vi.fn();
  }
  vi.stubGlobal('AudioScheduledSourceNode', Source);
  const makeGain = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  });
  const ctx = { currentTime: 0, createGain: vi.fn(makeGain), createBufferSource: vi.fn(() => new Source()) };
  const makeClip = (start: number, duration: number) => ({
    id: 'clip', kind: 'audio', assetId: 'original', start, duration, in: start, speed: 1,
    volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
  }) as SoundClip;
  const p = {
    tracks: [{ kind: 'audio', clips: [makeClip(0, 12)] }],
    assets: { original: { hasAudio: true } },
  } as unknown as Project;
  const mix = (clips: SoundClip[]) => clips.map((clip) => ({ clip, fadeIn: 0, fadeOut: 0, duck: 0 }));
  const audioSink = vi.fn(async () => ({
    async *buffers() { yield { buffer: { duration: 12 } as AudioBuffer, timestamp: 0, duration: 12 }; },
  }));
  const engine = new AudioEngine();
  Object.assign(engine, { ctx, master: makeGain() });
  try {
    engine.start(p, 0, { audioSink } as unknown as MediaPool, true);
    await vi.advanceTimersByTimeAsync(0);
    const source = ctx.createBufferSource.mock.results[0].value;
    const gain = ctx.createGain.mock.results[1].value.gain;
    const first = makeClip(0, 3), second = makeClip(3, 3), tail = makeClip(6, 6);
    ctx.currentTime = 3.125;
    engine.updateAudibility(p, mix([first, makeClip(3, 9)]), [undefined, 0]);
    ctx.currentTime = 6.125;
    engine.updateAudibility(p, mix([first, second, tail]), [0, undefined, 1]);
    engine.updateVolumes(mix([first, second, { ...tail, volume: 0.6 }]));
    await vi.advanceTimersByTimeAsync(0);
    expect(audioSink).toHaveBeenCalledTimes(1);
    expect(source.stop).toHaveBeenCalledExactlyOnceWith(12.05);
    expect(gain.setValueAtTime).toHaveBeenCalledExactlyOnceWith(0.6, 6.125);

    engine.updateAudibility(p, mix([first, second]), [0, 1]);
    expect(source.stop).toHaveBeenLastCalledWith();
    expect(source.disconnect).toHaveBeenCalledOnce();
    engine.updateAudibility(p, mix([first, second, tail]), [0, 1, undefined]);
    await vi.advanceTimersByTimeAsync(0);
    const reopened = ctx.createBufferSource.mock.results[1].value;
    expect(reopened.start).toHaveBeenCalledExactlyOnceWith(6.125, 6.075);
    engine.stop();
    expect(reopened.stop).toHaveBeenLastCalledWith();
    expect(reopened.disconnect).toHaveBeenCalledOnce();
    expect(source.disconnect).toHaveBeenCalledOnce();
  } finally {
    engine.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('starts two primed clips at one future time even when building their sources advances the context', async () => {
  vi.useFakeTimers();
  const makeGain = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  });
  const ctx = {
    currentTime: 0,
    createGain: makeGain,
    createBufferSource() {
      ctx.currentTime += 0.16;
      return new Source();
    },
  };
  const starts: { now: number; when: number; offset: number }[] = [];
  class Source {
    buffer?: AudioBuffer;
    playbackRate = { value: 1 };
    connect = vi.fn();
    disconnect = vi.fn();
    start(when: number, offset: number) { starts.push({ now: ctx.currentTime, when, offset }); }
    stop = vi.fn();
  }
  vi.stubGlobal('AudioScheduledSourceNode', Source);
  const clip = (id: string) => ({
    kind: 'audio', id, assetId: id, start: 0, in: 0, speed: 1, duration: 3,
    volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
  } as SoundClip);
  const project = {
    tracks: [{ kind: 'audio', clips: [clip('one'), clip('two')] }],
    assets: { one: { hasAudio: true }, two: { hasAudio: true } },
  } as unknown as Project;
  const audioSink = async () => ({
    async *buffers() { yield { buffer: { duration: 2 } as AudioBuffer, timestamp: 0, duration: 2, previewWindow: true }; },
  });
  const engine = new AudioEngine();
  Object.assign(engine, { ctx, master: makeGain() });
  try {
    engine.start(project, 0, { audioSink } as unknown as MediaPool, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toHaveLength(2);
    expect(starts.every(({ now, when, offset }) => when > now && offset === 0), 'every prepared source starts ahead of the live clock at offset zero').toBe(true);
    expect(starts[0].when).toBe(starts[1].when);
    expect(engine.now()).toBe(0);
  } finally {
    engine.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(['stop', 'replace', 'expire'] as const)('handles %s while another primed decoder is waiting', async (action) => {
  vi.useFakeTimers();
  class Source {
    buffer?: AudioBuffer;
    playbackRate = { value: 1 };
    connect = vi.fn();
    disconnect = vi.fn();
    start = vi.fn();
    stop = vi.fn();
  }
  vi.stubGlobal('AudioScheduledSourceNode', Source);
  const makeGain = () => ({
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(),
  });
  const ctx = { currentTime: 0, createGain: makeGain, createBufferSource: vi.fn(() => new Source()) };
  const makeClip = (id: string) => ({
    kind: 'audio', id, assetId: id, start: 0, in: 0, speed: 1, duration: 4,
    volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
  } as SoundClip);
  const a = makeClip('ready'), b = makeClip('pending'), c = makeClip('new');
  const later = { ...makeClip('later'), start: 3 };
  // This decoded native window spans many slow curve cells. Only the first starts inside the startup lead.
  if (action === 'stop') Object.assign(a, { curve: [0.1, 0.1], duration: 40 });
  const project = {
    tracks: [{ kind: 'audio', clips: [a, b, later] }],
    assets: Object.fromEntries([a, b, c, later].map(({ id }) => [id, { hasAudio: true }])),
  } as unknown as Project;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let releaseReplacement!: () => void;
  const replacing = new Promise<void>((resolve) => { releaseReplacement = resolve; });
  const finished = vi.fn();
  const audioSink = vi.fn(async (id: string) => ({
    async *buffers() {
      try {
        if (id === b.id) await pending;
        if (id === c.id) await replacing;
        yield { buffer: { duration: 2 } as AudioBuffer, timestamp: 0, duration: 2, previewWindow: true };
      } finally {
        finished(id);
      }
    },
  }));
  const engine = new AudioEngine();
  Object.assign(engine, { ctx, master: makeGain() });
  try {
    engine.start(project, 0, { audioSink } as unknown as MediaPool, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(audioSink.mock.calls.map(([id]) => id)).toEqual([a.id, b.id]);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
    const first = ctx.createBufferSource.mock.results[0].value;
    expect(first.start).not.toHaveBeenCalled();
    if (action === 'stop') {
      engine.stop();
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(first.stop).toHaveBeenCalledOnce();
    } else if (action === 'replace') {
      engine.updateAudibility(project, [a, c].map((clip) => ({ clip, fadeIn: 0, fadeOut: 0, duck: 0 })), [0, undefined]);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(first.start).not.toHaveBeenCalled();
      expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
      releaseReplacement();
      await vi.advanceTimersByTimeAsync(0);
      expect(first.start).toHaveBeenCalledExactlyOnceWith(0.05, 0);
      expect(ctx.createBufferSource.mock.results[1].value.start).toHaveBeenCalledExactlyOnceWith(0.05, 0);
    } else {
      ctx.currentTime = 1.999;
      await vi.advanceTimersByTimeAsync(1999);
      expect(engine.now()).toBe(0);
      expect(first.start).not.toHaveBeenCalled();
      ctx.currentTime = 2;
      await vi.advanceTimersByTimeAsync(1);
      expect(first.start).toHaveBeenCalledExactlyOnceWith(2.05, 0);
      ctx.currentTime = 2.37;
    }
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished.mock.calls.filter(([id]) => id === b.id)).toEqual([[b.id]]);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(action === 'stop' ? 1 : 2);
    if (action === 'stop') expect(first.start).not.toHaveBeenCalled();
    if (action === 'expire') {
      const [[when, offset]] = ctx.createBufferSource.mock.results[1].value.start.mock.calls;
      expect(when).toBe(2.37);
      expect(offset).toBeCloseTo(0.32);
    }
  } finally {
    engine.stop();
    release();
    releaseReplacement();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
