"""Run the SW-B-3 and SW-U-14 controls against one production build."""
import os
from pathlib import Path
import subprocess

BASELINE = "33ea135"
PICKER = Path("e2e/qa-ios-import.spec.ts")
EDITOR = Path("e2e/editor.spec.ts")
PICKER_TITLE = "picker was open"
EDITOR_TITLE = "the preview comes back after the GPU"
WEBKIT = ("iphone-webkit",)
BOTH_ENGINES = (*WEBKIT, "android-chromium")

PICKER_CLOCK = "    await page.clock.fastForward(20_000);"
PICKER_DELAY = "    await new Promise((resolve) => setTimeout(resolve, 800));"
PREVIEW_HELPER = "async function previewBrightness("
SCREENSHOT = "  await page.locator('.preview-canvas').screenshot({ path: file, style: hideOverFrame() });"
CANVAS_CONTROL = """  if (name === 'replaced' && !controlledCanvasPages.has(page)) {
    controlledCanvasPages.add(page);
    const stale = await page.evaluateHandle(() => {
      const temporary = document.createElement('canvas');
      document.body.appendChild(temporary);
      return temporary;
    });
    await stale.evaluate((canvas) => canvas.remove());
    try {
      await stale.screenshot({ path: file, style: hideOverFrame() });
    } finally {
      await stale.dispose();
    }
  } else {
    const black = process.env.KADR_CONTROL_BLACK && name === 'replaced'
      ? '.preview-canvas { filter: brightness(0) !important; }' : '';
    await page.locator('.preview-canvas').screenshot({ path: file, style: hideOverFrame() + black });
  }"""


def replace_once(source, needle, replacement):
    if source.count(needle) != 1:
        raise ValueError(f"Expected one occurrence of {needle!r}")
    return source.replace(needle, replacement)


def with_picker_delay(source):
    return replace_once(source, PICKER_CLOCK, f"{PICKER_DELAY}\n{PICKER_CLOCK}")


def with_canvas_control(source):
    prefix, helper = source.split(PREVIEW_HELPER, 1)
    helper = replace_once(helper, SCREENSHOT, CANVAS_CONTROL)
    return f"{prefix}const controlledCanvasPages = new WeakSet<Page>();\n{PREVIEW_HELPER}{helper}"


def run(files, title, engines, *, failures=0, failure_message="", black=False):
    flags = [f"--project={engine}" for engine in engines]
    env = dict(os.environ, FORCE_COLOR="0")
    if black:
        env["KADR_CONTROL_BLACK"] = "1"
    else:
        env.pop("KADR_CONTROL_BLACK", None)
    command = [
        "node", "node_modules/@playwright/test/cli.js", "test", *map(str, files),
        "--grep", title, "--workers=1", "--retries=0", "--reporter=list", *flags,
    ]
    result = subprocess.run(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    print(result.stdout, end="", flush=True)
    if failures:
        if (
            result.returncode != 1
            or f"\n  {failures} failed\n" not in result.stdout
            or result.stdout.count(failure_message) < failures
        ):
            raise RuntimeError(f"Unexpected negative-control result for {files}")
    else:
        result.check_returncode()


def main():
    if not os.getenv("E2E_URL"):
        raise SystemExit("Set E2E_URL to the production preview shared by both variants.")
    generated = []
    controls = {}
    try:
        for key, original, transform in (
            ("picker", PICKER, with_picker_delay),
            ("canvas", EDITOR, with_canvas_control),
        ):
            before = subprocess.check_output(["git", "show", f"{BASELINE}:{original}"], text=True)
            for version, source in (("old", before), ("new", original.read_text())):
                output = original.with_name(f"qa-historical-control-{key}-{version}.spec.ts")
                with output.open("x", encoding="utf-8") as file:
                    generated.append(output)
                    file.write(transform(source))
                controls[key, version] = output

        run([PICKER, controls["picker", "new"]], PICKER_TITLE, WEBKIT)
        run([controls["picker", "old"]], PICKER_TITLE, WEBKIT, failures=1, failure_message="open for 21 s")
        run([EDITOR, controls["canvas", "new"]], EDITOR_TITLE, BOTH_ENGINES)
        run(
            [controls["canvas", "old"]], EDITOR_TITLE, BOTH_ENGINES,
            failures=2, failure_message="elementHandle.screenshot: Element is not attached to the DOM",
        )
        run(
            [controls["canvas", "new"]], EDITOR_TITLE, BOTH_ENGINES,
            failures=2, failure_message="Received:   0", black=True,
        )
    finally:
        for output in generated:
            output.unlink()


if __name__ == "__main__":
    main()
