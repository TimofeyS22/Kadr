import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { devices, expect, test } from '@playwright/test';
import { audited, closeTools, exportVideo, grayAt, importFiles, mainClips, newProject, probe, scrubTo, selectClip, tool } from './qa-video-kit';
import { DESKTOP_POINTER } from '../src/ui/media-query';

test.use({
  viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1,
  userAgent: async ({ browserName }, use) => {
    await use(devices[browserName === 'webkit' ? 'Desktop Safari' : 'Desktop Chrome'].userAgent);
  },
});
audited();

const seconds = 36;
const fps = 30;

function packetHashes(file: string): string[] {
  return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_packets', '-show_data_hash', 'sha256',
    '-show_entries', 'packet=data_hash', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim().split('\n');
}

function frameHashes(file: string): string[] {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough',
    '-f', 'framemd5', '-'], { encoding: 'utf8' }).split('\n').filter(line => /^\d/.test(line)).map(line => line.split(',').at(-1)!.trim());
}

const digest = (hashes: string[]) => createHash('sha256').update(hashes.join('\n')).digest('hex');
const meanDifference = (a: Buffer, b: Buffer) => a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;

test('V-231 copies a long matching AVC picture and renders its trimmed edit', async ({ page }, info) => {
  const source = info.outputPath('source.mp4');
  // Give the cut a recognizable first second and keep the AAC encoder's priming from shifting video timestamps.
  // Set color after drawbox so both the MP4 sample entry and the coded video signal limited BT.709.
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=1280x720:r=${fps}:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=f=440:r=48000:d=${seconds - 1}`,
    '-vf', "drawbox=c=white:t=fill:enable='lt(t,1)',setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
    '-c:v', 'libx264', '-threads:v', '4',
    '-preset', 'fast', '-crf', '34', '-maxrate', '750k', '-bufsize', '1500k', '-g', '60', '-bf', '0', '-pix_fmt', 'yuv420p', '-color_range', 'tv',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-bsf:v', 'filter_units=remove_types=6',
    '-af', 'asetpts=PTS+1024', '-c:a', 'aac', '-b:a', '64k', '-use_editlist', '0', '-movflags', '+faststart+write_colr', source]);

  await newProject(page, '16:9');
  expect(await page.evaluate(query => matchMedia(query).matches && navigator.maxTouchPoints === 0, DESKTOP_POINTER)).toBe(true);
  await importFiles(page, 'Media', [source]);
  const clip = mainClips(page);
  await expect(clip).toHaveCount(1);
  await closeTools(page);
  const started = Date.now();
  const whole = await exportVideo(page, { outputPath: () => info.outputPath('whole.mp4') });
  const elapsed = (Date.now() - started) / 1000;
  const wholeInfo = probe(whole);
  const video = { codec_name: 'h264', codec_type: 'video', width: 1280, height: 720, r_frame_rate: '30/1' };
  expect(wholeInfo.streams).toContainEqual({ ...video, nb_read_frames: String(seconds * fps) });
  expect(wholeInfo.streams).toContainEqual(expect.objectContaining({ codec_name: 'aac', codec_type: 'audio' }));
  expect(Number(wholeInfo.format.duration)).toBeCloseTo(seconds, 1);
  console.log(`${info.project.name}: ${seconds}s AVC, ${statSync(source).size} source bytes, ${statSync(whole).size} export bytes, ${elapsed}s to save`);
  const sourcePackets = packetHashes(source);
  expect(digest(packetHashes(whole)), 'whole export keeps every original video packet in order').toBe(digest(sourcePackets));
  expect(digest(frameHashes(whole)), 'decoded picture matches across the whole clip').toBe(digest(frameHashes(source)));

  await selectClip(page, clip);
  await clip.getByRole('slider', { name: 'Trim start' }).press('Shift+ArrowRight');
  await scrubTo(page, 180, '0:03.0');
  await selectClip(page, clip);
  await tool(page, 'Split').click();
  await expect(clip).toHaveCount(2);
  await selectClip(page, clip.last());
  await tool(page, 'Delete').click();
  await expect(clip).toHaveCount(1);
  const trimmed = await exportVideo(page, { outputPath: () => info.outputPath('trimmed.mp4') });
  const trimInfo = probe(trimmed);
  expect(trimInfo.streams).toContainEqual({ ...video, nb_read_frames: String(3 * fps) });
  expect(Number(trimInfo.format.duration)).toBeCloseTo(3, 1);
  expect(sourcePackets, 'trimmed edit has a newly encoded first packet').not.toContain(packetHashes(trimmed)[0]);
  expect(meanDifference(grayAt(trimmed, 0), grayAt(source, fps)), 'trimmed export starts at the cut').toBeLessThan(8);
  expect(meanDifference(grayAt(trimmed, 0), grayAt(source, 0)), 'white lead-in is gone').toBeGreaterThan(40);
});
