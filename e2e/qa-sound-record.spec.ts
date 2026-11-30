// Sound effects and the voice-over at their edges (QA matrix Q-24, docs/11 §3.1, §3.5): every one of the twelve effects
// reaches the file at the playhead, as long as it is; a take stopped at once leaves no broken clip or unusable mic.
import { expect, test, type Page } from '@playwright/test';
import { SFX } from '../src/engine/sfx';
import { audits, exportAs, importFiles, note, rmsDb, samples, storedProject, toastErrors, tool } from './qa-platform-kit';
import { expectTone, test as mediaTest } from './qa-media-kit';
import { switchableNetwork } from './network';
import type { Project } from '../src/core/types';

audits();

const RETRY_TONE = 440;

/** Different tones distinguish the short take from the recording immediately after it. */
const fakeMicrophone = (page: Page, denyFirst = false) => page.addInitScript(({ retryTone, denyFirst }) => {
  let openings = 0;
  const mic = window.q24Mic = { requests: 0, tracks: [] as MediaStreamTrack[] };
  MediaDevices.prototype.getUserMedia = async function () {
    if (++mic.requests === 1 && denyFirst) throw new DOMException('Microphone permission denied in this test', 'NotAllowedError');
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    osc.frequency.value = ++openings === 1 ? 330 : retryTone;
    const gain = ctx.createGain();
    gain.gain.value = 0.3;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(gain).connect(dest);
    osc.start();
    await ctx.resume(); // getUserMedia is called inside the trusted recording button gesture.
    const track = dest.stream.getAudioTracks()[0];
    mic.tracks.push(track);
    const stop = track.stop.bind(track);
    track.stop = () => {
      if (track.readyState === 'ended') return;
      stop();
      osc.stop();
      void ctx.close();
    };
    return dest.stream;
  };
}, { retryTone: RETRY_TONE, denyFirst });

declare global {
  interface Window { q24Mic: { requests: number; tracks: MediaStreamTrack[] } }
}

async function silentVideo(page: Page, copies: number, url = './') {
  await page.goto(url);
  await page.getByRole('button', { name: 'New project' }).click();
  const format = page.getByRole('dialog', { name: 'Frame format', exact: true });
  await expect(format).toBeVisible();
  await format.evaluate(async (sheet) => {
    const animations = sheet.getAnimations().filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime));
    await Promise.all(animations.map((animation) => animation.finished));
  });
  await format.locator('.aspect-card', { hasText: '9:16' }).click();
  await importFiles(page, 'Media', Array(copies).fill('silent.mp4')); // 4 s each, no sound
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(copies);
  await page.getByRole('button', { name: 'Close tools' }).click();
}

test('every sound effect is in the file at the playhead, as long as it is, and not a moment before (Q-24)', async ({ page }, info) => {
  test.setTimeout(400_000);
  await silentVideo(page, 6); // 24 s of picture, no sound of its own
  const GAP = 1.75;
  for (const [i, s] of SFX.entries()) {
    const at = 0.5 + i * GAP;
    await page.locator('.tl-scroll').evaluate((el, x) => { el.scrollLeft = x; }, at * 60);
    await tool(page, 'Sounds').click();
    await page.getByRole('button', { name: `Add ${s.name} at the playhead` }).click();
    await expect(page.locator('.tl-row.audio .clip')).toHaveCount(i + 1, { timeout: 30_000 });
    const close = page.getByRole('button', { name: 'Close tools' });
    if (await close.isVisible()) await close.click();
  }
  const audioClips = async () => (await storedProject<Project>(page)).tracks.flatMap((t) => t.clips).filter((c) => c.kind === 'audio').sort((a, b) => a.start - b.start);
  await expect.poll(async () => (await audioClips()).length, { timeout: 20_000 }).toBe(SFX.length); // saved
  const placed = await audioClips();
  const x = samples(await exportAs(page, info, 'Audio', { loudness: false }));
  const rows: string[] = [];
  const fails: string[] = [];
  SFX.forEach((s, i) => {
    const c = placed[i];
    const before = rmsDb(x, c.start - 0.15, c.start - 0.005);
    const during = rmsDb(x, c.start, c.start + Math.min(s.duration, c.duration));
    rows.push(`${s.name} at ${c.start.toFixed(3)} s (${c.duration.toFixed(2)} of ${s.duration} s): before ${before.toFixed(1)} dB, during ${during.toFixed(1)} dB`);
    if (Math.abs(c.start - (0.5 + i * GAP)) > 0.02) fails.push(`${s.name} placed at ${c.start}`);
    if (Math.abs(c.duration - s.duration) > 0.01) fails.push(`${s.name} is ${c.duration} s long, not ${s.duration}`);
    if (during < -40) fails.push(`${s.name} is not heard: ${during.toFixed(1)} dB`);
    if (before > -60) fails.push(`${s.name} starts early: ${before.toFixed(1)} dB before it`);
  });
  note(info, 'sfx.txt', rows.join('\n'));
  expect(fails, rows.join('\n')).toEqual([]);
});

