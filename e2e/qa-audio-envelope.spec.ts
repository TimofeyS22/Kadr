import { expect, test } from '@playwright/test';

test('fade and duck keep identical PCM across an offline window and a seek', async ({ page, request }) => {
  const script = await request.get('/src/engine/audio.ts');
  test.skip(!/javascript/.test(script.headers()['content-type'] ?? ''), 'requires the dev modules for the native offline mixer probe');
  await page.goto('./');
  const results = await page.evaluate(async () => {
    const load = (name: string) => import(/* @vite-ignore */ name);
    const [{ duckRanges, renderAudioWindow }, { createProject, createAudioClip }, { putPeaks }] = await Promise.all([
      load('/src/engine/audio.ts'), load('/src/core/defaults.ts'), load('/src/storage/db.ts'),
    ]);
    const rate = 48000;
    const project = createProject('Fade and duck', '16:9');
    const base = { kind: 'audio', mime: 'audio/wav', width: 0, height: 0, duration: 4, size: 1, hasAudio: true };
    const music = { ...base, id: 'envelope-music', name: 'Music' };
    const speech = { ...base, id: 'envelope-speech', name: 'Speech', duration: 3 };
    project.assets = { [music.id]: music, [speech.id]: speech };
    project.tracks.push({ id: 'audio', kind: 'audio', clips: [
      { ...createAudioClip(music), fadeIn: 4, duck: 0.6 },
      createAudioClip(speech, 0.005),
    ] });
    // Real ducking ranges from the saved waveform. The 1.72 s voice end plus 50 ms padding and 5 ms
    // clip offset places release at [1.775, 2.225], centered at the encoder's 2 s window boundary.
    const peaks = new Float32Array(150);
    peaks.fill(0.5, 30, 86);
    await putPeaks(speech.id, peaks);

    const pool = {
      audioSink: async (id: string) => ({
        async *buffers() {
          const duration = project.assets[id].duration;
          const buffer = new AudioBuffer({ numberOfChannels: 1, length: duration * rate, sampleRate: rate });
          // Listen just to the ducked branch. A constant source exposes the scheduled gain at every sample.
          if (id === music.id) buffer.getChannelData(0).fill(1);
          yield { buffer, timestamp: 0, duration };
        },
      }),
    };
    const render = async (from: number, to: number) =>
      (await renderAudioWindow(project, pool, from, to, rate)).getChannelData(0) as Float32Array;
    const whole = await render(0, 4), first = await render(0, 2), second = await render(2, 4);
    const seek = await render(2, 2.625);
    const maxDelta = (part: Float32Array, offset: number) =>
      part.reduce((error, sample, index) => Math.max(error, Math.abs(sample - whole[offset + index])), 0);
    return {
      ranges: await duckRanges(project), samples: [whole.length, first.length, second.length, seek.length],
      wholeAtCut: whole[2 * rate], splitAtCut: second[0], seekAtCut: seek[0],
      firstDelta: maxDelta(first, 0), secondDelta: maxDelta(second, 2 * rate), seekDelta: maxDelta(seek, 2 * rate),
    };
  });

  console.log(JSON.stringify(results));
  expect(results.ranges).toHaveLength(1);
  expect(results.ranges[0][1]).toBeCloseTo(1.775, 10);
  expect(results.samples).toEqual([192000, 96000, 96000, 30000]);
  // The midpoint of the old uninterrupted chord: (0.4 × 1.775/4 + 2.225/4) / 2.
  expect(Math.abs(results.wholeAtCut - 0.366875)).toBeLessThan(1e-6);
  expect.soft(results.firstDelta).toBeLessThan(1e-6);
  expect.soft(results.secondDelta).toBeLessThan(1e-6);
  expect.soft(results.seekDelta).toBeLessThan(1e-6);
});
