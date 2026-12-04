import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { noReserve, noReservePlugin, patientProbe, releaseFrameCopy } from './no-reserve';

const target = join(import.meta.dirname, '..', 'node_modules', 'mediabunny', 'dist', 'modules', 'src', 'target.js'); // what the app bundles

describe('no 4 GiB reservation in mediabunny (docs/12 §1.3 item 14)', () => {
  it('turns off the resizable buffer in the installed mediabunny', () => {
    const code = readFileSync(target, 'utf8');
    expect(code).toContain('maxByteLength: ARRAY_BUFFER_MAX_SIZE'); // what is being avoided is still there
    const out = noReservePlugin.transform(code, target)?.code ?? '';
    expect(out).toContain('this._supportsResize = false;');
    expect(out).not.toMatch(/_supportsResize = 'resize' in/);
  });
  it('leaves other files alone and fails loudly when the line is gone', () => {
    expect(noReservePlugin.transform('x', '/node_modules/mediabunny/dist/modules/src/output.js')).toBeNull();
    expect(() => noReserve('class BufferTarget {}')).toThrow(/mediabunny BufferTarget changed/);
  });
});

describe('mediabunny encoder delay probe', () => {
  const config = { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 44100, bitrate: 160000 };
  const makeProbe = ({ decodedSampleRate, hasDecoder = true, emitsImpulse = true }: {
    decodedSampleRate?: number;
    hasDecoder?: boolean;
    emitsImpulse?: boolean;
  } = {}) => {
    const source = readFileSync('node_modules/mediabunny/dist/modules/src/media-source.js', 'utf8');
    const start = source.indexOf('const audioEncoderPrimingShiftPromises');
    const end = source.indexOf('const fixAudioDecoderConfig', start);
    const line = 'return await detectAudioEncoderPrimingShift(this.encodingConfig.codec, encoderConfig.codec);';
    let encodedSampleRate = config.sampleRate;
    const configure = vi.fn((options: typeof config) => { encodedSampleRate = options.sampleRate; });
    const finishEncoder = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const finishDecoder = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const createDecoder = vi.fn();
    const encoderClosed = vi.fn();
    const decoderClosed = vi.fn();
    class Encoder {
      state = 'configured';
      constructor(private readonly io: { output(chunk: object, meta: object): void }) {}
      configure(options: typeof config) { configure(options); }
      encode() {}
      async flush() {
        await finishEncoder();
        this.io.output({ timestamp: 0 }, { decoderConfig: {} });
      }
      close() { encoderClosed(); this.state = 'closed'; }
    }
    class Decoder {
      state = 'configured';
      constructor(private readonly io: { output(data: object): void }) { createDecoder(); }
      configure() {}
      decode() {}
      async flush() {
        await finishDecoder();
        const sampleRate = decodedSampleRate ?? encodedSampleRate;
        this.io.output({
          numberOfFrames: 8192,
          sampleRate,
          copyTo: (values: Float32Array) => {
            if (emitsImpulse) values[(4096 + 2112) * sampleRate / encodedSampleRate] = 1;
          },
          close() {},
        });
      }
      close() { decoderClosed(); this.state = 'closed'; }
    }
    const body = patientProbe(`${source.slice(start, end)}\nreturn async function(encoderConfig) { ${line} }`);
    const run = new Function(
      'AudioEncoder', 'AudioDecoder', 'AudioData', 'isWebKit', 'assert', 'fixAudioDecoderConfig', 'getAudioEncoderConfigExtension', body,
    )(Encoder, hasDecoder ? Decoder : undefined, class { close() {} }, () => false, (value: unknown) => expect(value).toBeTruthy(), () => {}, () => ({})) as
      (this: { encodingConfig: { codec: string } }, encoderConfig: typeof config) => Promise<number>;
    return {
      run: (options = config, codec = 'aac') => run.call({ encodingConfig: { codec } }, options),
      configure, createDecoder, finishEncoder, finishDecoder, encoderClosed, decoderClosed,
    };
  };

  it('retries a transient rejection and caches the result for that AAC configuration', async () => {
    const { run, configure } = makeProbe();
    configure.mockImplementationOnce(() => { throw new Error('configure failed'); });
    await expect(run()).resolves.toBe(2112);
    expect(configure.mock.calls).toEqual([[config], [config]]);
    await expect(run()).resolves.toBe(2112);
    expect(configure).toHaveBeenCalledTimes(2);
    const mono = { ...config, numberOfChannels: 1, sampleRate: 48000, bitrate: 128000 };
    await expect(run(mono)).resolves.toBe(2112);
    expect(configure).toHaveBeenLastCalledWith(mono);
    expect(configure).toHaveBeenCalledTimes(3);
  });

  it('converts an encoder-resampled impulse back to input samples', async () => {
    await expect(makeProbe({ decodedSampleRate: 22050 }).run()).resolves.toBe(2112);
  });

  it('gives up after two rejections and retries calibration on the next export', async () => {
    const { run, configure } = makeProbe();
    const refuse = () => { throw new Error('encoder unavailable'); };
    configure.mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    await expect(run()).rejects.toThrow('Could not measure AAC audio timing');
    expect(configure).toHaveBeenCalledTimes(2);
    await expect(run()).resolves.toBe(2112);
    expect(configure).toHaveBeenCalledTimes(3);
  });

  it('closes the encoder when the decoder constructor throws synchronously', async () => {
    const { run, createDecoder, configure, encoderClosed, decoderClosed } = makeProbe();
    createDecoder.mockImplementationOnce(() => { throw new Error('decoder unavailable'); });
    await expect(run()).resolves.toBe(2112);
    expect(configure).toHaveBeenCalledTimes(1);
    expect(encoderClosed).toHaveBeenCalledTimes(2);
    expect(decoderClosed).toHaveBeenCalledTimes(1);
  });

  it('preserves the zero fallback for other codecs', async () => {
    const { run, configure } = makeProbe();
    configure.mockImplementation(() => { throw new Error('encoder unavailable'); });
    await expect(run({ ...config, codec: 'opus' }, 'opus')).resolves.toBe(0);
    expect(configure).toHaveBeenCalledTimes(2);
  });

  it('reports an incompatible browser without allocating any AAC probe codecs', async () => {
    const { run, configure, encoderClosed } = makeProbe({ hasDecoder: false });
    await expect(run()).rejects.toThrow('This browser cannot measure AAC audio timing');
    expect(configure).not.toHaveBeenCalled();
    expect(encoderClosed).not.toHaveBeenCalled();
  });

  it('reports an unsupported AAC decoder configuration through the same browser message', async () => {
    const { run, createDecoder, encoderClosed } = makeProbe();
    createDecoder.mockImplementation(() => { throw new DOMException('AAC unavailable', 'NotSupportedError'); });
    await expect(run()).rejects.toMatchObject({
      message: expect.stringContaining('This browser cannot measure AAC audio timing'),
      vars: { error: 'AAC unavailable' },
    });
    expect(encoderClosed).toHaveBeenCalledTimes(2);
  });

  it('rejects a decoder that only returns silence for the calibration impulse', async () => {
    await expect(makeProbe({ emitsImpulse: false }).run()).rejects.toMatchObject({
      vars: { error: 'AAC calibration impulse was not decoded' },
    });
  });

  it.each(['finishEncoder', 'finishDecoder'] as const)('retries a stalled %s on the same first export', async (stage) => {
    vi.useFakeTimers();
    try {
      const { run, configure, [stage]: finish, encoderClosed, decoderClosed } = makeProbe();
      finish.mockImplementationOnce(() => new Promise(() => {}));
      const first = run();
      const concurrent = run();
      await vi.advanceTimersByTimeAsync(2500);
      expect(configure).toHaveBeenCalledTimes(2);
      await expect(Promise.all([first, concurrent])).resolves.toEqual([2112, 2112]);
      expect(encoderClosed).toHaveBeenCalledTimes(2);
      expect(decoderClosed).toHaveBeenCalledTimes(2);
      await expect(run()).resolves.toBe(2112);
      expect(configure).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects both stalled exports within their shared deadline and recalibrates on the next export', async () => {
    vi.useFakeTimers();
    try {
      const { run, configure, finishEncoder, encoderClosed, decoderClosed } = makeProbe();
      const stall = () => new Promise<void>(() => {});
      finishEncoder.mockImplementationOnce(stall).mockImplementationOnce(stall);
      const outcomes = Promise.allSettled([run(), run()]);
      await vi.advanceTimersByTimeAsync(4999);
      expect(configure).toHaveBeenCalledTimes(2);
      expect(encoderClosed).toHaveBeenCalledTimes(1);
      expect(decoderClosed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      for (const outcome of await outcomes) {
        expect(outcome).toMatchObject({
          status: 'rejected',
          reason: { message: expect.stringContaining('Could not measure AAC audio timing'), cause: expect.any(Error) },
        });
      }
      expect(encoderClosed).toHaveBeenCalledTimes(2);
      expect(decoderClosed).toHaveBeenCalledTimes(2);
      await expect(run()).resolves.toBe(2112);
      expect(configure).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the build when the library changes that line', () => {
    expect(() => patientProbe('const s = 0;')).toThrow(/encoder delay probe changed/);
  });
  it('reaches the real file of the installed version', () => {
    const real = readFileSync('node_modules/mediabunny/dist/modules/src/media-source.js', 'utf8');
    expect(noReservePlugin.transform(real, '/x/node_modules/mediabunny/dist/modules/src/media-source.js')?.code).toContain('Kadr: scripts/no-reserve.ts');
  });
});

describe('mediabunny frame-copy canvas on Chromium for Android (SW-B-6)', () => {
  const file = '/x/node_modules/mediabunny/dist/modules/src/media-sink.js';
  it('lets the canvas go when a video decoder closes, in the installed version', () => {
    const real = readFileSync('node_modules/mediabunny/dist/modules/src/media-sink.js', 'utf8');
    expect(real).toContain('this.frameCopyContext = context;'); // what is being let go is still made
    const out = noReservePlugin.transform(real, file)?.code ?? '';
    const close = out.slice(out.indexOf('this.sampleQueue.length = 0;', out.indexOf('class VideoDecoderWrapper')), out.indexOf('let mergerWorkerUrl = null;'));
    expect(close).toContain('this.frameCopyContext.canvas.width = 0; this.frameCopyContext.canvas.height = 0; this.frameCopyContext = null;');
  });
  it('stops the build when the library changes the decoder', () => {
    expect(() => releaseFrameCopy('class VideoDecoderWrapper {}')).toThrow(/VideoDecoderWrapper changed/);
  });
});
