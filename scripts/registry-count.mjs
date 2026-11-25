// Counts reports/Ноль проблем — реестр.md for docs/16: what is open, by severity and state, and whether Z1 can hold.
import { readFileSync } from 'node:fs';
import { summarizeRegistry } from './registry-summary.mjs';

const registry = readFileSync(new URL('../reports/Ноль проблем — реестр.md', import.meta.url), 'utf8');
const { total, bySeverity, invalidSeverity } = summarizeRegistry(registry);

console.log(`Записей: ${total}`);
const unresolvedCount = bySeverity.flatMap(({ unresolved }) => unresolved).length + invalidSeverity.length;
console.log(`Не закрыто: ${unresolvedCount}`);
for (const { severity, unresolved } of bySeverity) {
  const states = Object.entries(Object.groupBy(unresolved, (row) => row.state || 'состояние не указано'))
    .map(([state, rows]) => `${state} ${rows.length}`).join(', ');
  console.log(`${severity}: не закрыто ${unresolved.length}${states ? ` (${states})` : ''}`);
}
for (const { id, severity } of invalidSeverity) {
  console.log(`Северити требует уточнения — ${id} (${severity || 'не указана'})`);
}

const accepted = bySeverity.flatMap((group) => group.accepted);
console.log(`Принятые ограничения §8: ${accepted.length}`);
for (const { id, severity, acceptedOn } of accepted) {
  console.log(`  ${id} (${severity}), решение владельца ${acceptedOn}`);
}

const z1Groups = bySeverity.filter(({ severity }) => severity !== 'P3');
const blockerCount = z1Groups.flatMap(({ z1Blockers }) => z1Blockers).length + invalidSeverity.length;
const blockersBySeverity = z1Groups.map(({ severity, z1Blockers }) => `${severity} ${z1Blockers.length}`);
if (invalidSeverity.length) blockersBySeverity.push(`неопределённая северити ${invalidSeverity.length}`);
console.log(`Блокируют Z1 по состояниям реестра: ${blockerCount} (${blockersBySeverity.join(', ')})`);
const z1 = blockerCount ? 'не выполнено' : 'формальных блокеров не найдено. Требуется проверить доказательства';
console.log(`Z1 по состояниям реестра: ${z1}`);
