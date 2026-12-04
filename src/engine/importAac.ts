import { EncodedPacketSink, IsobmffInputFormat, type Input, type InputAudioTrack } from 'mediabunny';
import { within } from '../lib/limits';
import { aacOriginalParts, aacWaveHeader, aacWaveSize, MAX_AAC_SOURCE_BYTES } from './aacOriginal';

const ACCESS_UNIT_FRAMES = 1024;
const MAX_PCM_BYTES = 128 * 1024 ** 2;
const SILENCE = new ArrayBuffer(64 * 1024);
const MAX_QUEUED_PACKETS = 64;
const DECODE_LOOKAHEAD = 8;
const DECODE_TIMEOUT_MS = 60_000;
const DECODER_STALL_MS = 5_000;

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

type Slot = { start: number; frames: number };

async function stretchedSlots(track: InputAudioTrack, rate: number, last: number): Promise<Slot[] | undefined> {
  const slots: Slot[] = [];
  let previous: Slot | undefined;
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

async function* decodeSlots(track: InputAudioTrack, config: AudioDecoderConfig, slots: readonly Slot[]): AsyncGenerator<ArrayBuffer> {
  const rate = config.sampleRate, count = config.numberOfChannels;
  const bytesPerFrame = count * Float32Array.BYTES_PER_ELEMENT;
  const scratch = new Float32Array(ACCESS_UNIT_FRAMES);
  const ready: { pcm: ArrayBuffer; silence: number }[] = [];
  let emitted = 0, queued = 0, failure: unknown;
  let waiting: { through: number; resolve: () => void } | undefined;
  const wake = () => {
    if (waiting && (failure || emitted >= waiting.through)) {
      waiting.resolve();
      waiting = undefined;
    }
  };
  function* drain() {
    for (const { pcm, silence } of ready) {
      if (pcm.byteLength) yield pcm;
      for (let left = silence; left > 0; left -= SILENCE.byteLength) {
        yield left >= SILENCE.byteLength ? SILENCE : SILENCE.slice(0, left);
      }
    }
    ready.length = 0;
  }
  const decoder = new AudioDecoder({
    error(error) { failure ??= error; wake(); },
    output(data) {
      try {
        if (failure) return;
        const slot = slots[emitted];
        if (!slot || data.sampleRate !== rate || data.numberOfChannels !== count || data.numberOfFrames !== ACCESS_UNIT_FRAMES
          || Math.round(data.timestamp * rate / 1e6) !== emitted * ACCESS_UNIT_FRAMES) throw new Error('Unexpected AAC decoder output');
        emitted++;
        const offset = Math.max(0, -slot.start);
        const frames = Math.max(0, Math.min(slot.frames, ACCESS_UNIT_FRAMES) - offset);
        const pcm = new DataView(new ArrayBuffer(frames * bytesPerFrame));
        for (let channel = 0; frames > 0 && channel < count; channel++) {
          data.copyTo(scratch, { planeIndex: channel, format: 'f32-planar' });
          for (let frame = 0; frame < frames; frame++) {
            pcm.setFloat32(frame * bytesPerFrame + channel * Float32Array.BYTES_PER_ELEMENT, scratch[offset + frame], true);
          }
        }
        const silence = Math.max(0, slot.frames - offset - frames) * bytesPerFrame;
        ready.push({ pcm: pcm.buffer, silence });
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
    return Math.min(ms, DECODER_STALL_MS);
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
      if (failure) throw failure;
      yield* drain();
    }
    const timeLeft = remaining();
    await within(decoder.flush(), timeLeft, timedOut);
    if (failure) throw failure;
    if (emitted !== slots.length) throw new Error('Incomplete AAC import');
    yield* drain();
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
}

async function* normalizedWave(
  track: InputAudioTrack, config: AudioDecoderConfig, slots: readonly Slot[], frames: number, file: Blob,
): AsyncGenerator<ArrayBuffer> {
  yield aacWaveHeader(frames, config.numberOfChannels, config.sampleRate, file.size);
  yield* decodeSlots(track, config, slots);
  yield* aacOriginalParts(file);
}

/** Materialize authored sample positions once, before a fresh audio import can acquire derived effects. */
export async function normalizeImportedAac(
  input: Input, track: InputAudioTrack, file: Blob, duration: number, checkRoom: (bytes: number) => Promise<void>,
  saveWave: (pieces: AsyncIterable<ArrayBuffer>) => Promise<number>,
): Promise<{ size: number } | { error: unknown } | undefined> {
  if (!file.size || file.size > MAX_AAC_SOURCE_BYTES || typeof AudioDecoder === 'undefined' || await track.getCodec() !== 'aac') return;
  if (!(await input.getFormat() instanceof IsobmffInputFormat) || (await input.getAudioTracks()).length !== 1) return;
  const config = await track.getDecoderConfig();
  if (!config || !isAacLc(config)) return;
  const last = integerFrame(duration, config.sampleRate);
  const bytes = last * config.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
  if (!(bytes > 0 && bytes <= MAX_PCM_BYTES)) return;
  const slots = await stretchedSlots(track, config.sampleRate, last);
  if (!slots) return;
  try {
    await checkRoom(aacWaveSize(bytes, file.size));
    const size = await saveWave(normalizedWave(track, config, slots, last, file));
    return { size };
  } catch (error) {
    return { error };
  }
}
