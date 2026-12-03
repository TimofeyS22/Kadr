// buildFrame: project + time → a flat list of layers with resolved parameters.
// Shared by preview and export, so what you see is what you export.
import { evalAnim } from './anim';
import { PAGE_IN_S, WORD_IN_S, captionAt, lineWords, motionAt, stepTime } from './captions';
import { effectCode, punchScale, seedOf, shake } from './effects';
import { resolveAdjust } from './filters';
import { clamp, clipEnd, mainTrack, sourceTime } from './timeline';
import type {
  Adjustments, BlendMode, CaptionClip, ChromaKey, Clip, Look, LutData, Mask, Project, ProjectSettings, Rect, TextAnim, TextClip, TextLoop, TransitionType, VisualClip,
} from './types';

export type LayerSource =
  | { kind: 'video'; clipId: string; assetId: string; time: number }
  | { kind: 'image'; assetId: string }
  | { kind: 'text'; clip: TextClip; chars: number }
  | {
    kind: 'caption'; clip: CaptionClip; words: string[]; active: number; /** words drawn (reveal layout) */ shown: number;
    /** v1.5: words started so far; karaoke share of the latest one (0..1); the latest drawn word coming in (0..1, 1 = in). */
    said: number; fill: number; enter: number;
  }
  | { kind: 'solid'; color: string };

export interface Layer {
  id: string;
  source: LayerSource;
  /** contain/cover: fit the source into the canvas; native: source pixels are canvas pixels. */
  fit: 'contain' | 'cover' | 'native';
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  adjust: Adjustments | null;
  chroma: ChromaKey | null;
  /** Source sub-rectangle to show (video/image crop). */
  crop: Rect | null;
  mask: Mask | null;
  /** Cut out people (segmentation mask applied as alpha). */
  removeBg: boolean;
  /** Mirrored source: [x, y], 1 = flipped (texture, segmentation and privacy flip together). */
  flip: [number, number];
  blend: BlendMode;
  blur: boolean;
  /** Reveal mask in canvas space: direction (dx, dy) and progress 0..1. */
  wipe: [number, number, number] | null;
  selectable: boolean;
  /** Shader effect: code (see core/effects), amount 0..1, clip-local time, per-clip seed. */
  fx: { code: number; amount: number; time: number; seed: number } | null;
  /** 3D LUT applied after color adjustments. */
  lut: { id: string; lut: LutData; intensity: number } | null;
  /** Areas to hide, in layer space [cx, cy, w, h]; `faces` asks the renderer to detect faces too. */
  privacy: { areas: [number, number, number, number][]; faces: boolean; pixelate: boolean } | null;
}

export interface FrameDesc { t: number; background: string; layers: Layer[] }

/**
 * A clip's edges, as frames see them, 0.1 ms early: times are stored to the microsecond, where a frame (1/30 s) is not
 * exact, so trims a frame at a time ended a clip a few µs past a frame's time — that frame showed the clip's last
 * picture twice and the next clip's first one never (Q-7). The decoder picks its frame with the same 0.1 ms (MediaPool).
 */
const EDGE_S = 1e-4;
const active = (c: Clip, t: number) => t >= c.start - EDGE_S && t < clipEnd(c) - EDGE_S;
const smooth = (p: number) => p * p * (3 - 2 * p);
const backOut = (p: number) => 1 + 2.70158 * (p - 1) ** 3 + 1.70158 * (p - 1) ** 2;
const WORD_POP_S = 0.16;

function textAnim(a: TextAnim, p: number, layer: Layer, clip: TextClip): void {
  if (a.type === 'none' || p >= 1) return;
  const q = clamp(p, 0, 1), s = smooth(q);
  switch (a.type) {
    case 'fade': layer.opacity *= s; break;
    case 'rise': layer.opacity *= s; layer.y += (1 - s) * 0.04; break;
    case 'pop': layer.scale *= Math.max(0.01, 0.5 + 0.5 * backOut(q)); layer.opacity *= Math.min(1, q * 3); break;
    case 'typewriter':
      if (layer.source.kind === 'text') layer.source.chars = Math.floor(q * [...clip.text].length); break;
    // v1.5
    case 'slideLeft': layer.opacity *= s; layer.x -= (1 - s) * 0.25; break;
    case 'slideRight': layer.opacity *= s; layer.x += (1 - s) * 0.25; break;
    case 'drop': layer.opacity *= Math.min(1, q * 3); layer.y -= (1 - backOut(q)) * 0.12; break;
    case 'zoom': layer.opacity *= s; layer.scale *= 1 + (1 - s) * 0.8; break;
    case 'spin': layer.opacity *= s; layer.rotation -= (1 - s) * 120; layer.scale *= Math.max(0.01, 0.4 + 0.6 * s); break;
    case 'blur': layer.opacity *= s; layer.fx = { code: 3, amount: 1 - s, time: 0, seed: 0 }; break;
  }
}

