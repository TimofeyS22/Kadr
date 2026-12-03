// Synthetic Share API refusal. No system sheet, files or user media leave the phone.
import { connect, sleep } from '../../../scripts/l5-session.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const sha = process.env.L5_CANDIDATE;
assert.match(sha ?? '', /^[0-9a-f]{7,40}$/);
const c = await connect({ url: 'https://chetko-montazh.ru/next/', out: mkdtempSync(tmpdir() + '/share-retry-'), port: 4478 });
try {
  await c.home();
  assert((await c.js("return document.querySelector('.home-foot').textContent")).includes(sha));
  await c.fresh(['speech_ru.mp4']);
  const { name } = await c.stored();
  await c.leave();
  await c.js(`
    window.__offers = [];
    Object.defineProperty(navigator,'canShare',{value:()=>true});
    Object.defineProperty(navigator,'share',{value:async ({files:[file]})=>{
      const active = navigator.userActivation.isActive;
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))).join(',');
      window.__offers.push({active,digest,size:file.size});
      if(window.__offers.length===1)throw new DOMException('Test refusal','NotAllowedError');
    }});
  `);
  await c.tap('Save a backup of '+name);
  await c.waitFor('first offer',()=>c.js('return window.__offers.length===1'),12000);
  await sleep(750);
  const ready = await c.js(`const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Save / Share' && b.getClientRects().length);
    if(!b)return false;b.dataset.retryProbe='';return true`);
  console.log({sha,ready});
  assert(ready, 'The refused archive must be offered again');
  await c.pressSpace('[data-retry-probe]');
  await c.waitFor('second offer',()=>c.js('return window.__offers.length===2'),12000);
  const [first,second]=await c.js('return window.__offers');
  assert(first.size>0 && second.size===first.size);
  assert.equal(first.digest,second.digest);
  assert(second.active);
  console.log({size:second.size,identical:true,active:second.active});
} finally { await c.close(); }
