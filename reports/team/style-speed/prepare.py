"""Prepare exact source snapshots and matching read-only dependencies for a styles A/B."""
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parents[3]
out = root / 'test-results/style-speed'
revisions = {'base': '486f7fb', 'candidate': 'a0b233b'}

if len(sys.argv) != 3:
    raise SystemExit('usage: prepare.py BASE_NODE_MODULES CANDIDATE_NODE_MODULES')

for (label, revision), modules in zip(revisions.items(), sys.argv[1:]):
    archive = out / label
    archive.mkdir(parents=True)
    sha = subprocess.check_output(['git', 'rev-parse', revision], cwd=root, text=True).strip()
    with subprocess.Popen(['git', 'archive', sha], cwd=root, stdout=subprocess.PIPE) as source:
        subprocess.run(['tar', '-xf', '-', '-C', archive], stdin=source.stdout, check=True)
        if source.wait() != 0:
            raise SystemExit(f'git archive failed for {sha}')
    (archive / '.revision').write_text(sha + '\n')

    # Keep tool-created caches in this snapshot. Dependencies themselves are shared read-only.
    linked = archive / 'node_modules'
    linked.mkdir()
    source_modules = Path(modules).resolve(strict=True)
    for dependency in sorted(source_modules.iterdir()):
        if not dependency.name.startswith('.') or dependency.name == '.bin':
            (linked / dependency.name).symlink_to(dependency)

    spec = archive / 'e2e/qa-speed.spec.ts'
    text = spec.read_text()
    start = "  await page.goto('./?styles');"
    measured = '  const r = await page.evaluate(() => (window as unknown as { __kadrStyles: StylesReport }).__kadrStyles);'
    assert text.count(start) == text.count(measured) == 1
    text = text.replace(start, """  const loadBefore = os.loadavg();
  console.log(`styles load before navigation: ${loadBefore.join('/')}`);
  if (loadBefore[0] >= 4) throw new Error('The host load reached the quiet limit before the styles measurement');
""" + start)
    text = text.replace(measured, measured + """
  const loadAfter = os.loadavg();
  const browser = page.context().browser();
  const rendering = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    const renderer = info ? gl?.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return { webgl2: !!gl, renderer };
  });
  console.log(`styles load: ${loadBefore.join('/')} → ${loadAfter.join('/')}, Chromium ${browser?.version()}`);
  await info.attach('styles measurements', {
    body: JSON.stringify({ ...r, loadBefore, loadAfter, browserVersion: browser?.version(), rendering }, null, 2),
    contentType: 'application/json',
  });""")
    spec.write_text(text)
    print(f'{label}: {sha} at {archive}')
