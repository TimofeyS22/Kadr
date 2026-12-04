// Reverse: re-encodes the used part of a clip backwards (frames and sound) into a new asset.
// Frames are decoded in short windows from the end so memory stays bounded on phones.
import {
  AudioBufferSource, CanvasSink, CanvasSource, VideoSampleSink,
  Mp4OutputFormat, Output, QUALITY_HIGH, WebMOutputFormat, getFirstEncodableAudioCodec, getFirstEncodableVideoCodec,
  type WrappedCanvas,
} from 'mediabunny';
import { MemoryTarget } from './memTarget';
import { sourceSpan } from '../core/timeline';
import type { Asset, Project, VideoClip } from '../core/types';
import { openMedia } from '../storage/db';
import { importFile } from './importer';
import { MediaError } from './media';
import { openInput } from './source';
import { ResilientSink, playableAudioTrack } from './sound';
import { matchStreamRange } from './videoRange';
import { abandon } from './abandon';
import { encoderDelay } from './encoderDelay';
import { soundQuality } from './soundBitrate';
import { correctPixels, decodedAs709, hdrForFrame, hdrTransfer, sdMatrix } from './hdr';
import { letGo } from '../lib/canvas';

export const MAX_REVERSE_S = 60;
const WINDOW_S = 0.5;
const MAX_DIM = 1280;
/**
 * Samples of reversed sound handed to the encoder at a time: whole codec frames, 45 of AAC (1024) and 48 of 48 kHz Opus
 * (960). WebKit's encoder stamps the packets of each piece from the piece's own start, so a piece of one second (48 000,
 * 46.875 AAC frames) left a packet stamped 128 samples off at every second: up to 19 ms between the stamps and the sound,
 * and the export, which starts decoding a stretch at a stamp, put the sound of a reversed clip up to 38 ms after its
 * picture (V-159). Whole frames keep the stamps on the sound.
 */
const SOUND_CHUNK = 45 * 1024;

