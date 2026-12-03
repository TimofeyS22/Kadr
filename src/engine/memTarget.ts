// An output file kept in memory without reserving address space (docs/12 §1.3 item 14). mediabunny's BufferTarget
// grows one resizable ArrayBuffer with a 4 GiB maxByteLength, and WebKit reserves the whole 4 GiB at once, from the
// one pool every ArrayBuffer and WebAssembly memory of the process shares — the speech worker's heap included.
// Measured in WebKit on a Mac: ten such buffers on the main thread leave a worker 5 of its 14 memories of 4 GiB.
// The reservation goes only when the main thread collects garbage, which the speech worker cannot make happen, and
// iOS has a fraction of a Mac's pool. Here the file is the chunks mediabunny writes, put together once at the end.
import { StreamTarget, type StreamTargetChunk } from 'mediabunny';

type Part = { data: Uint8Array<ArrayBuffer>; position: number };

export class MemoryTarget extends StreamTarget {
  private readonly parts: Part[];

  constructor() {
    const parts: Part[] = [];
    super(new WritableStream<StreamTargetChunk>({
      // A chunk is a fresh array (or a part of one mediabunny lets go): kept as it is, not copied.
      write: (c) => { parts.push({ data: c.data as Uint8Array<ArrayBuffer>, position: c.position }); },
    }));
    this.parts = parts;
  }

  /** The finished file. The chunks are let go: call it once, after `output.finalize()`. */
  blob(type = ''): Blob {
    let end = 0;
    let appended = true; // written front to back without going back: the chunks are the file as they are
    for (const p of this.parts) {
      if (p.position !== end) appended = false;
      end = Math.max(end, p.position + p.data.byteLength);
    }
    if (!end) throw new Error('The output has no data');
    const blob = new Blob(appended ? this.parts.map((p) => p.data) : [this.assemble(end)], { type });
    this.parts.length = 0;
    return blob;
  }

  /** The finished file as one buffer (decodeAudioData takes nothing else). The chunks are let go. */
  buffer(): ArrayBuffer {
    const end = this.parts.reduce((e, p) => Math.max(e, p.position + p.data.byteLength), 0);
    if (!end) throw new Error('The output has no data');
    const out = this.assemble(end);
    this.parts.length = 0;
    return out.buffer;
  }

  /** Later writes over earlier ones, in the order they came (the muxer patches sizes in place). */
  private assemble(end: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(end);
    for (const p of this.parts) out.set(p.data, p.position);
    return out;
  }
}

type BlobPart = { blob: Blob; start: number; end: number };

const BLOB_CHUNK_SIZE = 1024 * 1024;

/** Receives export bytes as bounded chunks and retains them as immutable Blobs. */
export class ExportBlobTarget extends StreamTarget {
  private readonly parts: BlobPart[];
  private readonly discard: () => void;

  constructor() {
    const parts: BlobPart[] = [];
    let discarded = false;
    const discard = () => { discarded = true; parts.length = 0; };
    super(new WritableStream<StreamTargetChunk>({
      write: ({ data, position: start }) => {
        if (discarded || !data.byteLength) return;
        const end = start + data.byteLength;
        if (start < 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
          throw new RangeError('The export file offset is out of range');
        }

        const part = { blob: new Blob([data as Uint8Array<ArrayBuffer>]), start, end };
        if ((parts.at(-1)?.end ?? 0) <= start) {
          parts.push(part);
          return;
        }

        // MP4 and WebM patch headers after writing media. Preserve the unaffected bytes as Blob slices.
        let first = 0;
        let last = parts.length;
        while (first < last) {
          const mid = Math.floor((first + last) / 2);
          if (parts[mid].end <= start) first = mid + 1;
          else last = mid;
        }
        while (last < parts.length && parts[last].start < end) last++;
        const replacement = [part];
        const left = parts[first];
        const right = parts[last - 1];
        if (left.start < start) {
          replacement.unshift({ blob: left.blob.slice(0, start - left.start), start: left.start, end: start });
        }
        if (last > first && right.end > end) {
          replacement.push({ blob: right.blob.slice(end - right.start), start: end, end: right.end });
        }
        parts.splice(first, last - first, ...replacement);
      },
      abort: discard,
    }), { chunked: true, chunkSize: BLOB_CHUNK_SIZE });
    this.parts = parts;
    this.discard = discard;
  }

  /** Releases stored bytes and ignores any writes queued before cancellation. */
  drop(): void {
    this.discard();
  }

  /** Combines the final ranges without materializing a file-sized typed array. */
  blob(type: string): Blob {
    if (!this.parts.length) throw new Error('The output has no data');
    try {
      const file: Blob[] = [];
      let at = 0;
      let zeros: Blob | undefined;
      for (const part of this.parts) {
        while (at < part.start) {
          zeros ??= new Blob([new Uint8Array(BLOB_CHUNK_SIZE)]);
          const size = Math.min(BLOB_CHUNK_SIZE, part.start - at);
          file.push(size === BLOB_CHUNK_SIZE ? zeros : zeros.slice(0, size));
          at += size;
        }
        file.push(part.blob);
        at = part.end;
      }
      return new Blob(file, { type });
    } finally {
      this.drop();
    }
  }
}
