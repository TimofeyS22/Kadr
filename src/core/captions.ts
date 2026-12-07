// Caption logic: grouping words into on-screen pages, the active word, SRT import/export.
import { clipEnd, expectedAudioKey, isSound, soundProcessing, soundStageVersion } from './timeline';
import type { CaptionClip, CaptionEmphasis, CaptionMotion, CaptionWord, Clip, Project, SoundClip, TextStyle } from './types';

const SENTENCE_END = /[.!?…]$/;

/** Groups words into pages: at most `maxWords`, broken at long pauses and sentence ends. */
export function captionPages(words: CaptionWord[], maxWords: number, maxGap = 0.7): CaptionWord[][] {
  const pages: CaptionWord[][] = [];
  let page: CaptionWord[] = [];
  for (const w of words) {
    const prev = page.at(-1);
    const newCue = prev?.cue !== undefined && w.cue !== prev.cue;
    if (prev && (newCue || page.length >= maxWords || w.t0 - prev.t1 > maxGap || SENTENCE_END.test(prev.text))) {
      pages.push(page);
      page = [];
    }
    page.push(w);
  }
  if (page.length) pages.push(page);
  return pages;
}

// The editor's committed word arrays are immutable and can outlive a clip style change or an undo.
const captionPageCache = new WeakMap<CaptionWord[], { maxWords: number; pages: CaptionWord[][]; ordered: boolean }>();

function pageAt(words: CaptionWord[], maxWords: number, t: number): CaptionWord[] | undefined {
  let index = captionPageCache.get(words);
  if (!index || !Object.is(index.maxWords, maxWords)) {
    const pages = captionPages(words, maxWords);
    const ordered = pages.every((p, i) => i === 0 || p[0].t0 >= pages[i - 1][0].t0);
    index = { maxWords, pages, ordered };
    if (Object.isFrozen(words) && words.every(Object.isFrozen)) captionPageCache.set(words, index);
  }
  const { pages, ordered } = index;
  const covers = (p: CaptionWord[], i: number) => {
    const next = pages[i + 1];
    return t >= p[0].t0 && t < Math.min(p[p.length - 1].t1 + 0.5, next ? next[0].t0 : Infinity);
  };
  // Legacy subtitle data may have unordered page starts. Preserve its first matching page.
  if (!ordered) return pages.find(covers);
  let lo = 0, hi = pages.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (pages[mid][0].t0 <= t) lo = mid + 1;
    else hi = mid;
  }
  const page = pages[lo - 1];
  return page && covers(page, lo - 1) ? page : undefined;
}

/**
 * Page shown at clip-local time `t`: its words, the index of the word being spoken (-1 between words), how many of its
 * words have started (`shown`, for word-by-word reveal) and the seconds since the page appeared (`since`). v1.5: the
 * latest word that has started — seconds since it started (`wordSince`) and its length (`wordDur`) — for karaoke
 * fills and words that come in.
 */
export function captionAt(c: Pick<CaptionClip, 'words' | 'wordsPerPage'>, t: number): { words: string[]; active: number; shown: number; since: number; wordSince: number; wordDur: number } | null {
  const page = pageAt(c.words, Math.max(1, c.wordsPerPage), t);
  if (!page) return null;
  const shown = page.filter((w) => w.t0 <= t).length;
  const last = page[Math.max(0, shown - 1)];
  return {
    words: page.map((w) => w.text), active: page.findIndex((w) => t >= w.t0 && t < w.t1),
    shown, since: t - page[0].t0, wordSince: t - last.t0, wordDur: Math.max(0.05, last.t1 - last.t0),
  };
}

/**
 * Where the playhead stands in a caption's text at clip-local time `t` (the owner, 2026-11-13: «слово, на котором
 * остановили просмотр, должно подсвечиваться»): the line (`page`), the word in it, and the word's place among all the
 * clip's words (`index`). Between words and after the last one it is the word said last; before the first, the first:
 * there is always a place to show, whatever the moment. Null for a caption without words.
 */