export async function reverseClipSource(p: Project, clip: VideoClip, onProgress: (f: number) => void, signal: AbortSignal): Promise<Asset> {
  const asset = p.assets[clip.assetId];
  const media = await openMedia(clip.assetId);
  if (!asset || !media) throw new MediaError('Media file is missing from this device');
  const s0 = clip.in;
  const s1 = Math.min(asset.duration, clip.in + sourceSpan(clip)); // a speed curve shows more or less than duration × speed (audit V-144)
  if (s1 - s0 > MAX_REVERSE_S) throw new MediaError('Reverse works on clips up to {n} s. Split the clip first.', { n: MAX_REVERSE_S });
  const input = await openInput(media);
  let started: { output: Output; sources: { close(): void }[] } | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new MediaError('No video in this clip');
    // The reversed file is ordinary SDR video: an HDR signal or a BT.601 video the browser decoded as BT.709 is put right
    // in the pixels, as the compositor does for the clip itself, or the reversed clip would not match it (audit V-243).
    const hdrTrack = await hdrTransfer(video);
    // CanvasSink hides the decoder's color-space label. Probe BT.2020 HDR as well as SDR.
    const probe = !hdrTrack || hdrTrack.matrix === 'bt2020-ncl' ? await new VideoSampleSink(video).getSample(s0) : null;
    const frameMatrix = probe?.colorSpace.matrix;
    probe?.close();
    const hdr = hdrForFrame(hdrTrack, frameMatrix);
    const as601 = decodedAs709(await sdMatrix(video), frameMatrix);
    const audio = asset.hasAudio ? await playableAudioTrack(input) : null;
    const dw = await video.getDisplayWidth(), dh = await video.getDisplayHeight();
    const k = Math.min(1, MAX_DIM / Math.max(dw, dh));
    const width = Math.round((dw * k) / 2) * 2, height = Math.round((dh * k) / 2) * 2;
    const fps = Math.min(60, Math.max(1, Math.round((await video.computePacketStats(60)).averagePacketRate) || 30));
    const vCodec = await getFirstEncodableVideoCodec(['avc', 'vp9'], { width, height });
    if (!vCodec) throw new MediaError('This browser cannot encode video');
    const mp4 = vCodec === 'avc';
    const aCodec = audio ? await getFirstEncodableAudioCodec(mp4 ? ['aac', 'opus'] : ['opus']) : null;
    const output = new Output({ format: mp4 ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(), target: new MemoryTarget() });
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    const vSource = new CanvasSource(canvas, { codec: vCodec, bitrate: QUALITY_HIGH, onEncodedPacket: matchStreamRange });
    output.addVideoTrack(vSource, { frameRate: fps });
    // The rate every sound of Kadr gets, and the one the encoder-delay probe measures at (Q-31): «high» was ~72 kbit/s of
    // stereo on WebKit, and a delay measured at another setting could put the reversed sound off its picture (V-159).
    const aSource = aCodec && audio ? new AudioBufferSource({ codec: aCodec, quality: await soundQuality(aCodec, Math.min(2, audio.numberOfChannels), audio.sampleRate) }) : null;
    if (aSource) output.addAudioTrack(aSource);
    started = { output, sources: [vSource, ...(aSource ? [aSource] : [])] };
    await output.start();

    // Cancel is heard at every step, the sound's as well as the frames' (SW-C-7: a 60 s clip took 25 s to stop on WebKit).
    const stop = () => { if (signal.aborted) throw new DOMException('Cancelled', 'AbortError'); };
    if (audio && aSource) {
      // Sound: collect the range (≤ 60 s), reverse it, add it in one-second chunks.
      const parts = [];
      for await (const wb of new ResilientSink(audio).buffers(s0, s1)) { stop(); parts.push(wb); }
      if (parts.length) {
        const sr = parts[0].buffer.sampleRate, ch = Math.min(2, parts[0].buffer.numberOfChannels);
        const len = Math.round((s1 - s0) * sr);
        const data = Array.from({ length: ch }, () => new Float32Array(len));
        for (const { buffer: b, timestamp } of parts) {
          const pos = Math.round((timestamp - s0) * sr); // buffers may start before the range
          for (let c = 0; c < ch; c++) {
            const src = b.getChannelData(Math.min(c, b.numberOfChannels - 1));
            const from = Math.max(0, -pos), to = Math.min(src.length, len - pos);
            if (to > from) data[c].set(src.subarray(from, to), pos + from);
          }
        }
        stop();
        for (const d of data) d.reverse();
        // The encoder puts its priming in front: off the start, so the reversed sound meets the reversed picture (audit V-159).
        for (let i = Math.min(len, aCodec ? await encoderDelay(aCodec, ch, sr) : 0); i < len; i += SOUND_CHUNK) {
          stop();
          const n = Math.min(SOUND_CHUNK, len - i);
          const chunk = new AudioBuffer({ length: n, numberOfChannels: ch, sampleRate: sr });
          data.forEach((d, c) => chunk.copyToChannel(d.subarray(i, i + n), c));
          await aSource.add(chunk);
        }
      }
    }

    const sink = new CanvasSink(video, { width, height, fit: 'contain' });
    const frameDur = 1 / fps;
    for (let end = s1; end > s0 + 1e-6; end -= WINDOW_S) {
      stop();
      const start = Math.max(s0, end - WINDOW_S);
      const frames: WrappedCanvas[] = [];
      // Every frame comes on a canvas of its own (no pool: a window of a variable-rate file may hold more frames than a
      // pool, and a reused canvas would show another frame). Each is let go as soon as it is drawn or passed over: a 60 s
      // clip made ~1800 of them, left to the collector (audit V-169: 111 MP a 4 s reverse in the e2e).
      for await (const f of sink.canvases(start, end)) {
        stop();
        if (f.timestamp < end - 1e-6 && (f.timestamp >= start - 1e-6 || start <= s0)) frames.push(f);
        else letGo(f.canvas);
      }
      for (const f of frames.reverse()) {
        stop();
        const t = Math.max(0, s1 - Math.max(s0, f.timestamp) - frameDur);
        ctx.drawImage(f.canvas, 0, 0);
        letGo(f.canvas);
        if (hdr || as601) {
          const image = ctx.getImageData(0, 0, width, height);
          correctPixels(image.data, { hdr, as601 });
          ctx.putImageData(image, 0, 0);
        }
        await vSource.add(t, frameDur);
      }
      onProgress((s1 - start) / (s1 - s0));
    }
    vSource.close();
    aSource?.close();
    await output.finalize();
    const type = mp4 ? 'video/mp4' : 'video/webm';
    return await importFile(output.target.blob(type), `${asset.name.replace(/\.[^.]+$/, '')} (reversed).${mp4 ? 'mp4' : 'webm'}`);
  } catch (e) {
    // A cancelled or failed reverse held its encoders open: the next export could find none (audit V-116).
    if (started) await abandon(started.output, signal, started.sources);
    throw e;
  } finally {
    input.dispose();
    letGo(canvas); // the reversed clip's frame size: not left to the collector (audit V-169)
  }
}
