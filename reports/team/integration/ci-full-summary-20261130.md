## E2E: 1109 passed, 2 failed, 53 skipped

Wall time from the first shard's start: 86 min. Shard reports: 5 of 5.

| Project | Passed | Failed | Skipped | Flaky |
|---|---:|---:|---:|---:|
| android-chromium | 550 | 2 | 30 | 0 |
| iphone-webkit | 559 | 0 | 23 | 0 |

### Failed tests (2)

- `e2e/qa-captions-text-edges.spec.ts:100` edges of the import: a file with no cues says so and changes nothing; cues out of order and overlapping come in by time — android-chromium
  - android-chromium: Test timeout of 180000ms exceeded.
- `e2e/qa-chetko-screens.spec.ts:427` sheets: «Готово» is a word; a short sheet gives the frame what it leaves, and the frame does not jump while it is open — android-chromium
  - android-chromium: Error: expect(received).toBeCloseTo(expected, precision)
