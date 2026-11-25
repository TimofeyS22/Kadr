// @ts-expect-error a plain ES module script, no types
import { summarizeRegistry } from './registry-summary.mjs';
import { describe, expect, it } from 'vitest';

const limitation = 'неустранима (§8)';
const acceptance = '<!-- owner-accepted-section-8: 2026-11-23 -->';

function row(id: string, severity: string, state: string, evidence = '', cause = 'причина') {
  return `| ${id} | ${severity} | N4 | суть | ${cause} | ${state} | L2 | v1.9.16 | ${evidence} |`;
}

describe('registry count', () => {
  it('counts only unresolved rows and keeps unknown statuses open', () => {
    const input = [
      row('V-1', 'P0', 'закрыта'),
      row('V-2', 'P0', 'отказ владельца'),
      row('V-3', 'P0', 'открыта'),
      row('V-4', 'P0', 'закрыта?'),
      row('V-5', 'P0', ''),
      row('V-6', 'P0', 'проверена L5'),
    ].join('\n');

    const { total, bySeverity: [p0] } = summarizeRegistry(input);
    const outstanding = [
      { id: 'V-3', state: 'открыта' },
      { id: 'V-4', state: 'закрыта?' },
      { id: 'V-5', state: '' },
      { id: 'V-6', state: 'проверена L5' },
    ];

    expect(total).toBe(6);
    expect(p0).toMatchObject({
      severity: 'P0', unresolved: outstanding, accepted: [], z1Blockers: outstanding,
    });
  });

  it('keeps a P0 blocker when spacing around the table separators changes', () => {
    const input = '  |V-1|P0|N4|суть|причина|открыта|L2|v1.9.16|основание|';
    const { total, bySeverity: [p0] } = summarizeRegistry(input);

    expect(total).toBe(1);
    expect(p0).toMatchObject({ unresolved: [{ id: 'V-1' }], z1Blockers: [{ id: 'V-1' }] });
  });

  it.each([
    ['an extra cell before the state', row('V-1', 'P0', 'открыта').replace('| причина |', '| причина | закрыта |')],
    ['a missing closing pipe', row('V-1', 'P0', 'закрыта').slice(0, -1)],
    ['an extra cell in the evidence', row('V-1', 'P0', limitation, `Лишняя | колонка · ${acceptance}`)],
  ])('retains a malformed row for a blocking diagnostic with %s', (_case, input) => {
    const { total, malformedRows, bySeverity: [p0] } = summarizeRegistry(input);

    expect(total).toBe(1);
    expect(malformedRows).toMatchObject([{ id: 'V-1' }]);
    expect(p0.accepted).toEqual([]);
  });

  it('records an explicit acceptance without removing the limitation from unresolved rows', () => {
    const input = [
      row('V-223', 'P0', limitation, `Решение владельца · <!-- пояснение --> · ${acceptance}`),
      row('V-224', 'P0', limitation),
    ].join('\n');
    const { bySeverity: [p0] } = summarizeRegistry(input);

    expect(p0).toMatchObject({
      unresolved: [{ id: 'V-223', state: limitation }, { id: 'V-224', state: limitation }],
      accepted: [{ id: 'V-223', acceptedOn: '2026-11-23' }],
      z1Blockers: [{ id: 'V-224' }],
    });
  });

  it.each([
    ['similar wording', limitation, 'Владелец принял к сведению. Решение ещё нужно.'],
    ['unmigrated decision text', limitation, 'Владелец принял ограничение §8. В Z1 больше не держит.'],
    ['an invalid calendar date', limitation, '<!-- owner-accepted-section-8: 2026-02-30 -->'],
    ['a malformed date', limitation, '<!-- owner-accepted-section-8: 2026-2-3 -->'],
    ['a different state', 'открыта', acceptance],
    ['an ambiguous limitation state', 'неустранима (§8)?', acceptance],
    ['an inline example', limitation, `Добавить маркер ${acceptance}`],
    ['a quoted marker', limitation, `Это пример · \`${acceptance}\``],
    ['a non-final marker', limitation, `${acceptance} · Решение отозвано`],
    ['conflicting markers', limitation, `<!-- owner-accepted-section-8: 2026-11-24 --> · ${acceptance}`],
    ['a malformed competing marker', limitation, `<!--owner-accepted-section-8: 2026-11-24 --> · ${acceptance}`],
    ['an unclosed comment around the marker', limitation, `<!-- черновик · ${acceptance}`],
    ['nested comment openings before the marker', limitation, `<!-- черновик <!-- пояснение --> · ${acceptance}`],
  ])('keeps a blocker with %s', (_case, state, evidence) => {
    const { bySeverity: [, p1] } = summarizeRegistry(row('V-1', 'P1', state, evidence));

    expect(p1).toMatchObject({
      unresolved: [{ id: 'V-1' }], accepted: [], z1Blockers: [{ id: 'V-1' }],
    });
  });

  it('uses only the evidence cell on the same row', () => {
    const input = [
      row('V-1', 'P1', limitation, '', acceptance),
      acceptance,
      row('V-2', 'P1', limitation, acceptance),
    ].join('\n');
    const { total, bySeverity: [, p1] } = summarizeRegistry(input);

    expect(total).toBe(2);
    expect(p1).toMatchObject({
      accepted: [{ id: 'V-2' }], z1Blockers: [{ id: 'V-1' }],
    });
  });

  it('retains rows with unknown severity for a blocking diagnostic', () => {
    const input = [
      row('V-1', 'P4', 'закрыта'),
      row('V-2', '', limitation, acceptance),
    ].join('\n');
    const { total, invalidSeverity } = summarizeRegistry(input);

    expect(total).toBe(2);
    expect(invalidSeverity).toMatchObject([{ id: 'V-1', severity: 'P4' }, { id: 'V-2', severity: '' }]);
  });

  it('keeps fixed P2 rows unresolved until closure and evaluates the Z1 criterion separately', () => {
    const input = [
      row('V-1', 'P2', 'причина убрана'),
      row('V-2', 'P2', 'проверена L5'),
      row('V-3', 'P2', 'причина убрана; на устройстве не проверено'),
      row('V-4', 'P2', 'открыта'),
      row('V-5', 'P2', 'отказ владельца'),
      row('V-6', 'P2', limitation),
      row('V-7', 'P2', limitation, acceptance),
      row('V-8', 'P3', 'открыта'),
    ].join('\n');
    const { bySeverity: [, , p2, p3] } = summarizeRegistry(input);

    expect(p2).toMatchObject({
      unresolved: ['V-1', 'V-2', 'V-3', 'V-4', 'V-6', 'V-7'].map((id) => ({ id })),
      accepted: [{ id: 'V-7' }],
      z1Blockers: [{ id: 'V-3' }, { id: 'V-4' }, { id: 'V-6' }],
    });
    expect(p3).toMatchObject({ unresolved: [{ id: 'V-8' }], accepted: [], z1Blockers: [] });
  });
});
