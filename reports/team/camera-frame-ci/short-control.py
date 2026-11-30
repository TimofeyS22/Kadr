"""Generate a disposable test that stops the real WebKit recorder before the user's Stop."""
from pathlib import Path

observer = Path('e2e/qa-camera-frame-evidence.ts').read_text()
key = "      this.start = (ms) => { note('start called'); start(ms); };"
replace = """      this.start = (ms) => {
        note('start called');
        start(ms);
        window.setTimeout(() => { if (this.state === 'recording') this.stop(); }, 2050);
      };"""
assert observer.count(key) == 1
with Path('e2e/qa-camera-frame-control-evidence.ts').open('x') as file:
    file.write(observer.replace(key, replace))
spec = Path('e2e/editor.spec.ts').read_text()
with Path('e2e/qa-camera-frame-short-control.spec.ts').open('x') as file:
    file.write(spec.replace("'./qa-camera-frame-evidence'", "'./qa-camera-frame-control-evidence'"))
