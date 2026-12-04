// V-231 (owner, 2026-11-16: «как сделали бы лучшие мировые специалисты»): how big Kadr's video is for the quality it
// gives, against x264. Four 10 s 1080p30 sources of different difficulty are made here with ffmpeg — a talking head with
// sensor grain, a fast camera pan, synthetic screen graphics, a grainy fractal zoom (the hardest) — and each goes
//   · through Kadr: a 16:9 project, quick export with fresh preferences (1080p30 high), on this engine's encoder;
//   · through x264 (preset medium) at CRF rungs 14…32, until both VMAF points are bracketed.
// VMAF (libvmaf, model v0.6.1) and SSIM against the source. From the ladder: what x264 needs for Kadr's VMAF (the
// encoder's efficiency) and for VMAF 95 (what the default preset needs to spend). The thresholds are V-231's, written
// before the encoder settings change: every source at VMAF ≥ 93, and no more than 1.6× what x264 needs for VMAF 95.
//   EVAL=1 npx playwright test --project eval encoder-eval          (Chromium)
//   EVAL=1 npx playwright test --project eval-webkit encoder-eval   (WebKit)
import { expect, test, type Page } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const FIX = path.join(import.meta.dirname, '..', 'fixtures');
const FLOOR = 93; // VMAF every source keeps at the default preset
const TARGET = 95; // the quality the default preset is for: a phone screen, a social upload that is encoded again
const MAX_OVER = 1.6; // Kadr's size against what x264 needs for TARGET
const CRFS = [26, 23, 29, 20, 32, 17, 14];
// These 30 fps clips start on the same frame. Give equal frame indices equal timestamps across MP4 timescales.
const FRAME_PAIR = '[0:v]settb=1/30,setpts=N,format=yuv420p[d];[1:v]settb=1/30,setpts=N,format=yuv420p[r]';

