// Run on a disposable SafariDriver session. Only one generated fixture is imported.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { connect } from '../../../scripts/l5-session.mjs';
import { candidateLabel } from '../../../scripts/l5-verdict.mjs';

const { candidate, candidateCommit } = JSON.parse(readFileSync(new URL('../../../ops/firstvds/deployment.json', import.meta.url)));
const pages = 'https://timofeys22.github.io/Kadr/';
assert.notEqual(new URL(candidate).origin, new URL(pages).origin);
const c = await connect({ url: pages, out: mkdtempSync(tmpdir() + '/origins-'), port: 4478 });
async function controlled(url) {
  await c.call('POST', c.S + '/url', { url });
  await c.waitFor('worker activated', () => c.jsAsync(`
    const done = arguments[0];
    navigator.serviceWorker.getRegistration().then(r=>done(r?.active?.state==='activated'),()=>done(false));
  `), 90000);
  await c.call('POST', c.S + '/refresh', {});
  assert.equal(await c.js('return navigator.serviceWorker.controller?.scriptURL'), url + 'sw.js');
  console.log('controlled', url);
}
try {
  await controlled(pages);
  await c.fresh(['speech_ru.mp4']);
  const before = await c.stored();
  assert(before?.id && before.tracks.some(t=>t.clips.length));
  const hash = await c.js('return location.hash');
  await controlled(candidate);
  const footer = await c.waitFor('candidate label', () => c.js("return document.querySelector('.home-foot')?.textContent"));
  assert(candidateLabel(footer, candidateCommit).ok);
  console.log('verified', candidateCommit);
  await c.call('POST', c.S + '/url', { url: pages + hash });
  await c.waitFor('original video', () => c.count('.tl-row.main .clip'));
  const after = await c.stored();
  assert.equal(after.id, before.id);
  assert.deepEqual(after.tracks, before.tracks);
  assert.deepEqual(Object.keys(after.assets), Object.keys(before.assets));
  console.log('original project retained');
} finally {
  await c.close();
}
