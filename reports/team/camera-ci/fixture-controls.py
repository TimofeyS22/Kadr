from pathlib import Path

spec = Path('e2e/qa-media-camera.spec.ts')
source = spec.read_text()
if 'if (info.status !== info.expectedStatus && !page.isClosed()) {' not in source:
    raise SystemExit('Missing fixture evidence hook')
source = source.replace('if (info.status !== info.expectedStatus && !page.isClosed()) {', 'if (!page.isClosed()) {')
source = source.replace("if (evidence) await info.attach('q27-recorder.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });", """if (evidence) {
      console.log('Q27-PROBE ' + JSON.stringify(evidence));
      await info.attach('q27-recorder.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
    }""")

key = '    osc.start();'
assert source.count(key) == 1
suspended = source.replace(key, key + '\n    if (opening === 3) await ctx.suspend();')
release_start = source.index('    const release = window.setInterval(')
release_end = source.index('    return s;', release_start)
leaky = source[:release_start] + source[release_end:]
key = "{ message: 'the camera tracks and synthetic microphone are released' }"
assert leaky.count(key) == 1
leaky = leaky.replace(key, "{ timeout: 2000, message: 'the camera tracks and synthetic microphone are released' }")
for mode, content in [('resume', suspended), ('leak', leaky)]:
    with spec.with_name(f'qa-camera-ci-{mode}-probe.spec.ts').open('x') as output:
        output.write(content)
