// mediabunny's BufferTarget reserves 4 GiB of address space per instance (a resizable ArrayBuffer with a 4 GiB
// maxByteLength, docs/12 §1.3 item 14), and its MP4 muxer makes one for itself in every output, whatever target the
// app passes. Kadr's own outputs write to MemoryTarget (src/engine/memTarget.ts); this build step makes the muxer's
// own BufferTarget grow plain ArrayBuffers instead (it holds only the small index box). If mediabunny changes the
// line, the build fails here rather than quietly reserving again.

const FILE = /[\\/]mediabunny[\\/]dist[\\/]modules[\\/]src[\\/]target\.js$/;
const RESIZE = /this\._supportsResize = 'resize' in new ArrayBuffer\(0\);/;

/** The source of mediabunny's target.js with BufferTarget's resizable buffer turned off. */
export function noReserve(code: string): string {
  if (!RESIZE.test(code)) throw new Error('mediabunny BufferTarget changed: check scripts/no-reserve.ts (docs/12 §1.3 item 14)');
  return code.replace(RESIZE, 'this._supportsResize = false; // Kadr: no 4 GiB reservation (scripts/no-reserve.ts)');
}

// Calibrate AAC against the configuration actually used to encode it. A mono probe can fail even when stereo
// encoding works. The bounded retry covers transient rejections and closes a probe whose flush never settles.
const MEDIA_SOURCE = /[\\/]mediabunny[\\/]dist[\\/]modules[\\/]src[\\/]media-source\.js$/;
const PROBE = 'await detectAudioEncoderPrimingShift(this.encodingConfig.codec, encoderConfig.codec)';
const DETECT = 'const detectAudioEncoderPrimingShift = (codec, codecString) => {';
const PROBE_MS = 5000;
const PREFIX_ENCODE = '\n    encoder.encode(audioData);\n    audioData.close();';

