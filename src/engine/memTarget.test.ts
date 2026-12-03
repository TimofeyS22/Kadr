import { describe, expect, it } from 'vitest';
import { Output, Mp4OutputFormat, EncodedAudioPacketSource, EncodedPacket, StreamTarget } from 'mediabunny';
import { ExportBlobTarget, MemoryTarget } from './memTarget';

/** Writes as mediabunny's StreamTarget hands them to its stream. */
async function write(t: StreamTarget, parts: [number, number[]][]) {
  const w = (t as unknown as { _writable: WritableStream<{ type: 'write'; data: Uint8Array; position: number }> })._writable.getWriter();
  for (const [position, bytes] of parts) await w.write({ type: 'write', data: new Uint8Array(bytes), position });
  w.releaseLock();
}
const bytes = async (b: Blob) => [...new Uint8Array(await b.arrayBuffer())];

describe('MemoryTarget: an output in memory without a 4 GiB reservation (docs/12 §1.3 item 14)', () => {
  it('keeps chunks written front to back as they are', async () => {
    const t = new MemoryTarget();
    await write(t, [[0, [1, 2]], [2, [3]], [3, [4, 5]]]);
    const b = t.blob('video/mp4');
    expect(b.type).toBe('video/mp4');
    expect(await bytes(b)).toEqual([1, 2, 3, 4, 5]);
  });
  it('applies a size patched in place after the data (MP4 without fast start, WebM)', async () => {
    const t = new MemoryTarget();
    await write(t, [[0, [0, 0, 9]], [3, [4, 5, 6]], [0, [7, 8]]]);
    expect([...new Uint8Array(t.buffer())]).toEqual([7, 8, 9, 4, 5, 6]);
  });
  it('fails loudly on an empty output rather than giving an empty file', () => {
    expect(() => new MemoryTarget().blob()).toThrow(/no data/);
  });
});

describe('ExportBlobTarget', () => {
  it('preserves gaps and applies out-of-order writes across regions', async () => {
    const target = new ExportBlobTarget();
    await write(target, [[0, [1, 2, 3]], [5, [6, 7]], [9, [10, 11]], [3, [4]], [1, [20, 30, 40, 50, 60]]]);

    const output = target.blob('video/webm');
    expect(output.type).toBe('video/webm');
    expect(await bytes(output)).toEqual([1, 20, 30, 40, 50, 60, 7, 0, 0, 10, 11]);
    expect(() => target.blob('video/webm')).toThrow(/no data/);
  });

  it('releases stored chunks and ignores writes still queued after cancellation', async () => {
    const target = new ExportBlobTarget();
    await write(target, [[0, [1, 2, 3]]]);
    target.drop();
    await write(target, [[3, [4, 5]]]);
    expect(() => target.blob('video/mp4')).toThrow(/no data/);
  });

  it('writes reserved-index MP4 media in chunks and puts the index before it', async () => {
    const target = new ExportBlobTarget();
    const writes: number[] = [];
    const writable = (target as unknown as { _writable: WritableStream<{ data: Uint8Array }> })._writable;
    const getWriter = writable.getWriter.bind(writable);
    writable.getWriter = () => {
      const writer = getWriter();
      const write = writer.write.bind(writer);
      writer.write = (chunk) => {
        if (chunk) writes.push(chunk.data.byteLength);
        return write(chunk);
      };
      return writer;
    };
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'reserve' }), target });
    const audio = new EncodedAudioPacketSource('aac');
    output.addAudioTrack(audio, { maximumPacketCount: 400 });
    await output.start();
    const duration = 1024 / 44100;
    for (let i = 0; i < 400; i++) {
      await audio.add(new EncodedPacket(new Uint8Array(8192).fill(42), 'key', i * duration, duration), {
        decoderConfig: { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, description: new Uint8Array([0x12, 0x10]) },
      });
    }
    expect(writes.length).toBeGreaterThan(0);
    await output.finalize();
    expect(Math.max(...writes)).toBeLessThanOrEqual(1024 * 1024);
    const blob = target.blob('audio/mp4');
    const header = new DataView(await blob.slice(0, 65536).arrayBuffer());
    const boxes: string[] = [];
    let offset = 0;
    while (offset + 8 <= header.byteLength) {
      boxes.push(String.fromCharCode(...new Uint8Array(header.buffer, offset + 4, 4)));
      if (boxes.at(-1) === 'mdat') break;
      const size = header.getUint32(offset);
      expect(size).toBeGreaterThanOrEqual(8);
      offset += size;
    }
    expect(boxes).toEqual(['ftyp', 'moov', 'free', 'mdat']);
    expect(await bytes(blob.slice(-4))).toEqual([42, 42, 42, 42]);
  });
});
