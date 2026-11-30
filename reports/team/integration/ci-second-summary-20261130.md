## E2E: 1109 passed, 2 failed, 53 skipped

Wall time from the first shard's start: 90 min. Shard reports: 5 of 5.

| Project | Passed | Failed | Skipped | Flaky |
|---|---:|---:|---:|---:|
| android-chromium | 550 | 2 | 30 | 0 |
| iphone-webkit | 559 | 0 | 23 | 0 |

### Failed tests (2)

- `e2e/qa-chetko-screens.spec.ts:844` work in sheets: the question before a model download and the progress are the system's; no button of the old sheets is left — android-chromium
  - android-chromium: Test timeout of 120000ms exceeded.
- `e2e/qa-privacy-canary.spec.ts:38` names and text stay on the device: no request carries them, and the check sees one that does — android-chromium
  - android-chromium: Test timeout of 300000ms exceeded.
