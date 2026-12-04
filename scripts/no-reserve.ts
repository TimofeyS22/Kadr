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
// encoding works. Leave time to retry a stalled AAC probe and require a measured shift before muxing AAC.
const MEDIA_SOURCE = /[\\/]mediabunny[\\/]dist[\\/]modules[\\/]src[\\/]media-source\.js$/;
const PROBE = 'await detectAudioEncoderPrimingShift(this.encodingConfig.codec, encoderConfig.codec)';
const DETECT = 'const detectAudioEncoderPrimingShift = (codec, codecString) => {';
const PROBE_MS = 5000;
const AAC_FIRST_ATTEMPT_MS = PROBE_MS / 2;
const AAC_PROBE_FAILED = 'Could not measure AAC audio timing. Try exporting again.';
const AAC_PROBE_UNSUPPORTED = 'This browser cannot measure AAC audio timing. Back up the project and restore it in another browser to export.';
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
    ['await encoder.flush();', 'await Promise.race([encoder.flush(), stopped]);\n            if (codecError) throw codecError;'],
    ['audioData.copyTo(values, { planeIndex: 0, format });\n                audioData.close();', `try {
                    audioData.copyTo(values, { planeIndex: 0, format });
                } catch (error) {
                    codecError ??= error;
                    return;
                } finally {
                    audioData.close();
                }`],
    ['await decoder.flush();', 'await Promise.race([decoder.flush(), stopped]);\n            if (codecError) throw codecError;'],
    ['assert(peakIndex !== null);', `assert(peakIndex !== null);
        if (codec === 'aac' && !(peakValue > 0)) throw new Error('AAC calibration impulse was not decoded');`],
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
const detectAudioEncoderPrimingShift = async (codec, config) => {
    const aac = codec === 'aac';
    if (aac && typeof AudioDecoder !== 'function') {
        throw new Error(${JSON.stringify(AAC_PROBE_UNSUPPORTED)});
    }
    const key = aac ? JSON.stringify(config) : config.codec;
    let promise = audioEncoderPrimingShiftPromises.get(key);
    if (!promise) {
        const deadline = performance.now() + ${PROBE_MS};
        const attempt = async (limit) => {
            const remaining = Math.min(limit, deadline - performance.now());
            if (remaining <= 0) throw new Error('Audio encoder calibration timed out');
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(new Error('Audio encoder calibration timed out')), remaining);
            try {
                return await measureAudioEncoderPrimingShift(codec, config, controller.signal);
            } finally {
                clearTimeout(timer);
            }
        };
        // A timed-out AAC attempt has closed both codecs by the time the retry starts.
        promise = attempt(aac ? ${AAC_FIRST_ATTEMPT_MS} : ${PROBE_MS}).catch(() => attempt(${PROBE_MS}));
        audioEncoderPrimingShiftPromises.set(key, promise);
        promise.catch(() => audioEncoderPrimingShiftPromises.delete(key));
    }
    try {
        return await promise;
    } catch (error) {
        if (!aac) return 0;
        const message = error?.name === 'NotSupportedError'
            ? ${JSON.stringify(AAC_PROBE_UNSUPPORTED)}
            : ${JSON.stringify(AAC_PROBE_FAILED)};
        const failure = new Error(message, { cause: error });
        failure.vars = { error: error instanceof Error ? error.message : String(error) };
        throw failure;
    }
};
`;
  return (code.slice(0, start) + detector + code.slice(end))
    .replace(PROBE, 'await detectAudioEncoderPrimingShift(this.encodingConfig.codec, encoderConfig) /* Kadr: scripts/no-reserve.ts */')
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
