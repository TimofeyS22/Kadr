import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';

const source = new URL('../../../', import.meta.url);
const { connect, sleep } = await import(new URL('scripts/l5-session.mjs', source));
const { candidateLabel } = await import(new URL('scripts/l5-verdict.mjs', source));
const { probe, expectTone } = await import(new URL('e2e/qa-media-kit.ts', source));
const spec = readFileSync(new URL('e2e/qa-media-camera-audio.spec.ts', source), 'utf8');
const range = (start, end) => spec.slice(spec.indexOf(start), spec.indexOf(end, spec.indexOf(start)));
const { syntheticCamera, disconnectInput, checkTone } = new Function(
  'expect', 'probe', 'expectTone',
  stripTypeScriptTypes(range('type Facing =', 'declare global') +
    range('async function syntheticCamera', '/** Reassemble') +
    range('function checkTone', "test('a microphone lost during")) +
  ';return { syntheticCamera, disconnectInput, checkTone };',
)(expect, probe, expectTone);

const url = new URL(process.argv[2]);
assert.equal(url.protocol, 'https:');
assert.equal(url.pathname.split('/').filter(Boolean).at(-1), 'next');
assert.equal(process.env.L5_KEEP, '1');
assert.ok(process.env.L5_CANDIDATE, 'expected candidate SHA required');
const out = resolve(process.env.L5_OUT ?? '/tmp/kadr-l5-synthetic-camera');
const c = await connect({ url: url.href, out });
const platform = {
  browser: c.session.capabilities.browserName,
  version: c.session.capabilities.browserVersion,
  device: c.session.capabilities['safari:deviceType'],
  simulator: c.session.capabilities['safari:useSimulator'],
};
console.log('Connected', platform);
try {
  await c.home();
  const footer = await c.js("return document.querySelector('.home-foot')?.textContent");
  const label = candidateLabel(footer, process.env.L5_CANDIDATE);
  assert.ok(label.ok, JSON.stringify({ footer, label }));
  const secure = await c.js("return { secure: isSecureContext, media: typeof MediaRecorder, encodedVideo: typeof VideoEncoder }");
  assert.deepEqual(secure, { secure: true, media: 'function', encodedVideo: 'function' });
  await c.fresh([], { keepPage: true });
  console.log('Candidate', label.seen);

  const fakePage = {
    addInitScript: async (fn, tones) => {
      const replacement = await c.js(`
        const md = navigator.mediaDevices;
        const original = md.getUserMedia;
        (${fn.toString()})(arguments[0]);
        return md.getUserMedia !== original && md.getUserMedia === MediaDevices.prototype.getUserMedia &&
          Array.isArray(window.cameraAudioOpenings) && window.cameraAudioOpenings.length === 0;
      `, tones);
      assert.equal(replacement, true, 'synthetic camera replacement verified before opening the sheet');
    },
    evaluate: (fn, arg) => c.js(`return (${fn.toString()})(arguments[0])`, arg),
  };
  await syntheticCamera(fakePage);
  await c.js(`
    const key = 'next:kadr.script';
    window.__l5.priorScript = localStorage[key] ?? null;
    delete localStorage[key];
  `);
  await c.tool('Camera');
  await c.enabled('Start recording', 20_000);
  assert.equal(await c.js("return document.querySelector('.camera-video')?.dataset.mirror"), 'true');
  await c.tap('Edit script');
  const script = Array.from({ length: 30 }, (_, i) => `Teleprompter line ${i + 1}.`).join('\n');
  await c.waitFor('synthetic script field', () => c.js(`
    const f = document.querySelector('.camera textarea'); if (!f) return false;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(f, arguments[0]);
    f.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  `, script), 10_000);
  await c.waitFor('visible synthetic script', () => c.js("return document.querySelector('.ck-prompter-text')?.textContent.includes('Teleprompter line 1.')"), 5000);
  await c.js("document.querySelector('[aria-label=\"Start recording\"]').addEventListener('click', (e) => { window.__syntheticTrusted = e.isTrusted; }, { once: true });");
  await c.pressSpace('[aria-label="Start recording"]');
  await c.enabled('Stop recording', 10_000);
  const microphone = await c.js(`
    const current = window.cameraAudioOpenings.at(-1);
    return current && { facing: current.facing, audioRequested: current.audioRequested, state: current.context.state, trusted: window.__syntheticTrusted };
  `);
  assert.deepEqual(microphone, { facing: 'user', audioRequested: true, state: 'running', trusted: true });
  await sleep(3000);
  const scroll = await c.js("return document.querySelector('.ck-prompter-text').scrollTop");
  assert.ok(scroll > 20, `scrollTop ${scroll}`);
  await disconnectInput(fakePage, 'audio');
  await c.waitFor('capture interruption stops recording', async () => !(await c.has('Stop recording')), 5000);
  const data = await c.waitFor('one stored camera clip with script', async () => {
    const p = await c.stored();
    const clips = p?.tracks.find((track) => track.kind === 'main')?.clips ?? [];
    const clip = clips[0];
    const asset = clip && p.assets[clip.assetId];
    return clips.length === 1 && clip.kind === 'video' && asset?.script === script ? { clip, asset } : null;
  }, 30_000);
  await c.waitFor('the remaining tracks are released', () => c.js("return window.cameraAudioOpenings.every(({ tracks }) => tracks.every((track) => track.readyState === 'ended'));"), 10_000);
  await c.waitFor('automatic interruption notice', async () => (await c.page()).notes.includes('The camera stopped recording early. The recorded part was added to the project.'), 10_000);
  console.log('Saved', JSON.stringify({ scroll, duration: data.clip.duration, mime: data.asset.mime }));
  const raw = await c.pullAsset(data.clip.assetId, data.asset.mime.includes('mp4') ? 'recording.mp4' : 'recording.webm');
  const recorded = checkTone(raw, 'recording', 440);
  await c.closeTools();
  const exported = await c.exportAs({ format: 'Video', file: 'export.mp4', ms: 120_000 });
  const encoded = checkTone(exported.file, 'export', 440);
  assert.ok(Math.abs(encoded - recorded) < 0.2, `duration difference ${encoded - recorded}`);
  const page = await c.page();
  assert.deepEqual(page.errors, []);
  assert.deepEqual(page.toasts, []);
  const verdict = { label, secure, platform, microphone, scroll, recorded, encoded, clips: page.clips,
    errorCount: page.errors.length, errorToastCount: page.toasts.length };
  writeFileSync(resolve(out, 'verdict.json'), JSON.stringify(verdict, null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await c.js(`
    if (window.__l5 && Object.hasOwn(window.__l5, 'priorScript')) {
      const key = 'next:kadr.script';
      const prior = window.__l5.priorScript;
      if (prior === null) delete localStorage[key];
      else localStorage[key] = prior;
      delete window.__l5.priorScript;
    }
  `).catch(() => undefined);
  await c.close();
}
