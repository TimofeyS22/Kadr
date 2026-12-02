// Compile temporary model fields after teaching the existing copy paths about them (V-205).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'kadr-look-fields-'));
const files = ['src/core/frame.ts', 'src/core/restore.ts', 'src/core/style.ts'];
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
  replace(join(temp, 'src/core/types.ts'), /export interface Sound \{/, '$&\n  auditSoundFlag?: boolean;');
  replace(join(temp, 'src/core/timeline.ts'), /const SOUND_FIELDS: Record<keyof Sound, 1> = \{/, '$& auditSoundFlag: 1,');
  replace(join(temp, 'src/core/types.ts'), /export interface TextStyle \{/, '$&\n  auditTextStyleLimit?: number;');
  replace(join(temp, 'src/core/types.ts'), /export interface ProjectSettings \{/, '$&\n  auditSettingsFlag?: boolean;');
  replace(join(temp, 'src/core/types.ts'), /export interface LineLook \{/, '$&\n  auditLineFlag?: boolean;');
  replace(join(temp, 'src/core/types.ts'), /background: \{ color: string; opacity: number;/, '$& auditTextBoxFlag?: boolean;');
  replace(join(temp, 'src/core/types.ts'), /background: \{ mode: 'color' \| 'blur'; color: string/, '$&; auditCanvasBackgroundFlag?: boolean;');
  replace(join(temp, 'src/core/types.ts'), /stroke: \{ color: string; width: number/, '$&; auditStrokeFlag?: boolean');
  replace(join(temp, 'src/core/types.ts'), /outline2\?: \{ color: string; width: number/, '$&; auditOutlineFlag?: boolean');
  replace(join(temp, 'src/core/types.ts'), /copies\?: \{ color: string; x: number; y: number; depth\?: boolean/, '$&; auditCopyFlag?: boolean');
  const expected = [
    ['src/core/frame.ts', 'auditLookFlag'],
    ['src/core/restore.ts', 'auditLookFlag'],
    ['src/core/restore.ts', 'auditSoundFlag'],
    ['src/core/timeline.ts', 'auditSoundFlag'],
    ['src/core/restore.ts', 'auditTextStyleLimit'],
    ['src/core/style.ts', 'auditTextStyleLimit'],
    ['src/core/restore.ts', 'auditSettingsFlag'],
    ['src/core/restore.ts', 'auditLineFlag'],
    ['src/core/restore.ts', 'auditTextBoxFlag'],
    ['src/core/restore.ts', 'auditCanvasBackgroundFlag'],
    ['src/core/restore.ts', 'auditStrokeFlag'],
    ['src/core/restore.ts', 'auditOutlineFlag'],
    ['src/core/restore.ts', 'auditCopyFlag'],
  ];
  const result = spawnSync(process.execPath, args, run);
  if (result.error) throw result.error;
  const diagnostics = (result.stdout + result.stderr).split('\n').filter((line) => line.includes('error TS'));
  assert.notEqual(result.status, 0, 'the new fields must require restore and frame rules');
  assert.equal(diagnostics.length, expected.length, diagnostics.join('\n'));
  for (const [file, field] of expected) {
    assert.ok(diagnostics.some((line) => line.startsWith(file) && line.includes('TS2741') && line.includes(field)), diagnostics.join('\n'));
  }
  // Teaching restore about the new style field must leave a separate error at the drawing boundary.
  replace(join(temp, 'src/core/restore.ts'), /const REPAIR_TEXT_STYLE: [^\n]+ = \{/, '$&\n  auditTextStyleLimit: (st) => optional(st, "auditTextStyleLimit", isNum),');
  const limits = spawnSync(process.execPath, args, run);
  if (limits.error) throw limits.error;
  const limitErrors = (limits.stdout + limits.stderr).split('\n').filter((line) => line.includes('error TS'));
  assert.equal(limitErrors.length, expected.length - 1, limitErrors.join('\n'));
  const styleErrors = limitErrors.filter((line) => line.includes('auditTextStyleLimit'));
  assert.equal(styleErrors.length, 1, limitErrors.join('\n'));
  assert.match(styleErrors[0], /^src\/core\/style\.ts.*TS2741/);
  console.log('Compilation rejects missing model rules, including text drawing limits after teaching restore.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