test('a voice-over stopped at once leaves a whole short clip or none, then the next take records audible sound (Q-24, SW-D-8)', async ({ page }, info) => {
  test.setTimeout(240_000);
  await fakeMicrophone(page);
  await silentVideo(page, 1);
  await tool(page, 'Record').click();
  const start = page.getByRole('button', { name: 'Start recording' });
  const stop = page.getByRole('button', { name: 'Stop recording' });
  await start.click();
  await stop.click({ timeout: 10_000 });
  const audio = page.locator('.tl-row.audio .clip');
  // A successful short take selects the new clip and dismisses the sheet. An empty take enables Record again.
  await expect(audio.first().or(start.and(page.locator(':enabled'))).first()).toBeVisible();
  const quick = await audio.count();
  expect(quick, 'at most one clip from the quick take').toBeLessThanOrEqual(1);
  // A short take without a full frame gives one dismissible error and adds nothing.
  const empty = 'Could not save the recording: The recording is empty';
  if (!quick) {
    const toast = page.locator('.toast.error');
    await expect(toast).toHaveCount(1);
    await expect(toast).toContainText(empty);
    await toast.getByRole('button', { name: 'Close', exact: true }).click();
  }
  const said = await toastErrors(page);
  if (quick) expect(said).toEqual([]);
  else expect(said.every((m) => m.startsWith(empty)), `messages: ${said.join(' | ')}`).toBe(true);
  const clips = (p: Project) => p.tracks.flatMap((track) => track.clips).filter((clip) => clip.kind === 'audio');
  await expect.poll(async () => clips(await storedProject<Project>(page)).length).toBe(quick);
  const before = await storedProject<Project>(page);
  for (const clip of clips(before)) {
    expect(clip.duration, 'a clip of the quick take has a length').toBeGreaterThan(0);
    expect(before.assets[clip.assetId]?.hasAudio, 'and its sound').toBe(true);
  }

  if (quick) {
    await page.getByRole('button', { name: /close tools/i }).click();
    await tool(page, 'Record').click();
  }
  await start.click();
  await expect(stop).toBeVisible();
  await page.waitForTimeout(1500); // capture enough real PCM for the export windows
  await stop.click();
  await expect(audio).toHaveCount(quick + 1);
  await expect.poll(async () => clips(await storedProject<Project>(page)).length).toBe(quick + 1);
  const after = await storedProject<Project>(page);
  const ids = new Set(clips(before).map((clip) => clip.id));
  const retry = clips(after).find((clip) => !ids.has(clip.id))!;
  expect(retry.duration, 'the retry kept enough real audio').toBeGreaterThan(1.25);
  const file = await exportAs(page, info, 'Audio', { loudness: false });
  const windows = expectTone(file, 'retry voice-over export', RETRY_TONE, [retry.start + 0.2, retry.start + 0.7]);
  note(info, 'voice-retry.txt', JSON.stringify({ quick, said, windows }, null, 2));
});


async function voiceTakeKeys(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('kadr');
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const listing = db.transaction('kv').objectStore('kv').getAllKeys();
        listing.onsuccess = () => resolve(listing.result);
        listing.onerror = () => reject(listing.error);
      });
      return keys.filter((key) => typeof key === 'string' && key.startsWith('t:'));
    } finally {
      db.close();
    }
  });
}

