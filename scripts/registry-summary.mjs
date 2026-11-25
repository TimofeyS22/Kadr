const SEVERITIES = ['P0', 'P1', 'P2', 'P3'];
const TERMINAL_STATES = new Set(['закрыта', 'отказ владельца']);
const P2_FIXED_STATES = new Set(['причина убрана', 'проверена L5']);
const LIMITATION_STATE = 'неустранима (§8)';
const ROW_ID = /^[A-Z]+(?:-[A-Z0-9]+)+$/;
const ACCEPTANCE_TAG = /<!--\s*owner-accepted-section-8\b/g;
const ACCEPTANCE_MARKER = /^<!-- owner-accepted-section-8: (\d{4}-\d{2}-\d{2}) -->$/;

function balancedComments(text) {
  let inside = false;
  for (const [token] of text.matchAll(/<!--|-->/g)) {
    const opening = token === '<!--';
    if (opening === inside) return false;
    inside = opening;
  }
  return !inside;
}

function acceptanceDate(evidence) {
  const lastItem = evidence.split(' · ').at(-1);
  const date = ACCEPTANCE_MARKER.exec(lastItem)?.[1];
  if (!date || [...evidence.matchAll(ACCEPTANCE_TAG)].length !== 1) return null;
  if (!balancedComments(evidence.slice(0, -lastItem.length))) return null;

  const timestamp = Date.parse(date);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return null;
  return date;
}

function parseRow(line) {
  const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
  const first = cells.findIndex((cell) => cell !== '');
  const id = cells[first];
  if (cells.length < 2 || !ROW_ID.test(id ?? '')) return null;
  // An extra or missing cell can move unrelated prose into the state column.
  if (first !== 1 || cells.length !== 11 || cells.at(-1) !== '') return { id, malformed: true };

  const [, , severity, , , , state, , , evidence] = cells;
  const acceptedOn = state === LIMITATION_STATE ? acceptanceDate(evidence) : null;
  return { id, severity, state, acceptedOn };
}

function blocksZ1(row) {
  if (row.acceptedOn || row.severity === 'P3') return false;
  // docs/16 §0 requires a recorded fix or an owner decision for P2; independent closure is tracked separately.
  return row.severity !== 'P2' || !P2_FIXED_STATES.has(row.state);
}

export function summarizeRegistry(markdown) {
  const parsed = markdown.split('\n').map(parseRow).filter(Boolean);
  const malformedRows = parsed.filter((row) => row.malformed);
  const rows = parsed.filter((row) => !row.malformed);

  const bySeverity = SEVERITIES.map((severity) => {
    const unresolved = rows.filter((row) => row.severity === severity && !TERMINAL_STATES.has(row.state));
    const accepted = unresolved.filter((row) => row.acceptedOn);
    return { severity, unresolved, accepted, z1Blockers: unresolved.filter(blocksZ1) };
  });
  const invalidSeverity = rows.filter((row) => !SEVERITIES.includes(row.severity));
  return { total: parsed.length, bySeverity, invalidSeverity, malformedRows };
}
