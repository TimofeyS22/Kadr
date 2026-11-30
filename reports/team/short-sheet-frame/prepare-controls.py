from pathlib import Path
from subprocess import check_output

spec = Path('e2e/qa-chetko-screens.spec.ts')
stock = check_output(['git', 'show', f'a0b233b:{spec}'], text=True)
fixed = spec.read_text()
curve = "  await panel(page).getByRole('radio', { name: 'Кривая' }).click();"
normal = "  await panel(page).getByRole('radio', { name: 'Обычная' }).click();"
test = "the frame does not jump while it is open', async ({ page }) => {"
setup = """
  page.on('console', (msg) => { if (msg.text().startsWith('SHEET-PROBE ')) console.log(msg.text()); });
  await page.addInitScript(() => {
    const NativeObserver = window.ResizeObserver;
    let pending: (() => void) | undefined;
    let released = false;
    const record = (event: string, sheet: Element) => {
      const editor = sheet.closest('.ck-editor')!;
      console.log('SHEET-PROBE ' + JSON.stringify({
        event,
        panel: sheet.getBoundingClientRect().height,
        reservation: getComputedStyle(editor).paddingBottom,
        frame: editor.querySelector('.preview')!.getBoundingClientRect().height,
      }));
    };
    const release = (reason: string) => {
      if (!pending) return;
      const fit = pending;
      pending = undefined;
      released = true;
      // Flush the delayed fit before Normal can replace the curve DOM.
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = (callback) => { callback(performance.now()); return 0; };
      try { fit(); } finally { window.requestAnimationFrame = raf; }
      record(reason, document.querySelector('.sheet')!);
    };
    window.ResizeObserver = class extends NativeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          const sheet = entries.find(({ target }) => target.matches('.sheet[aria-label="Скорость"]'))?.target;
          if (!released && sheet?.querySelector('[role="radio"][aria-checked="true"]')?.textContent === 'Кривая') {
            if (!pending) {
              record('curve DOM, reservation still pending', sheet);
              setTimeout(() => release('delayed observer delivered while Curve remains selected'), 1500);
            }
            pending = () => callback(entries, observer);
            return;
          }
          callback(entries, observer);
        });
      }
    };
    addEventListener('click', (event) => {
      if ((event.target as Element).closest('[role="radio"]')?.textContent === 'Обычная') {
        release('delayed observer delivered on Normal click before React');
      }
    }, true);
  });
"""
jump = """
  await page.locator('.preview').evaluate((element) => {
    const frame = element as HTMLElement;
    frame.style.height = (frame.getBoundingClientRect().height - 6) + 'px';
  });"""

for mode, text in [('old-lagged', stock), ('new-lagged', fixed), ('new-frame-jump', fixed)]:
    assert text.count(test) == 1
    assert text.count(curve) == 1
    assert text.count(normal) == 1
    if mode.endswith('-lagged'):
        text = text.replace(test, test + setup)
    else:
        text = text.replace(normal, normal + jump)
    spec.with_name(f'qa-chetko-sheet-probe-{mode}.spec.ts').write_text(text)
