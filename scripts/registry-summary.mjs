const SEVERITIES = ['P0', 'P1', 'P2', 'P3'];
const TERMINAL_STATES = new Set(['закрыта', 'отказ владельца']);
const P2_FIXED_STATES = new Set(['причина убрана', 'проверена L5']);
const LIMITATION_STATE = 'неустранима (§8)';
const ACCEPTANCE_TAG = /<!--\s*owner-accepted-section-8\b/g;
const ACCEPTANCE_MARKER = /^<!-- owner-accepted-section-8: (\d{4}-\d{2}-\d{2}) -->$/;

function acceptanceDate(evidence) {
  const lastItem = evidence.split(' · ').at(-1);
  const date = ACCEPTANCE_MARKER.exec(lastItem)?.[1];
  if (!date || [...evidence.matchAll(ACCEPTANCE_TAG)].length !== 1) return null;

  const timestamp = Date.parse(date);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return null;
  return date;
}

function parseRow(line) {
  const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
  const [, id, severity, , , , state = '', , , evidence = ''] = cells;
  // A waiver belongs to this row's evidence cell only, at the end of the nine-column table.
  const acceptedOn = state === LIMITATION_STATE && cells.length === 11 && cells.at(-1) === ''
    ? acceptanceDate(evidence)
    : null;
  return { id, severity, state, acceptedOn };
}

function blocksZ1(row) {
  if (row.acceptedOn || row.severity === 'P3') return false;
  // docs/16 §0 requires a recorded fix or an owner decision for P2; independent closure is tracked separately.
  return row.severity !== 'P2' || !P2_FIXED_STATES.has(row.state);
}

export function summarizeRegistry(markdown) {
  const rows = markdown.split('\n')
    .filter((line) => /^\| [A-Z]+(-[A-Z0-9]+)+ \|/.test(line))
    .map(parseRow);

  const bySeverity = SEVERITIES.map((severity) => {
    const unresolved = rows.filter((row) => row.severity === severity && !TERMINAL_STATES.has(row.state));
    const accepted = unresolved.filter((row) => row.acceptedOn);
    return { severity, unresolved, accepted, z1Blockers: unresolved.filter(blocksZ1) };
  });
  const invalidSeverity = rows.filter((row) => !SEVERITIES.includes(row.severity));
  return { total: rows.length, bySeverity, invalidSeverity };
}
