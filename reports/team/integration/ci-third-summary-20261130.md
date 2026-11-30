## E2E: 1110 passed, 1 failed, 53 skipped

Wall time from the first shard's start: 86 min. Shard reports: 5 of 5.

| Project | Passed | Failed | Skipped | Flaky |
|---|---:|---:|---:|---:|
| android-chromium | 551 | 1 | 30 | 0 |
| iphone-webkit | 559 | 0 | 23 | 0 |

### Failed tests (1)

- `e2e/qa-ui-rows.spec.ts:373` SW-U-17: a jump of the timeline during playback is a scrub even when its scroll event comes after a frame of playback — android-chromium
  - android-chromium: Error: every jump during playback seeks there and pauses, as a scrub does
