import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { audits, exportAs, fx, importFiles, newProject, selectClip, tool } from './qa-platform-kit';
import { compareSound } from './soundMatch';
import { exportedSound, playPreviewSound, tapPreviewSound } from './soundPreview';

audits();
test.use({ bypassCSP: true, serviceWorkers: 'block' });

function loopSpeech(input: string, output: string) {
  const pcm = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', fx(input), '-t', '12',
    '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], { maxBuffer: 2 << 20 });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', 'pipe:0',
    '-af', `aloop=loop=-1:size=${pcm.length / 2}`, '-t', '12', '-c:a', 'aac', '-b:a', '160k', output], { input: pcm });
}

for (const kind of ['volume', 'visual', 'split', 'undo split', 'fade split'] as const) test(`an original AAC ${kind} edit during Play preserves PCM phase and continuity (Q-22, Q-23)`, async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const source = info.outputPath('speech-loop.m4a');
  loopSpeech('speech_en.mp4', source);

  await tapPreviewSound(page);
  await newProject(page);
  await importFiles(page, 'Audio', [source]);
  const clip = page.locator('.tl-row.audio .clip');
  await expect(clip).toHaveCount(1);
  if (kind === 'visual') {
    const close = page.getByRole('button', { name: 'Close tools' });
    if (await close.isVisible()) await close.click();
    await importFiles(page, 'Media', ['photo.png']);
    const photo = page.locator('.tl-row.main .clip');
    await expect(photo).toHaveCount(1);
    await selectClip(page, photo);
  } else await selectClip(page, clip);
  if (kind === 'fade split') {
    await tool(page, 'Volume').click();
    await page.getByRole('tab', { name: /^Fade out( ?,|$)/ }).click();
    await page.getByRole('slider', { name: 'Fade out', exact: true }).press('End');
    await page.getByRole('button', { name: 'Done' }).click();
  }
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  let edit!: Promise<number>;
  const { played, rate } = await playPreviewSound(page, info, async () => {
    edit = (async () => {
      // Only a UI trigger. The actual change point is fitted from the recorded PCM below.
      await expect.poll(async () => Number((await page.locator('.time b').textContent())?.split(':').at(-1))).toBeGreaterThanOrEqual(kind === 'visual' ? 2 : 3);
      await expect(pause).toBeVisible();
      if (kind === 'visual') {
        const mirror = tool(page, 'Mirror');
        await expect(mirror).toHaveAttribute('aria-pressed', 'false');
        await mirror.click();
        await expect(mirror).toHaveAttribute('aria-pressed', 'true');
        await expect(pause).toBeVisible();
        return 1;
      }
      if (kind === 'split' || kind === 'undo split' || kind === 'fade split') {
        await tool(page, 'Split').click();
        await expect(clip).toHaveCount(2);
        if (kind === 'undo split') {
          await expect.poll(async () => Number((await page.locator('.time b').textContent())?.split(':').at(-1))).toBeGreaterThanOrEqual(5);
          await page.keyboard.press('Control+z');
          await expect(clip).toHaveCount(1);
        }
        await expect(pause).toBeVisible();
        return 1;
      }
      await tool(page, 'Volume').click();
      const slider = page.getByRole('slider', { name: 'Volume', exact: true });
      await expect(slider).toHaveAttribute('aria-valuenow', '1');
      await slider.press('PageDown');
      await expect(slider).not.toHaveAttribute('aria-valuenow', '1');
      const volume = Number(await slider.getAttribute('aria-valuenow'));
      expect(volume).toBeGreaterThan(0);
      expect(volume).toBeLessThan(1);
      await expect(pause).toBeVisible();
      await page.getByRole('button', { name: 'Done' }).click();
      return volume;
    })();
    void edit.catch(() => undefined);
  });
  const volume = await edit;
  const reference = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);

  // Local fits reveal a restart that returns on a different source sample, even if it is short.
  const preEnd = kind === 'visual' ? 1.4 : 2.4;
  const pre = compareSound(played, reference.subarray(0, Math.round(preEnd * rate)), rate, [['pre-edit', 0.25, preEnd - 0.4]]);
  const after = 7 * rate;
  const postEnd = kind === 'volume' || kind === 'visual' ? undefined : 11.5 * rate;
  const post = compareSound(played.subarray(after), reference.subarray(after, postEnd), rate, [['post-edit', 0.25, 3]]);
  const change = Math.round(preEnd * rate), end = 7 * rate;
  // Fit a single gain step at integer sample precision. Every frame on both sides still contributes to the error.
  let score = 0;
  let minScore = 0;
  let cut = change;
  for (let i = change; i < end; i++) {
    const heard = played[pre.best + i];
    const y = reference[i];
    score += (heard - y / volume) ** 2 - (heard - y) ** 2;
    if (score < minScore) { minScore = score; cut = i + 1; }
  }

  let residual = 0, expectedEnergy = 0;
  const quiet: number[] = [];
  const block = Math.round(0.02 * rate);
  for (let i = change; i + block <= end; i += block) {
    let heardEnergy = 0, wantEnergy = 0;
    for (let j = i; j < i + block; j++) {
      const expected = reference[j] / (j < cut ? volume : 1);
      const heard = played[pre.best + j];
      residual += (heard - expected) ** 2;
      wantEnergy += expected ** 2;
      heardEnergy += heard ** 2;
    }
    expectedEnergy += wantEnergy;
    if (wantEnergy > block * 0.01 ** 2 && heardEnergy < 0.01 * wantEnergy) quiet.push(i / rate);
  }
  const normalized = Math.sqrt(residual / expectedEnergy);
  const signature = { volume, gainStepSec: kind === 'volume' ? cut / rate : null, phaseBefore: pre.best, phaseAfter: post.best, rmsResidual: normalized, quiet };
  await info.attach('live-edit.json', { body: JSON.stringify(signature), contentType: 'application/json' });
  console.log(`Live AAC ${kind} (${info.project.name}): ${JSON.stringify(signature)}\n${pre.rows.join('\n')}\n${post.rows.join('\n')}`);
  expect(played.length - pre.best, 'the measured Play reaches the end').toBeGreaterThan(reference.length - rate / 2);
  expect.soft(Math.abs(pre.stats[0].gain * volume - 1), 'level before the edit').toBeLessThan(0.03);
  expect.soft(Math.abs(post.stats[0].gain - 1), 'level after the edit').toBeLessThan(0.03);
  expect.soft(pre.stats[0].rest, 'PCM before the edit').toBeLessThan(0.06);
  expect.soft(post.stats[0].rest, 'PCM after the edit').toBeLessThan(0.06);
  expect.soft(Math.abs(post.best - pre.best), 'the edit keeps the source phase to one sample').toBeLessThanOrEqual(1);
  expect.soft(quiet, 'the transition contains no 20 ms dropout').toEqual([]);
  expect.soft(normalized, kind === 'volume' ? 'all PCM across the transition agrees with a single gain change' : 'PCM stays continuous through the edit').toBeLessThan(0.06);
});