/** The frame with one clip's colour and effect left out: "before" while a person holds Before / after. Preview only. */
export const withoutLook = (desc: FrameDesc, clipId: string): FrameDesc => ({
  ...desc,
  layers: desc.layers.map((l) => (l.id === clipId ? { ...l, adjust: null, lut: null, fx: null } : l)),
});

/** v1.5: repeating motion, deterministic in clip time (preview = export). */
function textLoop(loop: TextLoop, local: number, layer: Layer): void {
  if (loop.type === 'none' || loop.period <= 0) return;
  const w = Math.sin((local / loop.period) * Math.PI * 2);
  switch (loop.type) {
    case 'pulse': layer.scale *= 1 + 0.06 * w; break;
    case 'float': layer.y += 0.012 * w; break;
    case 'swing': layer.rotation += 6 * w; break;
    case 'shake': { const s = shake(local, 0.6, 0.29); layer.x += s.dx * 0.5; layer.y += s.dy * 0.5; layer.rotation += s.rot; break; }
    case 'blink': layer.opacity *= 0.55 + 0.45 * (0.5 + 0.5 * Math.cos((local / loop.period) * Math.PI * 2)); break;
  }
}

function resolveColor(layer: Layer, c: Look): void {
  layer.adjust = resolveAdjust(c.adjust, c.filter);
}

/** A Look field must have a frame rule for preview and export, even when several fields share one rule. */
const FRAME_LOOK: Record<keyof Look, (layer: Layer, c: Look & { id: string }, p: Project, local: number) => void> = {
  adjust: resolveColor,
  filter: resolveColor,
  chroma(layer, c) { layer.chroma = c.chroma.enabled ? c.chroma : null; },
  crop(layer, c) { layer.crop = c.crop ?? null; },
  mask(layer, c) { layer.mask = c.mask ?? null; },
  removeBg(layer, c) { layer.removeBg = !!c.removeBg; },
  flipX(layer, c) { layer.flip[0] = c.flipX ? 1 : 0; },
  flipY(layer, c) { layer.flip[1] = c.flipY ? 1 : 0; },
  effect(layer, c, _p, local) {
    const ef = c.effect;
    if (!(ef && ef.amount > 0)) return;
    const seed = seedOf(c.id);
    if (ef.id === 'shake') {
      const s = shake(local, ef.amount, seed);
      layer.x += s.dx; layer.y += s.dy; layer.rotation += s.rot;
      layer.scale *= 1 + 0.05 * ef.amount; // hide the moving edges
    } else if (ef.id === 'zoomPunch') layer.scale *= punchScale(local, ef.amount);
    else layer.fx = { code: effectCode(ef.id), amount: ef.amount, time: local, seed };
  },
  lut(layer, c, p) {
    const ref = c.lut;
    const lut = ref && p.luts?.[ref.id];
    if (lut && ref.intensity > 0) layer.lut = { id: ref.id, lut, intensity: ref.intensity };
  },
  privacy(layer, c, _p, local) {
    const pv = c.privacy;
    if (pv && (pv.faces || pv.areas.length)) {
      layer.privacy = {
        faces: pv.faces,
        pixelate: pv.style === 'pixelate',
        areas: pv.areas.map((a) => [evalAnim(a.x, local), evalAnim(a.y, local), a.w, a.h]),
      };
    }
  },
};
const frameLookFields = [...new Set(Object.values(FRAME_LOOK))];

