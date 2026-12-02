import { duckBreakpoints, duckGain } from '../core/duck';
import { clipEnd } from '../core/timeline';
import type { SoundEntry } from './audio';

export type EnvelopeKnot = [time: number, gain: number];

/** The clip's full gain curve. Windows and live edits cut these chords without adding new bends. */
export function envelopeKnots(entry: SoundEntry, ducks: [number, number][], volume: number): EnvelopeKnot[] {
  const { clip, fadeIn, fadeOut, duck } = entry;
  const from = clip.start, to = clipEnd(clip);
  const duckPoints = duck > 0 ? duckBreakpoints(ducks, from, to) : [];
  const times = [...new Set([from, from + fadeIn, to - fadeOut, to, ...duckPoints])]
    .filter((time) => time >= from && time <= to).sort((a, b) => a - b);
  return times.map((time) => {
    let gain = volume * (duck > 0 ? duckGain(time, ducks, duck) : 1);
    if (fadeIn > 0) gain *= Math.min(1, Math.max(0, (time - from) / fadeIn));
    if (fadeOut > 0) gain *= Math.min(1, Math.max(0, (to - time) / fadeOut));
    return [time, gain];
  });
}

/** Index of the first knot at or after a time, for a window on an already prepared envelope. */
function lowerBound(knots: readonly EnvelopeKnot[], time: number): number {
  let lo = 0, hi = knots.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (knots[mid][0] < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function knotAt(knots: readonly EnvelopeKnot[], index: number, time: number): EnvelopeKnot {
  const right = knots[index];
  if (!index || right[0] === time) return [time, right[1]];
  const [leftTime, leftGain] = knots[index - 1];
  return [time, leftGain + (right[1] - leftGain) * (time - leftTime) / (right[0] - leftTime)];
}

/** Restricts the same continuous envelope to an interval within the clip. */
export function envelopeWindow(knots: readonly EnvelopeKnot[], from: number, to: number): EnvelopeKnot[] {
  if (to <= from) return [];
  const first = lowerBound(knots, from), end = lowerBound(knots, to);
  return [knotAt(knots, first, from), ...knots.slice(knots[first][0] === from ? first + 1 : first, end), knotAt(knots, end, to)];
}