export function captionCursor(c: Pick<CaptionClip, 'words' | 'wordsPerPage'>, t: number): { page: number; word: number; index: number } | null {
  const pages = captionPages(c.words, Math.max(1, c.wordsPerPage));
  if (!pages.length) return null;
  let page = 0, before = 0;
  for (let i = 1; i < pages.length && pages[i][0].t0 <= t; i++) { before += pages[i - 1].length; page = i; }
  let word = 0;
  for (let i = 1; i < pages[page].length && pages[page][i].t0 <= t; i++) word = i;
  return { page, word, index: before + word };
}

/**
 * A caption line's first word with a small first letter (v1.6, the owner: "a line should start with a small letter,
 * not a capital"). Recognizers start sentences with capitals, and a line is rarely a sentence. Abbreviations ("МГУ",
 * "NASA") and the English "I" keep theirs; quotes and brackets before the letter stay.
 */
export function lowerStart(word: string): string {
  const m = /^(\P{L}*)(\p{Lu})(.*)$/su.exec(word);
  if (!m) return word;
  const [, lead, first, rest] = m;
  if (/^\p{Lu}/u.test(rest)) return word; // an abbreviation
  if (first === 'I' && !/^\p{L}/u.test(rest)) return word; // I, I'm, I'll
  return lead + first.toLocaleLowerCase() + rest;
}

/** The words of a line as drawn: `lowerStart` applies to its first word. */
export function lineWords(c: Pick<CaptionClip, 'lowerStart'>, words: string[]): string[] {
  return c.lowerStart && words.length ? [lowerStart(words[0]), ...words.slice(1)] : words;
}

/** How long a line (`PAGE_IN_S`) or a word (`WORD_IN_S`) takes to come in, in seconds (v1.5). */
export const PAGE_IN_S = 0.25, WORD_IN_S = 0.2;
/**
 * Times that change a caption's picture (a karaoke fill, a word coming in) are stepped to 1/30 s: a word is drawn a
 * bounded number of times, and the export (30 fps) shows every step the preview shows. The bigger word's short pop
 * steps at 1/15 s: half the drawings of a whole caption, for a 0.2 s pop the eye does not count.
 */
export const stepTime = (s: number, rate = 30): number => Math.floor(s * rate + 1e-6) / rate;

const smooth = (p: number) => p * p * (3 - 2 * p);
const backOut = (p: number) => 1 + 2.70158 * (p - 1) ** 3 + 1.70158 * (p - 1) ** 2;
/** Springs past 1 and settles: 0 → ~1.12 → ~0.97 → 1. */
const springOut = (p: number) => 1 - Math.cos(p * Math.PI * 2.5) * Math.exp(-5 * p);

/**
 * A line or word coming in at progress `q` (0..1): scale `k`, sideways `x` and downward `y` shift (−1..1, scaled by
 * the caller: canvas fractions for a line, font sizes for a word) and opacity `a`. Pure, so preview = export.
 */
export function motionAt(m: CaptionMotion, q: number): { k: number; x: number; y: number; a: number } {
  const p = Math.min(1, Math.max(0, q)), s = smooth(p);
  switch (m) {
    case 'pop': return { k: 0.5 + 0.5 * backOut(p), x: 0, y: 0, a: Math.min(1, p * 3) };
    case 'fade': return { k: 1, x: 0, y: 0, a: s };
    case 'rise': return { k: 1, x: 0, y: 1 - s, a: s };
    case 'slide': return { k: 1, x: s - 1, y: 0, a: s };
    case 'zoom': return { k: 1 + 0.4 * (1 - s), x: 0, y: 0, a: s };
    case 'bounce': return { k: 0.4 + 0.6 * springOut(p), x: 0, y: 0, a: Math.min(1, p * 4) };
    default: return { k: 1, x: 0, y: 0, a: 1 }; // 'none', or a motion of a newer version
  }
}
/** The largest scale `motionAt` reaches for a motion (room the drawing must leave around a word). */
export const motionGrow = (m: CaptionMotion | undefined): number => (m === 'zoom' ? 1.4 : m === 'bounce' ? 1.15 : m === 'pop' ? 1.06 : 1);
/** The spoken word with "bigger" emphasis: 1.18×, popping from 1.32× as it starts. */
export const bigScale = (enter: number): number => 1.18 + 0.14 * (1 - smooth(Math.min(1, Math.max(0, enter))));

