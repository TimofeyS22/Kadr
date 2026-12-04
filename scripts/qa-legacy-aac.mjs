// Opt-in source-mix diagnostic. Start scripts/text-qa-server.mjs before running this file.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from '@playwright/test';
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from 'mediabunny';

const source = process.argv[2] ?? fileURLToPath(new URL('../fixtures/speech_en.mp4', import.meta.url));
const origin = process.env.E2E_URL ?? 'http://127.0.0.1:4232/';
const rate = 48_000;
const duration = 12;
const frameLength = 1024;
const directory = mkdtempSync(join(tmpdir(), 'kadr-legacy-aac-'));

async function buildSample(name, video) {
  const path = join(directory, name);
  const tracks = video
    ? ['-map', '0:v:0', '-map', '0:a:0', '-c:v', 'libx264', '-preset', 'ultrafast', '-vf', 'scale=320:-2']
    : ['-vn'];
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-stream_loop', '5', '-i', source, '-t', String(duration), ...tracks,
    '-ac', '1', '-ar', String(rate), '-c:a', 'aac', '-b:a', '160k', path]);
  const bytes = readFileSync(path);
  const raw = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-ignore_editlist', '1', '-i', path,
    '-map', '0:a:0', '-f', 'f32le', 'pipe:1'], { maxBuffer: 8 << 20 });
  const decoded = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / Float32Array.BYTES_PER_ELEMENT);
  const reference = new Float32Array(duration * rate);
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) });
  const gaps = [];
  let index = 0;
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || await track.getCodec() !== 'aac') throw new Error(`${name} has no AAC track`);
    for await (const packet of new EncodedPacketSink(track).packets()) {
      const start = Math.round(packet.timestamp * rate);
      const frames = Math.round(packet.duration * rate);
      const from = Math.max(0, -start);
      const to = Math.min(frames, frameLength, reference.length - start);
      if (from < to) reference.set(decoded.subarray(index * frameLength + from, index * frameLength + to), start + from);
      if (frames > frameLength) gaps.push([start + frameLength, start + frames]);
      index++;
    }
  } finally {
    input.dispose();
  }
  if (decoded.length !== index * frameLength || !['[[283648,284672],[568320,569344]]', '[[202752,203776],[406528,407552]]'].includes(JSON.stringify(gaps))) {
    throw new Error(`${name} did not reproduce the fixture's two authored pauses: ${JSON.stringify(gaps)}`);
  }
  return {
    name, mime: video ? 'video/mp4' : 'audio/mp4', file: bytes.toString('base64'),
    truth: Buffer.from(reference.buffer).toString('base64'), gaps, rate, duration,
  };
}

try {
  const samples = [await buildSample('legacy.m4a', false), await buildSample('embedded.mp4', true)];
  for (const [engine, browserType] of [['WebKit', webkit], ['Chromium', chromium]]) {
    const browser = await browserType.launch();
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' });
      const script = await page.request.get(new URL('/src/engine/audio.ts', origin).href, { timeout: 5000 });
      if (!script.headers()['content-type']?.includes('javascript')) throw new Error('Expected a local Vite dev server');
      await page.goto(origin);
      for (const sample of samples) {
        const output = await page.evaluate(async ({ name, mime, file, truth, gaps, rate, duration }) => {
          const load = (module) => import(module);
          const [{ MediaPool, probe }, { AudioWindowMix, renderAudioWindow }, { putBlob }, { createProject, createAudioClip }] = await Promise.all([
            load('/src/engine/media.ts'), load('/src/engine/audio.ts'), load('/src/storage/db.ts'), load('/src/core/defaults.ts'),
          ]);
          const bytes = (base64) => Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
          const blob = new Blob([bytes(file)], { type: mime });
          const metadata = await probe(blob);
          // Seed an existing original in the temporary browser context without calling the fresh importer.
          await putBlob(name, blob);
          const project = createProject('Previous audio clock', '16:9');
          const asset = { ...metadata, id: name, name, mime, size: blob.size };
          project.assets[asset.id] = asset;
          project.tracks.push({ id: 'fx-solo-like', kind: 'audio', clips: [createAudioClip(asset)] });
          const pool = new MediaPool(16);
          const signal = new AbortController().signal;
          const ru = gaps[0][0] === 202752;
          const seek = ru ? 4.1 : 5.8;
          const preview = new Float32Array(Math.round((duration - seek) * rate));
          const exported = new Float32Array(duration * rate);
          const exportMix = new AudioWindowMix(project, pool, rate, signal, 2);
          let pcm;
          try {
            pcm = (await renderAudioWindow(project, pool, 0, duration, rate)).getChannelData(0);
            for (let from = 0; from < duration; from += 2) {
              const rendered = await exportMix.render(from, Math.min(from + 2, duration));
              exported.set(rendered.getChannelData(0), from * rate);
            }
            const sink = await pool.audioSink(name, { signal, waitForSource: async () => undefined });
            for await (const part of sink.buffers(seek, duration)) {
              const offset = Math.round((part.timestamp - seek) * rate);
              const start = Math.max(0, -offset);
              const end = Math.min(part.buffer.length, preview.length - offset);
              if (end > start) preview.set(part.buffer.getChannelData(0).subarray(start, end), Math.max(0, offset));
            }
          } finally {
            exportMix.dispose();
            pool.dispose();
          }
          const reference = new Float32Array(bytes(truth).buffer);
          const windows = (ru ? [[1, 4], [4.4, 7.8], [8.7, 11.9]] : [[1, 4], [6.2, 10], [11.87, 11.99]])
            .map(pair => pair.map(seconds => Math.round(seconds * rate)));
          const measure = (samples, points, offset = 0) => points.map(([from, to]) => {
            const estimate = (lag) => {
              let energy = 0, error = 0;
              for (let i = from; i < to; i++) {
                energy += reference[i] ** 2;
                error += (reference[i] - samples[i + lag - offset]) ** 2;
              }
              return { lag, error: Math.sqrt(error / energy) };
            };
            const best = [-2048, -1024, 0, 1024, 2048].map(estimate).sort((a, b) => a.error - b.error)[0];
            return { atZero: estimate(0).error, best };
          });
          return {
            name, kind: metadata.kind, gaps,
            phase: measure(pcm, windows), exportPhase: measure(exported, windows),
            previewSeekPhase: measure(preview, windows.slice(1), Math.round(seek * rate)),
          };
        }, sample);
        console.log(JSON.stringify({ engine, ...output }));
        const checks = [...output.phase, ...output.exportPhase, ...output.previewSeekPhase];
        if (checks.some(({ atZero, best }) => !Number.isFinite(atZero) || atZero > 0.06 || Math.abs(best.lag) > 1)) {
          process.exitCode = 1;
        }
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
