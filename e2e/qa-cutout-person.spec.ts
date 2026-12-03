import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { audited, closeTools, exportPhoto, exportVideo, importFiles, mainClips, meanAbsDiff, newProject, previewAt, probe, rgbAt, selectClip, tool, toastsSeen } from './qa-video-kit';

audited();

test('SW-C-6: Cutout leaves the fractal intact in preview, JPEG, and MP4', async ({ page }, info) => {
  test.setTimeout(240_000);
  const clips = mainClips(page);
  const cutout = tool(page, 'Cutout');
  await newProject(page);
  await importFiles(page, 'Media', ['photo.png']);
  await expect(clips).toHaveCount(1);
  const capture = async () => {
    await closeTools(page);
    const preview = rgbAt(await previewAt(page, info, 1.5));
    const photo = rgbAt(await exportPhoto(page, info));
    const path = await exportVideo(page, info);
    return { preview, photo, video: rgbAt(path, 45), media: probe(path) };
  };
  const plain = await capture();
  await selectClip(page, clips.first());
  await cutout.click();
  await expect.poll(() => toastsSeen(page), { timeout: 60_000 }).toEqual(expect.arrayContaining([expect.stringMatching(/No person found|Background removed/)]));
  expect(await toastsSeen(page)).toContain('No person found in this clip, so the background stays.');
  await expect(cutout).toHaveAttribute('aria-pressed', 'false');
  const after = await capture();
  const differences = {
    preview: meanAbsDiff(plain.preview, after.preview),
    photo: meanAbsDiff(plain.photo, after.photo),
    video: meanAbsDiff(plain.video, after.video),
    afterPreviewVsPhoto: meanAbsDiff(after.preview, after.photo),
    afterPreviewVsVideo: meanAbsDiff(after.preview, after.video),
  };
  console.log(info.project.name, JSON.stringify({ differences, media: after.media }));
  expect(differences.preview).toBeLessThan(1);
  expect(differences.photo).toBeLessThan(1);
  expect(differences.video).toBeLessThan(1);
  expect(after.media.streams).toEqual(expect.arrayContaining([
    expect.objectContaining({ codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', nb_read_frames: '90' }),
    expect.objectContaining({ codec_name: 'aac' }),
  ]));
  expect(Number(after.media.format.duration)).toBeCloseTo(3, 1);
});

for (const [file, person] of [
  ['crowd.png', true],
  ['cutout-media/astronaut.jpg', true],
  ['cutout-media/camera.jpg', true],
  ['cutout-media/chelsea.jpg', false],
] as const) {
  test(`Cutout detects person presence in ${file}`, async ({ page }) => {
    const input = file.includes('/') ? fileURLToPath(new URL(file, import.meta.url)) : file;
    await newProject(page);
    await importFiles(page, 'Media', [input]);
    const clip = mainClips(page).first();
    await selectClip(page, clip);
    const cutout = tool(page, 'Cutout');
    const start = Date.now();
    await cutout.click();
    await expect.poll(() => toastsSeen(page), { timeout: 60_000 }).toEqual(expect.arrayContaining([expect.stringMatching(/No person found|Background removed/)]));
    expect(await toastsSeen(page)).toContain(person
      ? 'Background removed. Works best with people in the frame.'
      : 'No person found in this clip, so the background stays.');
    await expect(cutout).toHaveAttribute('aria-pressed', String(person));
    console.log(`Cutout ${file}: ${Date.now() - start} ms`);
  });
}