/** What a caption word looks like at a moment (v1.5), decided here so the drawing has no rules of its own. */
export interface WordRole {
  /** Share of the word in the highlight colour, from the left: 1 lit, 0 not, in between a karaoke fill. */
  lit: number;
  box: boolean;
  underline: boolean;
  big: boolean;
  dim: boolean;
  /** The word is coming in (words appear with a motion). */
  enter: boolean;
}
const PLAIN: WordRole = { lit: 0, box: false, underline: false, big: false, dim: false, enter: false };

/**
 * Roles of a page's words: `active` is the word being spoken (-1 between words), `said` how many have started, `fill`
 * the karaoke share of the latest one, `entering` whether the latest drawn word is still coming in. Unset emphasis
 * lights only the word being spoken (as before v1.5); the v1.5 emphases stay on the latest word through pauses.
 */
export function wordRoles(c: Pick<CaptionClip, 'highlight' | 'emphasis' | 'reveal' | 'motion'>, n: number, active: number, said: number, fill: number, entering: boolean): WordRole[] {
  const last = said - 1;
  const roles = Array.from({ length: n }, (): WordRole => ({ ...PLAIN }));
  if (c.highlight) {
    for (let i = 0; i < n; i++) {
      const r = roles[i];
      switch (c.emphasis) {
        case undefined: r.lit = i === active ? 1 : 0; break;
        case 'color': r.lit = i === last ? 1 : 0; break;
        case 'box': r.box = i === last; break;
        case 'underline': r.underline = i === last; break;
        case 'scale': r.big = i === last; r.lit = i === last ? 1 : 0; break;
        case 'fill': r.lit = i < last ? 1 : i === last ? Math.min(1, Math.max(0, fill)) : 0; break;
        case 'past': r.lit = i <= last ? 1 : 0; break;
        case 'dim': r.lit = i === last ? 1 : 0; r.dim = i > last; break;
      }
    }
  }
  if (entering && c.reveal && c.motion && c.motion !== 'none' && last >= 0 && last < n) roles[last].enter = true;
  return roles;
}

/** How captions appear (v1.0), chosen before and after generating: CapCut-style layouts. */
export type CaptionLayout = 'phrase' | 'word' | 'highlight' | 'reveal';
export const CAPTION_LAYOUTS: readonly CaptionLayout[] = ['phrase', 'word', 'highlight', 'reveal'];
const PHRASE_WORDS = 6, HIGHLIGHT_WORDS = 4;

export function captionLayout(c: Pick<CaptionClip, 'wordsPerPage' | 'highlight' | 'reveal'>): CaptionLayout {
  if (c.reveal) return 'reveal';
  if (c.wordsPerPage === 1) return 'word';
  return c.highlight ? 'highlight' : 'phrase';
}

/** Applies a layout; `accent` is the highlight color used by the highlight and reveal layouts. */
export function setCaptionLayout(c: Pick<CaptionClip, 'wordsPerPage' | 'highlight' | 'reveal'>, layout: CaptionLayout, accent: string): void {
  c.wordsPerPage = layout === 'word' ? 1 : layout === 'phrase' ? PHRASE_WORDS : HIGHLIGHT_WORDS;
  c.highlight = layout === 'highlight' || layout === 'reveal' ? (c.highlight ?? accent) : null;
  if (layout === 'reveal') c.reveal = true;
  else delete c.reveal;
}

/** Highlight color for layouts that need one when the style has none. */
export const CAPTION_ACCENT = '#ffd23f';

/** What a caption template sets (core/presets): the look, how the spoken word stands out and moves, the layout. */
export interface CaptionLook {
  id: string; style: TextStyle; highlight: string | null; wordsPerPage: number;
  layout?: CaptionLayout; emphasis?: CaptionEmphasis; motion?: CaptionMotion;
}