/** The source of mediabunny's media-source.js with bounded, configuration-specific AAC calibration. */
export function patientProbe(code: string): string {
  const start = code.indexOf(DETECT);
  const end = code.indexOf('/** Works around', start);
  if (!code.includes(PROBE) || !code.includes(PREFIX_ENCODE) || start < 0 || end < 0) {
    throw new Error('mediabunny encoder delay probe changed: check scripts/no-reserve.ts');
  }
  const original = code.slice(start, end);
  const wrapped = /promise = \(async \(\) => \{\n([\s\S]+?)\n    \}\)\(\);/.exec(original);
  if (!wrapped) throw new Error('mediabunny encoder delay probe changed: check scripts/no-reserve.ts');
  let measure = wrapped[1];
  for (const [before, after] of [
    ['const numberOfChannels = 1;', "const numberOfChannels = codec === 'aac' ? config.numberOfChannels : 1;"],
    ['const sampleRate = 48000;', "const sampleRate = codec === 'aac' ? config.sampleRate : 48000;"],
    ['const encoderConfig = {', "const encoderConfig = codec === 'aac' ? config : {"],
    ['        const encoder = new AudioEncoder({', `        let encoder, decoder;
        let abort;
        const stopped = new Promise((_, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
        });
        try {
            encoder = new AudioEncoder({`],
    ['        const decoder = new AudioDecoder({', '            decoder = new AudioDecoder({'],
    ['        try {\n            encoder.configure(encoderConfig);', '            encoder.configure(encoderConfig);'],
    ['            encoder.encode(audioData);\n            audioData.close();', `            try {
                encoder.encode(audioData);
            } finally {
                audioData.close();
            }`],
    ['let decodedFrames = 0;', 'let decodedFrames = 0;\n        let decodedSampleRate = sampleRate;'],
    ['const values = new Float32Array(audioData.numberOfFrames);', 'const values = new Float32Array(audioData.numberOfFrames);\n                decodedSampleRate = audioData.sampleRate;'],
    ['return peakIndex - impulseIndex + firstChunkTimestampInSamples;', 'return Math.round(peakIndex * sampleRate / decodedSampleRate) - impulseIndex + firstChunkTimestampInSamples;'],
    ['await encoder.flush();', 'await Promise.race([encoder.flush(), stopped]);'],
    ['audioData.copyTo(values, { planeIndex: 0, format });\n                audioData.close();', `try {
                    audioData.copyTo(values, { planeIndex: 0, format });
                } catch (error) {
                    codecError ??= error;
                    return;
                } finally {
                    audioData.close();
                }`],
    ['await decoder.flush();', 'await Promise.race([decoder.flush(), stopped]);\n            if (codecError) throw codecError;'],
    ['        finally {\n            if (encoder.state', "        finally {\n            signal.removeEventListener('abort', abort);\n            if (encoder && encoder.state"],
    ["if (decoder.state !== 'closed')", "if (decoder && decoder.state !== 'closed')"],
  ]) {
    if (!measure.includes(before)) throw new Error('mediabunny encoder delay probe changed: check scripts/no-reserve.ts');
    measure = measure.replace(before, after);
  }
  const detector = `const measureAudioEncoderPrimingShift = async (codec, config, signal) => {
    const codecString = config.codec;
${measure}
};
const detectAudioEncoderPrimingShift = (codec, config) => {
    const key = codec === 'aac' ? JSON.stringify(config) : config.codec;
    let promise = audioEncoderPrimingShiftPromises.get(key);
    if (!promise) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('Audio encoder calibration timed out')), ${PROBE_MS});
        const measure = () => measureAudioEncoderPrimingShift(codec, config, controller.signal);
        promise = measure().catch((error) => {
            if (controller.signal.aborted) throw error;
            return measure();
        }).finally(() => clearTimeout(timer));
        audioEncoderPrimingShiftPromises.set(key, promise);
        promise.catch(() => audioEncoderPrimingShiftPromises.delete(key));
    }
    return promise;
};
`;
  return (code.slice(0, start) + detector + code.slice(end))
    .replace(PROBE, 'await detectAudioEncoderPrimingShift(this.encodingConfig.codec, encoderConfig).catch(() => 0) /* Kadr: scripts/no-reserve.ts */')
    .replace(PREFIX_ENCODE, `
    try {
        encoder.encode(audioData);
    } finally {
        audioData.close();
    }`);
}

// On Chromium for Android, mediabunny copies every decoded frame through a 2D canvas of its own (copyFrameIfNeeded, one
// a video decoder) and never lets it go: a closed decoder left a 1280×720 canvas with its pixels to the garbage collector,
// ~20 MP a round of the V-169 test (SW-B-6). Closing the decoder now makes that canvas empty and forgets it.
const MEDIA_SINK = /[\\/]mediabunny[\\/]dist[\\/]modules[\\/]src[\\/]media-sink\.js$/;
const DECODER_CLOSE_END = /(this\.sampleQueue\.length = 0;\s*\n)(\s*\}\s*\n\}\s*\nlet mergerWorkerUrl = null;)/;

/** The source of mediabunny's media-sink.js with the video decoder's frame-copy canvas released when it closes. */
export function releaseFrameCopy(code: string): string {
  if (!DECODER_CLOSE_END.test(code) || !code.includes('this.frameCopyContext = context;')) {
    throw new Error('mediabunny VideoDecoderWrapper changed: check scripts/no-reserve.ts (SW-B-6)');
  }
  return code.replace(DECODER_CLOSE_END, '$1        if (this.frameCopyContext) { this.frameCopyContext.canvas.width = 0; this.frameCopyContext.canvas.height = 0; this.frameCopyContext = null; } // Kadr: scripts/no-reserve.ts (SW-B-6)\n$2');
}

/** For Vite and its dependency pre-bundling (Rolldown): the same transforms. */
export const noReservePlugin = {
  name: 'kadr-no-reserve',
  transform(code: string, id: string) {
    if (FILE.test(id)) return { code: noReserve(code), map: null };
    if (MEDIA_SINK.test(id)) return { code: releaseFrameCopy(code), map: null };
    return MEDIA_SOURCE.test(id) ? { code: patientProbe(code), map: null } : null;
  },
};
