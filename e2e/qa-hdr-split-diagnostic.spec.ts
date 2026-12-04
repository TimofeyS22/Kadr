// SW-A-5 diagnosis. Run only with SW_A_5=1 to preserve the historical colour limit without adding a default CI gate.
import { execFileSync } from 'node:child_process';
import { renameSync } from 'node:fs';
import { expect } from '@playwright/test';
import type { Project, VideoClip } from '../src/core/types';
import { previewAt, storedProject } from './qa-platform-kit';
import { closeTools, errorToasts, exportAs, fx, importFiles, meanAbsDiff, rgbAt, scrubTo, selectClip, test, tool, watch } from './qa-media-kit';

const points = [{ stage: '2x', t: 0.4 }, { stage: 'Reverse', t: 1.4 }];
const maxCast = 0.8;
const coordinates = [0.125, 0.375, 0.625, 0.875];
// The intended SDR values from scripts/make-hdr-frame.py. The independent check catches a shared preview/export cast.
const reference = [[255, 255, 255], [204, 51, 51], [194, 145, 115], [128, 128, 128]];
const maxPatchChannelError = 9; // allows the 8-bit HDR decoder, tone mapping of white, and SDR re-encoding

function difference(a: Buffer, b: Buffer) {
  const rgb = [0, 0, 0];
  for (let i = 0; i < a.length; i++) rgb[i % 3] += a[i] - b[i];
  return rgb.map((sum) => sum / (a.length / 3));
}

function patches(rgb: Buffer): number[][] {
  return coordinates.map((x) => {
    const col = Math.floor(x * 135);
    const i = (120 * 135 + col) * 3;
    return Array.from(rgb.subarray(i, i + 3));
  });
}

function expectReference(rgb: Buffer, label: string) {
  for (const [patch, channels] of patches(rgb).entries()) {
    const off = channels.map((value, channel) => Math.abs(value - reference[patch][channel]));
    expect.soft(Math.max(...off), `${label}: patch ${patch + 1} RGB ${channels}, reference ${reference[patch]}`)
      .toBeLessThanOrEqual(maxPatchChannelError);
  }
}

function tags(file: string) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,pix_fmt,color_range,color_space,color_transfer,color_primaries:format=duration', '-of', 'json', file], { encoding: 'utf8' }));
}

type EncoderSample = { time: number; format: string | null; colorSpace: unknown; patches: number[][] };

