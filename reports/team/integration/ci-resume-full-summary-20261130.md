## E2E: 1122 passed, 1 failed, 53 skipped

Wall time from the first shard's start: 79 min. Shard reports: 5 of 5.

| Project | Passed | Failed | Skipped | Flaky |
|---|---:|---:|---:|---:|
| android-chromium | 557 | 1 | 30 | 0 |
| iphone-webkit | 565 | 0 | 23 | 0 |

### Failed tests (1)

- `e2e/qa-media-scrub.spec.ts:111` a swipe along the timeline scrubs: the playhead and the picture follow, the page does not move (QA matrix Q-9, §3.9) — android-chromium
  - android-chromium: Error: the picture is the frame of the playhead
