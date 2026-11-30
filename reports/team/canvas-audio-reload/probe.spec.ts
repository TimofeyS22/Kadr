// QA matrix Q-16 (docs/21 lane C): canvas — aspect, background (colour, blur), frame rate, safe zones — by docs/11 §3.
// Points 1–2 are editor.spec.ts («canvas: aspect ratio and blurred background…», «WYSIWYG in motion»: the blurred canvas,
// the safe zones not in the file); this file holds 3–4 beyond the blur, and the ends of every aspect.
import { expect, test } from '@playwright/test';
import {
  audited, closeTools, exportVideo, historyProof, importFiles, mainClips, newProject, fingerprint, savedProject, settledProject, sheet, tool,
} from './qa-video-kit';

audited();

test('SW-E3-7 paired WebKit export envelope with and without reload', async ({ page }, info) => {
  test.setTimeout(900_000);
  await newProject(page);
  await importFiles(page, 'Media', ['landscape.mp4', 'person.jpg']);
  await expect(mainClips(page)).toHaveCount(2);
  await closeTools(page);
  const canvasSheet = async (fn: () => Promise<void>) => {
    await tool(page, 'Canvas').click();
    await fn();
    await page.getByRole('button', { name: 'Done' }).click();
  };
  const h = historyProof(page, info);
  await h.start();
  await h.act('aspect 4:5', () => canvasSheet(() => sheet(page).getByRole('radio', { name: '4:5' }).click()));
  await h.act('yellow background', () => canvasSheet(() => sheet(page).getByRole('button', { name: '#ffc53d' }).click()));
  await h.act('blurred background', () => canvasSheet(() => sheet(page).getByRole('radio', { name: 'Blur' }).click()));
  await h.act('25 fps', () => canvasSheet(() => sheet(page).getByRole('radio', { name: '25 fps' }).click()));
  await h.undoRedo();
  const clips = page.locator('.tl-row .clip');
  const count = await clips.count();
  const saved = await settledProject(page);
  const files: { label: string; file: string; env: number[] }[] = [];

  for (const phase of ['same-page', 'after-reload']) {
    for (let run = 1; run <= 3; run++) {
      const label = `${phase}-${run}`;
      if (phase === 'after-reload') {
        await page.reload();
        await expect(clips).toHaveCount(count);
        expect(await settledProject(page), `serialized state ${label}`).toBe(saved);
      } else {
        expect(await savedProject(page), `serialized state ${label}`).toBe(saved);
      }
      const file = await exportVideo(page, { outputPath: (filename) => info.outputPath(`${label}-${filename}`) });
      const { env } = fingerprint(file);
      expect(Math.max(...env)).toBeGreaterThan(0.01);
      files.push({ label, file, env });
      console.log(JSON.stringify({ label, file, bins: env.length, peak: Math.max(...env) }));
    }
  }
  for (let i = 0; i < files.length; i++) for (let j = i + 1; j < files.length; j++) {
    const a = files[i], b = files[j];
    const diffs = a.env.map((value, bin) => Math.abs(value - (b.env[bin] ?? 0)));
    const maxDiff = Math.max(...diffs);
    console.log(JSON.stringify({ a: a.label, b: b.label, maxDiff, bin: diffs.indexOf(maxDiff), aBins: a.env.length, bBins: b.env.length }));
    expect.soft(maxDiff, `${a.label} vs ${b.label}`).toBeLessThan(0.01);
  }
});
