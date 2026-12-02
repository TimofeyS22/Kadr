// The looks of paragraphs from a file (docs/18 ADR-П1, docs/11 §3.15): kept in ranges before a canvas is sized by them.
import { expect, it } from 'vitest';
import { saneStyle } from './style';
import type { LineLook, TextStyle } from './types';

const base: TextStyle = { font: 'inter', size: 0.06, weight: 700, italic: false, color: '#ffffff', align: 'center', stroke: null, background: null, shadow: true };

it('keeps a pair as it is made', () => {
  const lines: LineLook[] = [{ font: 'lobster', scale: 2.2, gap: -0.3 }, { font: 'montserrat', uppercase: true, letterSpacing: 0.25, scale: 0.55 }];
  expect(saneStyle({ ...base, lines }).lines).toEqual(lines);
});

it('cuts the looks of a file to four, in sane ranges', () => {
  const evil = { ...base, lines: [{ scale: 1e4, gap: -50, dx: 9, letterSpacing: 99 }, null, 'x', ...Array(9).fill({ scale: 1 })] } as unknown as TextStyle;
  const s = saneStyle(evil);
  expect(s.lines!.length).toBeLessThanOrEqual(4);
  expect(s.lines![0]).toEqual({ scale: 3, gap: -0.8, dx: 0.5, letterSpacing: 2 });
});

it('drops looks that are not a list or are all broken', () => {
  expect(saneStyle({ ...base, lines: 'x' } as unknown as TextStyle).lines).toBeUndefined();
  expect(saneStyle({ ...base, lines: [null, 3] } as unknown as TextStyle).lines).toBeUndefined();
  expect(saneStyle(base).lines).toBeUndefined();
});


it('retains explicit null and undefined and leaves the input style untouched', () => {
  const style: TextStyle = {
    ...base,
    stroke: null,
    background: null,
    outline2: undefined,
    letterSpacing: undefined,
    copies: [{ color: '#123456', x: -0.75, y: 0, depth: false }],
  };
  const expected = structuredClone(style);
  const drawn = saneStyle(style);
  expect(drawn).toStrictEqual({ ...expected, copies: [{ color: '#123456', x: -0.5, y: 0, depth: false }] });
  expect(style).toStrictEqual(expected);
});

it('bounds nested drawing work and preserves values outside those limits', () => {
  const style = {
    ...base,
    stroke: { color: '#111111', width: 9, future: 'stroke' },
    outline2: { color: '#222222', width: null, future: 'outline' },
    background: { color: '#333333', opacity: -1, padding: undefined, radius: null, lines: false, future: 'box' },
    lines: [
      { font: 'inter', scale: null, letterSpacing: undefined, future: 'line' },
      null, { dx: -9, gap: 5 }, { scale: 0.3 }, { color: '#ignored' },
    ],
    copies: [
      { color: '#444444', x: -9, y: 9, depth: false, future: 'copy' },
      null, { x: 0, y: 0 }, { x: 0.5, y: -0.5 }, { color: '#ignored' },
    ],
  };
  const expected = structuredClone(style);
  const drawn = saneStyle(style as unknown as TextStyle);
  expect(drawn).toStrictEqual({
    ...expected,
    stroke: { color: '#111111', width: 0.5, future: 'stroke' },
    outline2: { color: '#222222', width: 0, future: 'outline' },
    background: { color: '#333333', opacity: 0, padding: undefined, radius: 0.3, lines: false, future: 'box' },
    lines: [{ font: 'inter', scale: 1, letterSpacing: undefined, future: 'line' }, { dx: -0.5, gap: 2 }, { scale: 0.3 }],
    copies: [
      { color: '#444444', x: -0.5, y: 0.5, depth: false, future: 'copy' },
      { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0.5, y: -0.5 },
    ],
  });
  expect(style).toStrictEqual(expected);
});
