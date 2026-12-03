import type { LineLook, TextStyle } from './types';

type PaintFields<T> = { [K in keyof Required<T>]: T[K] };
type Stroke = NonNullable<TextStyle['stroke']>;
type Outline = NonNullable<TextStyle['outline2']>;
type Background = NonNullable<TextStyle['background']>;
type Copy = NonNullable<TextStyle['copies']>[number];

const stroke = (s: Stroke) => ({
  color: s.color,
  width: s.width,
} satisfies PaintFields<Stroke>);

const outline = (s: Outline) => ({
  color: s.color,
  width: s.width,
} satisfies PaintFields<Outline>);

const background = (s: Background) => ({
  color: s.color,
  opacity: s.opacity,
  padding: s.padding,
  lines: s.lines,
  radius: s.radius,
} satisfies PaintFields<Background>);

const copy = (s: Copy) => ({
  color: s.color,
  x: s.x,
  y: s.y,
  depth: s.depth,
} satisfies PaintFields<Copy>);

const line = (s: LineLook) => ({
  font: s.font,
  weight: s.weight,
  italic: s.italic,
  scale: s.scale,
  uppercase: s.uppercase,
  letterSpacing: s.letterSpacing,
  color: s.color,
  gap: s.gap,
  dx: s.dx,
  align: s.align,
} satisfies PaintFields<LineLook>);

/** Projects bounded style data onto the style consumed by the rasterizer. */
export function textPaint(s: TextStyle) {
  return {
    font: s.font,
    size: s.size,
    weight: s.weight,
    italic: s.italic,
    color: s.color,
    align: s.align,
    stroke: s.stroke && stroke(s.stroke),
    background: s.background && background(s.background),
    shadow: s.shadow,
    uppercase: s.uppercase,
    shadowColor: s.shadowColor,
    letterSpacing: s.letterSpacing,
    lineHeight: s.lineHeight,
    gradient: s.gradient,
    outline2: s.outline2 && outline(s.outline2),
    copies: s.copies?.map(copy),
    lines: s.lines?.map(line),
  } satisfies PaintFields<TextStyle>;
}
