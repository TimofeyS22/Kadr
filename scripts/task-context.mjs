// Small, current handoff for one registry item; never silently truncate evidence.
import { readFileSync } from 'node:fs';
import { summarizeRegistry } from './registry-summary.mjs';

const registry = readFileSync(new URL('../reports/Ноль проблем — реестр.md', import.meta.url), 'utf8');
const summary = summarizeRegistry(registry);
if (summary.malformedRows.length || summary.invalidSeverity.length) {
  throw new Error('Registry structure is invalid; run npm run registry before using this handoff.');
}
const unresolved = summary.bySeverity.flatMap((group) => group.unresolved);
const open = unresolved.filter((row) => ['открыта', 'воспроизведена'].includes(row.state));
const ids = [...new Set(process.argv.slice(2))];
const lines = registry.split('\n');
const selected = ids.map((id) => {
  const matches = lines.filter((line) => line.startsWith(`| ${id} |`));
  if (matches.length !== 1) throw new Error(`Expected one registry row for ${id}; found ${matches.length}.`);
  return matches[0];
});
const text = [
  `Реестр: ${summary.total} записей; ${unresolved.length} незакрытых; ${open.length} открытых/воспроизведённых.`,
  'Правила и порядок чтения: AGENTS.md. Источник: reports/Ноль проблем — реестр.md.',
  ...(ids.length ? selected : open.map((row) => `${row.id} ${row.severity} ${row.state}`)),
].join('\n\n');
if (text.length > 12_000) {
  throw new Error(`Context is ${text.length} characters; select fewer IDs or read the requested row directly. Nothing was truncated.`);
}
console.log(text);