/**
 * Puts a template on a caption (v1.5): its look, emphasis and motion, and its layout — a template is the whole result,
 * as in CapCut; the layout can be changed after. The style is copied, so editing the caption never touches the catalog.
 */
export function applyCaptionLook(c: Pick<CaptionClip, 'style' | 'highlight' | 'wordsPerPage' | 'reveal' | 'preset' | 'emphasis' | 'motion'>, look: CaptionLook): void {
  c.style = structuredClone(look.style);
  c.preset = look.id;
  c.highlight = look.highlight;
  c.wordsPerPage = look.wordsPerPage;
  if (look.emphasis) c.emphasis = look.emphasis; else delete c.emphasis;
  if (look.motion) c.motion = look.motion; else delete c.motion;
  if (!look.layout) return;
  setCaptionLayout(c, look.layout, look.highlight ?? CAPTION_ACCENT);
  if (look.layout !== 'word') c.wordsPerPage = look.wordsPerPage;
}

/** Spreads a phrase over [t0, t1] proportionally to word length (for SRT import and plain segments). */
export function wordsFromSegment(t0: number, t1: number, text: string): CaptionWord[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const total = tokens.reduce((n, w) => n + w.length + 1, 0);
  let t = t0;
  return tokens.map((w) => {
    const d = ((w.length + 1) / total) * (t1 - t0);
    const word = { t0: t, t1: t + d, text: w };
    t += d;
    return word;
  });
}

const pad = (n: number, l = 2) => String(n).padStart(l, '0');
function srtTime(s: number): string {
  const ms = Math.max(0, Math.round(s * 1000));
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

/** SRT with one cue per page, in timeline time. */
export function toSrt(clips: CaptionClip[]): string {
  const cues: string[] = [];
  for (const c of [...clips].sort((a, b) => a.start - b.start)) {
    for (const page of captionPages(c.words, Math.max(1, c.wordsPerPage))) {
      const t0 = c.start + page[0].t0, t1 = c.start + page[page.length - 1].t1;
      if (t1 <= c.start || t0 >= c.start + c.duration) continue;
      cues.push(`${cues.length + 1}\n${srtTime(t0)} --> ${srtTime(Math.min(t1, c.start + c.duration))}\n${page.map((w) => w.text).join(' ')}\n`);
    }
  }
  return cues.join('\n');
}

// Hours are optional in WebVTT (mm:ss.ttt).
const TIME = /(?:(\d{1,4}):)?(\d{2}):(\d{2})[,.](\d{1,3})/; // hours bounded: a line of digits took minutes to scan (audit V-119)
const toSec = (m: RegExpExecArray) => +(m[1] ?? 0) * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, '0') / 1000;

/** Parses SRT or WebVTT cues into words in absolute time. Tolerates BOM, CRLF and styling tags. */
export function parseSubtitles(text: string): CaptionWord[] {
  const words: CaptionWord[] = [];
  for (const block of text.replace(/^﻿/, '').replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const m0 = TIME.exec(a), m1 = TIME.exec(b);
    if (!m0 || !m1) continue;
    // `<[^<>]*>` stays linear on a broken file: `<[^>]+>` took 50 s on 200 000 "<" without a ">" (docs/11 QA).
    const body = lines.slice(i + 1).join(' ').replace(/<[^<>]*>/g, '').trim();
    const cue = words.length ? (words[words.length - 1].cue ?? 0) + 1 : 0;
    const t0 = toSec(m0), t1 = Math.max(toSec(m1), t0 + 0.5); // a cue ending before it starts still shows its text
    if (body) for (const x of wordsFromSegment(t0, t1, body)) words.push({ ...x, cue }); // not a spread: one huge cue overflowed the stack
  }
  return words.sort((x, y) => x.t0 - y.t0);
}

