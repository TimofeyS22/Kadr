/// <reference lib="webworker" />
// Speech recognition worker: Whisper via transformers.js (ONNX Runtime WASM); for Russian, GigaAM v3 (v1.4) and, on
// phones, FastConformer (v1.4.18). Audio never leaves the device; only the model files are downloaded once (and kept).
import { AutoModel, Tensor, env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import ortMjs from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import ortWasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { NEMO_FRAME_S, nemoFeatures } from '../core/fastconformer';
import { GIGAAM_FRAME_S, MAX_GIGAAM_GAP_INPUT, ctcDecode, gigaamFeatures, parseCtcVocab, type CtcResult, type CtcVocab, type GigaamGapWord } from '../core/gigaam';
import { alignScript, type ScriptCaptions } from '../core/script';
import type { CaptionWord } from '../core/types';
import { SPEECH_REPOS, absentOnSite, downloadDiag, ensureFile, isLarge, isModelFileName, keptFile, legacySmall, mirrored, modelHosts, modelKey, onStorageTrouble, probeAnswer, setModelHosts, smallFile, startDownloadDiag, type DownloadDiag } from './modelFiles';
import { smallCache } from './modelStore';
import { capSharedMemory, type HeapInfo } from './wasmMemory';
import { own } from '../lib/stage';

/**
 * Whisper sizes; 'ru': GigaAM v3, Russian only, the most accurate on Russian speech (docs/10); 'ru-fast':
 * FastConformer, Russian only, 131 MB, for phones (docs/12 §6.3).
 */
export type AsrModel = 'tiny' | 'base' | 'small' | 'ru' | 'ru-fast';
type WhisperModel = Exclude<AsrModel, 'ru' | 'ru-fast'>;
type CtcModel = Extract<AsrModel, 'ru' | 'ru-fast'>;
export type AsrRequest =
  | { type: 'load'; id: number; model: AsrModel }
  | { type: 'transcribe'; id: number; audio: Float32Array; language: string | null; model: AsrModel }
  | { type: 'gigaam-gap'; id: number; audio: Float32Array }
  | { type: 'detect'; id: number; audio: Float32Array; candidates: string[]; model: AsrModel }
  | { type: 'align'; id: number; script: string; words: CaptionWord[]; speech: [number, number][] }
  | { type: 'vad'; id: number; audio: Float32Array }
  | { type: 'heap'; id: number };
export type AsrResponse =
  /** `fetched`: bytes that came from the network in this load; the rest of `loaded` the device kept already. */
  | { type: 'download'; id: number; loaded: number; total: number; fetched: number }
  | { type: 'ready'; id: number }
  /** A store of model parts failed or gave way, said at once: the worker is alive while a write is waited for (SW-S-2). */
  | { type: 'storage'; id: number; message: string }
  /** What the download of this load did, sent before its `ready` or `error` when anything came from the network. */
  | ({ type: 'diag'; id: number; quotaMb: number | null; usedMb: number | null; persisted: boolean | null } & DownloadDiag)
  | { type: 'result'; id: number; words: { t0: number; t1: number; text: string }[]; confidence?: number; chars?: number }
  | { type: 'gigaam-gap'; id: number; words: GigaamGapWord[] | null }
  | { type: 'vad'; id: number; probs: Float32Array }
  | { type: 'language'; id: number; code: string; p: number }
  | { type: 'aligned'; id: number; result: ScriptCaptions | null }
  | ({ type: 'heap'; id: number } & HeapInfo)
  | { type: 'error'; id: number; message: string; heap: HeapInfo };

env.allowLocalModels = false;
// Where model files come from (modelFiles.ts, docs/12 stage 5): Kadr's own site first, then Hugging Face — or, in a
// build with VITE_MODEL_HOST=/hf/, a relay on the build's own origin (vite.config.ts; the iOS Simulator behind this
// Mac's VPN cannot resolve huggingface.co). The dev server has no copy of the models.
setModelHosts({
  // The candidate (lib/stage.ts) reads the live site's copy (VITE_MODEL_BASE=/Kadr/): the files are checked by their
  // hashes, and two copies would not fit in the 1 GB GitHub Pages gives a site. One the live site lacks comes from the
  // ranges host.
  own: import.meta.env.DEV ? null : new URL(`${import.meta.env.VITE_MODEL_BASE ?? import.meta.env.BASE_URL}models/`, self.location.origin).href,
  ranges: import.meta.env.VITE_MODEL_HOST ? new URL(import.meta.env.VITE_MODEL_HOST as string, self.location.href).href : 'https://huggingface.co/',
});
env.remoteHost = modelHosts().own ?? modelHosts().ranges;
// Large files come part by part, checked and resumable; small ones (configs, tokenizers) whole and checked, then
// kept in the Cache API as before.
const small = smallCache(own('transformers-cache'));
const largeKey = (req: string) => { const key = modelKey(req); return key && isLarge(key) ? key : null; };
env.useBrowserCache = false;
env.useCustomCache = true;
env.customCache = {
  match: async (req: string) => {
    const url = String(req), key = modelKey(url);
    if (key && isLarge(key)) return keptFile(key);
    const hit = await small.match(url);
    if (hit || !key) return hit;
    const old = await legacySmall(small, key); // kept under its Hugging Face address by Kadr ≤ 1.4.17
    if (old) await small.put(url, old.clone());
    return old;
  },
  put: async (req: string, res: Response) => { if (!largeKey(String(req))) await small.put(String(req), res); },
};
const plainFetch = env.fetch;
/**
 * transformers.js counts a pipeline's files by asking for them under "main", whatever revision it was given. Those addresses
 * are not on Kadr's site, so they went to Hugging Face, and where it is blocked English captions failed (audit V-135).
 */
const pinned = (url: string) => url.replace(/whisper-(tiny|base|small)_timestamped\/resolve\/main\//, (_, m: keyof typeof WHISPER_REV) => `whisper-${m}_timestamped/resolve/${WHISPER_REV[m]}/`);
env.fetch = async (input: string | URL, init?: RequestInit) => {
  const url = pinned(String(input));
  const key = modelKey(url);
  if (!key) return unlisted(url, init);
  // transformers.js asks for one byte (Range: bytes=0-0) to learn that a file exists and its size: known already.
  if (new Headers(init?.headers).get('range') === 'bytes=0-0') return probeAnswer(key)!;
  if (!isLarge(key)) return smallFile(key);
  await ensureFile(key, (loaded, total) => fileProgress?.(key, loaded, total));
  const kept = await keptFile(key);
  if (kept) return kept;
  console.warn('model parts were not kept (storage); the file comes whole', key);
  return plainFetch(modelHosts().ranges + key, init); // a storage that does not keep must not stop captions
};

/**
 * A file models.json does not list (an optional one transformers.js looks for). For the repositories Kadr's site
 * mirrors the answer is known without asking: not there. The rest goes to Hugging Face. A phone that changes
 * networks mid-request ("network changed") gets two more tries.
 */
async function unlisted(url: string, init?: RequestInit): Promise<Response> {
  if (absentOnSite(url)) return new Response(null, { status: 404, statusText: 'Not Found' });
  const { own, ranges } = modelHosts();
  const target = own && url.startsWith(own) && !mirrored(url.slice(own.length)) ? ranges + url.slice(own.length) : url;
  for (let attempt = 1; ; attempt++) {
    try { return await plainFetch(target, init); } catch (e) {
      if (attempt === 3 || !(e instanceof TypeError)) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }
}
// ONNX Runtime's heap below 4 GB, or iOS cannot reserve it and speech never starts (docs/12 §1.2).
const heapInfo = capSharedMemory();
// ONNX Runtime WASM, the plain CPU build (~14 MB), from our own origin. transformers.js would take the asyncify build
// (for WebGPU, which we don't use) from a CDN; in WebKit that build peaks several times higher (onnxruntime#33516).
// In development the files are served from public/ort (scripts/copy-assets.mjs --dev).
const onnx = env.backends.onnx as { wasm?: { wasmPaths?: string | { mjs: string; wasm: string }; numThreads?: number } };
if (onnx.wasm) {
  const at = (file: string) => new URL(import.meta.env.DEV ? `/ort/${file}` : file, self.location.href).href;
  onnx.wasm.wasmPaths = { mjs: at(import.meta.env.DEV ? 'ort-wasm-simd-threaded.mjs' : ortMjs), wasm: at(import.meta.env.DEV ? 'ort-wasm-simd-threaded.wasm' : ortWasm) };
  if (!self.crossOriginIsolated) onnx.wasm.numThreads = 1;
}

/** Whisper revisions the checksums in models.json were made from (scripts/model-manifest.mjs). */
const WHISPER_REV: Record<WhisperModel, string> = {
  tiny: '517244293732ee2d58139af5814231b7e6830a0d',
  base: '608c49e61301901684bc36cac8f74b95ff6b5a8e',
  small: '65caa70f294b46e1c33ff820aae6b16d048ab818',
};

let asr: Promise<AutomaticSpeechRecognitionPipeline> | null = null;
let loadedModel: WhisperModel | null = null;
const post = (m: AsrResponse, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);

/** Progress of a large file coming part by part (env.fetch above), for the model being loaded. */
let fileProgress: ((file: string, loaded: number, total: number) => void) | null = null;

/** Reports the download of a model's files as one total, as the answer to load request `id`. */
function downloadProgress(id: number) {
  const files = new Map<string, { loaded: number; total: number; kept: number; parts: boolean }>();
  /**
   * `parts`: a large file, coming part by part. Its first report says how much of it the device keeps (ensureFile):
   * that much is not fetched. Small files (configs, vocabularies) are not counted as fetched: a few kilobytes.
   */
  const report = (p: { status: string; file?: string; loaded?: number; total?: number }, parts = false) => {
    if (p.status !== 'progress' || !p.file) return;
    const kept = files.get(p.file)?.kept ?? (parts ? p.loaded ?? 0 : 0);
    files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0, kept, parts });
    let loaded = 0, total = 0, fetched = 0;
    for (const f of files.values()) { loaded += f.loaded; total += f.total; if (f.parts) fetched += Math.max(0, f.loaded - f.kept); }
    post({ type: 'download', id, loaded, total, fetched });
  };
  fileProgress = (file, loaded, total) => report({ status: 'progress', file, loaded, total }, true);
  // transformers.js reads a large file again from its kept parts: counted once, under the part loader's name.
  return (p: { status: string; file?: string; loaded?: number; total?: number }) => { if (!p.file || !isModelFileName(p.file)) report(p); };
}

function load(model: AsrModel, id = 0): Promise<unknown> {
  if (model === 'ru' || model === 'ru-fast') return loadCtc(model, id);
  if (asr && loadedModel === model) return asr;
  releaseCtc(); // one big model in memory at a time: phones have little of it
  const prev = asr;
  loadedModel = model;
  asr = pipeline('automatic-speech-recognition', SPEECH_REPOS[model], {
    device: 'wasm',
    dtype: 'q8',
    revision: WHISPER_REV[model], // pinned: the files must match their checksums in models.json
    progress_callback: downloadProgress(id),
  }) as Promise<AutomaticSpeechRecognitionPipeline>;
  asr.catch(() => { asr = null; loadedModel = null; });
  void prev?.then((x) => x.dispose(), () => undefined);
  return asr;
}

// Russian CTC models, int8 ONNX exports by istupakov, pinned; punctuated text. One big model in memory at a time.
// GigaAM v3 end-to-end (Sber, MIT): 225 MB, the most accurate. FastConformer Hybrid Large RU P&C (NVIDIA, CC BY 4.0):
// 131 MB, for phones, whose memory GigaAM's ~480 MB heap does not fit (docs/12 §6.3).
const CTC: Record<CtcModel, { repo: string; rev: string; file: string; vocab: string }> = {
  ru: { repo: SPEECH_REPOS.ru, rev: '322c3b29492673eb7d0b434bfa9dfb8653e34d02', file: 'v3_e2e_ctc.int8', vocab: 'v3_e2e_ctc_vocab.txt' },
  'ru-fast': { repo: SPEECH_REPOS['ru-fast'], rev: 'fb6753736c56de3259d78a26a488548c84b9dccb', file: 'model.int8', vocab: 'vocab.txt' },
};
type Ctc = ((inputs: Record<string, Tensor>) => Promise<Record<string, Tensor>>) & { dispose(): Promise<unknown> };
type CtcSession = { run: Ctc; vocab: CtcVocab };
let ctc: { model: CtcModel; ready: Promise<CtcSession> } | null = null;

const texts = smallCache(own('kadr-models'));
/** A small file from a model repo, kept in the Cache API so captions work offline after the first time. */
async function cachedText(key: string): Promise<string> {
  const at = `https://huggingface.co/${key}`; // the name it has been kept under since v1.4, whatever host it came from
  const hit = await texts.match(at);
  if (hit) return hit.text();
  const res = await smallFile(key);
  await texts.put(at, res.clone());
  return res.text();
}

function loadCtc(model: CtcModel, id = 0): Promise<CtcSession> {
  if (ctc?.model === model) return ctc.ready;
  releaseCtc();
  const prev = asr;
  asr = null; loadedModel = null;
  void prev?.then((x) => x.dispose(), () => undefined);
  const m = CTC[model];
  const ready = Promise.all([
    AutoModel.from_pretrained(m.repo, {
      config: { model_type: 'custom' } as never, model_file_name: m.file, subfolder: '', dtype: 'fp32', device: 'wasm',
      revision: m.rev, progress_callback: downloadProgress(id),
    }) as unknown as Promise<Ctc>,
    cachedText(`${m.repo}/resolve/${m.rev}/${m.vocab}`),
  ]).then(([run, text]) => ({ run, vocab: parseCtcVocab(text) }));
  const entry = { model, ready };
  ctc = entry;
  ready.catch(() => { if (ctc === entry) ctc = null; });
  return ready;
}

function releaseCtc(): void {
  void ctc?.ready.then((g) => g.run.dispose(), () => undefined);
  ctc = null;
}

async function gigaamTranscribe({ run, vocab }: CtcSession, audio: Float32Array, scoreWords = false): Promise<CtcResult> {
  const { data, frames } = gigaamFeatures(audio);
  if (!frames) return { words: [], confidence: 0, chars: 0 };
  const features = new Tensor('float32', data, [1, 64, frames]);
  const feature_lengths = new Tensor('int64', BigInt64Array.from([BigInt(frames)]), [1]);
  let output: Record<string, Tensor> | undefined;
  try {
    output = await run({ features, feature_lengths });
    const lp = output.log_probs;
    const [, steps, classes] = lp.dims;
    return ctcDecode(lp.data as Float32Array, steps, classes, vocab, GIGAAM_FRAME_S, scoreWords);
  } finally {
    features.dispose();
    feature_lengths.dispose();
    for (const tensor of Object.values(output ?? {})) tensor.dispose();
  }
}

/** A Russian CTC model on ≤ 30 s of 16 kHz audio: timed words, and how sure it was (low on speech in other languages). */
async function ctcTranscribe(model: CtcModel, audio: Float32Array): Promise<CtcResult> {
  const session = await loadCtc(model);
  if (model === 'ru') return gigaamTranscribe(session, audio);
  const { run, vocab } = session;
  const { data, frames, length } = nemoFeatures(audio);
  if (length < 2) return { words: [], confidence: 0, chars: 0 };
  const { logprobs: lp } = await run({
    audio_signal: new Tensor('float32', data, [1, 80, frames]),
    length: new Tensor('int64', BigInt64Array.from([BigInt(length)]), [1]),
  });
  const [, steps, classes] = lp.dims;
  // Only the encoder's valid frames: (length - 1) / 8 + 1 (onnx-asr); the rest is padding.
  const r = ctcDecode(lp.data as Float32Array, Math.min(steps, Math.floor((length - 1) / 8) + 1), classes, vocab, NEMO_FRAME_S);
  lp.dispose();
  return r;
}

interface WordChunk { text: string; timestamp: [number, number | null] }

// Silero VAD v5 (≈2 MB): speech probability per 512-sample frame at 16 kHz, with 64 samples of context.
type Vad = (inputs: Record<string, Tensor>) => Promise<{ output: Tensor; stateN: Tensor }>;
let vad: Promise<Vad> | null = null;
const loadVad = () => (vad ??= AutoModel.from_pretrained('onnx-community/silero-vad', {
  config: { model_type: 'custom' } as never, dtype: 'fp32', device: 'wasm',
  revision: 'e71cae966052b992a7eca6b17738916ce0eca4ec', // pinned: the file must match its checksum in models.json
}) as unknown as Promise<Vad>);

async function speechProbabilities(audio: Float32Array): Promise<Float32Array> {
  const model = await loadVad();
  const N = 512, CTX = 64;
  const sr = new Tensor('int64', BigInt64Array.from([16000n]), []);
  let state = new Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
  const probs = new Float32Array(Math.floor(audio.length / N));
  const buf = new Float32Array(CTX + N);
  for (let i = 0; i < probs.length; i++) {
    buf.copyWithin(0, N, N + CTX); // previous chunk's tail becomes the context
    buf.set(audio.subarray(i * N, i * N + N), CTX);
    const out = await model({ input: new Tensor('float32', buf.slice(), [1, CTX + N]), sr, state });
    state = out.stateN;
    probs[i] = (out.output.data as Float32Array)[0];
  }
  return probs;
}

/**
 * Whisper's own language detection, which transformers.js lacks (without a language it silently assumes English and
 * so translates other speech): one decoder step after <|startoftranscript|>. Returns the most likely of `candidates`
 * (ISO codes) and its probability among all languages.
 */
async function detectLanguage(run: AutomaticSpeechRecognitionPipeline, audio: Float32Array, candidates: string[]): Promise<{ code: string; p: number }> {
  const { input_features } = (await run.processor(audio)) as { input_features: Tensor };
  const cfg = run.model.generation_config as unknown as { decoder_start_token_id: number; lang_to_id: Record<string, number> };
  const forward = run.model as unknown as (x: Record<string, Tensor>) => Promise<{ logits: Tensor }>;
  const { logits } = await forward({
    input_features,
    decoder_input_ids: new Tensor('int64', BigInt64Array.from([BigInt(cfg.decoder_start_token_id)]), [1, 1]),
  });
  const l = logits.data as Float32Array;
  const all = Object.entries(cfg.lang_to_id).map(([tok, id]) => ({ code: tok.slice(2, -2), x: l[id] }));
  const max = Math.max(...all.map((a) => a.x));
  const sum = all.reduce((s, a) => s + Math.exp(a.x - max), 0);
  const best = all.filter((a) => candidates.includes(a.code)).sort((a, b) => b.x - a.x)[0];
  return best ? { code: best.code, p: Math.exp(best.x - max) / sum } : { code: 'en', p: 0 };
}

/** Sends the notes of a load that took anything from the network or had trouble with a store. Never throws, never waits long. */
async function sayDownload(id: number): Promise<void> {
  const d = downloadDiag();
  if (d.firstByteMs === null && !d.events.length) return;
  const soon = <T,>(p: Promise<T> | undefined): Promise<T | null> => Promise.race([(p ?? Promise.resolve(null)).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 2000))]);
  const [est, persisted] = await Promise.all([soon(navigator.storage?.estimate?.()), soon(navigator.storage?.persisted?.())]);
  const mb = (n: number | undefined) => (n === undefined ? null : Math.round(n / 1e6));
  post({ type: 'diag', id, ...d, quotaMb: mb(est?.quota), usedMb: mb(est?.usage), persisted });
}