const ff = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-y', ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26, timeout: 600_000, killSignal: 'SIGKILL',
});
const BT709 = ['-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
const master = ['-c:v', 'libx264', '-preset', 'slow', '-crf', '8', ...BT709, '-t', '10', '-r', '30', '-an'];

/** The sources: how each is made from what fixtures/ has (person.jpg) and ffmpeg's own generators. */
const SOURCES: Record<string, string[]> = {
  talk: ['-loop', '1', '-i', path.join(FIX, 'person.jpg'), '-filter_complex',
    "[0:v]split[a][b];[a]scale=1920:-2,boxblur=20,crop=1920:1080[bg];[b]scale=-2:1080[fg];[bg][fg]overlay=(W-w)/2:0,scale=eval=frame:w='1920*(1+0.004*t)':h=-2,crop=1920:1080,noise=alls=4:allf=t,format=yuv420p"],
  pan: ['-f', 'lavfi', '-i', 'mandelbrot=size=3840x2160:rate=30:end_scale=3,trim=end_frame=1', '-filter_complex',
    "[0:v]loop=loop=299:size=1:start=0,settb=1/30,setpts=N,crop=1920:1080:x='t*190':y=540,noise=alls=3:allf=t,format=yuv420p", '-threads:v', '4'],
  screen: ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-vf', 'format=yuv420p'],
  hard: ['-f', 'lavfi', '-i', 'mandelbrot=size=1920x1080:rate=30', '-vf', 'noise=alls=8:allf=t,format=yuv420p'],
};

function source(name: string): string {
  const file = path.join(FIX, `enc_${name}.mp4`);
  if (!fs.existsSync(file)) {
    const pending = path.join(FIX, `enc_${name}.part.mp4`);
    try {
      ff(['-v', 'error', ...SOURCES[name], ...master, pending]);
      fs.renameSync(pending, file);
    } finally { fs.rmSync(pending, { force: true }); }
  }
  return file;
}

const mbps = (file: string) => (fs.statSync(file).size * 8) / 10 / 1e6; // every file is 10 s
async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Measure all 300 frames against the same source. */
function quality(file: string, ref: string) {
  const log = `${file}.vmaf.json`;
  try {
    ff(['-v', 'error', '-i', file, '-i', ref, '-lavfi',
      `${FRAME_PAIR};[d][r]libvmaf=n_threads=8:shortest=1:log_fmt=json:log_path=${log}`, '-f', 'null', '-']);
    const scores = JSON.parse(fs.readFileSync(log, 'utf8')) as {
      frames: unknown[];
      pooled_metrics: { vmaf: { mean: number } };
    };
    expect(scores.frames, 'scored frame count').toHaveLength(300);
    return scores.pooled_metrics.vmaf.mean;
  } finally { fs.rmSync(log, { force: true }); }
}

type Rung = { crf: number; mbps: number; vmaf: number };
/** Reuse the exact master's rungs across projects in this run. Keep one encoded rung on disk at a time. */
function ladder(src: string, file: string, cache: string, targets: number[]): Rung[] {
  const rungs = (fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')) : []) as Rung[];
  for (const crf of CRFS) {
    const low = Math.min(...rungs.map((rung) => rung.vmaf));
    const high = Math.max(...rungs.map((rung) => rung.vmaf));
    if (targets.every((target) => target >= low && target <= high)) break;
    if (rungs.some((rung) => rung.crf === crf)) continue;
    try {
      ff(['-v', 'error', '-i', src, '-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf), ...BT709, '-an', file]);
      rungs.push({ crf, mbps: mbps(file), vmaf: quality(file, src) });
      fs.writeFileSync(cache, JSON.stringify(rungs));
    } finally { fs.rmSync(file, { force: true }); }
  }
  return rungs;
}

/** Interpolate log bitrate only between two measured quality points. */
function x264At(l: Rung[], vmaf: number): number | undefined {
  const sorted = [...l].sort((a, b) => a.vmaf - b.vmaf);
  const upper = sorted.findIndex((rung) => rung.vmaf >= vmaf);
  if (upper < 0) return undefined;
  const hi = sorted[upper];
  if (hi.vmaf === vmaf) return hi.mbps;
  if (upper === 0) return undefined;
  const lo = sorted[upper - 1];
  const fraction = (vmaf - lo.vmaf) / (hi.vmaf - lo.vmaf);
  return Math.exp(Math.log(lo.mbps) + fraction * (Math.log(hi.mbps) - Math.log(lo.mbps)));
}

type EncoderCall = { requested: VideoEncoderConfig; used: VideoEncoderConfig };
type ExportPage = Window & { encoderEvalConfigs?: EncoderCall[] };

async function kadrExport(page: Page, file: string, out: string): Promise<void> {
  const forcedBitrate = process.env.V231_BITRATE ? Number(process.env.V231_BITRATE) : undefined;
  if (forcedBitrate !== undefined) expect(Number.isSafeInteger(forcedBitrate) && forcedBitrate > 0).toBe(true);
  await page.addInitScript((bitrate) => {
    for (const [k, v] of Object.entries({ 'kadr.tips': '99', 'kadr.iosFormatCard.v1': '1', 'kadr.locale': 'en', 'kadr.hint.move': '1', 'kadr.iosVideoTip.v3': '1' })) localStorage.setItem(k, v);
    Object.defineProperty(navigator, 'canShare', { value: undefined });
    const configs: EncoderCall[] = [];
    (window as ExportPage).encoderEvalConfigs = configs;
    const configure = VideoEncoder.prototype.configure;
    VideoEncoder.prototype.configure = function (config) {
      const used = bitrate && config.codec.startsWith('avc') && config.bitrateMode !== 'quantizer'
        ? { ...config, bitrate } : config;
      configs.push({ requested: config, used });
      return configure.call(this, used);
    };
  }, forcedBitrate);
  await page.goto('./');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '16:9' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Media', exact: true }).click();
  await (await chooser).setFiles(file);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1, { timeout: 60_000 });
  const close = page.getByRole('button', { name: 'Close tools' });
  if (await close.isVisible()) await close.click();
  const dl = page.waitForEvent('download', { timeout: 600_000 });
  await page.getByRole('button', { name: 'Export' }).first().click();
  await expect(page.getByText(/Ready: .* MB/)).toBeVisible({ timeout: 600_000 });
  const save = page.getByRole('button', { name: /^Save/ }).first();
  if (await save.isVisible()) await save.click();
  await (await dl).saveAs(out);
}

for (const name of Object.keys(SOURCES)) {
  test(`V-231 ${name}: Kadr's default export against x264 at the same VMAF`, async ({ page }, info) => {
    test.setTimeout(1_800_000);
    const src = source(name);
    const ours = info.outputPath(`kadr_${name}.mp4`);
    await kadrExport(page, src, ours);
    const encoder = await page.evaluate(() => (window as ExportPage).encoderEvalConfigs?.at(-1));
    expect(encoder?.used.codec).toMatch(/^avc/);
    if (process.env.V231_BITRATE) expect(encoder?.used.bitrate).toBe(Number(process.env.V231_BITRATE));
    const v = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=codec_name,profile,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,duration,color_space,color_range', '-of', 'json', ours]).toString()).streams[0];
    expect(v).toMatchObject({ codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1', nb_read_frames: '300' });
    expect(Number(v.duration)).toBeCloseTo(10, 2);
    const vmaf = quality(ours, src);
    const ssimRun = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', ours, '-i', src, '-lavfi',
      `${FRAME_PAIR};[d][r]ssim=shortest=1`,
      '-f', 'null', '-'], { encoding: 'utf8' });
    expect(ssimRun.status, ssimRun.stderr).toBe(0);
    const ssim = Number(ssimRun.stderr.match(/ Y:([0-9.]+)/g)?.at(-1)?.slice(3));
    expect(Number.isFinite(ssim), 'luma SSIM').toBe(true);
    const sourceSha256 = await sha256(src);
    const cache = path.join(info.project.outputDir, `x264-${sourceSha256}.json`);
    const l = ladder(src, info.outputPath('x264-rung.mp4'), cache, [vmaf, TARGET]);
    const same = x264At(l, vmaf);
    const target = x264At(l, TARGET);
    const bitrate = mbps(ours);
    const result = {
      project: info.project.name, name, stream: v, encoder, bytes: fs.statSync(ours).size, mbps: bitrate, vmaf, ssim,
      sourceSha256, exportSha256: await sha256(ours), ladder: l,
      x264AtSameVmaf: same ?? null, sameVmafRatio: same ? bitrate / same : null,
      x264At95: target ?? null, targetRatio: target ? bitrate / target : null,
    };
    console.log(JSON.stringify(result));
    await info.attach('size-quality', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect.soft(same, `${name}: x264 rungs bracket the export VMAF`).toBeDefined();
    expect.soft(vmaf, `${name}: quality floor`).toBeGreaterThanOrEqual(FLOOR);
    expect.soft(target, `${name}: x264 rungs bracket VMAF ${TARGET}`).toBeDefined();
    if (target) {
      expect.soft(bitrate / target, `${name}: no more than ${MAX_OVER}× what x264 needs for VMAF ${TARGET}`).toBeLessThanOrEqual(MAX_OVER);
    }
  });
}