for (const edit of ['mute', 'zero volume', 'delete and undo', 'speed and undo'] as const) test(`an AAC ${edit} round trip keeps the other track in phase during Play (Q-22, Q-23)`, async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const backing = info.outputPath('backing.m4a'), target = info.outputPath('target.m4a');
  loopSpeech('speech_en.mp4', backing);
  loopSpeech('eval_ru_live.mp4', target);
  await tapPreviewSound(page);
  await newProject(page);
  const clips = page.locator('.tl-row.audio .clip');
  const close = page.getByRole('button', { name: 'Close tools' });
  await importFiles(page, 'Audio', [backing]);
  await expect(clips).toHaveCount(1);
  if (await close.isVisible()) await close.click();
  await importFiles(page, 'Audio', [target]);
  await expect(clips).toHaveCount(2);
  await selectClip(page, clips.filter({ hasText: 'target' }));
  if (edit === 'speed and undo') {
    await tool(page, 'Speed').click();
    await page.getByRole('switch', { name: 'Keep natural voice pitch' }).uncheck();
    await page.getByRole('button', { name: 'Done' }).click();
  }

  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  const uiTime = async () => Number((await page.locator('.time b').textContent())?.split(':').at(-1));
  const reached = (seconds: number) => expect.poll(uiTime).toBeGreaterThanOrEqual(seconds);
  let uiMute = 0, uiRestore = 0;
  let edits!: Promise<void>;
  const { played, rate } = await playPreviewSound(page, info, async () => {
    edits = (async () => {
      await reached(edit === 'speed and undo' ? 2 : 2.6);
      await expect(pause).toBeVisible();
      if (edit === 'speed and undo') {
        // At 4× the twelve-second clip ends at 3 s. The backing track keeps playing.
        await tool(page, 'Speed').click();
        const fast = page.getByRole('radio', { name: '4×' });
        await expect(fast).toBeVisible();
        await reached(3.2);
        uiMute = await uiTime();
        await fast.click();
        await expect(fast).toBeChecked();
        await page.getByRole('button', { name: 'Done' }).click();
        await reached(6);
        await expect(pause).toBeVisible();
        uiRestore = await uiTime();
        await page.keyboard.press('Control+z');
        await expect(pause).toBeVisible();
        return;
      }
      if (edit === 'delete and undo') {
        uiMute = await uiTime();
        await tool(page, 'Delete').click();
        await expect(clips).toHaveCount(1);
        await reached(6);
        await expect(pause).toBeVisible();
        uiRestore = await uiTime();
        await page.keyboard.press('Control+z');
        await expect(clips).toHaveCount(2);
        await expect(pause).toBeVisible();
        return;
      }
      await tool(page, 'Volume').click();
      if (edit === 'mute') {
        const mute = page.getByRole('switch', { name: 'Mute', exact: true });
        uiMute = await uiTime();
        await mute.check();
        await reached(6);
        await expect(pause).toBeVisible();
        uiRestore = await uiTime();
        await mute.uncheck();
      } else {
        const volume = page.getByRole('slider', { name: 'Volume', exact: true });
        uiMute = await uiTime();
        await volume.press('Home');
        await expect(volume).toHaveAttribute('aria-valuenow', '0');
        await reached(6);
        await expect(pause).toBeVisible();
        uiRestore = await uiTime();
        await page.getByRole('button', { name: 'Reset', exact: true }).click();
        await expect(volume).toHaveAttribute('aria-valuenow', '1');
      }
      await expect(pause).toBeVisible();
      await page.getByRole('button', { name: 'Done' }).click();
    })();
    void edits.catch(() => undefined);
  });
  await edits;
  const mixed = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
  await selectClip(page, clips.filter({ hasText: 'target' }));
  await tool(page, 'Volume').click();
  await page.getByRole('switch', { name: 'Mute', exact: true }).check();
  await page.getByRole('button', { name: 'Done' }).click();
  const solo = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);
  const pre = compareSound(played, mixed.subarray(0, 2 * rate), rate, [['both before', 0.25, 1.8]]);
  const mid = compareSound(played.subarray(4 * rate), solo.subarray(4 * rate, 6 * rate), rate, [['backing alone', 0.1, 1.6]]);
  // The matcher indexes from one fifth of the reference length. Use the fixed window instead of the AAC-padded tail.
  const post = compareSound(played.subarray(8 * rate), mixed.subarray(8 * rate, 11.5 * rate), rate, [['both restored', 0.1, 3.5]]);
  const delta = [mid.best - pre.best, post.best - pre.best];

  // Infer the two changes from the PCM, evaluating every sample and leaving the backing at its original phase.
  const at = (seconds: number) => Math.round(seconds * rate);
  let muteAt = at(2.2), restoreAt = at(5.8);
  let running = 0, largest = -Infinity, smallest = Infinity;
  for (let i = at(2.2); i < at(8); i++) {
    const heard = played[pre.best + i];
    running += (heard - solo[i]) ** 2 - (heard - mixed[i]) ** 2;
    if (i < at(4) && running > largest) { largest = running; muteAt = i + 1; }
    if (i >= at(5.8) && running < smallest) { smallest = running; restoreAt = i + 1; }
  }
  const quiet: number[] = [];
  let residual = 0, energy = 0;
  const step = at(0.02);
  for (let i = at(2.2); i + step <= at(8); i += step) {
    let want = 0, got = 0;
    for (let j = i; j < i + step; j++) {
      const expected = j >= muteAt && j < restoreAt ? solo[j] : mixed[j];
      const heard = played[pre.best + j];
      residual += (heard - expected) ** 2;
      want += expected ** 2;
      got += heard ** 2;
    }
    energy += want;
    if (want > step * 0.01 ** 2 && got < 0.01 * want) quiet.push(i / rate);
  }
  const normalized = Math.sqrt(residual / energy);
  const result = { delta, uiMute, uiRestore, muteAt: muteAt / rate, restoreAt: restoreAt / rate, normalized, quiet };
  await info.attach('live-audibility.json', { body: JSON.stringify(result), contentType: 'application/json' });
  console.log(`Live AAC ${edit} (${info.project.name}): ${JSON.stringify(result)}\n${[...pre.rows, ...mid.rows, ...post.rows].join('\n')}`);
  expect(played.length - pre.best).toBeGreaterThan(mixed.length - rate / 2);
  for (const { name, gain, rest } of [...pre.stats, ...mid.stats, ...post.stats]) {
    expect.soft(Math.abs(gain - 1), name).toBeLessThan(0.03);
    expect.soft(rest, name).toBeLessThan(0.06);
  }
  expect.soft(Math.max(...delta.map(Math.abs)), 'persistent and restored audio keep their source phase').toBeLessThanOrEqual(1);
  expect.soft(quiet, 'neither transition drops a 20 ms PCM block').toEqual([]);
  expect.soft(normalized, 'all PCM through both changes agrees with the expected mix').toBeLessThan(0.06);
});

