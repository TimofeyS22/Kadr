"""Run in the isolated directory containing the completed mutation plan and rows."""
import collections
import gzip
import json
import pathlib

plan = json.loads(pathlib.Path('plan.json').read_text())
rows = [json.loads(line) for line in pathlib.Path('rows').read_text().splitlines()]
results = {key: (status, trigger) for key, status, trigger in rows}
assert len(results) == len(rows) == len(plan['mutants'])
counts = collections.Counter()
evidence = []
for mutant in plan['mutants']:
    status, trigger = results.pop(mutant['id'])
    counts[status] += 1
    evidence.append([mutant['id'], pathlib.Path(mutant['fileName']).name,
                     mutant['location'], mutant['mutatorName'], mutant['replacement'],
                     status, trigger[0] if trigger else None])
assert not results
valid = sum(counts[k] for k in ('Killed', 'Survived', 'Timeout', 'NoCoverage'))
print(counts, 'detected', (counts['Killed'] + counts['Timeout']) / valid,
      'excluding timeout from numerator', counts['Killed'] / valid)
payload = ''.join(json.dumps(row, ensure_ascii=False, separators=(',', ':')) + '\n'
                  for row in evidence)
pathlib.Path('mutants.jsonl.gz').write_bytes(gzip.compress(payload.encode(), mtime=0))
