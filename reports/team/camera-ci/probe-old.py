from pathlib import Path
import subprocess
import sys

spec = Path('e2e/qa-media-camera.spec.ts')
source = subprocess.check_output(['git', 'show', f'3bf86a3:{spec}'], text=True)

def insert(old, after):
    global source
    assert source.count(old) == 1, old
    source = source.replace(old, old + after)

start = source.index('let privateCheck:')
source = source[:start] + """declare global {
  interface Window {
    q27Probe: {
      openings: { paints: number; audio: AudioContext; tracks: MediaStreamTrack[] }[];
      presented: number[];
      recorders: { opening: number; begin: number; paints: number; presented: number; audio: string; tracks: string[]; events: unknown[] }[];
    };
  }
}

function mediaProbe() {
  const p: Window['q27Probe'] = window.q27Probe = { openings: [], presented: [], recorders: [] };
  const frame = HTMLVideoElement.prototype.requestVideoFrameCallback;
  if (frame) {
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      if (!this.matches('.camera-video')) return frame.call(this, callback);
      const i = p.openings.length - 1;
      return frame.call(this, (now, metadata) => {
        p.presented[i] = (p.presented[i] ?? 0) + 1;
        callback(now, metadata);
      });
    };
  }
  const RealRecorder = window.MediaRecorder;
  window.MediaRecorder = class extends RealRecorder {
    constructor(input: MediaStream, options: MediaRecorderOptions) {
      super(input, options);
      const opening = p.openings.length - 1;
      const source = p.openings[opening];
      const log = { opening, begin: performance.now(), paints: source.paints, presented: p.presented[opening] ?? 0,
        audio: source.audio.state, tracks: input.getTracks().map((t) => `${t.kind}:${t.readyState}:${t.muted}:${source.tracks.includes(t)}`),
        events: [] as unknown[],
      };
      p.recorders.push(log);
      const add = (event: string, data: unknown) => {
        log.events.push({ event, data, ms: Math.round(performance.now() - log.begin), paints: source.paints,
          presented: p.presented[opening] ?? 0, audio: source.audio.state, audioTime: source.audio.currentTime,
          video: document.querySelector<HTMLVideoElement>('.camera-video')?.videoWidth ?? 0,
        });
      };
      this.addEventListener('start', () => add('start', this.mimeType));
      this.addEventListener('dataavailable', (event) => add('data', (event as BlobEvent).data.size));
      this.addEventListener('error', (event) => add('error', String((event as Event & { error?: unknown }).error ?? event.type)));
      this.addEventListener('stop', () => add('stop', this.state));
      const stop = this.stop.bind(this);
      this.stop = () => { add('stop-call', this.state); stop(); };
    }
  };
}

""" + source[start:]
insert("    const opening = w.__opened++ % 4;", "\n    const stats = { paints: 0, audio: null as unknown as AudioContext, tracks: [] as MediaStreamTrack[] };")
insert("    const draw = () => {", "\n      stats.paints++;")
insert("    const ctx = new AudioContext();", "\n    stats.audio = ctx;")
insert("    w.__tracks.push(...s.getTracks());", "\n    stats.tracks = s.getTracks();\n    window.q27Probe.openings.push(stats);")
insert("  privateCheck = await watch(page);", "\n  await page.addInitScript(mediaProbe);")
source = source.replace("test.afterEach(async ({ page }) => {", """test.afterEach(async ({ page }, info) => {
  const stats = await page.evaluate(() => ({
    openings: window.q27Probe.openings.map(({ paints, audio, tracks }) => ({ paints, audio: audio.state, tracks: tracks.map((tr) => tr.readyState) })),
    recorders: window.q27Probe.recorders,
    alerts: [...document.querySelectorAll('.camera [role="alert"]')].map((element) => element.textContent),
  }));
  console.log('Q27-PROBE ' + JSON.stringify(stats));
  await info.attach('q27-probe.json', { body: JSON.stringify(stats, null, 2), contentType: 'application/json' });""")
target = Path('e2e/qa-media-camera-probe.spec.ts')
if len(sys.argv) > 1 and sys.argv[1] == 'suspend':
    insert("    osc.start();", "\n    if (opening === 3) await ctx.suspend();")
    target = Path('e2e/qa-media-camera-suspended-probe.spec.ts')
with target.open('x') as output:
    output.write(source)
