// Sound effects and the voice-over at their edges (QA matrix Q-24, docs/11 §3.1, §3.5): every one of the twelve effects
// reaches the file at the playhead, as long as it is; a take stopped at once leaves no broken clip or unusable mic.
import { expect, test, type Page } from '@playwright/test';
import { SFX } from '../src/engine/sfx';
import { audits, exportAs, importFiles, note, rmsDb, samples, storedProject, toastErrors, tool } from './qa-platform-kit';
import { expectTone } from './qa-media-kit';
import type { Project } from '../src/core/types';

audits();

const RETRY_TONE = 440;

/** Different tones distinguish the short take from the recording immediately after it. */
const fakeMicrophone = (page: Page) => page.addInitScript((retryTone) => {
  let openings = 0;
  MediaDevices.prototype.getUserMedia = async function () {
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
    const stop = track.stop.bind(track);
    track.stop = () => {
      if (track.readyState === 'ended') return;
      stop();
      osc.stop();
      void ctx.close();
    };
    return dest.stream;
  };
}, RETRY_TONE);

async function silentVideo(page: Page, copies: number) {
  await page.goto('./');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.locator('.aspect-card', { hasText: '9:16' }).click();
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