mediaTest('Q-24: microphone denial can be retried, and the voice and effect survive an offline backup round trip', async ({ page, context, baseURL, request, browserName }, info) => {
  test.setTimeout(240_000);
  const source = await request.get('/src/engine/audiofx.ts');
  test.skip(/javascript/.test(source.headers()['content-type'] ?? ''), 'needs the production service worker');
  await fakeMicrophone(page, true);
  const network = await switchableNetwork(baseURL!);
  try {
    await silentVideo(page, 1, network.url);

    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    network.off();
    if (browserName === 'chromium') await context.setOffline(true);

    const audio = page.locator('.tl-row.audio .clip');
    await tool(page, 'Sounds').click();
    await page.getByRole('button', { name: 'Add Whoosh at the playhead' }).click();
    await expect(audio).toHaveCount(1);
    const close = page.getByRole('button', { name: /close tools/i });
    if (await close.isVisible()) await close.click();
    await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = 2 * 60; });
    await expect(page.locator('.time b')).toHaveText('0:02.0');
    await tool(page, 'Record').click();

    const start = page.getByRole('button', { name: 'Start recording' });
    await start.click();
    const error = page.locator('.toast.error');
    await expect(error).toHaveCount(1);
    const message = (await error.locator('.toast-text').textContent())?.trim() ?? '';
    expect.soft(message).toBe('Microphone access was denied. Allow it in the browser settings and try again.');
    await error.getByRole('button', { name: 'Close', exact: true }).click();
    const shown = await toastErrors(page);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every((entry) => entry.startsWith(message))).toBe(true);
    await expect(audio).toHaveCount(1);
    expect(await voiceTakeKeys(page)).toEqual([]);
    expect(await page.evaluate(() => ({ requests: window.q24Mic.requests, tracks: window.q24Mic.tracks.length })))
      .toEqual({ requests: 1, tracks: 0 });

    await start.click();
    const stop = page.getByRole('button', { name: 'Stop recording' });
    await expect(stop).toBeVisible();
    expect(await page.evaluate(() => ({ requests: window.q24Mic.requests, tracks: window.q24Mic.tracks.map((track) => track.readyState) })))
      .toEqual({ requests: 2, tracks: ['live'] });
    const elapsed = page.locator('.rec-time');
    await expect.poll(async () => Number((await elapsed.textContent())?.split(':').at(-1))).toBeGreaterThanOrEqual(1.5);
    await stop.click();
    await expect(audio).toHaveCount(2);
    await expect.poll(() => page.evaluate(() => window.q24Mic.tracks.map((track) => track.readyState))).toEqual(['ended']);
    await expect.poll(() => voiceTakeKeys(page)).toEqual([]);

    const sounds = async () => {
      const project = await storedProject<Project>(page);
      return project.tracks.flatMap((track) => track.clips)
        .filter((clip) => clip.kind === 'audio')
        .map((clip) => ({ name: project.assets[clip.assetId]?.name, start: clip.start, duration: clip.duration }))
        .sort((a, b) => a.start - b.start);
    };
    await expect.poll(async () => (await sounds()).length).toBe(2);
    const before = await sounds();
    await page.getByRole('button', { name: 'Back to projects' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: /^Save a backup of/ }).click();
    const archive = info.outputPath('sound-and-voice.kadr');
    await (await download).saveAs(archive);
    await page.reload();
    const picker = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Restore backup' }).click();
    await (await picker).setFiles(archive);
    await expect(audio).toHaveCount(2);
    await expect.poll(sounds).toEqual(before);

    const [effect, voice] = before;
    expect(effect.name).toBe('Whoosh.wav');
    expect(voice.name).toMatch(/^Voice-over\./);
    expect(voice.duration).toBeGreaterThan(1.25);
    const file = await exportAs(page, info, 'Audio', { loudness: false });
    const pcm = samples(file);
    const effectDb = rmsDb(pcm, effect.start, effect.start + effect.duration);
    const gapDb = rmsDb(pcm, effect.start + effect.duration + 0.1, voice.start - 0.1);
    expect(effectDb, 'the restored Whoosh is audible').toBeGreaterThan(-40);
    expect(gapDb, 'the same gap between the effect and voice is silent').toBeLessThan(-60);
    const windows = expectTone(file, 'restored voice-over', 330, [voice.start + 0.2, voice.start + 0.7]);
    note(info, 'offline-sfx-voice.json', JSON.stringify({ before, effectDb, gapDb, windows }, null, 2));
  } finally {
    if (browserName === 'chromium') await context.setOffline(false);
    await network.close();
  }
});

