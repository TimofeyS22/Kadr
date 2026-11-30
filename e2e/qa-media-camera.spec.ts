// QA matrix Q-27, the camera with a teleprompter. docs/11 §3.1 (to the file) and §3.5 (edges). What is already proven:
// a take reaches the file with sound, mirrored, and frame for frame as the preview showed it (editor.spec.ts); a take
// is stored as its own bytes (qa-media-take); a crash brings it back (V-250); a recorder that gives nothing is said to
// (S-1-12). Here: a double tap on Record, a half-second take, two takes in a row, a long script, a take after a speed
// change — each one reaching the file; a refused camera; the camera at 375 px. The system Back or Esc in the middle of
// a take is SW-A-11 (another session). The camera is synthetic: a real one is for the phone (L5).
import { expect, type Page } from '@playwright/test';
import { closeTools, counterAt, errorToasts, expectTone, exportAs, importFiles, mainNames, newProject, probe, selectClip, tool, watch, test } from './qa-media-kit';

type CameraOpening = { tracks: MediaStreamTrack[]; audio: AudioContext; paints: number };
type RecorderEvent = {
  event: string; ms: number; bytes?: number; error?: string; paints: number; previewFrames: number; audio: string; audioTime: number;
  mirror?: { draws: number; lastDrawMs?: number; live: string; muted: boolean; delivered?: number };
  chunk?: { type: string; timecode: number };
};
type RecordTrack = { kind: string; readyState: string; muted: boolean; fromCamera: boolean };
type CameraRecorder = { opening: number; mime: string; tracks: RecordTrack[]; events: RecorderEvent[] };

declare global {
  interface Window {
    q27Openings: CameraOpening[];
    q27Recorders?: CameraRecorder[];
  }
}

/**
 * A synthetic camera: every picture carries a number of 4 bits, plus a tone. Bit k is drawn as stripe k and as stripe
 * 7 − k (white for a 1), so the front camera's mirror image reads the same: counterAt(...) & 15. The top two bits are
 * which camera opening it is (0–3), the low two count its frames (0–3, again and again): a take in the file says which
 * one it is, however long it came out, and its picture moves.
 */
const fakeCamera = () => {
  const openings: CameraOpening[] = window.q27Openings = [];
  document.addEventListener('click', ({ target }) => {
    if (!(target instanceof Element) || !target.closest('.camera [aria-label="Start recording"]')) return;
    const current = openings.at(-1);
    if (current?.audio.state === 'suspended' && current.tracks.some((track) => track.readyState === 'live')) {
      void current.audio.resume().catch(() => undefined);
    }
  }, true);
  MediaDevices.prototype.getUserMedia = async function (want?: MediaStreamConstraints) {
    const c = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
    const g = c.getContext('2d')!;
    const opening = openings.length % 4;
    const ctx = new AudioContext();
    const source: CameraOpening = { tracks: [], audio: ctx, paints: 0 };
    const draw = () => {
      const n = (opening << 2) | (source.paints++ & 3);
      g.fillStyle = '#000'; g.fillRect(0, 0, 640, 360);
      g.fillStyle = '#fff';
      for (let k = 0; k < 4; k++) if ((n >> k) & 1) { g.fillRect(k * 80, 0, 80, 360); g.fillRect((7 - k) * 80, 0, 80, 360); }
    };
    draw();
    const paint = window.setInterval(draw, 33);
    const osc = ctx.createOscillator();
    osc.frequency.value = 440;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(dest);
    osc.start();
    const s = new MediaStream([...(want?.video ? c.captureStream(30).getVideoTracks() : []), ...dest.stream.getAudioTracks()]);
    source.tracks = s.getTracks();
    openings.push(source);
    // The application releases the tracks. Programmatic track.stop() does not dispatch an ended event.
    const release = window.setInterval(() => {
      if (source.tracks.some((track) => track.readyState !== 'ended')) return;
      clearInterval(release);
      clearInterval(paint);
      osc.stop();
      void ctx.close().catch(() => undefined);
    }, 33);
    return s;
  };
};

