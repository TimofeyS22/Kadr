import { expect, test } from '@playwright/test';

test('export windows mix separate sources for clips sharing a restored ID', async ({ page, request }) => {
  const script = await request.get('/src/engine/audio.ts');
  test.skip(!/javascript/.test(script.headers()['content-type'] ?? ''), 'requires the dev modules for the native offline mixer probe');
  await page.goto('./');
  const results = await page.evaluate(async () => {
    const load = (name: string) => import(/* @vite-ignore */ name);
    const [{ AudioWindowMix }, { createProject, createAudioClip }] = await Promise.all([
      load('/src/engine/audio.ts'), load('/src/core/defaults.ts'),
    ]);
    const rate = 48000;
    const project = createProject('Separate export sources', '16:9');
    const base = { kind: 'audio', mime: 'audio/wav', width: 0, height: 0, size: 1, hasAudio: true };
    const left = { ...base, id: 'left', name: 'Left', duration: 2 };
    const right = { ...base, id: 'right', name: 'Right', duration: 4 };
    project.assets = { left, right };
    project.tracks.push(
      { id: 'track-left', kind: 'audio', clips: [Object.freeze({ ...createAudioClip(left), id: 'restored' })] },
      { id: 'track-right', kind: 'audio', clips: [Object.freeze({ ...createAudioClip(right), id: 'restored' })] },
    );

    const pool = {
      audioSink: async (id: string) => ({
        async *buffers() {
          const duration = project.assets[id].duration;
          const buffer = new AudioBuffer({ numberOfChannels: 1, length: duration * rate, sampleRate: rate });
          buffer.getChannelData(0).fill(id === 'left' ? -0.5 : 0.25);
          yield { buffer, timestamp: 0, duration };
        },
      }),
    };
    const mix = new AudioWindowMix(project, pool, rate, new AbortController().signal, 2);
    const rendered: { frames: number; middle: number; maxDelta: number }[] = [];
    try {
      for (const [from, to, expected] of [[0, 1, -0.25], [1, 2, -0.25], [2, 3, 0.25]]) {
        const buffer = await mix.render(from, to) as AudioBuffer;
        const samples = buffer.getChannelData(0);
        const maxDelta = samples.reduce((max, sample) => Math.max(max, Math.abs(sample - expected)), 0);
        rendered.push({ frames: samples.length, middle: samples[rate / 2], maxDelta });
      }
    } finally {
      mix.dispose();
    }
    return rendered;
  });

  console.log(JSON.stringify(results));
  expect(results.map(({ frames }) => frames)).toEqual([48000, 48000, 48000]);
  expect(results.map(({ middle }) => middle)).toEqual([-0.25, -0.25, 0.25]);
  expect(results.map(({ maxDelta }) => maxDelta)).toEqual([0, 0, 0]);
});
