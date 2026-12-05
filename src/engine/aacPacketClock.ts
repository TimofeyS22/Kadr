// Canonical clock for MP4 AAC-LC tables that explicitly extend an access unit's timeline slot.
import type { EncodedPacket, InputAudioTrack } from 'mediabunny';
import { within } from '../lib/limits';
import { isStorageError } from '../storage/reader';
import { loadMediabunny } from './mediabunny';
import type { PreviewAudio, SoundBuffer } from './sound';

const AU = 1024;
const WINDOW_S = 10;
const WARM_S = 0.1;
const SLICE_S = 2;
const MAX_PACKETS = 32_768; // covers ten minutes at either supported sample rate
const SCAN_BATCH_PACKETS = 512;
const MAX_CACHED_TRACKS = 128;
const CHECK_FRAMES = 2048;
const MAX_NATIVE_LEAD = 3 * AU;
const DECODE_TIMEOUT_MS = 30_000;

interface PacketClock {
  config: AudioDecoderConfig;
  first: number;
  last: number;
}

const admitted = new WeakMap<InputAudioTrack, PacketClock | null>();
// Asset IDs refer to immutable stored media. The cache holds only small clock metadata, never packets or PCM.
const clockCache = new Map<string, PacketClock | null>();

function aacLcConfig(config: AudioDecoderConfig): boolean {
  const { description: bytes, sampleRate, numberOfChannels } = config;
  if (config.codec !== 'mp4a.40.2' || !(bytes instanceof Uint8Array)) return false;
  const frequencyIndex = sampleRate === 48000 ? 3 : sampleRate === 44100 ? 4 : -1;
  if (frequencyIndex < 0 || ![1, 2].includes(numberOfChannels)) return false;
  // AOT 2, explicit channel layout, 1024 samples, no core coder, no GA extension.
  if (bytes[0] !== (2 * 8 + (frequencyIndex >> 1))
    || bytes[1] !== ((frequencyIndex & 1) * 128 + numberOfChannels * 8)) return false;
  // Some muxers append the sync extension declaring SBR absent.
  return bytes.length === 2 || (bytes.length === 5 && bytes[2] === 0x56 && bytes[3] === 0xe5 && bytes[4] === 0);
}

function sampleIndex(seconds: number, rate: number): number {
  const frames = seconds * rate;
  const nearest = Math.round(frames);
  return Number.isSafeInteger(nearest) && Math.abs(frames - nearest) <= 1e-6 ? nearest : NaN;
}

export async function inspectAacClock(track: InputAudioTrack, signal?: AbortSignal, assetId?: string): Promise<PacketClock | null> {
  signal?.throwIfAborted();
  if (typeof AudioDecoder === 'undefined') return null;
  if (admitted.has(track)) return admitted.get(track)!;
  const key = assetId === undefined ? undefined : JSON.stringify([assetId, track.id]);
  if (key !== undefined && clockCache.has(key)) {
    const clock = clockCache.get(key)!;
    clockCache.delete(key);
    clockCache.set(key, clock);
    admitted.set(track, clock);
    return clock;
  }
  try {
    const clock = await inspect(track, signal);
    signal?.throwIfAborted();
    admitted.set(track, clock);
    if (key !== undefined) {
      clockCache.set(key, clock);
      if (clockCache.size > MAX_CACHED_TRACKS) clockCache.delete(clockCache.keys().next().value!);
    }
    return clock;
  } catch (e) {
    signal?.throwIfAborted();
    if (isStorageError(e) || (e instanceof Error && ['AbortError', 'InputDisposedError'].includes(e.name))) throw e;
    // An unsupported metadata probe must leave the existing decoder path available.
    return null;
  }
}

