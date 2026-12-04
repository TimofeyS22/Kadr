import { expect, test } from '@playwright/test';
import { audited, closeTools, importFiles, mainClips, newProject } from './qa-video-kit';
audited();
// The timing probe encodes an impulse at sample 4096 in an 8192-frame buffer.
// Stall only that encoder. Video, actual audio and the export UI remain unmodified.
test('a stalled AAC calibration never offers a mistimed video and the same project can retry', async ({ page }) => {
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4']);
  await expect(mainClips(page)).toHaveCount(1);
  await closeTools(page);
  await page.getByRole('button', { name: 'Export' }).first().click();
  await page.getByRole('radio', { name: 'Video', exact: true }).click();
  await page.getByRole('radio', { name: 'Small file' }).click();
  const probe = await page.evaluateHandle(() => {
    const stalled = new Set<AudioEncoder>();
    const { encode, flush } = AudioEncoder.prototype;
    AudioEncoder.prototype.encode = function (data) {
      if (data.numberOfFrames === 8192) {
        const samples = new Float32Array(8192);
        data.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
        if (samples[4096] === 1 && samples[4095] === 0) stalled.add(this);
      }
      encode.call(this, data);
    };
    AudioEncoder.prototype.flush = function () {
      return stalled.has(this) ? new Promise<void>(() => {}) : flush.call(this);
    };
    return () => {
      Object.assign(AudioEncoder.prototype, { encode, flush });
      return [...stalled].map((encoder) => encoder.state);
    };
  });
  const start = page.getByRole('button', { name: 'Export video' });
  const panel = page.locator('.export-progress');
  const outcome = panel.getByText(/Ready: .* MB|Export failed/);
  await start.click();
  await expect(outcome).toBeVisible({ timeout: 20_000 });
  const states = await probe.evaluate((restore) => restore());
  expect(states.length, 'the fault reached the encoder').toBeGreaterThan(0);
  expect(await outcome.innerText()).toMatch(/Export failed: .*AAC/);
  expect(states).toEqual(['closed', 'closed']);
  await panel.getByRole('button', { name: 'Back' }).click();
  await start.click();
  await expect(outcome).toContainText('Ready:', { timeout: 20_000 });
});
