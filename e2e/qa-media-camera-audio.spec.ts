// Q-27: the real MediaRecorder records the synthetic microphone, and the editor exports its signal intact.
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { expect, type Page } from '@playwright/test';
import { closeTools, errorToasts, exportAs, newProject, probe, test, tool, watch } from './qa-media-kit';

type Facing = 'user' | 'environment';
const TONES: Record<Facing, number> = { user: 440, environment: 660 };
type CameraOpening = { facing: string; audioRequested: boolean; context: AudioContext; tracks: MediaStreamTrack[] };
declare global { interface Window { cameraAudioOpenings: CameraOpening[] } }

async function syntheticCamera(page: Page) {
  await page.addInitScript((tones) => {
    const openings: CameraOpening[] = window.cameraAudioOpenings = [];
    // Starting Web Audio under a user gesture avoids a suspended test microphone in browsers with autoplay blocking.
    document.addEventListener('click', () => {
      for (const camera of openings) {
        if (camera.context.state === 'suspended') void camera.context.resume();
      }
    }, true);

    MediaDevices.prototype.getUserMedia = async function (constraints?: MediaStreamConstraints) {
      const video = constraints?.video;
      const facing = video && typeof video === 'object' && typeof video.facingMode === 'string' ? video.facingMode : '';
      const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
      const picture = canvas.getContext('2d')!;
      let frame = 0;
      const draw = () => {
        picture.fillStyle = '#163057';
        picture.fillRect(0, 0, 640, 360);
        picture.fillStyle = 'white';
        picture.fillRect(frame++ % 240, 120, 120, 120);
      };
      draw();
      const paint = window.setInterval(draw, 33);
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      oscillator.frequency.value = facing === 'environment' ? tones.environment : tones.user;
      const level = context.createGain();
      level.gain.value = 0.2;
      const microphone = context.createMediaStreamDestination();
      oscillator.connect(level).connect(microphone);
      oscillator.start();
      const stream = new MediaStream([
        ...(video ? canvas.captureStream(30).getVideoTracks() : []),
        ...(constraints?.audio ? microphone.stream.getAudioTracks() : []),
      ]);
      const tracks = stream.getTracks();
      openings.push({ facing, audioRequested: Boolean(constraints?.audio), context, tracks });
      // CameraSheet stops the tracks when switching cameras or leaving the sheet. stop() never fires an ended event.
      const cleanup = window.setInterval(() => {
        if (!tracks.every((track) => track.readyState === 'ended')) return;
        clearInterval(cleanup);
        clearInterval(paint);
        oscillator.stop();
        void context.close();
      }, 100);
      return stream;
    };
  }, TONES);
}

/** Reassemble the only short camera asset from its stored bytes, with no decode or remux before ffprobe. */
async function rawTake(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('kadr');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const get = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const kv = () => db.transaction('kv').objectStore('kv');
    try {
      const keys = (await get(kv().getAllKeys())).map(String).filter((key) => /^c:[^:]+$/.test(key));
      if (keys.length !== 1) throw new Error(`Expected one saved camera asset, got ${keys.length}`);
      const key = keys[0];
      const { chunks, size, type } = await get(kv().get(key)) as { chunks: number; size: number; type: string };
      const parts = await Promise.all(Array.from({ length: chunks }, (_, i) => get(kv().get(`${key}:${i}`))));
      if (parts.some((part) => !(part instanceof ArrayBuffer))) throw new Error('A camera asset chunk is missing');
      const blob = new Blob(parts, { type });
      if (blob.size !== size || !size) throw new Error('The camera asset does not match its manifest size');
      return await new Promise<{ type: string; data: string }>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ type, data: String(reader.result).split(',')[1] });
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    } finally {
      db.close();
    }
  });
}

