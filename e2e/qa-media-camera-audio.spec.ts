// Q-27: the real MediaRecorder records the synthetic microphone, and the editor exports its signal intact.
import { writeFile } from 'node:fs/promises';
import { expect, type Page } from '@playwright/test';
import { closeTools, errorToasts, expectTone, exportAs, newProject, probe, test, tool, watch } from './qa-media-kit';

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

  const windows = expectTone(file, kind, tone, [0.4, 1.1, 1.8]);
  console.log(JSON.stringify({ kind, tone, duration, streams, windows }));
  return duration;
}

async function disconnectInput(page: Page, kind: 'audio' | 'video') {
  await page.evaluate((type) => {
    const track = window.cameraAudioOpenings.at(-1)!.tracks.find((candidate) => candidate.kind === type)!;
    // External device loss changes readyState and dispatches ended. Programmatic stop() only changes readyState.
    track.stop();
    track.dispatchEvent(new Event('ended'));
  }, kind);
}

test('a microphone lost during the teleprompter countdown prevents a silent take', async ({ page }) => {
  await syntheticCamera(page);
  await newProject(page);
  await tool(page, 'Camera').click();
  const record = tool(page, 'Start recording');
  await record.click();
  await tool(page, 'Cancel the countdown').waitFor();
  await disconnectInput(page, 'audio');
  await expect(page.getByRole('alert')).toHaveText('The camera or microphone disconnected. Reopen the camera and try again.');
  await expect(tool(page, 'Stop recording')).toHaveCount(0);
  await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.cameraAudioOpenings[0].tracks.every((track) => track.readyState === 'ended'))).toBe(true);
});

test('a disabled microphone during countdown preserves the script and allows retry', async ({ page }) => {
  await syntheticCamera(page);
  await newProject(page);
  await tool(page, 'Camera').click();
  await tool(page, 'Edit script').click();
  const script = 'This script will be ready for the next take.';
  await page.getByRole('textbox', { name: 'Script to read' }).fill(script);
  const record = tool(page, 'Start recording');
  const stop = tool(page, 'Stop recording');
  await record.click();
  await tool(page, 'Cancel the countdown').waitFor();
  const setEnabled = (enabled: boolean) => page.evaluate((on) => {
    const mic = window.cameraAudioOpenings[0].tracks.find((track) => track.kind === 'audio')!;
    mic.enabled = on;
    return { live: mic.readyState, enabled: mic.enabled };
  }, enabled);
  expect(await setEnabled(false)).toEqual({ live: 'live', enabled: false });
  await expect(page.getByRole('dialog', { name: 'Camera' }).getByRole('alert')).toHaveText(
    'The microphone is muted or disabled. Unmute it and try recording again.', { timeout: 10_000 });
  await expect(record).toBeEnabled();
  await expect(stop).toHaveCount(0);
  await expect(page.getByLabel('Teleprompter')).toHaveText(script);
  await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(0);

  expect(await setEnabled(true)).toEqual({ live: 'live', enabled: true });
  await record.click();
  await expect(stop).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('dialog', { name: 'Camera' }).getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('Teleprompter')).toHaveText(script);
  await page.waitForTimeout(3000);
  await stop.click();
  await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(1, { timeout: 30_000 });
});

test('a microphone muted during recording warns and preserves the saved take', async ({ page }) => {
  await syntheticCamera(page);
  await newProject(page);
  await tool(page, 'Camera').click();
  await tool(page, 'Start recording').click();
  const stop = tool(page, 'Stop recording');
  await expect(stop).toBeVisible({ timeout: 10_000 });
  const setMuted = (muted: boolean) => page.evaluate((isMuted) => {
    const mic = window.cameraAudioOpenings[0].tracks.find((track) => track.kind === 'audio')!;
    // The browser's mute event comes from the capture device. Simulate the corresponding readonly state too.
    Object.defineProperty(mic, 'muted', { configurable: true, value: isMuted });
    mic.dispatchEvent(new Event(isMuted ? 'mute' : 'unmute'));
  }, muted);
  await setMuted(true);
  await expect(page.getByRole('dialog', { name: 'Camera' }).getByRole('alert')).toHaveText(
    'The microphone was muted. Check the sound after saving.');
  await setMuted(false);
  await expect(stop).toBeVisible();
  await page.waitForTimeout(3000);
  await stop.click();
  await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByText('The microphone was muted during recording. Check the sound in the saved clip.')).toBeVisible();
});

const scenarios = [
  { facing: 'user', end: 'button' },
  { facing: 'environment', end: 'button' },
  { facing: 'user', end: 'audio' },
  { facing: 'environment', end: 'video' },
] as const;

for (const { facing, end } of scenarios) {
  test(`teleprompter keeps the ${facing} microphone in the recording and export after ${end} stops`, async ({ page }, info) => {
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
    if (end === 'button') {
      await stop.click();
    } else {
      await disconnectInput(page, end);
      await expect(stop, 'capture interruption finalizes the take without user interaction').toBeHidden({ timeout: 5000 });
    }
    await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(1, { timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.cameraAudioOpenings.every(({ tracks }) => tracks.every((t) => t.readyState === 'ended')))).toBe(true);

    if (end !== 'button') {
      await expect(page.getByText('The camera stopped recording early. The recorded part was added to the project.')).toBeVisible();
    }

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

test('a refused recorder start releases its mirror and recording lock', async ({ page }) => {
  await syntheticCamera(page);
  await page.addInitScript(() => {
    MediaRecorder.prototype.start = function () {
      Object.assign(window, { refusedMirror: this.stream.getVideoTracks()[0] });
      throw new DOMException('Recorder start refused', 'NotSupportedError');
    };
  });
  await newProject(page);
  await tool(page, 'Camera').click();
  await tool(page, 'Start recording').click();
  await expect(page.getByRole('alert')).toContainText('Camera is not available');
  await expect.poll(() => page.evaluate(async () => ({
    inputs: window.cameraAudioOpenings[0]?.tracks.map((track) => track.readyState),
    mirror: (window as Window & { refusedMirror?: MediaStreamTrack }).refusedMirror?.readyState,
    takeLocks: (await navigator.locks.query()).held?.filter((lock) => lock.name?.includes('kadr-take:')).length,
  })), { timeout: 3000 }).toEqual({ inputs: ['ended', 'ended'], mirror: 'ended', takeLocks: 0 });
});
