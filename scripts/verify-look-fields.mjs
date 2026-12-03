// Compile temporary model fields after teaching the existing copy paths about them (V-205).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'kadr-look-fields-'));
const files = ['frame', 'outputSettings', 'restore', 'soundMix', 'style', 'textPaint', 'timeline']
  .map((name) => `src/core/${name}.ts`);
const compiler = join(root, 'node_modules/typescript/bin/tsc');
const args = [compiler, '-p', 'tsconfig.json', '--pretty', 'false'];
const run = { cwd: temp, encoding: 'utf8' };

function replace(path, pattern, replacement) {
  const original = readFileSync(path, 'utf8');
  assert.match(original, pattern, path);
  writeFileSync(path, original.replace(pattern, replacement));
}

function diagnostics() {
  const result = spawnSync(process.execPath, args, run);
  if (result.error) throw result.error;
  assert.notEqual(result.status, 0, 'the new fields must require model rules');
  return (result.stdout + result.stderr).split('\n').filter((line) => line.includes('error TS'));
}

function assertDiagnostics(errors, expected) {
  assert.equal(errors.length, expected.length, errors.join('\n'));
  for (const [file, field] of expected) {
    const matches = errors.filter((line) => line.startsWith(file) && /TS(1360|2741)/.test(line) && line.includes(field));
    assert.equal(matches.length, 1, errors.join('\n'));
  }
}

try {
  cpSync(join(root, 'src/core'), join(temp, 'src/core'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(temp, 'node_modules'), 'junction');
  const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
  writeFileSync(join(temp, 'tsconfig.json'), JSON.stringify({ ...config, include: files }));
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
    ['src/core/soundMix.ts', 'auditSoundFlag'],
    ['src/core/restore.ts', 'auditTextStyleLimit'],
    ['src/core/style.ts', 'auditTextStyleLimit'],
    ['src/core/textPaint.ts', 'auditTextStyleLimit'],
    ['src/core/restore.ts', 'auditSettingsFlag'],
    ['src/core/outputSettings.ts', 'auditSettingsFlag'],
    ['src/core/restore.ts', 'auditLineLimit'],
    ['src/core/style.ts', 'auditLineLimit'],
    ['src/core/textPaint.ts', 'auditLineLimit'],
    ['src/core/restore.ts', 'auditTextBoxLimit'],
    ['src/core/style.ts', 'auditTextBoxLimit'],
    ['src/core/textPaint.ts', 'auditTextBoxLimit'],
    ['src/core/restore.ts', 'auditCanvasBackgroundFlag'],
    ['src/core/outputSettings.ts', 'auditCanvasBackgroundFlag'],
    ['src/core/restore.ts', 'auditStrokeLimit'],
    ['src/core/style.ts', 'auditStrokeLimit'],
    ['src/core/textPaint.ts', 'auditStrokeLimit'],
    ['src/core/restore.ts', 'auditOutlineLimit'],
    ['src/core/style.ts', 'auditOutlineLimit'],
    ['src/core/textPaint.ts', 'auditOutlineLimit'],
    ['src/core/restore.ts', 'auditCopyLimit'],
    ['src/core/style.ts', 'auditCopyLimit'],
    ['src/core/textPaint.ts', 'auditCopyLimit'],
  ];
  const initialErrors = diagnostics();

  // Teach restore about each new style and canvas field to isolate the output decisions.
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
  const restoreFields = ['auditTextStyleLimit', 'auditLineLimit', 'auditTextBoxLimit', 'auditStrokeLimit', 'auditOutlineLimit', 'auditCopyLimit', 'auditSettingsFlag', 'auditCanvasBackgroundFlag'];
  const output = expected.filter(([file, field]) => file !== 'src/core/restore.ts' || !restoreFields.includes(field));
  const outputErrors = diagnostics();

  // Also register the new fields at the existing allocation and derived-sound boundaries.
  // A new style field must still reach a paint decision; a sound field must still reach the mixer.
  const style = join(temp, 'src/core/style.ts');
  for (const [rule, field] of [
    ['STYLE_LIMITS', 'auditTextStyleLimit'], ['LINE_LIMITS', 'auditLineLimit'],
    ['BACKGROUND_LIMITS', 'auditTextBoxLimit'], ['COPY_LIMITS', 'auditCopyLimit'],
  ]) replace(style, new RegExp(`const ${rule}: [^\\n]+ = \\{`), `$& ${field}: null,`);
  replace(style, /const STROKE_LIMITS: ([^\n]+) = colorWidthLimits;/, 'const STROKE_LIMITS: $1 = { ...colorWidthLimits, auditStrokeLimit: null };');
  replace(style, /const OUTLINE_LIMITS: ([^\n]+) = colorWidthLimits;/, 'const OUTLINE_LIMITS: $1 = { ...colorWidthLimits, auditOutlineLimit: null };');
  replace(restore, /const REPAIR_SOUND: [^\n]+ = \{/, '$& auditSoundFlag: (c) => optional(c, "auditSoundFlag", isBool),');
  replace(join(temp, 'src/core/timeline.ts'), /const SOUND_PROCESSING_FIELDS: [^\n]+ = \{/, '$& auditSoundFlag: null,');
  assertDiagnostics(diagnostics(), output.filter(([file, field]) => file !== 'src/core/style.ts'
    && !(field === 'auditSoundFlag' && (file === 'src/core/restore.ts' || file === 'src/core/timeline.ts'))));
  assertDiagnostics(outputErrors, output);
  assertDiagnostics(initialErrors, expected);

  console.log(`Compilation rejects ${expected.length} missing rules, including six paint decisions after teaching restore and size limits, and one mix decision after teaching restore and processing.`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
