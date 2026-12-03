import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { connect } from '../../../scripts/l5-session.mjs';

const url = 'https://chetko-montazh.ru/next/';
const phone = await connect({ url, out: mkdtempSync(tmpdir() + '/backup-control-'), port: 4478 });
try {
  await phone.call('POST', phone.S + '/url', { url });
  assert.equal(await phone.js('return location.href'), url);
  for (const rev of ['d317d66', '7b02846', 'd317d66']) {
    const src = execFileSync('git', ['show', rev + ':src/engine/opfs.ts'], { encoding: 'utf8' });
    const js = stripTypeScriptTypes(src).replace(/^import .*stage';$/m, '').replace(/^export /gm, '');
    const status = await phone.jsAsync(`
      const done=arguments[0];
      const STAGE='backup-control-'+crypto.randomUUID(), own=k=>STAGE+':'+k;
      ${js}
      (async()=>{
        const root=await opfsRoot();
        const make=async(text)=>{
          const t=await diskFile('backup','zip');
          await t.writable.write(text);
          await t.writable.close();
          return t;
        };
        const first=await make('first');
        const f=await first.file();
        const url=URL.createObjectURL(f);
        let second;
        try {
          second=await make('second');
          const present=await root.getFileHandle(f.name).then(()=>true,()=>false);
          const readable=await fetch(url).then(r=>r.text()).then(s=>s==='first',()=>false);
          return {present,readable,second:(await (await second.file()).text())==='second'};
        } finally {
          URL.revokeObjectURL(url);
          first.release?.();
          second?.release?.();
          await (await navigator.storage.getDirectory()).removeEntry(STAGE,{recursive:true});
        }
      })().then(done,e=>done({error:e.message}));
    `);
    console.log(rev, status);
    assert.equal(status.second, true);
    assert.equal(status.present, rev === '7b02846');
    assert.equal(status.readable, status.present);
  }
} finally {
  await phone.close();
}