test('SW-A-5: HLG after a split, 2× speed and a reverse, with a strict signed RGB cast limit', async ({ page, browserName }, info) => {
  test.skip(!process.env.SW_A_5, 'diagnostic: set SW_A_5=1');
  test.setTimeout(180_000);
  const audit = await watch(page);
  await page.addInitScript(({ wanted, coordinates }) => {
    const probe = { exportVideo: false, samples: [] as EncoderSample[] };
    Object.assign(window, { hdrSplitProbe: probe });
    if (!('VideoEncoder' in window)) return;
    const encode = VideoEncoder.prototype.encode;
    VideoEncoder.prototype.encode = function (frame, options) {
      const time = wanted.find((target) => Math.abs(frame.timestamp - target * 1e6) < 2000);
      if (probe.exportVideo && time !== undefined && !probe.samples.some((row) => row.time === time)) {
        const canvas = Object.assign(document.createElement('canvas'), { width: 16, height: 4 });
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          const colorSpace = frame.colorSpace.toJSON();
          const patches = coordinates.map((x) => Array.from(ctx.getImageData(Math.floor(x * 16), 2, 1, 1).data.subarray(0, 3)));
          probe.samples.push({ time, format: frame.format, colorSpace, patches });
        }
      }
      return encode.call(this, frame, options);
    };
  }, { wanted: points.map(({ t }) => t), coordinates });

  const fixture = browserName === 'webkit' ? 'hdr_hlg.mp4' : 'hdr_hlg_vp9.mp4';
  const input = fx(fixture);
  console.log('SW-A-5 input', JSON.stringify(tags(input)));
  await page.goto('./');
  await page.getByRole('button', { name: 'New project' }).click();
  const sheet = page.getByRole('dialog', { name: 'Frame format' });
  await expect(sheet).toBeVisible();
  await sheet.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  await sheet.locator('.aspect-card', { hasText: '16:9' }).click();
  await importFiles(page, 'Media', [fixture]);
  const clips = page.locator('.tl-row.main .clip');
  await expect(clips).toHaveCount(1);
  await closeTools(page);
  const source = rgbAt(await previewAt(page, info, 0.6));
  console.log('SW-A-5 original preview patches', JSON.stringify(patches(source)));
  expectReference(source, 'source preview');

  await selectClip(clips.first());
  await scrubTo(page, 1.5, '0:01.5');
  await tool(page, 'Split').click();
  await expect(clips).toHaveCount(2);
  await selectClip(clips.first());
  await tool(page, 'Speed').click();
  await page.getByRole('radio', { name: '2×' }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.busy')).toHaveCount(0, { timeout: 60_000 });
  await selectClip(clips.nth(1));
  await tool(page, 'Reverse').click();
  await expect.poll(async () => (await storedProject<Project>(page)).tracks[0].clips.map((clip) => ({
    speed: (clip as VideoClip).speed, reverse: !!(clip as VideoClip).reversedFrom,
  })), { timeout: 60_000 }).toEqual([{ speed: 2, reverse: false }, { speed: 1, reverse: true }]);
  await closeTools(page);

  await page.evaluate(() => { (window as unknown as { hdrSplitProbe: { exportVideo: boolean } }).hdrSplitProbe.exportVideo = true; });
  const video = await exportAs(page, info, 'Video', 'Export video');
  const output = tags(video);
  expect(Number(output.format.duration)).toBeCloseTo(2.25, 1);
  const encoderSamples = await page.evaluate(() => (window as unknown as { hdrSplitProbe: { samples: EncoderSample[] } }).hdrSplitProbe.samples);
  console.log('SW-A-5 output', JSON.stringify(output), 'encoder input', JSON.stringify(encoderSamples));
  expect(encoderSamples.map(({ time }) => time)).toEqual(points.map(({ t }) => t));
  for (const { stage, t } of points) {
    const preview = rgbAt(await previewAt(page, info, t));
    const savedPhoto = await exportAs(page, info, 'Photo', 'Save photo');
    const photoFile = info.outputPath(`photo-${t.toFixed(3)}.jpg`);
    renameSync(savedPhoto, photoFile);
    const photo = rgbAt(photoFile);
    const frame = rgbAt(video, Math.round(t * 30));
    const photoCast = difference(preview, photo), videoCast = difference(preview, frame);
    console.log('SW-A-5 sample', JSON.stringify({
      stage, t, sourceToPreview: difference(source, preview), photoCast, videoCast,
      preview: patches(preview), photo: patches(photo), video: patches(frame),
      photoMean: meanAbsDiff(preview, photo), videoMean: meanAbsDiff(preview, frame),
    }));
    expectReference(preview, `${stage}: preview`);
    expectReference(photo, `${stage}: photo`);
    expectReference(frame, `${stage}: video`);
    expect.soft(meanAbsDiff(preview, photo), `${stage}: photo mean`).toBeLessThan(4);
    expect.soft(meanAbsDiff(preview, frame), `${stage}: video mean`).toBeLessThan(6);
    expect.soft(Math.max(...photoCast.map(Math.abs)), `${stage}: photo signed cast`).toBeLessThan(maxCast);
    expect.soft(Math.max(...videoCast.map(Math.abs)), `${stage}: video signed cast`).toBeLessThan(maxCast);
  }
  audit();
  expect(await errorToasts(page)).toEqual([]);
});
