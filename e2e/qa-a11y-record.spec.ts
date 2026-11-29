import { expect, test, type Page } from '@playwright/test';
import { closeTools, importFiles, newProject, tool, watch } from './qa-media-kit';

declare global { interface Window { cameraA11yTracks: MediaStreamTrack[] } }

async function setup(page: Page) {
  await page.addInitScript(() => {
    window.cameraA11yTracks = [];
    MediaDevices.prototype.getUserMedia = async function (want?: MediaStreamConstraints) {
      const audio = new AudioContext();
      const tone = audio.createOscillator();
      const quiet = audio.createGain();
      quiet.gain.value = 0.05;
      const output = audio.createMediaStreamDestination();
      tone.connect(quiet).connect(output);
      tone.start();
      if (!want?.video) return output.stream;

      const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
      const context = canvas.getContext('2d')!;
      let frame = 0;
      const draw = () => {
        context.fillStyle = frame++ % 2 === 0 ? '#888' : '#999';
        context.fillRect(0, 0, canvas.width, canvas.height);
      };
      draw();
      setInterval(draw, 33);
      const stream = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...output.stream.getAudioTracks()]);
      window.cameraA11yTracks.push(...stream.getTracks());
      return stream;
    };
  });
  await newProject(page);
}

const camera = (page: Page) => page.getByRole('dialog', { name: 'Camera', exact: true });
const recordingStatus = (page: Page) => page.locator('.ck-sr[role="status"]');

test('camera is modal and restores focus to the Camera button', async ({ page }) => {
  const checkRequests = await watch(page);
  await setup(page);
  const opener = tool(page, 'Camera');
  await opener.focus();
  await opener.press('Enter');
  const dialog = camera(page);
  await expect(dialog).toBeFocused();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(dialog.locator('video')).toHaveAttribute('aria-hidden', 'true');
  await page.locator('.toolbar button').filter({ hasText: /^Media$/ }).focus();
  await expect(dialog).toBeFocused();
  await dialog.getByRole('button', { name: 'Close camera' }).click();
  await expect(opener).toBeFocused();

  // Safari may keep keyboard focus on a different tool after a pointer opens the dialog.
  await tool(page, 'Media').focus();
  await opener.click();
  await expect(dialog).toBeFocused();
  await dialog.getByRole('button', { name: 'Close camera' }).click();
  await expect(opener).toBeFocused();
  checkRequests();
});

test('camera keys do not edit or play the project behind the dialog', async ({ page }) => {
  const checkRequests = await watch(page);
  await setup(page);
  await importFiles(page, 'Media', ['photo.png']);
  const clips = page.locator('.tl-row.main .clip');
  await expect(clips).toHaveCount(1);
  await page.getByRole('slider', { name: 'Position in the video' }).fill('1');
  await closeTools(page);
  await tool(page, 'Camera').click();
  const dialog = camera(page);
  await expect(dialog).toBeFocused();
  const transport = page.locator('.transport .play-btn');
  await expect(transport).toHaveAttribute('aria-label', 'Play');

  await page.keyboard.press('Space');
  expect.soft(await transport.getAttribute('aria-label'), 'Space leaves the project paused').toBe('Play');
  await page.keyboard.press('s');
  expect(await clips.count(), 'S leaves the clip intact').toBe(1);

  await dialog.getByRole('button', { name: 'Edit script' }).press('Space');
  const script = dialog.getByRole('textbox', { name: 'Script to read' });
  await script.pressSequentially('s s');
  await expect(script).toHaveValue('s s');
  await dialog.getByRole('button', { name: 'Close camera' }).press('Enter');
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press('s');
  await expect(clips).toHaveCount(2);
  checkRequests();
});

test('camera exposes a named script and announces an active take', async ({ page }, info) => {
  const checkRequests = await watch(page);
  await page.setViewportSize({ width: 375, height: 667 });
  await setup(page);
  await tool(page, 'Camera').click();
  const dialog = camera(page);
  await expect(recordingStatus(page)).toHaveText('');
  await dialog.getByRole('button', { name: 'Edit script' }).click();
  const script = dialog.getByRole('textbox', { name: 'Script to read' });
  await script.pressSequentially('Hello there.');
  await expect(script).toBeFocused();
  await expect(script).toBeInViewport();
  await expect(dialog.getByRole('button', { name: 'Edit script' })).toBeInViewport();
  await dialog.getByRole('button', { name: 'Start recording' }).click({ trial: true });
  await expect(dialog.getByRole('region', { name: 'Teleprompter' })).toContainText('Hello there.');
  const rect = await dialog.boundingBox();
  expect(rect).toEqual({ x: 0, y: 0, width: 375, height: 667 });
  await page.screenshot({ path: info.outputPath('teleprompter-open.png') });
  await dialog.getByRole('button', { name: 'Edit script' }).click();
  await dialog.getByRole('button', { name: 'Start recording' }).click();
  await expect(dialog.getByRole('button', { name: 'Stop recording' })).toBeVisible({ timeout: 10_000 });
  await expect(recordingStatus(page)).toHaveText('Recording');
  await page.waitForTimeout(1_200);
  await dialog.getByRole('button', { name: 'Stop recording' }).click();
  await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(1, { timeout: 30_000 });
  checkRequests();
});

test('voice-over announces recording and closes after saving', async ({ page }) => {
  const checkRequests = await watch(page);
  await setup(page);
  await importFiles(page, 'Media', ['photo.png']);
  await expect(page.locator('.tl-row.main .clip')).toHaveCount(1);
  await closeTools(page);
  await tool(page, 'Record').click();
  const voice = page.locator('.ck-voice');
  await expect(voice.locator('.ck-sr[role="status"]')).toHaveText('');
  await voice.getByRole('button', { name: 'Start recording' }).click();
  await expect(voice.getByRole('button', { name: 'Stop recording' })).toBeVisible({ timeout: 10_000 });
  await expect(voice.locator('.ck-sr[role="status"]')).toHaveText('Recording');
  await page.waitForTimeout(1_200);
  await voice.getByRole('button', { name: 'Stop recording' }).click();
  await expect(page.locator('.tl-row.audio .clip')).toHaveCount(1, { timeout: 30_000 });
  await expect(voice).toHaveCount(0);
  checkRequests();
});

test('Escape during a camera take saves it and releases both tracks', async ({ page }) => {
  const checkRequests = await watch(page);
  await setup(page);
  await tool(page, 'Camera').click();
  const dialog = camera(page);
  await dialog.getByRole('button', { name: 'Start recording' }).click();
  await expect(dialog.getByRole('button', { name: 'Stop recording' })).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(1_200);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(1, { timeout: 30_000 });
  expect(await page.evaluate(() => window.cameraA11yTracks.map((track) => track.readyState))).toEqual(['ended', 'ended']);
  checkRequests();
});