export function visualLayer(p: Project, c: VisualClip, t: number): Layer {
  const local = t - c.start;
  const tf = c.transform;
  const layer: Layer = {
    id: c.id,
    source: { kind: 'solid', color: '#000' },
    fit: 'contain',
    x: evalAnim(tf.x, local),
    y: evalAnim(tf.y, local),
    scale: evalAnim(tf.scale, local),
    rotation: evalAnim(tf.rotation, local),
    opacity: clamp(evalAnim(tf.opacity, local), 0, 1),
    adjust: null,
    chroma: null,
    crop: null,
    mask: null,
    removeBg: false, flip: [0, 0],
    blend: c.blend,
    blur: false,
    wipe: null,
    selectable: true,
    fx: null,
    lut: null,
    privacy: null,
  };
  if (c.kind === 'text') {
    layer.fit = 'native';
    layer.source = { kind: 'text', clip: c, chars: Infinity };
    if (c.loop) textLoop(c.loop, local, layer);
    if (c.animIn.duration > 0) textAnim(c.animIn, local / c.animIn.duration, layer, c);
    if (c.animOut.duration > 0) textAnim(c.animOut, (c.duration - local) / c.animOut.duration, layer, c);
    return layer;
  }
  if (c.kind === 'caption') {
    const at = captionAt(c, local);
    layer.fit = 'native';
    const words = lineWords(c, at?.words ?? []);
    const emphasis = c.highlight ? c.emphasis : undefined;
    const motion = c.motion ?? 'none';
    // Karaoke fill and a word coming in change the picture within a word: stepped (stepTime) so each word is drawn a
    // bounded number of times; everything else stays 1 and is drawn once per word.
    const step = at ? stepTime(at.wordSince) : 0;
    const fill = at && emphasis === 'fill' ? clamp(step / at.wordDur, 0, 1) : 1;
    const wordIn = !!c.reveal && motion !== 'none';
    const enter = at && (wordIn || emphasis === 'scale') ? clamp((wordIn ? step : stepTime(at.wordSince, 15)) / WORD_IN_S, 0, 1) : 1;
    layer.source = {
      kind: 'caption', clip: c, words, active: at?.active ?? -1, shown: c.reveal ? (at?.shown ?? 0) : words.length,
      said: at?.shown ?? 0, fill, enter,
    };
    if (!at) return layer;
    if (c.motion === undefined) {
      // One word at a time: each word pops in (CapCut's "bounce"), so the rhythm of speech is visible.
      if (c.wordsPerPage === 1 && !c.reveal && at.since < WORD_POP_S) layer.scale *= 0.75 + 0.25 * backOut(at.since / WORD_POP_S);
    } else if (!c.reveal && motion !== 'none' && at.since < PAGE_IN_S) {
      // v1.5: the whole line comes in (words that appear come in one by one, drawn by the text renderer).
      const m = motionAt(motion, at.since / PAGE_IN_S);
      layer.scale *= Math.max(0.01, m.k);
      layer.opacity *= m.a;
      layer.x += m.x * 0.12;
      layer.y += m.y * 0.03;
    }
    return layer;
  }
  for (const apply of frameLookFields) apply(layer, c, p, local);
  if (c.kind === 'image') layer.source = { kind: 'image', assetId: c.assetId };
  else {
    const dur = p.assets[c.assetId]?.duration ?? Infinity;
    layer.source = { kind: 'video', clipId: c.id, assetId: c.assetId, time: clamp(sourceTime(c, t), 0, Math.max(0, dur - 1e-3)) };
  }
  return layer;
}

function solid(color: string, opacity: number): Layer {
  return {
    id: '__dip', source: { kind: 'solid', color }, fit: 'cover', x: 0, y: 0, scale: 1, rotation: 0, opacity,
    adjust: null, chroma: null, crop: null, mask: null, removeBg: false, flip: [0, 0], blend: 'normal', blur: false, wipe: null, selectable: false,
    fx: null, lut: null, privacy: null,
  };
}

