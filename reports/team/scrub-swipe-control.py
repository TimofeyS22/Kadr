"""Emit the four swipe controls into e2e/ from the immutable baseline and candidate."""
from pathlib import Path
import subprocess

BASELINE = "d1de2ad446bf1aa326639869333e587f830aa977"
CANDIDATE = "33ea13584dfc01e9059bcd3caa77fc09208a45fa"


def source(ref, path):
    return subprocess.check_output(["git", "show", f"{ref}:{path}"], text=True)


def emit(mode, kit, test):
    Path(f"e2e/.qa-swipe-proof-{mode}-kit.ts").write_text(kit, encoding="utf-8")
    Path(f"e2e/.qa-swipe-proof-{mode}.spec.ts").write_text(test, encoding="utf-8")


if list(Path("e2e").glob(".qa-swipe-proof-*")):
    raise SystemExit("Controls already exist in e2e/.")

for mode in ("old", "new", "black"):
    ref = BASELINE if mode == "old" else CANDIDATE
    kit = source(ref, "e2e/qa-media-kit.ts")
    first_shot = "  let still = await shoot();"
    late_scroll = '''
  if (name === 'swiped') {
    await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = 135; });
    await expect.poll(() => time(page)).toBe('0:02.3');
    console.log('controlled late scroll: 126px → 135px after the first capture');
'''
    if mode == "black":
        late_scroll += "    await canvas.evaluate((el) => { el.style.filter = 'brightness(0)'; });\n"
    kit = kit.replace(first_shot, first_shot + late_scroll + "  }\n", 1)

    test = source(ref, "e2e/qa-media-scrub.spec.ts")
    test = test.replace("'./qa-media-kit'", f"'./.qa-swipe-proof-{mode}-kit'")
    test = test.replace("test('a swipe along", f"test('control {mode}: a swipe along")
    test = test[:test.index("test('scrubbing")] + test[test.index("// A finger in Chromium"):]
    gesture = test.index("  if (browserName === 'chromium')")
    check = test.index("  await expect.poll(() => seconds(page), { message: 'the playhead followed the finger' })")
    test = (
        test[:gesture]
        + "  await scroll(page, 126);\n  await expect.poll(() => time(page)).toBe('0:02.1');\n"
        + test[check:]
    )
    emit(mode, kit, test)
    if mode == "new":
        moving_test = test.replace("control new:", "control moving:").replace(
            ".qa-swipe-proof-new-kit", ".qa-swipe-proof-moving-kit"
        )
        after = "    const after = trackPlayhead ? await playhead() : undefined;"
        moving_kit = kit.replace(after, '''    if (name === 'swiped') {
      await page.locator('.tl-scroll').evaluate((el) => { el.scrollLeft = el.scrollLeft === 135 ? 126 : 135; });
    }
''' + after)
        emit("moving", moving_kit, moving_test)
