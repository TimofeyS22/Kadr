from pathlib import Path
import subprocess
import sys

early = "--early-stop" in sys.argv

original = Path('e2e/editor.spec.ts')
source = subprocess.check_output(['git', 'show', f'02f663d:{original}'], text=True)
start = source.index("test('a camera take is the same in the preview")
end = source.index('// ---------- QA docs/11 §3.6', start)
test = source[start:end]
raw = Path('e2e/qa-media-camera-audio.spec.ts').read_text()
raw = raw[raw.index('async function rawTake('):raw.index('function checkTone(')]

def replace(old, new):
    global test
    assert test.count(old) == 1, old
    test = test.replace(old, new)

probe = """type CameraFrameProbe = {
  context?: AudioContext; paints: number; source?: MediaStream; chunks: Blob[]; events: unknown[];
};
declare global { interface Window { cameraFrameProbe: CameraFrameProbe } }

function observeCameraFrames(early: boolean) {
  const probe: CameraFrameProbe = window.cameraFrameProbe = { paints: 0, chunks: [], events: [] };
  const NativeRecorder = window.MediaRecorder;
  window.MediaRecorder = class extends NativeRecorder {
    constructor(input: MediaStream, options?: MediaRecorderOptions) {
      super(input, options);
      const add = (event: string, data?: unknown) => {
        const v = document.querySelector<HTMLVideoElement>('.camera-video');
        probe.events.push({ event, at: performance.now(), data, sourcePaints: probe.paints, audio: probe.context?.state,
          audioTime: probe.context?.currentTime, previewTime: v?.currentTime, previewFrames: v?.getVideoPlaybackQuality?.().totalVideoFrames,
          tracks: input.getTracks().map((track) => ({ kind: track.kind, readyState: track.readyState, muted: track.muted,
            sourceTrack: probe.source?.getTracks().includes(track) })),
        });
      };
      add('input', this.mimeType);
      const start = this.start.bind(this), stop = this.stop.bind(this);
      this.start = (delay) => { add('start called', delay); start(delay); };
      this.stop = () => { add('stop called'); stop(); };
      this.addEventListener('start', () => add('start', this.mimeType));
      this.addEventListener('stop', () => add('stop', this.state));
      this.addEventListener('error', (e) => add('error', String((e as Event & { error?: unknown }).error)));
      this.addEventListener('dataavailable', ({ data, timecode }) => {
        add('data', { size: data.size, timecode, type: data.type });
        if (data.size) {
          probe.chunks.push(data);
          if (early && probe.chunks.length === 1) {
            add('control stop after first payload');
            this.stop();
          }
        }
      });
    }
  };
}

"""
replace("  await page.addInitScript(() => localStorage.setItem('kadr.iosVideoTip.v3', '1'));",
        "  await page.addInitScript(() => localStorage.setItem('kadr.iosVideoTip.v3', '1'));\n  await page.addInitScript(observeCameraFrames, EARLY_PROBE);")
replace("      const draw = () => {", "      const draw = () => {\n        window.cameraFrameProbe.paints++;")
replace("      const ctx = new AudioContext();", "      const ctx = new AudioContext();\n      window.cameraFrameProbe.context = ctx;")
replace("      w.__tracks.push(...s.getTracks());", "      w.__tracks.push(...s.getTracks());\n      window.cameraFrameProbe.source = s;")
key="  await expect(page.locator('.tl-row.main .clip-video')).toHaveCount(1, { timeout: 30_000 });"
replace(key,key+"""
  const report = await page.evaluate(() => ({
    events: window.cameraFrameProbe.events,
    clip: document.querySelector('.tl-row.main .clip-video')?.getAttribute('aria-label'),
    duration: document.querySelector<HTMLInputElement>('.tl-position')?.max,
  }));
  console.log('CAMERA-FRAME-PROBE ' + JSON.stringify(report));
  fs.writeFileSync(info.outputPath('recorder-events.json'), JSON.stringify(report, null, 2));
  const stored = await rawTake(page);
  fs.writeFileSync(info.outputPath('stored-take.mp4'), Buffer.from(stored.data, 'base64'));
  const captured = await page.evaluate(async () => {
    const chunks = window.cameraFrameProbe.chunks;
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob(chunks, { type: 'application/octet-stream' }));
    });
  }).catch((error) => { console.log('Native blob copy:', String(error)); return ''; });
  if (captured) fs.writeFileSync(info.outputPath('native-take.mp4'), Buffer.from(captured, 'base64'));
""")
target = original.with_name('qa-camera-frame-early-probe.spec.ts' if early else 'qa-camera-frame-probe.spec.ts')
with target.open('x') as file:
    file.write(source[:start] + probe + raw + test.replace("EARLY_PROBE", "true" if early else "false") + source[end:])
