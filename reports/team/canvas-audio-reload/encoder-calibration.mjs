import { stripTypeScriptTypes } from 'node:module';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'vite';
import { chromium, webkit, devices } from '@playwright/test';
import { noReservePlugin } from '../../../scripts/no-reserve.ts';
const oldScript = execFileSync('git', ['show', '3ddc766:scripts/no-reserve.ts'], { encoding: 'utf8' });
const oldDelay = execFileSync('git', ['show', '3ddc766:src/engine/encoderDelay.ts'], { encoding: 'utf8' });
const oldPlugin = (await import('data:text/javascript,'+encodeURIComponent(stripTypeScriptTypes(oldScript)))).noReservePlugin;
// Runs from the repository root. Native AAC from the applications under test, with no UI or project setup.
const entry = resolve('.kadr-aac-calibration-fixture.js');
const fixture = `import { AudioBufferSource, Mp4OutputFormat, Output } from 'mediabunny';
import { encoderDelay } from './src/engine/encoderDelay';
import { MemoryTarget } from './src/engine/memTarget';
import { soundQuality } from './src/engine/soundBitrate';

export async function encode(channels, hz) {
  const skip = await encoderDelay('aac', channels, hz);
  const target = new MemoryTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const source = new AudioBufferSource({ codec: 'aac', quality: await soundQuality('aac', channels, hz) });
  output.addAudioTrack(source);
  await output.start();
  for (let at = skip; at < 9 * hz;) {
    const length = Math.min(92160, 9 * hz - at);
    const buffer = new AudioBuffer({ numberOfChannels: channels, sampleRate: hz, length });
    const data = Float32Array.from({ length }, (_, i) => at + i < 6 * hz ? 0.125 * Math.sin(2 * Math.PI * 440 * (at + i) / hz) : 0);
    for (let ch = 0; ch < channels; ch++) buffer.copyToChannel(data, ch);
    await source.add(buffer);
    at += length;
  }
  source.close();
  await output.finalize();
  return { skip, bytes: new Uint8Array(target.buffer()).toBase64() };
}
`;
const binaryDir = mkdtempSync(join(tmpdir(), 'kadr-aac-precision-'));
for (const [mode, patch] of [['base', oldPlugin], ['fix', noReservePlugin]]) {
  await build({
    configFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      ...patch,
      resolveId: (id) => id === entry ? id : null,
      load: (id) => id === entry ? fixture : null,
      transform(code, id) {
        if (mode === 'base' && id.endsWith('/src/engine/encoderDelay.ts')) return { code: stripTypeScriptTypes(oldDelay) };
        return patch.transform(code, id);
      },
    }],
    build: { outDir: join(binaryDir, mode), lib: { entry, formats: ['es'], fileName: 'probe' }, minify: false },
  });
}
const server = createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); return res.end('<!doctype html><title>AAC priming probe</title>'); }
  res.setHeader('content-type', 'text/javascript');
  res.end(readFileSync(join(binaryDir, req.url)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browserName = process.argv[2] ?? 'webkit';
const browser = await ({ chromium, webkit })[browserName].launch();
const url = `http://127.0.0.1:${server.address().port}/`;
const shapes = [[2, 48000], [1, 48000], [2, 44100], [1, 44100], [2, 32000], [2, 96000]];
const files = new Map();
const cases = browserName === 'chromium'
  ? { base: ['clean'], fix: ['clean'] }
  : { base: ['clean', 'mono-refused'], fix: ['clean', 'mono-refused', 'actual-refused-once', 'stalled'] };
try {
  for (const [mode, faults] of Object.entries(cases)) for (const fault of faults) {
    const page = await browser.newPage(devices[browserName === 'webkit' ? 'iPhone 15' : 'Desktop Chrome']);
    await page.goto(url);
    const result = await page.evaluate(async ({ mode, fault, shapes }) => {
      const configure = AudioEncoder.prototype.configure;
      const flush = AudioEncoder.prototype.flush;
      const close = AudioEncoder.prototype.close;
      let refused = 0, closed = 0, stalled;
      const configurations = [];
      AudioEncoder.prototype.configure = function (cfg) {
        const probe = new Error().stack.includes('detectAudioEncoderPrimingShift');
        if (probe) configurations.push(cfg);
        if (fault === 'mono-refused' && probe && cfg.numberOfChannels === 1 && refused < 2) {
          refused++;
          throw new DOMException('refused mono probe', 'OperationError');
        }
        if (fault === 'actual-refused-once' && probe && refused === 0) {
          refused++;
          throw new DOMException('refused actual probe', 'OperationError');
        }
        if (fault === 'stalled' && probe && !stalled) stalled = this;
        return configure.call(this, cfg);
      };
      AudioEncoder.prototype.flush = function () {
        return stalled === this ? new Promise(() => {}) : flush.call(this);
      };
      AudioEncoder.prototype.close = function () {
        if (stalled === this) closed++;
        return close.call(this);
      };
      const { encode } = await import(`/${mode}/probe.js`);
      const results = [];
      for (const [channels, hz] of shapes) {
        const { supported } = await AudioEncoder.isConfigSupported({
          codec: 'mp4a.40.2', numberOfChannels: channels, sampleRate: hz,
        });
        if (supported) results.push({ channels, hz, ...await encode(channels, hz) });
      }
      if (fault === 'stalled') results.push({ channels: 2, hz: 48000, ...await encode(2, 48000) });
      return { refused, closed, configurations, results };
    }, { mode, fault, shapes: fault === 'clean' ? shapes : [[2, 48000]] });
    const { results, ...details } = result;
    assert.ok(results.length > 0, 'this browser supports AAC');
    console.log(JSON.stringify({ mode, fault, ...details }));
    for (const [index, { channels, hz, skip, bytes }] of results.entries()) {
      const key = `${mode}-${fault}-${channels}-${hz}${index > 0 && fault === 'stalled' ? '-second' : ''}`;
      const file = join(binaryDir, key + '.m4a');
      writeFileSync(file, Buffer.from(bytes, 'base64'));
      files.set(key, file);
      console.log(JSON.stringify({ key, skip }));
    }
    if (fault === 'mono-refused') assert.equal(details.refused, mode === 'base' ? 2 : 0);
    if (fault === 'actual-refused-once') assert.equal(details.refused, 1);
    if (fault === 'stalled') {
      assert.equal(details.closed, 1);
      assert.equal(details.configurations.length, 2);
    }
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

// Q-16's original 100 ms envelope. Keep its threshold so a masked truncation is a red control.
function pcm(file, rate, channels) {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', String(channels), '-ar', String(rate), '-f', 'f32le', '-'],
    { maxBuffer: 8 * 1024 * 1024 });
}
function envelope(file) {
  const b = pcm(file, 8000, 1);
  const x = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  return Array.from({ length: Math.floor(x.length / 800) }, (_, i) => {
    let power = 0;
    for (let j = i * 800; j < (i + 1) * 800; j++) power += x[j] * x[j];
    return Math.sqrt(power / 800);
  });
}
const normal = files.get('base-clean-2-48000');
const reference = envelope(normal);
const compare = (key) => {
  const file = files.get(key);
  const env = envelope(file);
  const delta = Math.max(0, ...reference.map((v, i) => Math.abs(v - (env[i] ?? 0))));
  console.log(JSON.stringify({ key, delta, samples: pcm(file, 48000, 2).length / 8 }));
  return delta;
};
assert.equal(compare('fix-clean-2-48000'), 0);
if (browserName === 'webkit') {
  assert.ok(compare('base-mono-refused-2-48000') >= 0.01);
  assert.equal(compare('fix-mono-refused-2-48000'), 0);
  assert.equal(compare('fix-actual-refused-once-2-48000'), 0);
  compare('fix-stalled-2-48000');
  assert.equal(compare('fix-stalled-2-48000-second'), 0);
}
for (const [channels, hz] of shapes) {
  const file = files.get(`fix-clean-${channels}-${hz}`);
  if (!file) continue;
  const encodedHz = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
    'stream=sample_rate', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' }).trim());
  const fixed = pcm(file, encodedHz, channels);
  const samples = fixed.length / (Float32Array.BYTES_PER_ELEMENT * channels);
  console.log(JSON.stringify({ channels, inputHz: hz, encodedHz, samples }));
  if (encodedHz === hz) {
    const base = pcm(files.get(`base-clean-${channels}-${hz}`), encodedHz, channels);
    assert.ok(fixed.equals(base), `PCM across unchanged AAC rates at ${channels} channels / ${hz} Hz`);
  } else {
    assert.ok(Math.abs(samples - encodedHz * 9) < 1024,
      `AAC duration at ${channels} channels / ${hz} Hz (${samples} samples at ${encodedHz} Hz)`);
  }
}
console.log(binaryDir);