for (const edit of ['fade', 'duck', 'speaker mute'] as const) test(`an AAC ${edit} edit during Play preserves the source phase and updates the mix (Q-22, Q-23)`, async ({ page }, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  const backing = info.outputPath('backing.m4a'), target = info.outputPath('target.m4a');
  loopSpeech('speech_en.mp4', backing);
  loopSpeech('eval_ru_live.mp4', target);
  await tapPreviewSound(page);
  await newProject(page);
  const close = page.getByRole('button', { name: 'Close tools' });
  const clips = page.locator('.tl-row.audio .clip');
  await importFiles(page, 'Audio', [backing]);
  await expect(clips).toHaveCount(1);
  if (await close.isVisible()) await close.click();
  await importFiles(page, 'Audio', [target]);
  await expect(clips).toHaveCount(2);
  if (await close.isVisible()) await close.click();
  if (edit === 'speaker mute') {
    await importFiles(page, 'Audio', ['beat120.m4a']);
    await expect(clips).toHaveCount(3);
    for (const name of ['backing', 'beat120']) {
      if (await close.isVisible()) await close.click();
      await selectClip(page, clips.filter({ hasText: name }));
      await tool(page, 'Volume').click();
      await page.getByRole('switch', { name: 'Lower when others speak' }).check();
      await page.getByRole('slider', { name: 'Volume', exact: true }).press('PageDown');
      await page.getByRole('button', { name: 'Done' }).click();
    }
  }
  const dryFile = await exportAs(page, info, 'Audio', { loudness: false });
  await selectClip(page, clips.filter({ hasText: 'target' }));

  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  const uiTime = async () => Number((await page.locator('.time b').textContent())?.split(':').at(-1));
  let uiEdit = 0, change!: Promise<void>;
  const { played, rate } = await playPreviewSound(page, info, async () => {
    change = (async () => {
      await expect.poll(uiTime).toBeGreaterThanOrEqual(edit === 'fade' ? 8 : 2.6);
      await expect(pause).toBeVisible();
      await tool(page, 'Volume').click();
      uiEdit = await uiTime();
      if (edit === 'fade') {
        await page.getByRole('tab', { name: /^Fade out( ?,|$)/ }).click();
        const fade = page.getByRole('slider', { name: 'Fade out', exact: true });
        await expect(fade).toHaveAttribute('aria-valuenow', '0');
        await fade.press('End');
        await expect(fade).toHaveAttribute('aria-valuenow', '5');
      } else if (edit === 'duck') {
        const duck = page.getByRole('switch', { name: 'Lower when others speak' });
        await expect(duck).not.toBeChecked();
        await duck.check();
      } else await page.getByRole('switch', { name: 'Mute', exact: true }).check();
      await expect(pause).toBeVisible();
      await page.getByRole('button', { name: 'Done' }).click();
    })();
    void change.catch(() => undefined);
  });
  await change;
  const dry = await exportedSound(dryFile, rate);
  const wet = await exportedSound(await exportAs(page, info, 'Audio', { loudness: false }), rate);

  const pre = compareSound(played, dry.subarray(0, 2 * rate), rate, [['before', 0.25, 1.8]]);
  const [start, after] = edit === 'fade' ? [7.6, 10] : [2.2, 5];
  const post = compareSound(played.subarray(after * rate), wet.subarray(after * rate, (after + 1.5) * rate), rate, [['after', 0.05, 1.45]]);
  const phase = post.best - pre.best;
  const at = (seconds: number) => Math.round(seconds * rate);
  // One transition only. The untreated reference is used before the cut and the finished mix after it.
  let score = 0, bestScore = 0, cut = at(start);
  for (let i = at(start); i < at(after); i++) {
    const heard = played[pre.best + i];
    score += (heard - dry[i]) ** 2 - (heard - wet[i]) ** 2;
    if (score < bestScore) { bestScore = score; cut = i + 1; }
  }

  let residual = 0, energy = 0;
  const quiet: number[] = [];
  const block = at(0.02);
  for (let i = at(start); i + block <= at(after + 1.5); i += block) {
    let want = 0, got = 0;
    for (let j = i; j < i + block; j++) {
      const expected = j < cut ? dry[j] : wet[j], heard = played[pre.best + j];
      residual += (heard - expected) ** 2;
      want += expected ** 2;
      got += heard ** 2;
    }
    energy += want;
    if (want > block * 0.01 ** 2 && got < 0.01 * want) quiet.push(i / rate);
  }
  const normalized = Math.sqrt(residual / energy);
  // Verify the fixture's wet/dry contrast independently of the preview and of the fitted edit time.
  let changed = 0, afterEnergy = 0;
  for (let i = at(after + 0.05); i < at(after + 1.45); i++) {
    changed += (wet[i] - dry[i]) ** 2;
    afterEnergy += wet[i] ** 2;
  }
  const audibleChange = Math.sqrt(changed / afterEnergy);
  const report = { phase, uiEdit, cut: cut / rate, normalized, quiet, audibleChange };
  await info.attach('live-envelope.json', { body: JSON.stringify(report), contentType: 'application/json' });
  console.log(`Live AAC ${edit} (${info.project.name}): ${JSON.stringify(report)}\n${[...pre.rows, ...post.rows].join('\n')}`);
  expect(played.length - pre.best).toBeGreaterThan(wet.length - rate / 2);
  expect(audibleChange, 'the measured edit changes the audible mix').toBeGreaterThan(0.1);
  for (const { name, gain, rest } of [...pre.stats, ...post.stats]) {
    expect.soft(Math.abs(gain - 1), name).toBeLessThan(0.03);
    expect.soft(rest, name).toBeLessThan(0.06);
  }
  expect.soft(Math.abs(phase), 'the edit keeps the source phase to one sample').toBeLessThanOrEqual(1);
  expect.soft(quiet, 'the transition contains no 20 ms dropout').toEqual([]);
  expect.soft(normalized, 'all PCM through the envelope edit agrees with the expected mix').toBeLessThan(0.06);
});
