// Compile a temporary new Look field even after freeze has been taught to copy it (V-205).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'kadr-look-fields-'));
const files = ['src/core/frame.ts', 'src/core/restore.ts'];
const compiler = join(root, 'node_modules/typescript/bin/tsc');
const args = [compiler, '-p', 'tsconfig.json', '--pretty', 'false'];
const run = { cwd: temp, encoding: 'utf8' };

function replace(path, pattern, replacement) {
  const original = readFileSync(path, 'utf8');
  assert.match(original, pattern, path);
  writeFileSync(path, original.replace(pattern, replacement));
}

try {
  cpSync(join(root, 'src/core'), join(temp, 'src/core'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(temp, 'node_modules'), 'junction');
  const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
  writeFileSync(join(temp, 'tsconfig.json'), JSON.stringify({ ...config, include: [...files, 'src/core/timeline.ts'] }));
  execFileSync(process.execPath, args, { ...run, stdio: 'inherit' });

  replace(join(temp, 'src/core/types.ts'), /export interface Look \{/, '$&\n  auditLookFlag?: boolean;');
  replace(join(temp, 'src/core/timeline.ts'), /const LOOK_FIELDS: Record<keyof Look, 1> = \{/, '$& auditLookFlag: 1,');
  const result = spawnSync(process.execPath, args, run);
  if (result.error) throw result.error;
  const diagnostics = (result.stdout + result.stderr).split('\n').filter((line) => line.includes('error TS'));
  assert.notEqual(result.status, 0, 'the new field must require restore and frame rules');
  assert.equal(diagnostics.length, files.length, diagnostics.join('\n'));
  for (const file of files) {
    assert.ok(diagnostics.some((line) => line.startsWith(file) && line.includes('TS2741') && line.includes('auditLookFlag')), diagnostics.join('\n'));
  }
  console.log('Look: both restore and frame compilation reject a missing rule.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
