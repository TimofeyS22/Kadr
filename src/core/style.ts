// A text style read from a backup, a newer version or an edited file is not trusted (docs/11 §3.15): the numbers that
// decide a drawing's size and work are kept in sane ranges before drawing. Styles made in Kadr pass through unchanged.
import type { LineLook, TextStyle } from './types';

const num = (v: unknown, lo: number, hi: number, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

type Limit<T> = (out: T, source: T) => void;
// Null means a field needs no clamp at the drawing size/work boundary.
type Limits<T> = Record<keyof T, Limit<T> | null>;

const activeLimits = <T>(rules: Limits<T>): Limit<T>[] =>
  Object.values<Limit<T> | null>(rules).filter((limit) => limit !== null);

function limited<T>(source: T, limits: Limit<T>[]): T {
  const out = { ...source };
  for (const limit of limits) limit(out, source);
  return out;
}

type Stroke = NonNullable<TextStyle['stroke']>;
type Outline = NonNullable<TextStyle['outline2']>;
type Background = NonNullable<TextStyle['background']>;
type Copy = NonNullable<TextStyle['copies']>[number];

const colorWidthLimits = {
  color: null,
  width(out: Pick<Stroke, 'width'>, s: Pick<Stroke, 'width'>) { out.width = num(s.width, 0, 0.5, 0); },
};
const STROKE_LIMITS: Limits<Stroke> = colorWidthLimits;
const OUTLINE_LIMITS: Limits<Outline> = colorWidthLimits;
const strokeLimits = activeLimits(STROKE_LIMITS);
const outlineLimits = activeLimits(OUTLINE_LIMITS);

const BACKGROUND_LIMITS: Limits<Background> = {
  color: null,
  opacity(out, s) { out.opacity = num(s.opacity, 0, 1, 1); },
  padding(out, s) { if (s.padding !== undefined) out.padding = num(s.padding, 0, 3, 0.35); },
  radius(out, s) { if (s.radius !== undefined) out.radius = num(s.radius, 0, 3, 0.3); },
  lines: null,
};
const backgroundLimits = activeLimits(BACKGROUND_LIMITS);

const LINE_LIMITS: Limits<LineLook> = {
  scale(out, s) { if (s.scale !== undefined) out.scale = num(s.scale, 0.3, 3, 1); },
  gap(out, s) { if (s.gap !== undefined) out.gap = num(s.gap, -0.8, 2, 0); },
  dx(out, s) { if (s.dx !== undefined) out.dx = num(s.dx, -0.5, 0.5, 0); },
  letterSpacing(out, s) { if (s.letterSpacing !== undefined) out.letterSpacing = num(s.letterSpacing, -0.5, 2, 0); },
  font: null,
  weight: null,
  italic: null,
  uppercase: null,
  color: null,
  align: null,
};
const lineLimits = activeLimits(LINE_LIMITS);

const COPY_LIMITS: Limits<Copy> = {
  color: null,
  x(out, s) { out.x = num(s?.x, -0.5, 0.5, 0); },
  y(out, s) { out.y = num(s?.y, -0.5, 0.5, 0); },
  depth: null,
};
const copyLimits = activeLimits(COPY_LIMITS);

const STYLE_LIMITS: Limits<TextStyle> = {
  font: null,
  size(out, s) { out.size = num(s.size, 0.005, 1, 0.055); },
  weight: null,
  italic: null,
  color: null,
  align: null,
  stroke(out, s) { if (s.stroke) out.stroke = limited(s.stroke, strokeLimits); },
  outline2(out, s) { if (s.outline2) out.outline2 = limited(s.outline2, outlineLimits); },
  background(out, s) { if (s.background) out.background = limited(s.background, backgroundLimits); },
  shadow: null,
  uppercase: null,
  shadowColor: null,
  gradient: null,
  letterSpacing(out, s) { if (s.letterSpacing !== undefined) out.letterSpacing = num(s.letterSpacing, -0.5, 2, 0); },
  lineHeight(out, s) { if (s.lineHeight !== undefined) out.lineHeight = num(s.lineHeight, 0.5, 4, 1.25); },
  lines(out, s) {
    if (s.lines === undefined) return;
    // A look from a file: at most four, sizes and shifts in sane ranges (a scale of 10⁴ would make a canvas of 10⁸ px).
    out.lines = (Array.isArray(s.lines) ? s.lines : []).slice(0, 4)
      .filter((l) => typeof l === 'object' && l !== null)
      .map((l) => limited(l, lineLimits));
    if (!out.lines.length) delete out.lines;
  },
  copies(out, s) {
    if (s.copies === undefined) return;
    out.copies = (Array.isArray(s.copies) ? s.copies : []).slice(0, 4)
      .map((c) => limited(c, copyLimits));
  },
};
const styleLimits = activeLimits(STYLE_LIMITS);

export function saneStyle(s: TextStyle): TextStyle {
  return limited(s, styleLimits);
}