async function inspect(track: InputAudioTrack, signal?: AbortSignal): Promise<PacketClock | null> {
  if (await track.getCodec() !== 'aac') return null;
  const { EncodedPacketSink, IsobmffInputFormat } = await loadMediabunny();
  if (!(await track.input.getFormat() instanceof IsobmffInputFormat)) return null;
  const config = await track.getDecoderConfig();
  if (!config || !aacLcConfig(config)) return null;
  const rate = config.sampleRate;
  const duration = await track.computeDuration();
  if (!(duration > 0) || duration * rate > MAX_PACKETS * AU) return null;
  const sink = new EncodedPacketSink(track);
  const metadataOnly = { metadataOnly: true };
  let first = 0, end = 0, length = 0, count = 0, stretched = false;
  // Read one metadata packet at a time. The sink iterator prefetches, which is unnecessary for this scan.
  let packet = await sink.getFirstPacket(metadataOnly);
  while (packet) {
    signal?.throwIfAborted();
    if (++count > MAX_PACKETS) return null;
    const start = sampleIndex(packet.timestamp, rate);
    const duration = sampleIndex(packet.duration, rate);
    if (!Number.isFinite(start) || !(duration > 0) || duration > WINDOW_S * rate) return null;
    if (count === 1) first = start;
    else {
      if (start !== end || length % AU !== 0) return null;
      stretched ||= length > AU;
    }
    length = duration;
    end = start + length;
    if (!Number.isSafeInteger(end)) return null;
    if (count % SCAN_BATCH_PACKETS === 0) {
      // Metadata already in memory can resolve in a microtask chain. Let input and cancellation run.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
    }
    packet = await sink.getNextPacket(packet, metadataOnly);
  }
  if (!stretched || length > AU || end !== sampleIndex(duration, rate)) return null;
  const prefix: EncodedPacket[] = [];
  for await (const packet of sink.packets()) {
    signal?.throwIfAborted();
    prefix.push(packet);
    if (prefix.length === 5) break;
  }
  if (!prefix.length) return null;
  await rawPcm(flatPackets(prefix, rate), config, signal);
  return { config, first, last: end };
}

function flatPackets(packets: EncodedPacket[], rate: number): EncodedPacket[] {
  return packets.map((p, index) => p.clone({ timestamp: index * AU / rate, duration: AU / rate }));
}

/** Decode the virtual contiguous sequence. Output timestamps must identify exactly one known AU each. */
async function rawPcm(packets: EncodedPacket[], config: AudioDecoderConfig, signal?: AbortSignal): Promise<AudioBuffer> {
  const rate = config.sampleRate;
  const out = new AudioBuffer({ length: packets.length * AU, sampleRate: rate, numberOfChannels: config.numberOfChannels });
  const channels = Array.from({ length: out.numberOfChannels }, (_, c) => out.getChannelData(c));
  let index = 0;
  let decoder: AudioDecoder | undefined;
  let abort!: () => void;
  try {
    const decoding = new Promise<void>((resolve, reject) => {
      abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      signal?.throwIfAborted();
      decoder = new AudioDecoder({
        error: reject,
        output(data) {
          try {
            if (index >= packets.length || data.sampleRate !== rate || data.numberOfFrames !== AU
              || data.numberOfChannels !== channels.length || Math.round(data.timestamp * rate / 1e6) !== index * AU) {
              reject(new Error('AAC decoder lost its access-unit clock'));
              return;
            }
            const from = index++ * AU;
            channels.forEach((c, channel) => data.copyTo(c.subarray(from, from + AU), { planeIndex: channel, format: 'f32-planar' }));
          } catch (e) { reject(e); }
          finally { data.close(); }
        },
      });
      decoder.configure(config);
      for (const packet of packets) decoder.decode(packet.toEncodedAudioChunk());
      void decoder.flush().then(() => {
        if (index === packets.length) resolve();
        else reject(new Error('Incomplete AAC access-unit PCM'));
      }, reject);
    });
    await within(decoding, DECODE_TIMEOUT_MS, () => { throw new Error('AAC window decoder timed out'); });
    return out;
  } finally {
    signal?.removeEventListener('abort', abort);
    if (decoder && decoder.state !== 'closed') decoder.close();
  }
}

/** Prove where the native decoder trimmed by checking the real raw PCM, including competing offsets. */
function hasExactHeadTrim(native: AudioBuffer, prefix: AudioBuffer, missing: number): boolean {
  if (native.length < CHECK_FRAMES || prefix.length < CHECK_FRAMES + MAX_NATIVE_LEAD) return false;
  const nativeChannels = Array.from({ length: native.numberOfChannels }, (_, c) => native.getChannelData(c));
  const probes = nativeChannels.map((_c, c) => prefix.getChannelData(c));
  const tolerance = 1e-10;
  // The full prefix energy bounds any tested subsection. Offsets with larger error cannot match.
  const ceiling = probes.reduce((all, probe) => all + probe.reduce((sum, sample) => sum + sample ** 2, 0), 0) * tolerance;
  const matches = (lead: number) => {
    let squared = 0, energy = 0;
    for (const [channel, data] of nativeChannels.entries()) {
      const probe = probes[channel];
      for (let i = 0; i < CHECK_FRAMES; i++) {
        const sample = probe[i + lead];
        squared += (sample - data[i]) ** 2;
        if (squared > ceiling) return false;
        energy += sample ** 2;
      }
    }
    return energy > 0 && squared <= energy * tolerance;
  };
  if (!matches(missing)) return false;
  for (let lead = 0; lead <= MAX_NATIVE_LEAD; lead++) if (lead !== missing && matches(lead)) return false;
  return true;
}

