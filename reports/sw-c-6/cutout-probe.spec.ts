import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { audited, closeTools, exportPhoto, exportVideo, fx, importFiles, mainClips, meanAbsDiff, newProject, previewAt, probe, rgbAt, selectClip, tool, toastsSeen } from '../../e2e/qa-video-kit';

test.describe('Product path', () => {
  audited();

  test('Measure the visible and exported impact of SW-C-6', async ({ page }, info) => {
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
    await expect(cutout).toHaveAttribute('aria-pressed', 'true', { timeout: 60_000 });
    expect(await toastsSeen(page)).toContain('Background removed. Works best with people in the frame.');
    const after = await capture();
    const differences = {
      preview: meanAbsDiff(plain.preview, after.preview),
      photo: meanAbsDiff(plain.photo, after.photo),
      video: meanAbsDiff(plain.video, after.video),
      afterPreviewVsPhoto: meanAbsDiff(after.preview, after.photo),
      afterPreviewVsVideo: meanAbsDiff(after.preview, after.video),
    };
    console.log(info.project.name, JSON.stringify({ differences, media: after.media }));
    expect(differences.preview).toBeGreaterThan(5);
    expect(differences.photo).toBeGreaterThan(5);
    expect(differences.video).toBeGreaterThan(5);
  });
});

test('Measure raw selfie masks', async ({ page }, info) => {
  const walk = info.outputPath('walk.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '0.5', '-i', fx('walk.mp4'), '-frames:v', '1', walk]);
  const origin = new URL(info.project.use.baseURL!).origin;
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.route('**/__mask-probe', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Probe</title>' }));
  for (const file of [fx('photo.png'), fx('person.jpg'), walk, fx('crowd.png')]) {
    await page.route('**/probe-' + file.split('/').at(-1), route => route.fulfill({path: file}));
  }
  const alternate = process.env.CUTOUT_DEEPLAB;
  if (alternate) await page.route('**/probe-deeplab.tflite', route => route.fulfill({ path: alternate }));
  await page.goto('/__mask-probe');
  const assets = fs.readdirSync('dist/assets');
  const filenames = Object.fromEntries([
    ['bundle', 'vision_bundle-'],
    ['model', 'selfie_segmenter-'],
    ['loader', 'vision_wasm_internal-'],
    ['wasm', 'vision_wasm_internal-'],
  ].map(([k, prefix]) => [k, '/assets/' + assets.find(f => f.startsWith(prefix) && f.endsWith(k === 'wasm' ? '.wasm' : k === 'model' ? '.tflite' : '.js'))]));
  const metrics = await page.evaluate(async ({ files, useDeepLab }) => {
    const { ImageSegmenter } = await import(files.bundle) as typeof import('@mediapipe/tasks-vision');
    const seg = await ImageSegmenter.createFromOptions({ wasmLoaderPath: files.loader, wasmBinaryPath: files.wasm }, {
      baseOptions: { modelAssetPath: useDeepLab ? '/probe-deeplab.tflite' : files.model, delegate: 'CPU' },
      runningMode: 'IMAGE', outputCategoryMask: useDeepLab, outputConfidenceMasks: !useDeepLab,
    });
    const results = [];
    for (const name of ['photo.png', 'person.jpg', 'walk.png', 'crowd.png']) {
      const blob = await (await fetch('/probe-' + name)).blob();
      const original = await createImageBitmap(blob);
      const s = Math.min(1, 512 / Math.max(original.width, original.height));
      const bmp = await createImageBitmap(original, { resizeWidth: Math.round(original.width * s), resizeHeight: Math.round(original.height * s), resizeQuality: 'medium' });
      original.close();
      const result = seg.segment(bmp);
      try {
        if (useDeepLab) {
          const m = result.categoryMask!;
          const labels = m.getAsUint8Array();
          const person = seg.getLabels().indexOf('person');
          if (person < 0) throw new Error('Missing person label');
          const hits = labels.reduce((n, v) => v === person ? n + 1 : n, 0);
          results.push({ name, personPercent: (100 * hits / labels.length).toFixed(2) });
          continue;
        }
        const m = result.confidenceMasks![0];
        const f = m.getAsFloat32Array();
        const thresholds = [0.5, 0.9, 0.95, 0.99].map(threshold => {
          const seen = new Uint8Array(f.length);
          let sum = 0, largest = 0;
          for (let i = 0; i < f.length; i++) {
            if (f[i] <= threshold) continue;
            sum++;
            if (seen[i]) continue;
            const queue = [i];
            seen[i] = 1;
            for (let qi = 0; qi < queue.length; qi++) {
              const p = queue[qi];
              const x = p % m.width;
              const neigh = [x > 0 ? p - 1 : -1, x < m.width - 1 ? p + 1 : -1, p - m.width, p + m.width];
              for (const n of neigh) {
                if (n < 0 || n >= f.length || seen[n] || f[n] <= threshold) continue;
                queue.push(n);
                seen[n] = 1;
              }
            }
            largest = Math.max(largest, queue.length);
          }
          return { threshold, areaPercent: (100 * sum / f.length).toFixed(2), largestPercent: (100 * largest / f.length).toFixed(2), connected: (100 * largest / sum).toFixed(2) };
        });
        results.push({ name, w: m.width, h: m.height, thresholds });
      } finally { result.close(); bmp.close(); }
    }
    seg.close();
    return results;
  }, { files: filenames, useDeepLab: !!alternate });
  console.log(info.project.name, JSON.stringify(metrics));
});
