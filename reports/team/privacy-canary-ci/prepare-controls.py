from pathlib import Path
from subprocess import check_output

spec = Path('e2e/qa-privacy-canary.spec.ts')
stock = check_output(['git', 'show', f'459ae77:{spec}'], text=True)
fixed = spec.read_text()
init = "  await page.goto('./');\n  await page.getByRole('button', { name: 'New project' }).click();"
control = "  // Observe real browser requests."
old_drain = '  const quiet = await Promise.all(pending);'
assert stock.count(old_drain) == 1
assert fixed.count(init) == 1 and fixed.count(control) == 1

old = stock.replace(old_drain, """  let timer: ReturnType<typeof setTimeout>;
  const quiet = await Promise.race([
    Promise.all(pending),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('original quiet header drain still pending after 2000ms')), 2000);
    }),
  ]).finally(() => clearTimeout(timer));""")
late = fixed.replace(init, """  await page.addInitScript(() => {
    if (sessionStorage.getItem('privacy-late-control')) return;
    sessionStorage.setItem('privacy-late-control', '1');
    prompt('Private input before the native SW request');
  });
""" + init)
malformed = fixed.replace(init, """  await page.addInitScript(() => {
    if (sessionStorage.getItem('privacy-malformed-control')) return;
    sessionStorage.setItem('privacy-malformed-control', '1');
    void fetch(new URL('sw.js', location.href), { method: 'POST', body: 'not a SW bootstrap' }).catch(() => undefined);
  });
""" + init)
leak = fixed.replace(control, """  const quietTarget = new URL('.kadr-privacy-quiet', page.url());
  await context.addCookies([{ name: 'simulated-app-leak', value: PROJECT_MARK, domain: quietTarget.hostname, path: quietTarget.pathname }]);
  await page.evaluate(async ({ target, mark }) => {
    await fetch(target, { method: 'POST', body: mark });
  }, { target: quietTarget.href, mark: CAPTION_MARK });

""" + control)

for mode, content in [('old', old), ('late', late), ('malformed', malformed), ('leak', leak)]:
    target = spec.with_name(f'qa-privacy-probe-{mode}.spec.ts')
    with target.open('x') as out:
        out.write(content)