/** Mutates the outgoing (a) and incoming (b) layers; may return an extra layer drawn on top. */
export function applyTransition(type: TransitionType, p: number, a: Layer, b: Layer): Layer | null {
  const s = smooth(p);
  switch (type) {
    case 'fade': b.opacity *= p; return null;
    case 'black':
    case 'white':
      if (p < 0.5) b.opacity = 0; else a.opacity = 0;
      return solid(type === 'black' ? '#000000' : '#ffffff', 1 - Math.abs(2 * p - 1));
    case 'slideLeft': a.x -= s; b.x += 1 - s; return null;
    case 'slideRight': a.x += s; b.x -= 1 - s; return null;
    case 'slideUp': a.y -= s; b.y += 1 - s; return null;
    case 'slideDown': a.y += s; b.y -= 1 - s; return null;
    case 'wipeLeft': b.wipe = [-1, 0, s]; return null;
    case 'wipeRight': b.wipe = [1, 0, s]; return null;
    case 'zoom': a.scale *= 1 + s; a.opacity *= 1 - p; b.opacity *= p; b.scale *= 1.2 - 0.2 * s; return null;
    // v0.7: hard cut in the middle, disguised by motion, blur or a flash (deterministic in p).
    case 'whip': {
      const v = 1 - Math.abs(2 * p - 1); // speed: 0 → 1 → 0
      if (p < 0.5) { b.opacity = 0; a.x -= s * 0.9; } else { a.opacity = 0; b.x += (1 - s) * 0.9; }
      for (const l of [a, b]) l.fx = { code: 5, amount: v, time: 0, seed: 0 };
      return null;
    }
    case 'spin': {
      const k = p < 0.5 ? smooth(p * 2) : 1 - smooth((p - 0.5) * 2);
      if (p < 0.5) { b.opacity = 0; a.rotation += k * 180; a.scale *= 1 + 0.4 * k; } else { a.opacity = 0; b.rotation -= k * 180; b.scale *= 1 + 0.4 * k; }
      for (const l of [a, b]) l.fx = { code: 5, amount: k * 0.6, time: 0, seed: 0 };
      return null;
    }
    case 'blur': {
      const k = 1 - Math.abs(2 * p - 1);
      b.opacity *= s;
      for (const l of [a, b]) l.fx = { code: 3, amount: k, time: 0, seed: 0 };
      return null;
    }
    case 'glitch': {
      const k = 1 - Math.abs(2 * p - 1);
      if (p < 0.5) b.opacity = 0; else a.opacity = 0;
      for (const l of [a, b]) l.fx = { code: 1, amount: Math.min(1, k * 1.6), time: p * 4, seed: 0.37 };
      return null;
    }
    case 'flash':
      if (p < 0.5) b.opacity = 0; else a.opacity = 0;
      return solid('#ffffff', Math.exp(-(((p - 0.5) / 0.18) ** 2)));
    case 'circle': b.wipe = [0, 2, s]; return null;
    case 'doors': b.wipe = [0, 3, s]; return null;
    case 'pixelate': {
      const k = 1 - Math.abs(2 * p - 1);
      if (p < 0.5) b.opacity = 0; else a.opacity = 0;
      for (const l of [a, b]) l.fx = { code: 6, amount: k, time: 0, seed: 0 };
      return null;
    }
    case 'zoomOut': a.scale *= 1 - 0.35 * s; a.opacity *= 1 - p; b.opacity *= p; b.scale *= 1.35 - 0.35 * s; return null;
    case 'shake': {
      const k = 1 - Math.abs(2 * p - 1);
      if (p < 0.5) b.opacity = 0; else a.opacity = 0;
      const sh = shake(p * 2, k, 0.5);
      for (const l of [a, b]) { l.x += sh.dx * 2; l.y += sh.dy * 2; l.rotation += sh.rot; l.scale *= 1 + 0.08 * k; }
      return null;
    }
  }
}

export function buildFrame(p: Project, t: number): FrameDesc {
  const layers: Layer[] = [];
  // A new persisted background field requires an explicit frame projection.
  const background = {
    mode: p.settings.background.mode,
    color: p.settings.background.color,
  } satisfies Required<ProjectSettings['background']>;
  const main = mainTrack(p);
  const onMain = main.hidden ? [] : main.clips.filter((c): c is VisualClip => c.kind !== 'audio' && active(c, t));

  const mainLayers = onMain.map((c) => visualLayer(p, c, t));
  let extra: Layer | null = null;
  let primary = mainLayers[0];
  if (mainLayers.length >= 2) {
    const [a, b] = mainLayers.slice(-2);
    const inc = onMain[onMain.length - 1];
    const tr = inc.transitionIn;
    const prog = tr ? clamp((t - inc.start) / tr.duration, 0, 1) : 1;
    extra = applyTransition(tr?.type ?? 'fade', prog, a, b);
    primary = prog < 0.5 ? a : b;
  }
  if (background.mode === 'blur' && primary && primary.source.kind !== 'solid') {
    layers.push({ ...primary, id: '__bg', fit: 'cover', x: 0, y: 0, scale: 1.05, rotation: 0, opacity: 1, blend: 'normal', blur: true, wipe: null, chroma: null, mask: null, removeBg: false, selectable: false, fx: null }); // keeps the primary's mirroring
  }
  layers.push(...mainLayers);
  if (extra) layers.push(extra);

  for (const track of p.tracks) {
    if (track.kind !== 'overlay' || track.hidden) continue;
    for (const c of track.clips) if (c.kind !== 'audio' && active(c, t)) layers.push(visualLayer(p, c, t));
  }
  return { t, background: background.color, layers };
}
