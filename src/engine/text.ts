import { bigScale, motionAt, motionGrow, wordRoles, type WordRole } from '../core/captions';
import { readableOn } from '../core/color';
import { saneStyle } from '../core/style';
import { textPaint } from '../core/textPaint';
import { letGo } from '../lib/canvas';
import type { LayerSource } from '../core/frame';
import type { CaptionEmphasis, CaptionMotion, CustomFontId, FontId, LineLook, TextClip, TextStyle } from '../core/types';

/** Single-channel alpha mask (e.g. person segmentation) aligned with the drawable's pixels. */
export interface SegMask { data: Uint8Array; w: number; h: number; key: string }
export interface Drawable {
  image: TexImageSource; w: number; h: number; key: string; seg?: SegMask;
  /** A stand-in frame (keyframe while scrubbing); the exact frame is rendered next. */
  approx?: boolean;
  /** Detected faces in UV space (for layers that hide faces). */
  faces?: import('../core/types').Rect[];
}

export type FontGroup = 'sans' | 'display' | 'serif' | 'script' | 'mono';

/** Bundled fonts (all with Cyrillic; Anton and Bebas borrow Cyrillic letters from Oswald). */
export const FONTS: Record<FontId, { label: string; family: string; weights: readonly number[]; group: FontGroup }> = {
  inter: { label: 'Inter', family: '"Inter", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  montserrat: { label: 'Montserrat', family: '"Montserrat", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  rubik: { label: 'Rubik', family: '"Rubik", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  nunito: { label: 'Nunito', family: '"Nunito", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  raleway: { label: 'Raleway', family: '"Raleway", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  exo: { label: 'Exo 2', family: '"Exo 2", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  comfortaa: { label: 'Comfortaa', family: '"Comfortaa", system-ui, sans-serif', weights: [400, 700], group: 'sans' },
  unbounded: { label: 'Unbounded', family: '"Unbounded", Impact, sans-serif', weights: [400, 700, 900], group: 'display' },
  oswald: { label: 'Oswald', family: '"Oswald", Impact, sans-serif', weights: [400, 700], group: 'display' },
  anton: { label: 'Anton', family: '"Anton", "Oswald", Impact, sans-serif', weights: [400], group: 'display' },
  bebas: { label: 'Bebas', family: '"Bebas Neue", "Oswald", Impact, sans-serif', weights: [400], group: 'display' },
  russo: { label: 'Russo One', family: '"Russo One", Impact, sans-serif', weights: [400], group: 'display' },
  dela: { label: 'Dela Gothic', family: '"Dela Gothic One", Impact, sans-serif', weights: [400], group: 'display' },
  days: { label: 'Days One', family: '"Days One", Impact, sans-serif', weights: [400], group: 'display' },
  tektur: { label: 'Tektur', family: '"Tektur", Impact, sans-serif', weights: [400, 700, 900], group: 'display' },
  rubikMono: { label: 'Rubik Mono', family: '"Rubik Mono One", Impact, sans-serif', weights: [400], group: 'display' },
  glitch: { label: 'Glitch', family: '"Rubik Glitch", Impact, sans-serif', weights: [400], group: 'display' },
  bubbles: { label: 'Bubbles', family: '"Rubik Bubbles", Impact, sans-serif', weights: [400], group: 'display' },
  spray: { label: 'Spray', family: '"Rubik Spray Paint", Impact, sans-serif', weights: [400], group: 'display' },
  pixel: { label: 'Pixel', family: '"Press Start 2P", Impact, sans-serif', weights: [400], group: 'display' },
  playfair: { label: 'Playfair', family: '"Playfair Display", Georgia, serif', weights: [400, 700], group: 'serif' },
  lora: { label: 'Lora', family: '"Lora", Georgia, serif', weights: [400, 700], group: 'serif' },
  ptSerif: { label: 'PT Serif', family: '"PT Serif", Georgia, serif', weights: [400, 700], group: 'serif' },
  cormorant: { label: 'Cormorant', family: '"Cormorant Garamond", Georgia, serif', weights: [400, 700], group: 'serif' },
  yeseva: { label: 'Yeseva', family: '"Yeseva One", Georgia, serif', weights: [400], group: 'serif' },
  pacifico: { label: 'Pacifico', family: '"Pacifico", cursive', weights: [400], group: 'script' },
  lobster: { label: 'Lobster', family: '"Lobster", cursive', weights: [400], group: 'script' },
  caveat: { label: 'Caveat', family: '"Caveat", cursive', weights: [400, 700], group: 'script' },
  pangolin: { label: 'Pangolin', family: '"Pangolin", cursive', weights: [400], group: 'script' },
  marck: { label: 'Marck', family: '"Marck Script", cursive', weights: [400], group: 'script' },
  amatic: { label: 'Amatic', family: '"Amatic SC", cursive', weights: [400, 700], group: 'script' },
  manrope: { label: 'Manrope', family: '"Manrope", system-ui, sans-serif', weights: [400, 700], group: 'sans' },
  onest: { label: 'Onest', family: '"Onest", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  golos: { label: 'Golos', family: '"Golos Text", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  jost: { label: 'Jost', family: '"Jost", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  fira: { label: 'Fira Sans', family: '"Fira Sans", system-ui, sans-serif', weights: [400, 700, 900], group: 'sans' },
  play: { label: 'Play', family: '"Play", Impact, sans-serif', weights: [400, 700], group: 'display' },
  ruslan: { label: 'Ruslan', family: '"Ruslan Display", Georgia, serif', weights: [400], group: 'display' },
  neucha: { label: 'Neucha', family: '"Neucha", cursive', weights: [400], group: 'script' },
  badScript: { label: 'Bad Script', family: '"Bad Script", cursive', weights: [400], group: 'script' },
  mono: { label: 'Mono', family: '"Roboto Mono", ui-monospace, monospace', weights: [400, 700], group: 'mono' },
  // docs/18 (round 1 of the art director, Ш1 checked from the files): the faces pairs are built from.
  greatVibes: { label: 'Great Vibes', family: '"Great Vibes", cursive', weights: [400], group: 'script' },
  notoSerif: { label: 'Noto Serif', family: '"Noto Serif Display", Georgia, serif', weights: [400, 600], group: 'serif' },
  oranienbaum: { label: 'Oranienbaum', family: '"Oranienbaum", Georgia, serif', weights: [400], group: 'serif' },
  tenor: { label: 'Tenor Sans', family: '"Tenor Sans", system-ui, sans-serif', weights: [400], group: 'sans' },
  ysabeau: { label: 'Ysabeau', family: '"Ysabeau", system-ui, sans-serif', weights: [400], group: 'sans' },
  plexMono: { label: 'IBM Plex Mono', family: '"IBM Plex Mono", ui-monospace, monospace', weights: [400], group: 'mono' },
  forum: { label: 'Forum', family: '"Forum", Georgia, serif', weights: [400], group: 'display' },
  poiret: { label: 'Poiret One', family: '"Poiret One", system-ui, sans-serif', weights: [400], group: 'display' },
};

export type AnyFontId = FontId | CustomFontId;
export const customFamily = (id: string): string => `Kadr Custom ${id}`;
const CUSTOM = { weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], group: 'sans' as FontGroup };

/** Font face info; user fonts map to their registered family, unknown ids (e.g. from a newer version) fall back. */
export function fontOf(id: AnyFontId): { label: string; family: string; weights: readonly number[]; group: FontGroup } {
  if (id.startsWith('custom:')) return { label: 'Custom', family: `"${customFamily(id.slice(7))}", system-ui, sans-serif`, ...CUSTOM };
  return FONTS[id as FontId] ?? FONTS.inter;
}

/** The available weight closest to the requested one, so browsers never fake bold. */
export function fontWeight(id: AnyFontId, wanted: number): number {
  return fontOf(id).weights.reduce((best, w) => (Math.abs(w - wanted) < Math.abs(best - wanted) ? w : best));
}

export const fontCss = (s: TextStyle, px: number): string =>
  `${s.italic ? 'italic ' : ''}${fontWeight(s.font, s.weight)} ${px}px ${fontOf(s.font).family}`;

const loaded = new Set<string>();
/**
 * Loads exactly the font files a text needs (Latin and/or Cyrillic subset) before it is drawn on canvas;
 * canvas drawing alone does not load web fonts, so without this the first frame would use a fallback font.
 */
export async function ensureFont(style: TextStyle, text: string): Promise<void> {
  // A text set in several faces (docs/18): the face of each paragraph's look too.
  if (style.lines?.length) await Promise.all(style.lines.map((l) => ensureFont(oneLook(lookStyle(style, l)), text)));
  const css = fontCss(style, 32);
  const key = `${css}|${/[\u0400-\u04ff]/.test(text) ? 'c' : ''}${/[a-z]/i.test(text) ? 'l' : ''}`;
  if (loaded.has(key)) return;
  await document.fonts.load(css, text || 'Aa').catch(() => undefined);
  // WebKit resolves load() before the font is whole on canvas (v1.4.9, QA: right after it the text measured a mix of
  // fallback and font, the font itself 0.5 s later), so an export after reopening a project drew Impact instead of
  // Rubik Mono. The faces are loaded directly and awaited: those of every web family in the stack (Anton and Bebas Neue
  // take their Cyrillic from Oswald), in the style asked for or, where the author drew no italic (Unbounded, Russo One,
  // Days One), the upright face the browser slants. Before (D-19) only the first family in the asked style was: on
  // WebKit those texts could be drawn, and cached, with a fallback face (e2e/qa-text-raster.spec.ts).
  const weight = fontWeight(style.font, style.weight), italic = style.italic ? 'italic' : 'normal';
  const range = (f: FontFace) => { const [a, b = a] = f.weight.split(' ').map(Number); return [a, b] as const; };
  const off = (f: FontFace) => { const [a, b] = range(f); return weight < a ? a - weight : weight > b ? weight - b : 0; };
  const faces = [...document.fonts];
  const wanted = fontOf(style.font).family.split(',').flatMap((name) => {
    const family = name.replace(/["']/g, '').trim();
    const own = faces.filter((f) => f.family.replace(/["']/g, '') === family);
    const styled = own.some((f) => f.style === italic) ? own.filter((f) => f.style === italic) : own.filter((f) => f.style === 'normal');
    const nearest = Math.min(...styled.map(off));
    return styled.filter((f) => off(f) === nearest);
  });
  await Promise.all(wanted.map((f) => f.load().catch(() => undefined)));
  loaded.add(key);
}

/** Resolves when the UI font is usable. */
export function loadFonts(): Promise<unknown> {
  // Only the UI font up front; text fonts load on demand (ensureFont) so startup stays fast.
  const specs = ['400 32px "Inter"', '700 32px "Inter"', '900 32px "Inter"'];
  return Promise.all(specs.map((s) => document.fonts.load(s, 'Aa Яя').catch(() => undefined)));
}

export const TEXT_LINE_HEIGHT = 1.25;
export const TEXT_BG_PADDING = 0.35;

/** Width of a word with `ls` extra pixels between its letters (letters are then drawn one by one). */
function wordWidth(ctx: CanvasRenderingContext2D, w: string, ls: number): number {
  if (!ls) return ctx.measureText(w).width;
  const chars = [...w];
  return chars.reduce((a, ch) => a + ctx.measureText(ch).width, 0) + ls * (chars.length - 1);
}

/**
 * The least white between the ink of two words of a text in several faces, in its size (docs/18). A connected script
 * draws its swashes into the space: «С днём» read «Сднём» in Pacifico (0.02 of the size between the ink) and Lobster
 * (0.17), Great Vibes overlaps «в городе» (−0.07); the book and sans faces leave 0.23–0.3 and are not touched.
 */
const WORD_INK = 0.22;

/**
 * How far the fit of a long accent may shrink the other lines of a text in several faces (docs/18): the accent goes as
 * small as it must to stay on one line, the support no smaller than this share of its size. Set with the block, the
 * support under «Достопримечательности» was 0.5–0.8% of the frame high, past reading on a phone (the art director's
 * finding in round 3). A support grown wider than the frame breaks between words, as any line may.
 */
const SUPPORT_FLOOR = 0.7;
/** …and never above this share of the accent's size: the accent stays the largest (at the floor alone a support in
 *  «Дерзко» outgrew a long accent in Dela Gothic). */
const SUPPORT_UNDER = 0.6;

/** The step between words that leaves WORD_INK of white between them: the overhang of each word's edge glyph counted. */
function inkSpace(ctx: CanvasRenderingContext2D, paras: string[][], px: number): number {
  let need = 0;
  for (const p of paras) for (let i = 1; i < p.length; i++) {
    const a = ctx.measureText(graphemes(p[i - 1]).at(-1) ?? ''), b = ctx.measureText(graphemes(p[i])[0] ?? '');
    need = Math.max(need, px * WORD_INK + (a.actualBoundingBoxRight - a.width) + b.actualBoundingBoxLeft);
  }
  return need;
}

function drawWord(ctx: CanvasRenderingContext2D, w: string, x: number, y: number, ls: number, stroke: boolean): void {
  if (!ls) { if (stroke) ctx.strokeText(w, x, y); else ctx.fillText(w, x, y); return; }
  for (const ch of w) {
    if (stroke) ctx.strokeText(ch, x, y); else ctx.fillText(ch, x, y);
    x += ctx.measureText(ch).width + ls;
  }
}

/** The style of a paragraph set by `look`: its face, weight and slant over the base style (docs/18 ADR-П1). */
export function lookStyle(s: TextStyle, look: LineLook): TextStyle {
  return { ...s, font: look.font ?? s.font, weight: look.weight ?? s.weight, italic: look.italic ?? s.italic };
}

/** A style with no looks of paragraphs: captions never take them (a caption is one paragraph of timed words). */
function oneLook(s: TextStyle): TextStyle {
  if (!s.lines) return s;
  const o = { ...s };
  delete o.lines;
  return o;
}

/** Graphemes, so a broken word never splits an emoji or a letter from its accent. */
const graphemes = (w: string): string[] => (typeof Intl.Segmenter === 'function'
  ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(w), (x) => x.segment) : [...w]);

/**
 * Word-wraps paragraphs; returns lines as lists of indices into `words`. A word wider than the line (a long word in
 * big letters, a hashtag, Chinese without spaces) is broken between letters instead of being cut off at the frame's
 * edges; `owner` maps each piece to the word it came from, counted across paragraphs (caption highlight and reveal).
 */
function layout(ctx: CanvasRenderingContext2D, paragraphs: string[][], maxW: number, face: (para: number) => number): { words: string[]; owner: number[]; lines: number[][]; wordPara: number[]; linePara: number[] } {
  const words: string[] = [];
  const owner: number[] = [];
  const lines: number[][] = [];
  const wordPara: number[] = [];
  const linePara: number[] = [];
  let k = 0;
  for (const [pi, para] of paragraphs.entries()) {
    const ls = face(pi); // sets the paragraph's face on ctx, gives back its spacing between letters
    let line: number[] = [];
    let text = '';
    const put = (w: string) => { line.push(words.length); words.push(w); owner.push(k); wordPara.push(pi); };
    const close = () => { lines.push(line); linePara.push(pi); };
    for (const w of para) {
      if (wordWidth(ctx, w, ls) > maxW) {
        if (line.length) { close(); line = []; }
        let piece = '', pw = 0;
        for (const g of graphemes(w)) {
          const gw = wordWidth(ctx, g, ls) + (piece ? ls : 0);
          if (piece && pw + gw > maxW) { put(piece); close(); line = []; piece = g; pw = gw; }
          else { piece += g; pw += gw; }
        }
        put(piece);
        text = piece;
      } else {
        const next = text ? `${text} ${w}` : w;
        if (line.length && wordWidth(ctx, next, ls) > maxW) { close(); line = []; text = w; }
        else text = next;
        put(w);
      }
      k++;
    }
    close();
  }
  return { words, owner, lines, wordPara, linePara };
}

/** A caption at a moment, as the renderer needs it: the caption layer's source (core/frame). */
export type CaptionState = Pick<Extract<LayerSource, { kind: 'caption' }>, 'clip' | 'words' | 'active' | 'shown' | 'said' | 'fill' | 'enter'>;

/** How a caption's words look right now (v1.5): roles from core/captions, plus what the roles are drawn with. */
interface Look { roles: WordRole[]; highlight: string; emphasis?: CaptionEmphasis; motion: CaptionMotion; reveal: boolean; enter: number }
interface Pos { i: number; x: number; y: number; li: number }
/** How the words of one paragraph are set, in output pixels (docs/18 ADR-П2). */
interface Face { font: string; px: number; ls: number; upper: boolean; lineH: number; gap: number; dx: number; align: TextStyle['align']; color: string }

/**
 * Renders text and captions to canvases sized in output pixels, LRU-cached by content and size.
 * Words are laid out one by one so a caption can highlight the word being spoken.
 */
export class TextRasterizer {
  private cache = new Map<string, Drawable | null>();
  private disposed = false;
  /**
   * Canvases of drawings the cache let go, drawn on again: a karaoke fill draws a word many times, and iOS Safari counts
   * canvases still waiting for garbage collection against its canvas memory limit.
   */
  private spare: HTMLCanvasElement[] = [];
  /** Scratch canvases: the letters' silhouette (solid copies) and one word drawn on its own (a word that moves or fades). */
  private sil: HTMLCanvasElement | null = null;
  private stamp: HTMLCanvasElement | null = null;
  /** Measures a text in several faces before it is laid out (fitOf). */
  private measure: CanvasRenderingContext2D | null = null;

  constructor(private readonly limit = 96) {}

  clear(): void { this.cache.clear(); }

  /** The owner has finished drawing. Release pixels now, including surfaces held for reuse. */
  dispose(): void {
    this.disposed = true;
    for (const drawing of this.cache.values()) {
      if (drawing?.image instanceof HTMLCanvasElement) letGo(drawing.image);
    }
    this.clear();
    for (const canvas of this.spare) letGo(canvas);
    this.spare.length = 0;
    letGo(this.sil);
    letGo(this.stamp);
    letGo(this.measure?.canvas);
    this.sil = this.stamp = this.measure = null;
  }

  /** `mask`: only the letters' fill, in white, laid out exactly as the text (the readability check on ?styles). */
  get(clip: TextClip, chars: number, W: number, H: number, mask = false): Drawable | null {
    const typing = Number.isFinite(chars);
    const text = typing ? [...clip.text].slice(0, chars).join('') : clip.text;
    const words = (t: string) => t.split('\n').map((p) => p.split(/\s+/).filter(Boolean));
    // A text in several faces fits by its whole text: typed out letter by letter, the block keeps its size (docs/18).
    const key: unknown[] = mask ? [text, clip.style, W, H, mask] : [text, clip.style, W, H];
    if (typing && (clip.style.lines || clip.fitLongWords)) key.push(clip.text);
    if (clip.fitLongWords === true) key.push({ fitLongWords: true });
    return this.cached(key, () => this.render(words(text), clip.style, W, H, null, Infinity, mask, words(clip.text), clip.fitLongWords === true));
  }

  /** `mask`: only the letters' fill, in white, laid out exactly as the caption (the readability check on ?styles). */
  getCaption(st: CaptionState, W: number, H: number, mask = false): Drawable | null {
    const { clip, words } = st;
    if (!words.length || st.shown <= 0) return null;
    const n = Math.min(st.shown, words.length);
    const roles = wordRoles(clip, words.length, st.active, st.said, st.fill, st.enter < 1);
    const look: Look = {
      roles, highlight: clip.highlight ?? '#ffffff', emphasis: clip.highlight ? clip.emphasis : undefined,
      motion: clip.motion ?? 'none', reveal: !!clip.reveal, enter: roles.some((r) => r.enter || r.big) ? st.enter : 1,
    };
    const key: unknown[] = [words, roles.map((r) => [r.lit, +r.box, +r.underline, +r.big, +r.dim, +r.enter].join('')), n, look.enter, clip.style, clip.highlight, look.emphasis ?? '', look.motion, look.reveal, W, H, mask];
    if (clip.fitLongWords === true) key.push({ fitLongWords: true });
    return this.cached(key, () => this.render([words], oneLook(clip.style), W, H, look, n, mask, undefined, clip.fitLongWords === true));
  }

  private cached(keyParts: unknown[], make: () => Drawable | null): Drawable | null {
    if (this.disposed) return null; // An aborted render can finish loading its font after disposal.
    const key = JSON.stringify(keyParts);
    if (this.cache.has(key)) {
      const hit = this.cache.get(key)!;
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const d = make();
    if (d) d.key = key;
    this.cache.set(key, d);
    if (this.cache.size > this.limit) {
      const old = this.cache.keys().next().value!;
      const gone = this.cache.get(old);
      this.cache.delete(old);
      // The compositor keeps its own copy (a texture), so a canvas the cache drops can be drawn on again.
      if (gone && gone.image instanceof HTMLCanvasElement && this.spare.length < 8) this.spare.push(gone.image);
    }
    return d;
  }

  private scratch(which: 'sil' | 'stamp', w: number, h: number): CanvasRenderingContext2D {
    const c = (this[which] ??= document.createElement('canvas'));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, w, h);
    return ctx;
  }

  /** How much a text in several faces is set smaller so that its accent paragraph fits the frame on one line. */
  private fitOf(para: string[], f: Face, W: number): number {
    const words = para.map((w) => (f.upper ? w.toLocaleUpperCase() : w));
    if (!words.length) return 1;
    const c = (this.measure ??= document.createElement('canvas').getContext('2d')!);
    c.font = f.font;
    const space = Math.max(c.measureText(' ').width + f.ls * 2, inkSpace(c, [words], f.px));
    const width = words.reduce((a, w) => a + wordWidth(c, w, f.ls), 0) + (words.length - 1) * space;
    const room = W * 0.9 - f.px * 0.4; // the frame's width less the block's own margins
    return width > room ? Math.max(0.2, room / width) : 1;
  }

  /** Keep a whole word on one line while retaining at least 72% of the intended size. */
  private fitWords(paragraphs: string[][], f: Face, s: TextStyle, W: number): number {
    const ctx = (this.measure ??= document.createElement('canvas').getContext('2d')!);
    ctx.font = f.font;
    let longest = 0;
    for (const paragraph of paragraphs) for (const word of paragraph) {
      longest = Math.max(longest, wordWidth(ctx, f.upper ? word.toLocaleUpperCase() : word, f.ls));
    }
    const extraPadding = Math.max(0, (s.background?.padding ?? TEXT_BG_PADDING) - TEXT_BG_PADDING);
    const room = W * 0.9 - 2 * f.px * (extraPadding + (s.stroke?.width ?? 0) + (s.outline2?.width ?? 0));
    return longest > room && longest > 0 ? Math.max(0.72, (room - W * 0.005) / longest) : 1;
  }

  /**
   * `shown`: only the first words are drawn (the rest keep their place in the layout, so the line never jumps).
   * Every size is a fraction of the font size, so the preview and the export (other pixel sizes) draw the same picture.
   */
  private render(paragraphs: string[][], style: TextStyle, W: number, H: number, look: Look | null, shown = Infinity, mask = false, whole?: string[][], fitLongWords = false): Drawable | null {
    if (!paragraphs.some((p) => p.length)) return null;
    const s = textPaint(saneStyle(style)); // a style from a backup decides no canvas of 10⁵ px and no 10⁷ stamps
    // The face of each paragraph (docs/18). A text with no looks has one, and is drawn exactly as before (e2e raster archive).
    const looks = s.lines?.length ? s.lines : [null];
    const facesAt = (h: number): Face[] => looks.map((l) => {
      const bpx = Math.max(4, s.size * h), fpx = l ? Math.max(4, s.size * (l.scale ?? 1) * h) : bpx;
      return {
        font: l ? fontCss(lookStyle(s, l), fpx) : fontCss(s, bpx), px: fpx, ls: ((l ? l.letterSpacing ?? s.letterSpacing : s.letterSpacing) ?? 0) * fpx,
        upper: l?.uppercase ?? !!s.uppercase, lineH: fpx * (s.lineHeight ?? TEXT_LINE_HEIGHT), gap: (l?.gap ?? 0) * bpx,
        dx: l?.dx ?? 0, align: l?.align ?? s.align, color: l?.color ?? s.color,
      };
    });
    // The accent of a text in several faces — the paragraph of its largest look, the first one unless the lines were
    // swapped («Поменять местами») — is never broken between words: if it is wider than the frame, the whole block is set
    // smaller (docs/18 ADR-П2).
    const accent = looks.reduce((a, l, i) => ((l?.scale ?? 1) > (looks[a]?.scale ?? 1) ? i : a), 0);
    const fit = looks.length > 1 ? this.fitOf((whole ?? paragraphs)[accent] ?? [], facesAt(H)[accent], W)
      : fitLongWords ? this.fitWords(whole ?? paragraphs, facesAt(H)[0], s, W) : 1;
    const px = Math.max(4, s.size * H * fit);
    const keep = (i: number) => Math.max(fit, Math.min(SUPPORT_FLOOR, (fit * (looks[accent]?.scale ?? 1) * SUPPORT_UNDER) / (looks[i]?.scale ?? 1)));
    const faces = fit < SUPPORT_FLOOR ? facesAt(H * fit).map((f, i) => (i === accent ? f : facesAt(H * keep(i))[i])) : facesAt(H * fit);
    const multi = faces.length > 1;
    const faceOf = (para: number) => faces[Math.min(para, faces.length - 1)];
    const paras = paragraphs.map((p, pi) => (faceOf(pi).upper ? p.map((w) => w.toLocaleUpperCase()) : p));
    const canvas = this.spare.pop() ?? document.createElement('canvas');
    let ctx = canvas.getContext('2d')!;
    const font = faces[0].font;
    ctx.font = font;
    const ls = faces[0].ls;
    const bg = s.background;
    const bgPad = bg ? px * (bg.padding ?? TEXT_BG_PADDING) : 0;
    // A wide background padding narrows the lines, so the block still fits the frame.
    const { words, owner, lines, wordPara, linePara } = layout(ctx, paras, Math.max(px * 2, W * 0.9 - 2 * Math.max(0, bgPad - px * TEXT_BG_PADDING)),
      (pi) => { if (multi) ctx.font = faceOf(pi).font; return faceOf(pi).ls; });
    const faceW = (i: number) => faceOf(wordPara[i]);
    const faceL = (li: number) => faceOf(linePara[li]);
    const stroke = s.stroke ? s.stroke.width * px : 0;
    const ring = stroke + (s.outline2 ? s.outline2.width * px : 0); // outer edge of the outlines
    // Thick outlines eat a narrow space (heavy faces have 0.19–0.2 em): words keep a visible gap; the bigger spoken
    // word gets room of its own.
    const sideways = Math.max(0, ...(s.copies ?? []).map((c) => Math.abs(c.x) * px)); // solid copies to the side fill the gap too
    // In several faces, a script's swashes keep WORD_INK of white between words; one face is drawn as it always was.
    const spaceIn = (f: (typeof faces)[number]) => {
      if (multi) ctx.font = f.font;
      const ink = multi ? inkSpace(ctx, paras.filter((_, pi) => faceOf(pi) === f), f.px) : 0;
      return Math.max(ctx.measureText(' ').width + f.ls * 2, ink, (ring + sideways) * 2 + px * 0.06) + (look?.emphasis === 'scale' ? px * 0.14 : 0);
    };
    const spaces = new Map(faces.map((f) => [f, spaceIn(f)]));
    const wordW = words.map((w, i) => { if (multi) ctx.font = faceW(i).font; return wordWidth(ctx, w, faceW(i).ls); });
    const lineW = lines.map((l, li) => l.reduce((a, i) => a + wordW[i], 0) + spaces.get(faceL(li))! * Math.max(0, l.length - 1));
    const lineH = faces[0].lineH;
    const lh = lines.map((_, li) => faceL(li).lineH);
    const reach = Math.max(0, ...(s.copies ?? []).map((c) => Math.max(Math.abs(c.x), Math.abs(c.y)) * px));
    const glow = s.shadow && !!s.shadowColor;
    const pad = (bg ? bgPad : px * 0.2) + ring + reach + (glow ? px * 0.3 : 0);
    // Room for words drawn bigger or shifted than their place in the layout (a word that pops in, the bigger spoken word).
    // A long spoken word grows less (bigger), so it never covers its neighbours: at most ~0.2 font sizes a side.
    const big = (i: number) => 1 + (bigScale(look!.enter) - 1) * Math.min(1, (px * 1.2) / Math.max(1, wordW[i]));
    const grow = look?.reveal ? motionGrow(look.motion) : 1;
    const mx = (Math.max(0, ...wordW) * (grow - 1)) / 2 + (look?.reveal && look.motion === 'slide' ? px * 0.6 : 0) + (look?.emphasis === 'scale' ? px * 0.2 : 0);
    const my = px * (Math.max(grow, look?.emphasis === 'scale' ? bigScale(0) : 1) - 1) * 0.6 + (look?.reveal && look.motion === 'rise' ? px * 0.4 : 0);
    const w = Math.ceil(Math.max(1, ...lineW) + pad * 2 + mx * 2);
    const inner = w - mx * 2; // the text block's width without that room
    const vpad = pad + Math.max(0, ...faces.map((f) => (f.px * TEXT_LINE_HEIGHT - f.lineH) / 2)); // tight lines still fit their glyphs
    // Where each line starts: one after another, the gap of a look before its paragraph (below zero they tuck in).
    const tops: number[] = [];
    let below = 0;
    for (const [li] of lines.entries()) {
      if (li > 0 && linePara[li] !== linePara[li - 1]) below += faceL(li).gap;
      tops.push(below);
      below += lh[li];
    }
    const lift = Math.min(0, ...tops);
    const blockH = multi ? Math.max(1, ...tops.map((t, li) => t - lift + lh[li])) : lines.length * lineH;
    const h = Math.ceil(blockH + vpad * 2 + my * 2);
    const yOf = (li: number) => (multi ? my + vpad + tops[li] - lift + lh[li] / 2 : my + vpad + lineH * (li + 0.5));
    canvas.width = w;
    canvas.height = h;
    ctx = canvas.getContext('2d')!; // resizing resets context state
    const setup = (c: CanvasRenderingContext2D) => { c.font = font; c.textBaseline = 'middle'; c.textAlign = 'left'; c.lineJoin = 'round'; };
    setup(ctx);
    const positions: Pos[] = lines.flatMap((l, li) => {
      const f = faceL(li);
      let x = mx + (f.align === 'left' ? pad : f.align === 'right' ? inner - pad - lineW[li] : (inner - lineW[li]) / 2);
      if (f.dx) x += f.dx * inner;
      const y = yOf(li);
      const gap = spaces.get(f)!; // the space of the line's own face
      return l.map((i) => { const p = { i, x, y, li }; x += wordW[i] + gap; return p; });
    }).filter((p) => owner[p.i] < shown);
    const role = (p: Pos): WordRole | undefined => look?.roles[owner[p.i]];
    /** Sets the face of the word's paragraph on `c` (only when a text has several) and gives its spacing between letters. */
    const fw = (c: CanvasRenderingContext2D, p: Pos): number => { if (!multi) return ls; const f = faceW(p.i); c.font = f.font; return f.ls; };

    if (bg && !mask) {
      ctx.globalAlpha = bg.opacity;
      ctx.fillStyle = bg.color;
      ctx.beginPath();
      const r = px * (bg.radius ?? 0.3);
      if (bg.lines) {
        // One box per line, hugging the words drawn so far; one fill, so where boxes overlap the colour stays even.
        const ex = bgPad + ring, ey = (bgPad + ring) * 0.55;
        for (let li = 0; li < lines.length; li++) {
          const on = positions.filter((p) => p.li === li);
          if (!on.length) continue;
          const x0 = on[0].x - ex, x1 = on[on.length - 1].x + wordW[on[on.length - 1].i] + ex, y = on[0].y;
          ctx.roundRect(x0, y - lh[li] / 2 - ey, x1 - x0, lh[li] + ey * 2, r);
        }
      } else ctx.roundRect(mx, my, inner, h - my * 2, r);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    const grads = new Map<CanvasRenderingContext2D, CanvasGradient[]>();
    const gradient = (c: CanvasRenderingContext2D, li: number): CanvasGradient => {
      let g = grads.get(c);
      if (!g) grads.set(c, (g = []));
      if (!g[li]) {
        const y = yOf(li), f = faceL(li);
        g[li] = c.createLinearGradient(0, y - f.px * 0.45, 0, y + f.px * 0.45);
        g[li].addColorStop(0, f.color);
        g[li].addColorStop(1, s.gradient!);
      }
      return g[li];
    };
    const hl = look?.highlight ?? s.color;
    const fillOf = (c: CanvasRenderingContext2D, p: Pos, r: WordRole | undefined): string | CanvasGradient =>
      mask ? '#ffffff' : r?.box ? readableOn(hl, s.color) : r && r.lit >= 1 ? hl : s.gradient ? gradient(c, p.li) : faceL(p.li).color;

    // Solid copies under the letters: their silhouette (outlines included) is drawn once and stamped at each offset.
    const copies = (c: CanvasRenderingContext2D, ps: Pos[]) => {
      const list = s.copies?.filter((cp) => cp.x || cp.y);
      const at = ps.filter((p) => !role(p)?.box);
      if (mask || !list?.length || !at.length) return;
      const sc = this.scratch('sil', w, h);
      setup(sc);
      sc.fillStyle = sc.strokeStyle = '#000000';
      sc.lineWidth = ring * 2;
      for (const p of at) { if (ring > 0) drawWord(sc, words[p.i], p.x, p.y, fw(sc, p), true); drawWord(sc, words[p.i], p.x, p.y, fw(sc, p), false); }
      // Only the letters' box is recoloured and stamped (a 3D block stamps it at every step).
      const e = ring + px * 0.1;
      const x0 = Math.max(0, Math.floor(Math.min(...at.map((p) => p.x)) - e)), x1 = Math.min(w, Math.ceil(Math.max(...at.map((p) => p.x + wordW[p.i])) + e));
      const y0 = Math.max(0, Math.floor((multi ? Math.min(...at.map((p) => p.y - lh[p.li] / 2)) : Math.min(...at.map((p) => p.y)) - lineH / 2) - e));
      const y1 = Math.min(h, Math.ceil((multi ? Math.max(...at.map((p) => p.y + lh[p.li] / 2)) : Math.max(...at.map((p) => p.y)) + lineH / 2) + e));
      if (x1 <= x0 || y1 <= y0) return;
      for (const cp of list) {
        sc.globalCompositeOperation = 'source-in';
        sc.fillStyle = cp.color;
        sc.fillRect(x0, y0, x1 - x0, y1 - y0);
        const steps = cp.depth ? Math.max(1, Math.ceil((Math.max(Math.abs(cp.x), Math.abs(cp.y)) * px) / Math.max(1, px * 0.02))) : 1;
        for (let j = steps; j >= 1; j--) c.drawImage(this.sil!, x0, y0, x1 - x0, y1 - y0, x0 + (cp.x * px * j) / steps, y0 + (cp.y * px * j) / steps, x1 - x0, y1 - y0);
      }
    };

    // Everything a group of words needs, bottom to top; pass by pass, so no word's outline covers a neighbour's letters.
    const paint = (c: CanvasRenderingContext2D, ps: Pos[]) => {
      for (const p of ps) {
        if (mask || !role(p)?.box) continue;
        c.fillStyle = hl;
        c.beginPath();
        c.roundRect(p.x - px * 0.16, p.y - px * 0.6, wordW[p.i] + px * 0.32, px * 1.16, px * 0.22);
        c.fill();
      }
      copies(c, ps);
      const outlined = mask ? [] : ps.filter((p) => !role(p)?.box);
      // A glow goes under the outlines: drawn with the letters it would cover the outline and blur the letters' edge.
      const glowFirst = glow && !bg && !mask && outlined.length > 0 && ring > 0;
      if (glowFirst) {
        c.shadowColor = s.shadowColor!;
        c.shadowBlur = px * 0.45;
        c.fillStyle = s.color; // only the glow shows: the letters are drawn again over it
        for (const p of outlined) drawWord(c, words[p.i], p.x, p.y, fw(c, p), false);
        c.shadowColor = 'transparent';
        c.shadowBlur = 0;
      }
      if (s.outline2 && s.outline2.width > 0) {
        c.strokeStyle = s.outline2.color;
        c.lineWidth = ring * 2;
        for (const p of outlined) drawWord(c, words[p.i], p.x, p.y, fw(c, p), true);
      }
      if (s.stroke && stroke > 0) {
        c.strokeStyle = s.stroke.color;
        c.lineWidth = stroke * 2;
        for (const p of outlined) drawWord(c, words[p.i], p.x, p.y, fw(c, p), true);
      }
      if (s.shadow && !bg && !mask && !glowFirst) {
        c.shadowColor = s.shadowColor ?? 'rgba(0,0,0,0.55)';
        c.shadowBlur = px * (glow ? 0.45 : 0.18);
        c.shadowOffsetY = glow ? 0 : px * 0.05;
      }
      // Gradient letters: drawn in one colour, then each line's gradient laid over them at once (gradient text drawn
      // letter by letter is several times slower in WebKit).
      const graded = s.gradient && !mask ? ps.filter((p) => { const r = role(p); return !r?.box && !(r && r.lit >= 1); }) : [];
      if (graded.length) {
        const sc = this.scratch('sil', w, h);
        setup(sc);
        sc.fillStyle = '#000000';
        for (const p of graded) drawWord(sc, words[p.i], p.x, p.y, fw(sc, p), false);
        sc.globalCompositeOperation = 'source-atop'; // 'source-in' would also clear the other lines' letters
        for (const li of new Set(graded.map((p) => p.li))) {
          const top = li === 0 ? 0 : multi ? yOf(li) - lh[li] / 2 : my + vpad + lineH * li;
          const bottom = li === lines.length - 1 ? h : multi ? yOf(li) + lh[li] / 2 : my + vpad + lineH * (li + 1);
          sc.fillStyle = gradient(sc, li);
          sc.fillRect(0, top, w, bottom - top);
        }
        c.drawImage(this.sil!, 0, 0);
      }
      for (const p of ps) { if (graded.includes(p)) continue; c.fillStyle = fillOf(c, p, role(p)); drawWord(c, words[p.i], p.x, p.y, fw(c, p), false); }
      c.shadowColor = 'transparent';
      c.shadowBlur = 0;
      c.shadowOffsetY = 0;
      if (mask) return;
      for (const p of ps) {
        const r = role(p);
        if (r && r.lit > 0 && r.lit < 1) {
          // Karaoke: the sung part of the word in the highlight colour.
          c.save();
          c.beginPath();
          c.rect(p.x - px, p.y - lineH, px + wordW[p.i] * r.lit, lineH * 2);
          c.clip();
          c.fillStyle = hl;
          drawWord(c, words[p.i], p.x, p.y, fw(c, p), false);
          c.restore();
        }
        if (r?.underline) {
          const uh = px * 0.09;
          c.beginPath();
          c.roundRect(p.x, p.y + px * 0.5 - uh / 2, wordW[p.i], uh, uh / 2);
          if (s.stroke && stroke > 0) { c.strokeStyle = s.stroke.color; c.lineWidth = Math.min(stroke, px * 0.06) * 2; c.stroke(); }
          c.fillStyle = hl;
          c.fill();
        }
      }
    };

    // A word that moves, grows or fades is drawn on its own and placed over the others; the rest are drawn together.
    const motion = (p: Pos) => {
      const r = role(p);
      let k = 1, dx = 0, dy = 0, a = r?.dim ? 0.5 : 1;
      if (r?.big) k *= big(p.i);
      if (r?.enter) { const m = motionAt(look!.motion, look!.enter); k *= m.k; dx += m.x * px * 0.6; dy += m.y * px * 0.4; a *= m.a; }
      return { k, dx, dy, a: mask ? 1 : a };
    };
    const still = positions.filter((p) => { const m = motion(p); return m.k === 1 && !m.dx && !m.dy && m.a === 1; });
    paint(ctx, still);
    for (const p of positions) {
      if (still.includes(p)) continue;
      const { k, dx, dy, a } = motion(p);
      if (a <= 0 || k <= 0) continue;
      // Only the word's own box is drawn and placed (outlines, copies, glow and its highlight box included): a word that
      // moves costs its size, not the whole caption's.
      const e = ring + reach + (glow ? px * 0.45 : 0) + px * 0.25;
      const cx = p.x + wordW[p.i] / 2;
      const hw = (wordW[p.i] / 2 + e) * k, hh = (lineH / 2 + e) * k;
      const x0 = Math.max(0, Math.floor(cx + dx - hw)), y0 = Math.max(0, Math.floor(p.y + dy - hh));
      const x1 = Math.min(w, Math.ceil(cx + dx + hw)), y1 = Math.min(h, Math.ceil(p.y + dy + hh));
      if (x1 <= x0 || y1 <= y0) continue;
      const sc = this.scratch('stamp', x1 - x0, y1 - y0);
      setup(sc);
      sc.translate(cx + dx - x0, p.y + dy - y0);
      sc.scale(k, k);
      sc.translate(-cx, -p.y);
      paint(sc, [p]);
      ctx.globalAlpha = a;
      ctx.drawImage(this.stamp!, x0, y0);
      ctx.globalAlpha = 1;
    }
    return { image: canvas, w, h, key: '' };
  }
}