/** Splits caption words at clip-local time `at`; the right part is rebased to 0. */
export function splitWords(words: CaptionWord[], at: number): [CaptionWord[], CaptionWord[]] {
  return [
    words.filter((w) => w.t0 < at),
    words.filter((w) => w.t0 >= at).map((w) => ({ ...w, t0: w.t0 - at, t1: w.t1 - at })),
  ];
}

export interface VadOptions { on: number; off: number; minSpeech: number; minSilence: number; pad: number }
// Measured in v1.0 (docs/02, caption eval): lenient thresholds (0.35/0.2, wider padding) made speech under loud music
// worse (base, RU: WER 28.6% vs 16.9%), because music then reaches Whisper as "speech". These stay.
export const DEFAULT_VAD: VadOptions = { on: 0.5, off: 0.35, minSpeech: 0.25, minSilence: 0.3, pad: 0.2 };
/**
 * GigaAM (CTC) does not invent text over music the way Whisper does, so it gets lenient thresholds (v1.4), and speech
 * stays whole across gaps under 1.5 s (v1.4.2): music between phrases no longer cuts them. Eval in docs/10 §2.
 */
export const GIGAAM_VAD: VadOptions = { on: 0.25, off: 0.15, minSpeech: 0.25, minSilence: 1.5, pad: 0.8 };

/** A transferable VAD input, padded with zeros only where the last frame extends beyond the audio. */
export function vadInput(audio: Float32Array, frame: number, first: number, last: number): Float32Array<ArrayBuffer> {
  const input = new Float32Array((last - first) * frame);
  input.set(audio.subarray(first * frame, last * frame));
  return input;
}

/** Speech segments (seconds) from per-frame speech probabilities, with hysteresis and padding. */
export function vadSegments(probs: Float32Array, frame: number, o: VadOptions = DEFAULT_VAD, duration = probs.length * frame): [number, number][] {
  const raw: [number, number][] = [];
  let start = -1;
  for (let i = 0; i <= probs.length; i++) {
    const p = i < probs.length ? probs[i] : 0;
    if (start < 0 && p >= o.on) start = i;
    else if (start >= 0 && p < o.off) { raw.push([start * frame, Math.min(duration, i * frame)]); start = -1; }
  }
  const merged: [number, number][] = [];
  for (const s of raw) {
    const last = merged[merged.length - 1];
    if (last && s[0] - last[1] < o.minSilence) last[1] = s[1];
    else merged.push([...s]);
  }
  return merged.filter(([a, b]) => b - a >= o.minSpeech).map(([a, b]) => [Math.max(0, a - o.pad), Math.min(duration, b + o.pad)]);
}

/** Groups speech segments into transcription windows no longer than `max` seconds. */
export function speechWindows(segments: [number, number][], max = 28): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of segments) {
    const last = out[out.length - 1];
    if (last && b - last[0] <= max) last[1] = b;
    else for (let start = a; start < b;) {
      // A few milliseconds in their own window give the last word too little context.
      const end = b - start <= max ? b : Math.min(start + max, b - Math.min(1, max / 2));
      out.push([start, end]);
      start = end;
    }
  }
  return out;
}

const normWord = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]/gu, '');
/** Phrases Whisper is known to invent (subtitle credits from its training data); never real speech in a video. */
const ARTIFACTS = [
  'субтитры сделал dimatorzok', 'субтитры создавал dimatorzok', 'субтитры делал dimatorzok', 'субтитры подогнал dimatorzok',
  'редактор субтитров а синецкая корректор а егорова', 'субтитры создавались сообществом amara org',
  'subtitles by the amara org community', 'transcription by castingwords',
].map((p) => p.split(' '));

/**
 * Removes Whisper artifacts: known credit lines and decoding loops (the same 1–6 words repeated, more than three
 * times for a single word or more than twice for a phrase, is cut back to one occurrence).
 */
