"""Run paired Chromium download-teardown controls against one production build."""

import os
from pathlib import Path
import subprocess

SPEC = Path("e2e/qa-media-backup.spec.ts")
DRIVER = """  await withKadr(playwright, info, async (page, ctx) => {
    await newProject(page);
    await back(page);
    const name = await newest(page);
    const big = await saveBackup(page, info, name);
    let saving = false;
    let release: (() => void) | undefined;
    page.on('download', (download) => {
      const save = download.saveAs.bind(download);
      download.saveAs = async (filename) => {
        saving = true;
        await save(filename);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 6_000);
          release = () => { clearTimeout(timer); resolve(); };
        });
        saving = false;
      };
    });
    const close = ctx.close.bind(ctx);
    ctx.close = async (...args) => {
      try {
        expect(saving, 'context teardown reached while real saveAs was still pending').toBe(false);
      } finally {
        release?.();
        await close(...args);
      }
    };
"""


def reduced_case(source, double_tap_marker):
    target = source.index("test('backup edges:")
    start = source.index("  await withKadr(playwright, info, async (page) => {", target)
    double_tap = source.index(double_tap_marker, start)
    return source[:start] + DRIVER + source[double_tap:]


def main():
    if not os.getenv("E2E_URL"):
        raise SystemExit("Set E2E_URL to one production preview shared by both variants.")
    baseline = subprocess.check_output(["git", "show", f"7b16adf:{SPEC}"], text=True)
    generated = []
    try:
        for version, source, marker in (
            ("old", baseline, "    // A double tap on"),
            ("new", SPEC.read_text(), "    // The single-flight test"),
        ):
            dest = SPEC.with_name(f"qa-historical-backup-save-{version}.spec.ts")
            with dest.open("x", encoding="utf-8") as output:
                generated.append(dest)
                output.write(reduced_case(source, marker))

        for old, variant in zip((True, False), generated, strict=True):
            command = [
                "node", "node_modules/@playwright/test/cli.js", "test", str(variant),
                "--grep", "backup edges:", "--project=android-chromium", "--workers=1", "--retries=0",
            ]
            result = subprocess.run(command, capture_output=True, text=True)
            print(result.stdout, result.stderr, sep="", end="", flush=True)
            if old:
                message = "context teardown reached while real saveAs was still pending"
                if result.returncode != 1 or message not in result.stdout:
                    raise RuntimeError("The old test did not fail on the controlled saveAs tail.")
            else:
                result.check_returncode()
    finally:
        for variant in generated:
            variant.unlink()


if __name__ == "__main__":
    main()
