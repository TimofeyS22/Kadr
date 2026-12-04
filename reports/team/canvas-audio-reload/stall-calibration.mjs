// From the repo root: E2E_SLOTS=1 sh scripts/e2e-slot.sh node --experimental-transform-types \
// reports/team/canvas-audio-reload/stall-calibration.mjs [webkit|chromium]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, devices, webkit } from '@playwright/test';
import { build } from 'vite';
import { noReservePlugin } from '../../../scripts/no-reserve.ts';

const baseline = execFileSync('git', ['show', '8bf5ccc:scripts/no-reserve.ts'], { encoding: 'utf8' });
const { noReservePlugin: baselinePlugin } = await import('data:text/javascript,' + encodeURIComponent(stripTypeScriptTypes(baseline)));
const browserName = process.argv[2] ?? 'webkit';
const browserType = { webkit, chromium }[browserName];
assert.ok(browserType, 'Choose webkit or chromium');
const entry = resolve('.kadr-aac-calibration-fixture.js');
const frames = 94 * 1024;
const fixture = `import { AudioBufferSource, BufferTarget, Mp4OutputFormat, Output } from 'mediabunny';

export async function encode() {
  const hz = 48000;
  const length = ${frames};
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const source = new AudioBufferSource({ codec: 'aac', bitrate: 160000 });
  output.addAudioTrack(source);
  await output.start();
  try {
    const buffer = new AudioBuffer({ numberOfChannels: 2, sampleRate: hz, length });
    const data = Float32Array.from({ length }, (_, i) => i >= hz / 2 && i < hz ? 0.25 * Math.sin(2 * Math.PI * 440 * i / hz) : 0);
    for (let channel = 0; channel < 2; channel++) buffer.copyToChannel(data, channel);
    await source.add(buffer);
    source.close();
    await output.finalize();
    return new Uint8Array(target.buffer).toBase64();
  } catch (error) {
    await output.cancel();
    throw error;
  }
}
`;
const dir = mkdtempSync(join(tmpdir(), 'kadr-aac-stall-'));
const server = createServer((req, res) => {
  if (req.url === '/') return res.end('<!doctype html><title>AAC priming stall</title>');
  if (req.url !== '/base/probe.js' && req.url !== '/fix/probe.js') {
    res.writeHead(404);
    return res.end();
  }
  res.setHeader('content-type', 'text/javascript');
  res.end(readFileSync(join(dir, req.url)));
});

function pcm(mode, fault, bytes) {
  const file = join(dir, `${mode}-${fault}.m4a`);
  writeFileSync(file, Buffer.from(bytes, 'base64'));
  const [stream] = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_streams', '-of', 'json', file])).streams;
  assert.equal(stream.codec_name, 'aac');
  assert.equal(Number(stream.sample_rate), 48000);
  assert.equal(stream.channels, 2);
  const duration = Number(stream.duration);
  if (mode === 'fix' || fault === 'clean') {
    assert.ok(Math.abs(duration - frames / 48000) <= 1024 / 48000, `${mode} ${fault} AAC duration ${duration}`);
  }
  return {
    duration,
    stereo: execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-']),
    mono8k: execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '8000', '-f', 'f32le', '-']),
  };
}

function envelope(buffer) {
  const values = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
  const window = 800;
  return Array.from({ length: Math.floor(values.length / window) }, (_, index) => {
    let squares = 0;
    for (let i = index * window; i < (index + 1) * window; i++) squares += values[i] ** 2;
    return Math.sqrt(squares / window);
  });
}

let browser;
try {
  for (const [mode, plugin] of [['base', baselinePlugin], ['fix', noReservePlugin]]) {
    await build({
      configFile: false, publicDir: false, logLevel: 'error',
      plugins: [{ ...plugin, resolveId: (id) => id === entry ? id : null, load: (id) => id === entry ? fixture : null }],
      build: { outDir: join(dir, mode), lib: { entry, formats: ['es'], fileName: 'probe' }, minify: false },
    });
  }
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  browser = await browserType.launch();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const start = await browser.newPage();
  await start.goto(url);
  const supported = await start.evaluate(async () => typeof AudioEncoder === 'function' && (await AudioEncoder.isConfigSupported({
    codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, bitrate: 160000,
  })).supported);
  await start.close();
  assert.ok(supported, `${browserName} supports AAC encoding for the paired check`);

  async function run(mode, stallCount) {
    const page = await browser.newPage(devices[browserName === 'webkit' ? 'iPhone 15' : 'Desktop Chrome']);
    try {
      await page.goto(url);
      return await page.evaluate(async ({ mode, stallCount }) => {
        const { encode: encodeAudio, flush, close } = AudioEncoder.prototype;
        const stalled = new Set();
        let probes = 0, closed = 0;
        AudioEncoder.prototype.encode = function (sample) {
          // The calibration impulse has 8192 frames. The fixture submits its full track in one call.
          if (sample.numberOfFrames === 8192 && ++probes <= stallCount) stalled.add(this);
          return encodeAudio.call(this, sample);
        };
        AudioEncoder.prototype.flush = function () {
          return stalled.has(this) ? new Promise(() => {}) : flush.call(this);
        };
        AudioEncoder.prototype.close = function () {
          if (stalled.has(this)) closed++;
          return close.call(this);
        };
        const { encode } = await import(`/${mode}/probe.js`);
        const started = performance.now();
        let bytes, error;
        try { bytes = await encode(); } catch (e) { error = e.message; }
        const result = { bytes, error, probes, closed, elapsedMs: Math.round(performance.now() - started) };
        if (stallCount === 2) result.recovered = await encode();
        return result;
      }, { mode, stallCount });
    } finally {
      await page.close();
    }
  }

  let baselinePcm;
  for (const mode of ['base', 'fix']) {
    const clean = await run(mode, 0);
    assert.ok(clean.bytes, clean.error);
    assert.equal(clean.probes, 1);
    const ref = pcm(mode, 'clean', clean.bytes);
    if (mode === 'base') baselinePcm = ref.stereo;
    else assert.ok(ref.stereo.equals(baselinePcm), 'Unstalled AAC is unchanged');
    const refEnvelope = envelope(ref.mono8k);
    for (const faults of mode === 'base' ? [1] : [1, 2]) {
      const { bytes, recovered, ...info } = await run(mode, faults);
      if (mode === 'fix' && faults === 2) {
        assert.match(info.error, /Could not measure AAC audio timing/);
        assert.equal(bytes, undefined);
        assert.equal(info.probes, 2);
        assert.equal(info.closed, 2);
        assert.ok(pcm(mode, 'recovered', recovered).stereo.equals(ref.stereo));
        console.log({ browserName, mode, faults, recoveryMatches: true, ...info });
        continue;
      }
      assert.ok(bytes, info.error);
      assert.equal(info.probes, mode === 'base' ? 1 : 2);
      assert.equal(info.closed, 1);
      const decoded = pcm(mode, String(faults), bytes);
      const env = envelope(decoded.mono8k);
      const delta = Math.max(...refEnvelope.map((value, i) => Math.abs(value - (env[i] ?? 0))));
      if (mode === 'base') assert.ok(delta >= 0.01, 'Old calibration muxes uncorrected AAC after a stall');
      else assert.ok(decoded.stereo.equals(ref.stereo), 'First export PCM matches clean AAC after one stall');
      console.log({ browserName, mode, faults, delta, duration: decoded.duration, decodedFrames: decoded.stereo.length / 8, ...info });
    }
  }
} finally {
  await browser?.close();
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