test('Q-24: the Russian voice recorder fits a 375 px touch viewport', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await fakeMicrophone(page, true);
  await page.goto('./');
  await page.getByRole('radio', { name: 'RU', exact: true }).click();
  await tool(page, 'Новый проект').click();
  const format = page.getByRole('dialog', { name: 'Формат кадра', exact: true });
  await expect(format).toBeVisible();
  await format.evaluate(async (panel) => {
    const animations = panel.getAnimations().filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime));
    await Promise.all(animations.map((animation) => animation.finished));
  });
  await format.locator('.aspect-card', { hasText: '9:16' }).click();
  await importFiles(page, 'Медиа', ['silent.mp4']);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await tool(page, 'Назад: закрыть инструменты').click();

  const record = tool(page, 'Запись');
  const done = tool(page, 'Готово');
  const start = tool(page, 'Начать запись');
  const stop = tool(page, 'Остановить запись');
  const expectTouchTarget = async (button: ReturnType<typeof tool>) => {
    await expect(button).toBeVisible();
    const label = await button.getAttribute('aria-label') ?? await button.innerText();
    await expect.poll(async () => {
      const box = await button.boundingBox();
      const size = Math.min(box?.width ?? 0, box?.height ?? 0);
      return Math.round(size * 1000) / 1000; // WebKit can return 43.99997 for a 44 px target.
    }, label).toBeGreaterThanOrEqual(44);
  };

  await expectTouchTarget(record);
  await record.tap();
  await expectTouchTarget(start);
  await expectTouchTarget(done);
  await start.tap();

  const toast = page.locator('.toast.error');
  const text = toast.locator('.toast-text');
  const message = 'Доступ к микрофону запрещён. Разрешите его в настройках браузера и попробуйте снова.';
  await expect(text).toBeVisible();
  await expect(text).toHaveText(message);
  await expect.poll(() => text.evaluate((button) => {
    const range = document.createRange();
    range.selectNodeContents(button);
    const { left, top, right, bottom } = button.getBoundingClientRect();
    const lines = Array.from(range.getClientRects());
    return lines.length > 0 && lines.every((rect) =>
      rect.left >= Math.max(0, left) && rect.top >= Math.max(0, top)
      && rect.right <= Math.min(innerWidth, right) && rect.bottom <= Math.min(innerHeight, bottom)
    );
  }), 'all lines of the Russian message fit the visible toast').toBe(true);
  const details = toast.getByRole('button', { name: 'Подробнее', exact: true });
  await expect(details).toBeVisible({ timeout: 2_000 });
  await details.tap();
  await expect(toast.locator('.error-details pre')).toContainText('NotAllowedError: Microphone permission denied in this test');
  const close = toast.getByRole('button', { name: 'Закрыть', exact: true });
  await expectTouchTarget(close);
  await close.tap();
  const shown = await toastErrors(page);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.every((entry) => entry.startsWith(message))).toBe(true);
  await done.tap();
  await expect(done).toHaveCount(0);
  await record.tap();
  await start.tap();
  await expectTouchTarget(stop);
  await expect.poll(() => page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    page: document.documentElement.scrollWidth,
    sheet: document.querySelector('.sheet-body')?.scrollWidth === document.querySelector('.sheet-body')?.clientWidth,
  }))).toEqual({ viewport: 375, page: 375, sheet: true });
  await expect.poll(async () => Number((await page.locator('.rec-time').textContent())?.split(':').at(-1))).toBeGreaterThanOrEqual(1.5);
  await stop.tap();
  await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1);
});