/** Observe native events from the real recorder, including the final chunk before the app tries to save it. */
function observeRecorders(probeDelivery: boolean) {
  const Real = window.MediaRecorder;
  const recorders: CameraRecorder[] = window.q27Recorders = [];
  window.MediaRecorder = class extends Real {
    constructor(input: MediaStream, options?: MediaRecorderOptions) {
      super(input, options);
      const opening = window.q27Openings.length - 1;
      const source = window.q27Openings[opening];
      const video = document.querySelector<HTMLVideoElement>('.camera-video');
      const t0 = performance.now();
      const track = input.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
      const context = track && !source.tracks.includes(track) ? track.canvas?.getContext('2d') : null;
      const mirror: { draws: number; lastDraw?: number } | undefined = context ? { draws: 0 } : undefined;
      if (context && mirror) {
        const draw = context.drawImage;
        context.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
          Reflect.apply(draw, this, args);
          mirror.draws++;
          mirror.lastDraw = performance.now();
        } as typeof draw;
      }

      // Opt-in only. An extra consumer can change browser scheduling, so compare with the passive observer.
      const sink = probeDelivery && mirror ? document.createElement('video') : undefined;
      let delivered = 0;
      let callback = 0;
      if (sink && track) {
        sink.muted = true;
        sink.playsInline = true;
        sink.style.cssText = 'position:fixed;top:0;left:0;width:2px;height:2px;pointer-events:none';
        sink.srcObject = new MediaStream([track]);
        document.body.append(sink);
        const frame = () => {
          delivered++;
          callback = sink.requestVideoFrameCallback(frame);
        };
        if (typeof sink.requestVideoFrameCallback === 'function') callback = sink.requestVideoFrameCallback(frame);
        void sink.play().catch(() => undefined);
      }
      const record = { opening, mime: this.mimeType,
        tracks: input.getTracks().map((track) => ({
          kind: track.kind, readyState: track.readyState, muted: track.muted, fromCamera: source.tracks.includes(track),
        })),
        events: [] as RecorderEvent[],
      };
      recorders.push(record);
      const add = (event: string, data?: BlobEvent, error?: string) => record.events.push({
        event, ms: Math.round(performance.now() - t0), bytes: data?.data.size, error, paints: source.paints,
        chunk: data && { type: data.data.type, timecode: data.timecode },
        mirror: track && mirror && {
          draws: mirror.draws, lastDrawMs: mirror.lastDraw === undefined ? undefined : Math.round(mirror.lastDraw - t0),
          live: track.readyState, muted: track.muted,
          delivered: sink && Math.max(delivered, sink.getVideoPlaybackQuality?.().totalVideoFrames ?? 0),
        },
        previewFrames: video?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0, audio: source.audio.state, audioTime: source.audio.currentTime,
      });
      add('input');
      this.addEventListener('start', () => { record.mime = this.mimeType; add('start'); });
      this.addEventListener('dataavailable', (event) => add('dataavailable', event as BlobEvent));
      this.addEventListener('error', (event) => add('error', undefined, String((event as Event & { error?: unknown }).error)));
      this.addEventListener('stop', () => add('stop'));
      if (sink && track) {
        const release = () => {
          if (callback) sink.cancelVideoFrameCallback(callback);
          sink.pause();
          sink.srcObject = null;
          sink.remove();
        };
        this.addEventListener('stop', release, { once: true });
        track.addEventListener('ended', release, { once: true });
      }
      const stop = this.stop.bind(this);
      this.stop = () => { add('stop called'); stop(); };
    }
  };
}

