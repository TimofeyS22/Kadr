import { AudioBufferSource, EncodedPacketSink, IsobmffInputFormat, Output, WavOutputFormat, type Input, type InputAudioTrack } from 'mediabunny';
import { within } from '../lib/limits';
import { attachAacOriginal, MAX_AAC_SOURCE_BYTES } from './aacOriginal';
import { ExportBlobTarget } from './memTarget';

const ACCESS_UNIT_FRAMES = 1024;
const MAX_PCM_BYTES = 16 * 1024 ** 2;
const MAX_QUEUED_PACKETS = 64;
const DECODE_LOOKAHEAD = 8;
const DECODE_TIMEOUT_MS = 15_000;

function isAacLc(config: AudioDecoderConfig): boolean {
  const { description, sampleRate, numberOfChannels } = config;
  const frequency = sampleRate === 48000 ? 3 : sampleRate === 44100 ? 4 : -1;
  if (config.codec !== 'mp4a.40.2' || !(description instanceof Uint8Array)
    || frequency < 0 || ![1, 2].includes(numberOfChannels)) return false;
  // AAC-LC, explicit channel layout, 1024 frames, without extensions other than an absent-SBR marker.
  return description[0] === 16 + (frequency >> 1)
    && description[1] === ((frequency & 1) * 128 + numberOfChannels * 8)
    && (description.length === 2 || (description.length === 5 && description[2] === 0x56 && description[3] === 0xe5 && description[4] === 0));
}

function integerFrame(time: number, rate: number): number {
  const frames = time * rate;
  const integer = Math.round(frames);
  return Number.isSafeInteger(integer) && Math.abs(frames - integer) <= 1e-6 ? integer : NaN;
}

async function stretchedSlots(track: InputAudioTrack, rate: number, last: number) {
  const slots: { start: number; frames: number }[] = [];
  let previous: (typeof slots)[number] | undefined;
  let stretched = false;
  for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) {
    const start = integerFrame(packet.timestamp, rate), frames = integerFrame(packet.duration, rate);
    if (!Number.isFinite(start) || !(frames > 0) || start + frames > last) return;
    if (previous) {
      if (start !== previous.start + previous.frames || previous.frames % ACCESS_UNIT_FRAMES !== 0) return;
      stretched ||= previous.frames > ACCESS_UNIT_FRAMES;
    } else if (start > 0 || start < -rate / 10) return;
    previous = { start, frames };
    slots.push(previous);
  }
  if (stretched && previous && previous.frames <= ACCESS_UNIT_FRAMES && previous.start + previous.frames === last) return slots;
}

async function decodeSlots(track: InputAudioTrack, config: AudioDecoderConfig, slots: NonNullable<Awaited<ReturnType<typeof stretchedSlots>>>, length: number) {
  const rate = config.sampleRate, count = config.numberOfChannels;
  const pcm = new AudioBuffer({ length, sampleRate: rate, numberOfChannels: count });
  const channels = Array.from({ length: count }, (_, c) => pcm.getChannelData(c));
  const scratch = new Float32Array(ACCESS_UNIT_FRAMES);
  let emitted = 0, queued = 0, failure: unknown;
  let waiting: { through: number; resolve: () => void } | undefined;
  const wake = () => {
    if (waiting && (failure || emitted >= waiting.through)) {
      waiting.resolve();
      waiting = undefined;
    }
  };
  const decoder = new AudioDecoder({
    error(error) { failure ??= error; wake(); },
    output(data) {
      try {
        const slot = slots[emitted];
        if (!slot || data.sampleRate !== rate || data.numberOfChannels !== count || data.numberOfFrames !== ACCESS_UNIT_FRAMES
          || Math.round(data.timestamp * rate / 1e6) !== emitted * ACCESS_UNIT_FRAMES) throw new Error('Unexpected AAC decoder output');
        emitted++;
        const begin = Math.max(0, slot.start);
        const offset = begin - slot.start;
        const frames = Math.min(slot.frames, ACCESS_UNIT_FRAMES) - offset;
        if (frames > 0) for (const [channel, samples] of channels.entries()) {
          data.copyTo(scratch, { planeIndex: channel, format: 'f32-planar' });
          samples.set(scratch.subarray(offset, offset + frames), begin);
        }
      } catch (error) {
        failure ??= error;
      } finally {
        data.close();
        wake();
      }
    },
  });
  const timedOut = () => { throw new Error('AAC import decoder timed out'); };
  const deadline = performance.now() + DECODE_TIMEOUT_MS;
  const remaining = () => {
    const ms = deadline - performance.now();
    if (ms <= 0) timedOut();
    return ms;
  };
  try {
    decoder.configure(config);
    for await (const packet of new EncodedPacketSink(track).packets()) {
      if (failure) throw failure;
      remaining();
      const slot = slots[queued];
      if (!slot || integerFrame(packet.timestamp, rate) !== slot.start || integerFrame(packet.duration, rate) !== slot.frames) {
        throw new Error('AAC packet does not match the container index');
      }
      // The decoder consumes one full AAC access unit. The original slot controls its placement in PCM.
      const unit = packet.clone({ timestamp: queued * ACCESS_UNIT_FRAMES / rate, duration: ACCESS_UNIT_FRAMES / rate });
      decoder.decode(unit.toEncodedAudioChunk());
      if (++queued - emitted >= MAX_QUEUED_PACKETS) {
        // Wait for outputs without flushing, which clears the overlap between AAC access units.
        const timeLeft = remaining();
        await within(new Promise<void>((resolve) => {
          waiting = { through: queued - DECODE_LOOKAHEAD, resolve };
        }), timeLeft, timedOut);
      }
    }
    const timeLeft = remaining();
    await within(decoder.flush(), timeLeft, timedOut);
    if (failure) throw failure;
    if (emitted !== slots.length) throw new Error('Incomplete AAC import');
    return pcm;
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
}

async function waveFile(pcm: AudioBuffer): Promise<Blob> {
  const target = new ExportBlobTarget();
  const output = new Output({ format: new WavOutputFormat(), target });
  const source = new AudioBufferSource({ codec: 'pcm-f32' });
  try {
    output.addAudioTrack(source);
    await output.start();
    await source.add(pcm);
    source.close();
    await output.finalize();
    return target.blob('audio/wav');
  } catch (error) {
    target.drop();
    await output.cancel().catch(() => undefined);
    throw error;
  }
}

/** Materialize authored sample positions once, before a fresh audio import can acquire derived effects. */
export async function normalizeImportedAac(
  input: Input, track: InputAudioTrack, file: Blob, duration: number, checkRoom: (bytes: number) => Promise<void>,
): Promise<Blob | { error: unknown } | undefined> {
  if (file.size > MAX_AAC_SOURCE_BYTES || typeof AudioDecoder === 'undefined' || await track.getCodec() !== 'aac') return;
  if (!(await input.getFormat() instanceof IsobmffInputFormat) || (await input.getAudioTracks()).length !== 1) return;
  const config = await track.getDecoderConfig();
  if (!config || !isAacLc(config)) return;
  const last = integerFrame(duration, config.sampleRate);
  const bytes = last * config.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
  if (!(bytes > 0 && bytes <= MAX_PCM_BYTES)) return;
  const slots = await stretchedSlots(track, config.sampleRate, last);
  if (!slots) return;
  try {
    // Leave room for the WAVE header as well as the decoded samples.
    await checkRoom(bytes + file.size + 4096);
    const wave = await waveFile(await decodeSlots(track, config, slots, last));
    return await attachAacOriginal(wave, file);
  } catch (error) {
    return { error };
  }
}