self.onmessage = async (e: MessageEvent<AsrRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      startDownloadDiag();
      onStorageTrouble((message) => post({ type: 'storage', id: msg.id, message }));
      try { await load(msg.model, msg.id); } finally { await sayDownload(msg.id); }
      post({ type: 'ready', id: msg.id });
      return;
    }
    if (msg.type === 'heap') {
      post({ type: 'heap', id: msg.id, ...heapInfo() });
      return;
    }
    if (msg.type === 'align') { // pure CPU work, off the main thread so a long talk never freezes the UI
      post({ type: 'aligned', id: msg.id, result: alignScript(msg.script, msg.words, msg.speech) });
      return;
    }
    if (msg.type === 'vad') {
      const probs = await speechProbabilities(msg.audio);
      post({ type: 'vad', id: msg.id, probs }, [probs.buffer]);
      return;
    }
    if (msg.type === 'gigaam-gap') {
      // Optional recovery uses only the model already working in this worker.
      if (ctc?.model !== 'ru' || msg.audio.length > MAX_GIGAAM_GAP_INPUT) {
        post({ type: 'gigaam-gap', id: msg.id, words: null });
      } else {
        const { words, wordPosteriors } = msg.audio.some((sample) => sample !== 0)
          ? await gigaamTranscribe(await ctc.ready, msg.audio, true)
          : { words: [], wordPosteriors: [] };
        post({ type: 'gigaam-gap', id: msg.id, words: words.map((word, i) => ({ ...word, posterior: wordPosteriors?.[i] ?? 0 })) });
      }
      return;
    }
    if (msg.type === 'transcribe' && (msg.model === 'ru' || msg.model === 'ru-fast')) {
      post({ type: 'result', id: msg.id, ...(await ctcTranscribe(msg.model, msg.audio)) });
      return;
    }
    // A worker started anew in the middle of a run (the idle release, docs/11 §3.7) has no Whisper: it loads the one the
    // request names, which the person agreed to and this device keeps. It used to load tiny, a 41 MB download nobody
    // was asked about, and read the speech with the weakest model (audit V-181).
    const run = await (asr ?? (load(msg.model) as Promise<AutomaticSpeechRecognitionPipeline>));
    if (msg.type === 'detect') {
      post({ type: 'language', id: msg.id, ...(await detectLanguage(run, msg.audio, msg.candidates)) });
      return;
    }
    const out = await run(msg.audio, {
      return_timestamps: 'word',
      ...(msg.language ? { language: msg.language, task: 'transcribe' } : {}),
    });
    const chunks = ((Array.isArray(out) ? out[0] : out) as { chunks?: WordChunk[] }).chunks ?? [];
    const words = chunks
      .map((c) => ({ t0: c.timestamp[0], t1: c.timestamp[1] ?? c.timestamp[0] + 0.3, text: c.text.trim() }))
      .filter((w) => w.text);
    post({ type: 'result', id: msg.id, words });
  } catch (err) {
    post({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err), heap: heapInfo() });
  }
};
