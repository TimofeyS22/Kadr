// V-153: a steady tone must keep its sample clock when export moves to the next mix window.
import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { audited, exportVideo, importFiles, mainClips, newProject, probe } from './qa-video-kit';

const RATE = 48_000;
const TONE = 440;
const MAX_STEP_SAMPLES = 5;
declare global { interface Window { exportAudioContinuityTest: { armed: boolean; windows: number; release?: () => void } } }

audited();

function jitteredAac(file: string) {
  // Keep the encoded sample sequence intact. Offset packet PTS/DTS by ±24 samples around two future decoder seeks.
  execFileSync('ffmpeg', [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=navy:size=320x180:r=30:d=6',
    '-f', 'lavfi', '-i', `sine=frequency=${TONE}:sample_rate=${RATE}:duration=6`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
    '-bsf:a', 'setts=ts=TS-24*between(N\\,80\\,98)+24*between(N\\,174\\,191)', file,
  ]);
}

function pcm(file: string) {
  const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'], { maxBuffer: 2 ** 21 });
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

function phaseAt(samples: Float32Array, from: number) {
  const start = Math.round(from * RATE);
  const count = RATE / 10; // 100 ms, 44 periods at 440 Hz
  expect(samples.length).toBeGreaterThanOrEqual(start + count);
  let sine = 0, cosine = 0;
  for (let i = start; i < start + count; i++) {
    const angle = 2 * Math.PI * TONE * i / RATE;
    sine += samples[i] * Math.sin(angle);
    cosine += samples[i] * Math.cos(angle);
  }
  expect(2 * Math.hypot(sine, cosine) / count, `the tone is present at ${from}s`).toBeGreaterThan(0.03);
  return Math.atan2(sine, cosine);
}

function stepAt(samples: Float32Array, seam: number) {
  const change = phaseAt(samples, seam + 0.1) - phaseAt(samples, seam - 0.15);
  return Math.atan2(Math.sin(change), Math.cos(change)) * RATE / (2 * Math.PI * TONE);
}

test('jittered AAC keeps a continuous sample clock across video export windows (V-153)', async ({ page }, info) => {
  // An optional original 440 Hz synthetic camera recording reproduces the same fixture property at 2 s.
  const camera = process.env.V153_CAMERA_INPUT;
  const file = camera ?? info.outputPath('jittered-aac.mp4');
  const seams = camera ? [2] : [2, 4];
  if (!camera) jitteredAac(file);
  const source = pcm(file);
  await newProject(page, '16:9');
  await importFiles(page, 'Media', [file]);
  await expect(mainClips(page)).toHaveCount(1);
  const output = await exportVideo(page, info);
  const duration = (f: string) => Number(probe(f).format.duration);
  expect(Math.abs(duration(output) - duration(file))).toBeLessThan(0.15);
  const result = pcm(output);
  for (const seam of seams) {
    const inputStep = stepAt(source, seam), outputStep = stepAt(result, seam);
    console.log(JSON.stringify({ engine: info.project.name, seam, inputStep, outputStep }));
    expect(Math.abs(inputStep), `input phase step at ${seam}s, samples`).toBeLessThan(MAX_STEP_SAMPLES);
    expect.soft(Math.abs(outputStep), `export phase step at ${seam}s, samples`).toBeLessThan(MAX_STEP_SAMPLES);
  }
});

for (const format of ['Video', 'Audio'] as const) test(`${format} export can restart while an aborted audio window still waits (V-153)`, async ({ page }, info) => {
  const file = info.outputPath('jittered-aac.mp4');
  jitteredAac(file);
  await page.addInitScript(() => {
    const state = window.exportAudioContinuityTest = { armed: false, windows: 0 } as Window['exportAudioContinuityTest'];
    const render = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = function () {
      if (!state.armed || this.length !== 96_000 || ++state.windows !== 2) return render.call(this);
      state.armed = false;
      return new Promise<void>((resolve) => { state.release = resolve; }).then(() => {
        state.release = undefined;
        return render.call(this);
      });
    };
  });
  await newProject(page, '16:9');
  await importFiles(page, 'Media', [file]);
  await expect(mainClips(page)).toHaveCount(1);
  await page.getByRole('button', { name: 'Export' }).first().click();
  await page.getByRole('radio', { name: format, exact: true }).click();
  if (format === 'Video') await page.getByRole('radio', { name: 'Small file' }).click();
  const loudness = page.getByRole('switch', { name: /Even loudness/ });
  if (await loudness.isChecked()) await loudness.click();
  const start = page.getByRole('button', { name: new RegExp(`^Export ${format.toLowerCase()}`) });
  await page.evaluate(() => { window.exportAudioContinuityTest.armed = true; });
  await start.click();
  const held = () => page.evaluate(() => Boolean(window.exportAudioContinuityTest.release));
  await expect.poll(held).toBe(true);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(start).toBeVisible({ timeout: 10_000 });
  await start.click();
  await expect(page.getByText(/Ready: .* MB/)).toBeVisible();
  expect(await held()).toBe(true);
  await page.evaluate(() => window.exportAudioContinuityTest.release?.());
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save / Share' }).click();
  const download = await pending;
  const saved = info.outputPath(download.suggestedFilename());
  await download.saveAs(saved);
  expect(Math.abs(Number(probe(saved).format.duration) - 6)).toBeLessThan(0.15);
  expect(Math.abs(stepAt(pcm(saved), 2))).toBeLessThan(MAX_STEP_SAMPLES);
});