interface DecodedPcm {
  buffer: AudioBuffer;
  missing: number;
  prefix?: AudioBuffer;
}

async function nativePcm(packets: EncodedPacket[], config: AudioDecoderConfig, signal: AbortSignal): Promise<DecodedPcm | null> {
  const probePackets = Math.ceil((CHECK_FRAMES + MAX_NATIVE_LEAD) / AU);
  if (packets.length < probePackets) return null;
  try {
    const { CONTAINERS, packetsAsFile } = await import('./soundFile');
    const encoded = await packetsAsFile(CONTAINERS[0](), 'aac', config, packets, 0);
    signal.throwIfAborted();
    const buffer = await within(new OfflineAudioContext(1, 1, config.sampleRate).decodeAudioData(encoded), 5000, () => null);
    signal.throwIfAborted();
    if (!buffer) return null;
    const missing = packets.length * AU - buffer.length;
    if (buffer.sampleRate !== config.sampleRate || buffer.numberOfChannels !== config.numberOfChannels || missing < 0 || missing > MAX_NATIVE_LEAD) return null;
    const prefix = await rawPcm(packets.slice(0, probePackets), config, signal);
    return hasExactHeadTrim(buffer, prefix, missing) ? { buffer, missing, prefix: missing ? prefix : undefined } : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

function copySlot(output: AudioBuffer, pcm: AudioBuffer, into: number, from: number, count: number): void {
  if (count <= 0) return;
  for (let c = 0; c < output.numberOfChannels; c++) output.copyToChannel(pcm.getChannelData(c).subarray(from, from + count), c, into);
}

export async function* authoredAacBuffers(
  track: InputAudioTrack, clock: PacketClock, start: number, end: number, preview?: PreviewAudio, signal?: AbortSignal, exportWindowSeconds = WINDOW_S,
): AsyncGenerator<SoundBuffer, void, unknown> {
  const { config, first, last } = clock, rate = config.sampleRate;
  const { EncodedPacketSink } = await loadMediabunny();
  const sink = new EncodedPacketSink(track);
  const startFrame = Math.max(first, Math.floor(start * rate));
  const endFrame = Math.min(last, Math.ceil(end * rate));
  const width = Math.max(1, Math.round(Math.min(WINDOW_S, exportWindowSeconds) * rate));
  for (let from = startFrame; from < endFrame; from += width) {
    if (preview && from >= startFrame + 2 * width) await preview.waitForSource((from - width) / rate);
    signal?.throwIfAborted();
    const to = Math.min(endFrame, from + width);
    const warm = Math.max(first, from - Math.round(WARM_S * rate));
    const list: EncodedPacket[] = [];
    let packet = await sink.getPacket(warm / rate) ?? await sink.getFirstPacket();
    while (packet && packet.timestamp < to / rate) {
      signal?.throwIfAborted();
      list.push(packet);
      packet = await sink.getNextPacket(packet);
    }
    const flat = flatPackets(list, rate);
    const decoded: DecodedPcm | undefined = flat.length
      ? (preview && signal && await nativePcm(flat, config, signal)) || { buffer: await rawPcm(flat, config, signal), missing: 0 }
      : undefined;
    for (let slice = from; slice < to; slice += SLICE_S * rate) {
      signal?.throwIfAborted();
      const until = Math.min(to, slice + SLICE_S * rate);
      const output = new AudioBuffer({ length: until - slice, sampleRate: rate, numberOfChannels: config.numberOfChannels });
      if (decoded) for (const [i, slot] of list.entries()) {
        const anchor = sampleIndex(slot.timestamp, rate);
        const begin = Math.max(slice, anchor);
        const end = Math.min(until, anchor + AU, anchor + sampleIndex(slot.duration, rate));
        if (end <= begin) continue;
        const offset = i * AU + begin - anchor;
        const lead = Math.min(decoded.missing - offset, end - begin);
        if (decoded.prefix && lead > 0) copySlot(output, decoded.prefix, begin - slice, offset, lead);
        const start = Math.max(0, lead);
        copySlot(output, decoded.buffer, begin - slice + start, offset + start - decoded.missing, end - begin - start);
      }
      yield { buffer: output, timestamp: slice / rate, duration: output.duration, previewWindow: preview ? true : undefined };
    }
  }
}
