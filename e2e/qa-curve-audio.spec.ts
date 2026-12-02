import { expect, test } from '@playwright/test';

test('a speed curve follows the same source clock with short or long decoded buffers', async ({ page, request }) => {
  const script = await request.get('/src/engine/audio.ts');
  test.skip(!/javascript/.test(script.headers()['content-type'] ?? ''), 'requires the dev modules for the native offline mixer probe');
  await page.goto('./');
  const results = await page.evaluate(async () => {
    const load = (name: string) => import(/* @vite-ignore */ name);
    const [{ renderAudioWindow }, { createProject, createAudioClip }, { sourceTime }] = await Promise.all([
      load('/src/engine/audio.ts'), load('/src/core/defaults.ts'), load('/src/core/timeline.ts'),
    ]);
    const rate = 48000;
    const asset = { id: 'ramp', kind: 'audio', name: 'ramp', mime: 'audio/wav', width: 0, height: 0, duration: 5, size: 1, hasAudio: true };
    const project = createProject('Speed curve', '16:9');
    project.assets[asset.id] = asset;
    const clip = { ...createAudioClip(asset), in: 0.125, duration: 3, curve: [0.5, 2, 0.3, 1.5, 1.2] };
    project.tracks.push({ id: 'audio', kind: 'audio', clips: [clip] });
    const from = 0.125, to = 2.875;
    const scale = 8 * rate;
    const sourceLength = asset.duration * rate;
    const render = async (chunk: number) => {
      const pool = {
        audioSink: async () => ({
          async *buffers() {
            for (let first = 0; first < sourceLength; first += chunk) {
              const length = Math.min(chunk, sourceLength - first);
              const buffer = new AudioBuffer({ numberOfChannels: 1, length, sampleRate: rate });
              const samples = buffer.getChannelData(0);
              for (let i = 0; i < length; i++) samples[i] = 0.25 + (first + i) / scale;
              yield { buffer, timestamp: first / rate, duration: length / rate };
            }
          },
        }),
      };
      return (await renderAudioWindow(project, pool, from, to, rate)).getChannelData(0) as Float32Array;
    };
    const short = await render(1024), long = await render(2 * rate);
    let sliceError = 0, shortError = 0, longError = 0, silent = 0;
    for (let i = 0; i < short.length; i++) {
      const expected = sourceTime(clip, from + i / rate) * rate;
      shortError = Math.max(shortError, Math.abs((short[i] - 0.25) * scale - expected));
      longError = Math.max(longError, Math.abs((long[i] - 0.25) * scale - expected));
      sliceError = Math.max(sliceError, Math.abs(short[i] - long[i]) * scale);
      if (short[i] === 0 || long[i] === 0) silent++;
    }
    return { sliceError, shortError, longError, silent, samples: short.length };
  });
  console.log(JSON.stringify(results));
  expect(results.samples).toBe(132000);
  expect(results.silent).toBe(0);
  // Linear input encodes the source sample coordinate; this includes both decoder and curve-cell boundaries.
  expect(results.sliceError).toBeLessThanOrEqual(1);
  expect(results.shortError).toBeLessThanOrEqual(1);
  expect(results.longError).toBeLessThanOrEqual(1);
});