export function dropArtifacts(words: CaptionWord[]): CaptionWord[] {
  const keys = words.map((w) => normWord(w.text));
  const drop = new Set<number>();
  for (let i = 0; i < words.length; i++) {
    for (const a of ARTIFACTS) {
      if (a.every((tok, k) => keys[i + k] !== undefined && (keys[i + k] === tok || (tok === 'dimatorzok' && keys[i + k].startsWith('dima'))))) for (let k = 0; k < a.length; k++) drop.add(i + k);
    }
  }
  for (let n = 1; n <= 6; n++) {
    for (let i = 0; i + n <= words.length; i++) {
      const gram = keys.slice(i, i + n).join(' ');
      if (!gram.trim()) continue;
      let reps = 1;
      while (keys.slice(i + reps * n, i + (reps + 1) * n).join(' ') === gram) reps++;
      if (reps > (n === 1 ? 3 : 2)) { for (let k = i + n; k < i + reps * n; k++) drop.add(k); i += reps * n - 1; }
    }
  }
  return words.filter((_, i) => !drop.has(i));
}

export const SPEECH_WORD_SLACK = 0.3;
/** Keeps words whose middle falls inside speech (drops text invented over music or silence). */
export const wordsInSpeech = (words: CaptionWord[], segments: [number, number][], slack = SPEECH_WORD_SLACK): CaptionWord[] =>
  words.filter((w) => { const m = (w.t0 + w.t1) / 2; return segments.some(([a, b]) => m >= a - slack && m <= b + slack); });

/** Where the voice actually starts inside [from, to): first 10 ms frame louder than 15 % of the segment's peak. */
export function speechOnset(audio: Float32Array, sr: number, from: number, to: number): number {
  const hop = Math.round(sr / 100);
  const i0 = Math.max(0, Math.floor(from * sr)), i1 = Math.min(audio.length, Math.ceil(to * sr));
  const rms: number[] = [];
  for (let i = i0; i + hop <= i1; i += hop) {
    let e = 0;
    for (let k = i; k < i + hop; k++) e += audio[k] * audio[k];
    rms.push(Math.sqrt(e / hop));
  }
  const peak = Math.max(0, ...rms);
  const k = rms.findIndex((v) => v > Math.max(0.01, peak * 0.15));
  return k < 0 ? from : (i0 + k * hop) / sr;
}

/**
 * Whisper's word times tend to lag the voice by a few hundred ms. For each speech segment, shift its words so
 * the first one starts at the measured voice onset. Lags outside (0.04, 0.6) s are left alone.
 */
export function alignToSpeech(words: CaptionWord[], segments: [number, number][], onsets: number[]): CaptionWord[] {
  const out = words.map((w) => ({ ...w }));
  for (const [si, [a, b]] of segments.entries()) {
    const inSeg = out.filter((w) => { const m = (w.t0 + w.t1) / 2; return m >= a && m <= b; });
    if (!inSeg.length) continue;
    const lag = inSeg[0].t0 - (onsets[si] ?? a);
    if (lag <= 0.04 || lag >= 0.6) continue;
    for (const w of inSeg) { w.t0 = Math.max(a, w.t0 - lag); w.t1 = Math.max(w.t0 + 0.05, w.t1 - lag); }
  }
  return out;
}

function beforeVoiceEffect(p: Project, c: SoundClip): SoundClip {
  if (!c.voice) return c;
  const clean = { ...c, voice: undefined, audioAssetId: undefined, audioKey: undefined };
  const source = p.assets[c.assetId];
  const cached = source?.derived;
  if (cached?.sync !== soundStageVersion(source)) return clean;

  const { cleanup, pitchKey, key } = soundProcessing(clean, source);
  const pitched = pitchKey && cached.pitch?.[pitchKey];
  if (pitched && p.assets[pitched]?.hasAudio) return { ...clean, audioAssetId: pitched, audioKey: key };
  const cleaned = cleanup === 'e' ? cached.enhance : cleanup === 'd' ? cached.denoise : undefined;
  if (!cleaned || !p.assets[cleaned]?.hasAudio) return clean;
  const unpitched = { ...clean, keepPitch: false };
  return { ...unpitched, audioAssetId: cleaned, audioKey: expectedAudioKey(unpitched, source) };
}

