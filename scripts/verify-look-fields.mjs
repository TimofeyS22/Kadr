// Compile temporary model fields after teaching the existing copy paths about them (V-205).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'kadr-look-fields-'));
const files = ['src/core/frame.ts', 'src/core/outputSettings.ts', 'src/core/restore.ts', 'src/core/style.ts'];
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
  replace(join(temp, 'src/core/types.ts'), /export interface LineLook \{/, '$&\n  auditLineLimit?: number;');
  replace(join(temp, 'src/core/types.ts'), /background: \{ color: string; opacity: number;/, '$& auditTextBoxLimit?: number;');
  replace(join(temp, 'src/core/types.ts'), /background: \{ mode: 'color' \| 'blur'; color: string/, '$&; auditCanvasBackgroundFlag?: boolean;');
  replace(join(temp, 'src/core/types.ts'), /stroke: \{ color: string; width: number/, '$&; auditStrokeLimit?: number');
  replace(join(temp, 'src/core/types.ts'), /outline2\?: \{ color: string; width: number/, '$&; auditOutlineLimit?: number');
  replace(join(temp, 'src/core/types.ts'), /copies\?: \{ color: string; x: number; y: number; depth\?: boolean/, '$&; auditCopyLimit?: number');
  const expected = [
    ['src/core/frame.ts', 'auditLookFlag'],
    ['src/core/restore.ts', 'auditLookFlag'],
    ['src/core/restore.ts', 'auditSoundFlag'],
    ['src/core/timeline.ts', 'auditSoundFlag'],
    ['src/core/restore.ts', 'auditTextStyleLimit'],
    ['src/core/style.ts', 'auditTextStyleLimit'],
    ['src/core/restore.ts', 'auditSettingsFlag'],
    ['src/core/outputSettings.ts', 'auditSettingsFlag'],
    ['src/core/restore.ts', 'auditLineLimit'],
    ['src/core/style.ts', 'auditLineLimit'],
    ['src/core/restore.ts', 'auditTextBoxLimit'],
    ['src/core/style.ts', 'auditTextBoxLimit'],
    ['src/core/restore.ts', 'auditCanvasBackgroundFlag'],
    ['src/core/outputSettings.ts', 'auditCanvasBackgroundFlag'],
    ['src/core/restore.ts', 'auditStrokeLimit'],
    ['src/core/style.ts', 'auditStrokeLimit'],
    ['src/core/restore.ts', 'auditOutlineLimit'],
    ['src/core/style.ts', 'auditOutlineLimit'],
    ['src/core/restore.ts', 'auditCopyLimit'],
    ['src/core/style.ts', 'auditCopyLimit'],
  ];
  const result = spawnSync(process.execPath, args, run);
  if (result.error) throw result.error;
  const diagnostics = (result.stdout + result.stderr).split('\n').filter((line) => line.includes('error TS'));
  // Teach restore about each new style field to isolate the drawing limits.
  const restore = join(temp, 'src/core/restore.ts');
  replace(restore, /const REPAIR_TEXT_STYLE: [^\n]+ = \{/, '$&\n  auditTextStyleLimit: (st) => optional(st, "auditTextStyleLimit", isNum),');
  replace(restore, /const REPAIR_LINE_LOOK: [^\n]+ = \{/, '$& auditLineLimit: isNum,');
  replace(restore, /const REPAIR_TEXT_BACKGROUND: [^\n]+ = \{/, '$& auditTextBoxLimit: isNum,');
  replace(restore, /const REPAIR_TEXT_COPY: [^\n]+ = \{/, '$& auditCopyLimit: isNum,');
  replace(restore, /const STROKE_RULES: ([^\n]+) = COLOR_WIDTH_REQUIRED;/, 'const STROKE_RULES: $1 = { ...COLOR_WIDTH_REQUIRED, auditStrokeLimit: (st) => st.auditStrokeLimit === undefined || isNum(st.auditStrokeLimit) };');
  replace(restore, /const OUTLINE2_RULES: ([^\n]+) = COLOR_WIDTH_REQUIRED;/, 'const OUTLINE2_RULES: $1 = { ...COLOR_WIDTH_REQUIRED, auditOutlineLimit: (st) => st.auditOutlineLimit === undefined || isNum(st.auditOutlineLimit) };');
  // Teach restore about both project fields independently of the output policy.
  replace(restore, /const REPAIR_SETTINGS: [^\n]+ = \{/, '$& auditSettingsFlag: (s) => optional(s, "auditSettingsFlag", isBool),');
  replace(restore, /} satisfies Required<ProjectSettings\['background'\]>;/, '  auditCanvasBackgroundFlag: bg.auditCanvasBackgroundFlag === true,\n    $&');
  const limits = spawnSync(process.execPath, args, run);
  if (limits.error) throw limits.error;
  const limitErrors = (limits.stdout + limits.stderr).split('\n').filter((line) => line.includes('error TS'));
  const styleFields = expected.filter(([file]) => file === 'src/core/style.ts').map(([, field]) => field);
  const outputFields = expected.filter(([file]) => file === 'src/core/outputSettings.ts').map(([, field]) => field);
  assert.equal(limitErrors.length, expected.length - styleFields.length - outputFields.length, limitErrors.join('\n'));
  for (const field of outputFields) {
    const fieldErrors = limitErrors.filter((line) => line.includes(field));
    assert.equal(fieldErrors.length, 1, limitErrors.join('\n'));
    assert.match(fieldErrors[0], /^src\/core\/outputSettings\.ts.*TS(1360|2741)/);
  }
  for (const field of styleFields) {
    const fieldErrors = limitErrors.filter((line) => line.includes(field));
    assert.equal(fieldErrors.length, 1, limitErrors.join('\n'));
    assert.match(fieldErrors[0], /^src\/core\/style\.ts.*TS2741/);
  }
  assert.notEqual(result.status, 0, 'the new fields must require model rules');
  assert.equal(diagnostics.length, expected.length, diagnostics.join('\n'));
  for (const [file, field] of expected) {
    assert.ok(diagnostics.some((line) => line.startsWith(file) && /TS(1360|2741)/.test(line) && line.includes(field)), diagnostics.join('\n'));
  }
  console.log(`Compilation rejects ${expected.length} missing model rules, including ${styleFields.length} drawing limits and ${outputFields.length} output decisions after teaching restore.`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