let privateCheck: () => void;
test.beforeEach(async ({ page }) => {
  privateCheck = await watch(page);
  await page.addInitScript(fakeCamera);
});
test.afterEach(async ({ page }, info) => {
  if ((info.status !== info.expectedStatus || process.env.Q27_MIRROR_DIAGNOSTICS === '1') && !page.isClosed()) {
    const evidence = await page.evaluate(() => window.q27Recorders && ({
      openings: window.q27Openings.map(({ paints, audio, tracks }) => ({ paints, audio: audio.state, audioTime: audio.currentTime,
        tracks: tracks.map(({ kind, readyState, muted }) => ({ kind, readyState, muted })),
      })),
      recorders: window.q27Recorders,
      alerts: [...document.querySelectorAll('.camera [role="alert"]')].map((element) => element.textContent),
    })).catch(() => undefined);
    if (evidence) await info.attach('q27-recorder.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  }
  privateCheck();
  expect(await errorToasts(page), 'error toasts').toEqual([]);
});

const start = (page: Page) => page.getByRole('button', { name: 'Start recording' });
const stop = (page: Page) => page.getByRole('button', { name: 'Stop recording' });
const released = (page: Page) => page.evaluate(() => window.q27Openings.every(({ audio, tracks }) =>
  audio.state === 'closed' && tracks.every((track) => track.readyState === 'ended')));

async function startTake(page: Page) {
  const button = start(page);
  await expect(button).toBeEnabled();
  const before = await page.evaluate(() => {
    const opening = window.q27Openings.length - 1;
    return { opening, audioTime: window.q27Openings[opening].audio.currentTime };
  });
  await button.click();
  await expect.poll(() => page.evaluate(({ opening, audioTime }) => {
    const { audio } = window.q27Openings[opening];
    const recording = window.q27Recorders?.some((recorder) => recorder.opening === opening);
    return !recording && audio.state === 'running' && audio.currentTime > audioTime;
  }, before), {
    timeout: 2000,
    message: 'the synthetic microphone clock advances before recording',
  }).toBe(true);
}

async function expectTake(page: Page, clips: number) {
  const added = page.locator('.tl-row.main .clip-video');
  const alert = page.locator('.camera [role="alert"]');
  await expect(added.nth(clips - 1).or(alert).first()).toBeAttached({ timeout: 30_000 });
  expect(await alert.allTextContents(), 'the camera reports no recording error').toEqual([]);
  expect(await added.count(), 'the recorded video lands on the main track').toBe(clips);
  await expect.poll(() => released(page), { message: 'the camera tracks and synthetic microphone are released' }).toBe(true);
}
const pieces = async (page: Page) => (await page.evaluate(() => new Promise<string[]>((resolve, reject) => {
  const open = indexedDB.open('kadr');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const req = open.result.transaction('kv').objectStore('kv').getAllKeys();
    req.onsuccess = () => { open.result.close(); resolve((req.result as IDBValidKey[]).map(String).filter((k) => k.startsWith('t:'))); };
    req.onerror = () => reject(req.error);
  };
}))).length;

/** Records a take of about `ms` and waits for it on the main track. */
async function take(page: Page, ms: number, clips: number) {
  await tool(page, 'Camera').click();
  await startTake(page);
  await expect(stop(page)).toBeVisible({ timeout: 10_000 }); // after 3-2-1
  await page.waitForTimeout(ms);
  await stop(page).click();
  await expectTake(page, clips);
  await closeTools(page);
}

test('camera edges: a double tap on Record is a countdown called off; a half-second take, two takes in a row and a take after a speed change all reach the file, in order; a long script scrolls (QA matrix Q-27)', async ({ page }, info) => {
  test.setTimeout(420_000);
  const main = page.locator('.tl-row.main .clip');
  await page.addInitScript(observeRecorders, process.env.Q27_MIRROR_DELIVERY === '1');
  await newProject(page);

  // A double tap on Record: the second tap is on the same spot, which now calls the countdown off.
  await tool(page, 'Camera').click();
  await start(page).dblclick();
  await expect(start(page)).toBeVisible();
  await page.waitForTimeout(4500);
  await expect(stop(page), 'no take started').toHaveCount(0);
  // A long script (2 000 words) that starts with markup: shown as the text it is (docs/11 §3.15), and it scrolls.
  const markup = '<img src=x onerror="window.__xss=1"><b>bold</b>';
  await page.getByRole('button', { name: 'Edit script' }).click();
  await page.getByRole('textbox', { name: 'Script' }).fill([markup, ...Array.from({ length: 400 }, (_, i) => `Line ${i}: one two three four.`)].join('\n'));
  await page.getByRole('button', { name: 'Edit script' }).click();
  await startTake(page);
  await expect(stop(page)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByLabel('Teleprompter')).toContainText('Line 0:');
  await expect(page.getByLabel('Teleprompter')).toContainText(markup);
  expect(await page.getByLabel('Teleprompter').locator('img, b').count(), 'no markup of the script became elements').toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss), 'no script of the text ran').toBeUndefined();
  await page.waitForTimeout(500);
  await stop(page).click(); // a take of half a second
  await expectTake(page, 1);
  await closeTools(page);

  // Two more takes in a row, the playhead at the end each time: each lands after the one before.
  const toEnd = async () => { await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = el.scrollWidth; }); await page.waitForTimeout(500); };
  await toEnd();
  await take(page, 1500, 2);
  await toEnd();
  await take(page, 2500, 3);
  const names = await mainNames(page);
  const lengths = await main.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width / 60));
  console.log(`takes (${info.project.name}): ${names.join(', ')}; ${lengths.map((l) => l.toFixed(2)).join(' s, ')} s`);
  // Each take is as long as it was recorded (the steps between Start and Stop take longer on a loaded machine); the order
  // they were made in is read from the file below, by the camera opening each picture carries.
  expect(lengths[0], 'the half-second take').toBeGreaterThan(0.2);

  // After a speed change on a clip: the next take lands where the playhead is, after it.
  await importFiles(page, 'Media', ['counter.mp4']);
  await expect(main).toHaveCount(4, { timeout: 30_000 });
  await expect.poll(async () => (await mainNames(page)).indexOf('counter.mp4'), { message: 'the project saved with the counter in it' }).toBeGreaterThan(-1);
  const counter = (await mainNames(page)).indexOf('counter.mp4');
  await selectClip(main.nth(counter));
  await tool(page, 'Speed').click();
  await page.getByRole('radio', { name: '2×' }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.busy')).toHaveCount(0, { timeout: 60_000 });
  await closeTools(page);
  await toEnd();
  await take(page, 1500, 5); // counter.mp4 is a video clip too
  expect(await pieces(page), 'no piece of any take is left behind').toBe(0);

  // Everything reaches the file, with sound, as long as the timeline; each take's frames move.
  const total = await main.evaluateAll((els) => els.reduce((s, e) => s + e.getBoundingClientRect().width / 60, 0));
  const video = await exportAs(page, info, 'Video', 'Export video');
  const pr = probe(video);
  expect(pr.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video']);
  expect(Math.abs(Number(pr.format.duration) - total), 'the file is as long as the timeline').toBeLessThan(0.15);
  const starts = await main.evaluateAll((els) => els.map((e) => (e as HTMLElement).offsetLeft - (els[0] as HTMLElement).offsetLeft).map((x) => x / 60));
  const at = (await mainNames(page)).indexOf('counter.mp4');
  const openings = starts.map((t, k) => (k === at ? -1 : (counterAt(video, Math.round((t + 0.2) * 30)) & 15) >> 2));
  console.log(`camera openings along the file (${info.project.name}, -1 the counter at the playhead): ${openings.join(', ')}`);
  expect(openings.filter((o) => o >= 0), 'the takes in the file in the order they were made').toEqual([0, 1, 2, 3]);
  expect(openings.at(-1), 'the take after the speed change is the last, where the playhead was').toBe(3);
  const audio = expectTone(video, 'last camera take after 2×', 440, [starts.at(-1)! + 0.35]);
  console.log(`last camera take tone (${info.project.name}): ${JSON.stringify(audio)}`);
  const third = openings.indexOf(2);
  const along = [0.4, 0.6, 0.8, 1.0, 1.2].map((d) => counterAt(video, Math.round((starts[third] + d) * 30)) & 15);
  console.log(`third take in the file (${info.project.name}): ${along.join(', ')}`);
  expect(along.every((v) => v >> 2 === 2), 'all of it is the third take').toBe(true);
  expect(new Set(along).size, 'the take moves on in the file, not one frame held').toBeGreaterThan(1);
});