function checkTone(file: string, kind: 'recording' | 'export', tone: number) {
  const { format, streams } = probe(file);
  expect(streams.map((s) => s.codec_type).sort(), `${kind} media tracks`).toEqual(['audio', 'video']);
  const duration = Number(format.duration);
  expect(duration, `${kind} duration`).toBeGreaterThan(2.5);

  const rate = 8000;
  const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 'f32le', '-']);
  const pcm = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const blockSize = rate / 20; // 50 ms contains whole periods of both synthetic tones.
  const windows = [0.4, 1.1, 1.8].map((start) => {
    const samples = pcm.subarray(start * rate, (start + 0.5) * rate);
    expect(samples.length, `${kind} audio samples at ${start}s`).toBe(rate / 2);
    let squares = 0, toneEnergy = 0;
    // Add power rather than phase across blocks: the signal can cross an encoder or mixer boundary in this window.
    for (let offset = 0; offset < samples.length; offset += blockSize) {
      let sine = 0, cosine = 0;
      for (const [i, value] of samples.subarray(offset, offset + blockSize).entries()) {
        const angle = 2 * Math.PI * tone * i / rate;
        squares += value * value;
        sine += value * Math.sin(angle);
        cosine += value * Math.cos(angle);
      }
      toneEnergy += 2 * (sine ** 2 + cosine ** 2) / blockSize;
    }
    const rms = Math.sqrt(squares / samples.length);
    const toneRatio = squares ? toneEnergy / squares : 0;
    return { start, rms, toneRatio };
  });
  console.log(JSON.stringify({ kind, tone, duration, streams, windows }));
  for (const { start, rms, toneRatio } of windows) {
    expect(rms, `${kind} RMS at ${start}s`).toBeGreaterThan(0.03);
    expect(toneRatio, `${kind} energy at ${tone} Hz at ${start}s`).toBeGreaterThan(0.8);
  }
  return duration;
}

for (const facing of ['user', 'environment'] as const) {
  test(`teleprompter keeps the ${facing} camera microphone in the recording and export`, async ({ page }, info) => {
    const privacy = await watch(page);
    await syntheticCamera(page);
    await newProject(page);
    await tool(page, 'Camera').click();
    const record = tool(page, 'Start recording');
    await expect(record).toBeEnabled();
    if (facing === 'environment') {
      await tool(page, 'Switch camera').click();
      await expect(record).toBeEnabled();
    }
    const video = page.locator('.camera-video');
    if (facing === 'user') await expect(video).toHaveAttribute('data-mirror', 'true');
    else await expect(video).not.toHaveAttribute('data-mirror');

    const edit = tool(page, 'Edit script');
    await edit.click();
    const script = Array.from({ length: 30 }, (_, i) => `Teleprompter line ${i + 1}.`).join('\n');
    await page.getByRole('textbox', { name: 'Script to read' }).fill(script);
    const prompter = page.getByLabel('Teleprompter');
    await expect(prompter).toContainText('Teleprompter line 1.');
    await record.click();
    const stop = tool(page, 'Stop recording');
    await expect(stop).toBeVisible({ timeout: 10_000 });
    const microphone = await page.evaluate(() => {
      const current = window.cameraAudioOpenings.at(-1)!;
      return { facing: current.facing, audioRequested: current.audioRequested, state: current.context.state };
    });
    expect(microphone).toEqual({ facing, audioRequested: true, state: 'running' });
    await page.waitForTimeout(3000);
    expect(await prompter.evaluate((el) => el.scrollTop), 'the script scrolled while recording').toBeGreaterThan(20);
    await stop.click();
    await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(1, { timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.cameraAudioOpenings.every(({ tracks }) => tracks.every((t) => t.readyState === 'ended')))).toBe(true);

    const { type, data } = await rawTake(page);
    const file = info.outputPath(`recording.${type.includes('mp4') ? 'mp4' : 'webm'}`);
    await writeFile(file, Buffer.from(data, 'base64'));
    const recorded = checkTone(file, 'recording', TONES[facing]);
    await closeTools(page);
    const exported = await exportAs(page, info, 'Video', 'Export video');
    expect(Math.abs(checkTone(exported, 'export', TONES[facing]) - recorded)).toBeLessThan(0.2);
    expect(await errorToasts(page)).toEqual([]);
    privacy();
  });
}
