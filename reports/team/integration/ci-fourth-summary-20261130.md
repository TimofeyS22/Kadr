## E2E: 1109 passed, 6 failed, 53 skipped

Wall time from the first shard's start: 86 min. Shard reports: 5 of 5.

| Project | Passed | Failed | Skipped | Flaky |
|---|---:|---:|---:|---:|
| android-chromium | 552 | 2 | 30 | 0 |
| iphone-webkit | 557 | 4 | 23 | 0 |

### Failed tests (6)

- `e2e/editor.spec.ts:1252` sound effects and a voice-over from the Record sheet — android-chromium
  - android-chromium: Error: expect(locator).toBeVisible() failed
- `e2e/editor.spec.ts:3927` a camera take is the same in the preview, the photo and the video, frame for frame (QA matrix: camera, Q-27) — iphone-webkit
  - iphone-webkit: Error: video frame 75
- `e2e/qa-caption-styles.spec.ts:131` every caption template applies from the picker, and the preview is the photo export — mid-word, mid-motion — iphone-webkit
  - iphone-webkit: Error: slide @ 1.3: preview vs photo, mean
- `e2e/qa-media-backup.spec.ts:59` backup edges: an empty project and a 60 s 1080p video come back whole; the same backup twice gives two projects with their own media; a cancelled pick and a double tap change nothing (QA matrix Q-4) — android-chromium
  - android-chromium: Error: expect(received).toBe(expected) // Object.is equality
- `e2e/qa-media-camera.spec.ts:77` camera edges: a double tap on Record is a countdown called off; a half-second take, two takes in a row and a take after a speed change all reach the file, in order; a long script scrolls (QA matrix Q-27) — iphone-webkit
  - iphone-webkit: Error: expect(locator).toHaveCount(expected) failed
- `e2e/qa-tabs-delete.spec.ts:74` deleted with no word to this tab (a tab of an older version): the next save is refused and said (S-1-1) — iphone-webkit
  - iphone-webkit: Error: expect(locator).toHaveCount(expected) failed