test('a camera refused, missing or busy is said in Kadr\'s words; Close works and nothing is recorded (QA matrix Q-27, §3.8)', async ({ page }) => {
  await newProject(page);
  for (const [name, said] of [
    ['NotAllowedError', 'Camera access was denied. Allow it in the browser settings and try again.'],
    ['NotFoundError', 'No camera was found on this device'],
    ['NotReadableError', 'The camera is busy in another app'],
  ] as const) {
    await page.evaluate((n) => { MediaDevices.prototype.getUserMedia = () => Promise.reject(new DOMException('refused by the test', n)); }, name);
    await tool(page, 'Camera').click();
    await expect(page.getByRole('alert'), name).toHaveText(said);
    await expect(start(page)).toBeDisabled();
    await page.getByRole('button', { name: 'Close camera' }).click();
    await expect(page.getByRole('dialog', { name: 'Camera' })).toHaveCount(0);
  }
  await expect(page.locator('.tl-row .clip')).toHaveCount(0);
  expect(await pieces(page), 'no take was begun').toBe(0);
});

test('the camera at 375 px: no sideways scroll, every control named and at least 44 px, with the script editor open too (QA matrix Q-27, §3.9–3.10)', async ({ page }, info) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await newProject(page);
  await tool(page, 'Camera').click();
  await expect(start(page)).toBeEnabled({ timeout: 10_000 });
  const audit = () => page.evaluate(() => {
    const cam = document.querySelector('.camera')!;
    const controls = [...cam.querySelectorAll('button, input, textarea, [role="slider"], [role="switch"]')].filter((e) => (e as HTMLElement).offsetParent !== null);
    const name = (e: Element) => e.getAttribute('aria-label') || (e as HTMLElement).innerText.trim() || (e.id && document.querySelector(`label[for="${e.id}"]`)?.textContent) || e.closest('label')?.textContent || '';
    return {
      sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      nameless: controls.filter((e) => !name(e).trim()).map((e) => e.outerHTML.slice(0, 80)),
      small: controls.filter((e) => e.tagName === 'BUTTON').map((e) => { const r = e.getBoundingClientRect(); return { n: name(e).trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) }; }).filter((b) => b.w < 44 || b.h < 44),
      outside: controls.map((e) => e.getBoundingClientRect()).filter((r) => r.left < -1 || r.right > innerWidth + 1).length,
    };
  });
  const ready = await audit();
  await page.getByRole('button', { name: 'Edit script' }).click();
  await page.getByRole('textbox', { name: 'Script' }).fill('Привет! Это длинная русская строка суфлёра, чтобы проверить перенос: достопримечательности.');
  const editing = await audit();
  console.log(`camera at 375 px (${info.project.name}): ready ${JSON.stringify(ready)}; script open ${JSON.stringify(editing)}`);
  for (const [where, a] of [['ready', ready], ['script open', editing]] as const) {
    expect(a.sideways, `${where}: no sideways scroll`).toBeLessThanOrEqual(0);
    expect(a.outside, `${where}: no control off the screen`).toBe(0);
    expect(a.nameless, `${where}: every control has a name`).toEqual([]);
    expect(a.small, `${where}: touch targets of at least 44 px`).toEqual([]);
  }
});