/** Source mix for speech recognition. Background music remains eligible when there is no other audible source in the requested parts. */
export function captionSource(p: Project, parts?: readonly (readonly [number, number])[]): Project {
  const excluded = (c: Clip) => isSound(c) && (c.guide || p.assets[c.assetId]?.soundEffect);
  const music = (c: Clip) => c.kind === 'audio' && (p.assets[c.assetId]?.backgroundMusic || p.assets[c.assetId]?.library || (c.duck ?? 0) > 0);
  const voice = p.tracks.some((t) => !t.muted && t.clips.some((c) =>
    isSound(c) && !c.muted && c.volume > 0 && !excluded(c) && !music(c) && !!p.assets[c.assetId]?.hasAudio
    && (!parts || parts.some(([from, to]) => c.start < to && clipEnd(c) > from))));
  let changed = false;
  const tracks = p.tracks.map((t) => {
    const clips = t.clips
      .filter((c) => !excluded(c) && !(voice && music(c)))
      .map((c) => isSound(c) ? beforeVoiceEffect(p, c) : c);
    if (clips.length === t.clips.length && clips.every((c, i) => c === t.clips[i])) return t;
    changed = true;
    return { ...t, clips };
  });
  return changed ? { ...p, tracks } : p;
}

// ---------- Captions for parts of the video (the owner, 2026-11-13; docs/20 ADR-С6) ----------

/** Stretches of the timeline in seconds: in order, not touching, inside [0, duration], none shorter than `min`. */
export function normalizeRanges(ranges: readonly (readonly [number, number])[], duration: number, min = 0.1): [number, number][] {
  const inside = ranges
    .map(([a, b]): [number, number] => [Math.max(0, Math.min(a, b)), Math.min(duration, Math.max(a, b))])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b - a >= min)
    .sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const r of inside) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

/** Seconds the ranges cover (normalized ranges). */
export const rangesSeconds = (ranges: readonly (readonly [number, number])[]): number => ranges.reduce((n, [a, b]) => n + (b - a), 0);

/** Segments cut to the ranges: speech found by the detector never reaches outside the part that was asked for. */
export function clipToRanges(segments: readonly (readonly [number, number])[], ranges: readonly (readonly [number, number])[]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of segments) for (const [r0, r1] of ranges) {
    const x = Math.max(a, r0), y = Math.min(b, r1);
    if (y > x) out.push([x, y]);
  }
  return out.sort((x, y) => x[0] - y[0]);
}

const middleIn = (w: CaptionWord, ranges: readonly (readonly [number, number])[]) => { const m = (w.t0 + w.t1) / 2; return ranges.some(([a, b]) => m >= a && m < b); };

/**
 * Captions made again for parts of the video: inside `ranges` the `fresh` words replace what was there, outside them
 * the `old` words stay as they were, corrections included. All times are timeline seconds.
 */
export function mergeCaptionWords(old: readonly CaptionWord[], fresh: readonly CaptionWord[], ranges: readonly (readonly [number, number])[]): CaptionWord[] {
  return [...old.filter((w) => !middleIn(w, ranges)), ...fresh.filter((w) => middleIn(w, ranges))].sort((x, y) => x.t0 - y.t0);
}

/** The words of a caption clip that it shows, in timeline seconds. */
export function clipWordsOnTimeline(c: Pick<CaptionClip, 'start' | 'duration' | 'words'>): CaptionWord[] {
  return c.words.filter((w) => w.t0 < c.duration && w.t1 > 0).map((w) => ({ ...w, t0: w.t0 + c.start, t1: w.t1 + c.start }));
}

/** Puts `words` (timeline seconds) on a caption clip, as a new clip of the same look starts and ends with its words. */
export function setClipWords(c: CaptionClip, words: readonly CaptionWord[]): void {
  const start = Math.max(0, words[0]?.t0 ?? c.start);
  c.start = start;
  c.duration = words.length ? words[words.length - 1].t1 + 0.5 - start : c.duration;
  c.words = words.map((w) => ({ ...w, t0: w.t0 - start, t1: w.t1 - start }));
}
