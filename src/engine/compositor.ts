// WebGL2 compositor: draws a FrameDesc with transforms, color grading, chroma key, wipes and blend modes.
import type { FrameDesc, Layer } from '../core/frame';
import { fitRects } from '../core/faceTiles';
import { fxLod, fxScale } from '../core/fxScale';
import { fromBase64 } from '../core/lut';
import { ADJUST_KEYS, type BlendMode, type LutData } from '../core/types';
import type { Drawable } from './text';
import { BT709_AS_601, BT709_AS_2020, type HdrFrame } from './hdr';
import { MediaError, type Turn } from './media';
import { letGo } from '../lib/canvas';
import { WEBKIT } from '../lib/device';

const VS = `#version 300 es
in vec2 aPos;
uniform vec2 uRes, uCenter, uSize;
uniform float uRot;
uniform vec4 uCrop;
uniform vec2 uFlip;
out vec2 vUv;
out vec2 vQuad;
out vec2 vSrc;
out vec2 vCanvas;
void main() {
  vQuad = aPos + 0.5;
  // Mirroring happens in source space: the picture, the cutout mask and hidden faces flip together (the user's
  // shape mask stays in layer space, where it was drawn).
  vSrc = mix(vQuad, 1.0 - vQuad, uFlip);
  vUv = uCrop.xy + vSrc * uCrop.zw;
  vec2 p = aPos * uSize;
  float c = cos(uRot), s = sin(uRot);
  p = vec2(p.x * c - p.y * s, p.x * s + p.y * c) + uCenter;
  vCanvas = p / uRes;
  gl_Position = vec4(p.x / uRes.x * 2.0 - 1.0, 1.0 - p.y / uRes.y * 2.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 vUv;
in vec2 vCanvas;
in vec2 vQuad;
in vec2 vSrc;
out vec4 outColor;
uniform sampler2D uSegTex;
uniform int uHasSeg;
uniform vec2 uSegTexel;
uniform int uMaskShape;
uniform vec4 uMaskRect;
uniform vec4 uMaskParams;
uniform sampler2D uTex;
uniform int uSolid;
uniform vec4 uColor;
uniform float uOpacity;
uniform float uBlurLod;
uniform vec2 uTexel;
uniform float uAdj[12];
uniform int uHasAdj;
uniform vec4 uKey;
uniform int uHasKey;
uniform float uKeySoft;
uniform vec3 uWipe;
uniform int uHasWipe;
uniform float uSeed;
uniform int uFx;
uniform vec2 uRes;
uniform float uFxAmt, uFxTime, uFxSeed, uFxLod, uFxScale;
uniform highp sampler3D uLut;
uniform int uHasLut;
uniform float uLutAmt, uLutSize;
uniform vec4 uPriv[8];
uniform int uPrivN, uPrivPix;
uniform float uPrivLod;
uniform vec2 uPrivBlk;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec2 chroma(vec3 c) { return vec2(dot(c, vec3(-0.169, -0.331, 0.5)), dot(c, vec3(0.5, -0.419, -0.081))); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + uSeed) * 43758.5453); }
vec4 unpremul(vec4 s) { return vec4(s.a > 0.0 ? s.rgb / s.a : vec3(0.0), s.a); }
float hash1(float n) { return fract(sin(n * 12.9898 + uFxSeed * 78.233) * 43758.5453); }
vec4 blurAt(vec2 uv, float lod) {
  vec4 acc = vec4(0.0);
  vec2 r = uTexel * exp2(lod) * 0.6;
  for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) acc += textureLod(uTex, uv + vec2(float(i), float(j)) * r, lod);
  return unpremul(acc / 9.0);
}

// Shape mask in layer space: 1 = circle/ellipse, 2 = rounded rectangle, 3 = linear gradient edge.
float shapeMask(vec2 q) {
  vec2 hs = max(uMaskRect.zw * 0.5, vec2(1e-4));
  float cs = cos(-uMaskParams.x), sn = sin(-uMaskParams.x);
  vec2 p = q - uMaskRect.xy;
  p = vec2(p.x * cs - p.y * sn, p.x * sn + p.y * cs);
  float f = max(uMaskParams.y, 0.002);
  float m;
  if (uMaskShape == 1) {
    float d = length(p / hs);
    m = 1.0 - smoothstep(1.0 - f * 2.0, 1.0 + f * 2.0, d);
  } else if (uMaskShape == 2) {
    float r = uMaskParams.z * min(hs.x, hs.y);
    vec2 b = abs(p) - hs + r;
    float d = length(max(b, 0.0)) + min(max(b.x, b.y), 0.0) - r;
    m = 1.0 - smoothstep(-f, f, d);
  } else {
    m = 1.0 - smoothstep(-f, f, p.y);
  }
  return uMaskParams.w > 0.5 ? 1.0 - m : m;
}

void main() {
  // Hidden areas (faces, number plates): layer-space rectangles [cx, cy, w, h].
  bool hide = false;
  for (int i = 0; i < 8; i++) {
    if (i >= uPrivN) break;
    vec2 d = abs(vSrc - uPriv[i].xy) - uPriv[i].zw * 0.5;
    if (max(d.x, d.y) <= 0.0) hide = true;
  }
  // Effects that move the sampling position.
  vec2 uv = vUv;
  float t = uFxTime, gOn = 0.0;
  if (uFx == 1) {
    float slot = floor(t * 12.0);
    gOn = step(1.0 - 0.45 * uFxAmt, hash1(slot));
    float band = floor(vUv.y * mix(8.0, 40.0, hash1(slot + 3.0)));
    uv.x += (hash1(band + slot * 7.0) - 0.5) * 0.12 * uFxAmt * gOn * step(0.55, hash1(band * 1.7 + slot));
  } else if (uFx == 2) {
    uv.x += sin(vUv.y * 40.0 + t * 6.0) * 0.0015 * uFxAmt + (hash1(floor(vUv.y * 240.0) + floor(t * 30.0)) - 0.5) * 0.002 * uFxAmt;
  }
  vec4 src;
  if (uSolid == 1) src = uColor;
  else if (hide) {
    if (uPrivPix == 1) src = unpremul(textureLod(uTex, (floor(uv / uPrivBlk) + 0.5) * uPrivBlk, uPrivLod));
    else src = blurAt(uv, uPrivLod + 1.0);
  } else if (uBlurLod > 0.0) {
    src = vec4(0.0);
    vec2 r = uTexel * exp2(uBlurLod);
    for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++)
      src += textureLod(uTex, uv + vec2(float(i), float(j)) * r * 0.6, uBlurLod);
    src = unpremul(src / 25.0);
    src.rgb *= 0.75;
  } else if (uFx == 3) src = blurAt(uv, uFxLod);
  else if (uFx == 5) { // horizontal motion blur (whip pan, spin)
    src = vec4(0.0);
    for (int i = -4; i <= 4; i++) src += texture(uTex, uv + vec2(float(i) * 0.014 * uFxAmt, 0.0));
    src = unpremul(src / 9.0);
  } else if (uFx == 6) { // mosaic that grows with the amount
    vec2 blk = uTexel * max(1.0, uFxAmt * 56.0 * uFxScale);
    src = unpremul(texture(uTex, (floor(uv / blk) + 0.5) * blk));
  }
  else src = unpremul(texture(uTex, uv));
  if (uSolid == 0 && !hide) {
    float split = uFx == 4 ? 0.012 * uFxAmt * (0.6 + 0.4 * sin(t * 5.0)) : uFx == 2 ? 0.004 * uFxAmt : uFx == 1 ? 0.02 * uFxAmt * gOn : 0.0;
    if (split > 0.0) {
      src.r = unpremul(texture(uTex, uv + vec2(split, 0.0))).r;
      src.b = unpremul(texture(uTex, uv - vec2(split, 0.0))).b;
    }
  }
  vec3 c = src.rgb;
  float a = src.a;
  if (uHasAdj == 1) {
    if (uAdj[10] > 0.0) {
      vec2 near = uTexel * uFxScale;
      vec3 n = texture(uTex, vUv + vec2(near.x, 0.0)).rgb + texture(uTex, vUv - vec2(near.x, 0.0)).rgb
        + texture(uTex, vUv + vec2(0.0, near.y)).rgb + texture(uTex, vUv - vec2(0.0, near.y)).rgb;
      c += (c - n * 0.25) * uAdj[10] * 2.0;
    }
    c *= exp2(uAdj[0] * 1.5);
    c += uAdj[1] * 0.2;
    c = (c - 0.5) * (1.0 + uAdj[2]) + 0.5;
    float l = luma(c);
    c += uAdj[7] * 0.3 * (1.0 - smoothstep(0.0, 0.55, l));
    c += uAdj[6] * 0.3 * smoothstep(0.45, 1.0, l);
    c += vec3(uAdj[4] * 0.08, -uAdj[5] * 0.06, -uAdj[4] * 0.08);
    c = mix(vec3(luma(c)), c, 1.0 + uAdj[3]);
    c = mix(c, c * 0.8 + 0.12, uAdj[8]);
    c *= 1.0 - uAdj[9] * smoothstep(0.3, 0.85, length(vUv - 0.5) * 1.3);
    c += (hash(vUv * 1024.0) - 0.5) * uAdj[11] * 0.22;
    c = clamp(c, 0.0, 1.0);
  }
  if (uHasLut == 1) {
    vec3 lc = clamp(c, 0.0, 1.0) * ((uLutSize - 1.0) / uLutSize) + 0.5 / uLutSize;
    c = mix(c, texture(uLut, lc).rgb, uLutAmt);
  }
  if (uFx == 2) {
    c *= 1.0 - 0.12 * uFxAmt * (0.5 + 0.5 * sin(vUv.y * 1920.0));
    c = mix(c, vec3(luma(c)), 0.15 * uFxAmt) + vec3(0.02, 0.0, -0.02) * uFxAmt;
    c += (hash(vUv * 512.0 + t) - 0.5) * 0.06 * uFxAmt;
  } else if (uFx == 1) c += gOn * uFxAmt * vec3(0.04, -0.02, 0.05);
  if (uHasKey == 1) {
    float d = distance(chroma(c), chroma(uKey.rgb));
    float k = smoothstep(uKey.a * 0.4, uKey.a * 0.4 + max(0.002, uKeySoft * 0.3), d);
    a *= k;
    c = mix(vec3(luma(c)), c, k);
  }
  if (uHasSeg == 1) {
    // Edge matting (docs/05 M4). The person mask is low-res (256 px), so on its soft edge a pixel's alpha comes
    // from its colour instead: compared with the nearest confident person and background colours around it,
    // whichever it is closer to wins. Sharp, halo-free outlines; interior pixels skip the work.
    float m0 = texture(uSegTex, vUv).r;
    float alpha = m0 < 0.04 ? 0.0 : m0 > 0.96 ? 1.0 : -1.0;
    if (alpha < 0.0) {
      vec3 c0 = unpremul(texture(uTex, vUv)).rgb;
      float dF = 9.0, dB = 9.0;
      for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++) {
        vec2 o = vec2(float(i), float(j)) * uSegTexel;
        float m = texture(uSegTex, vUv + o).r;
        float dc = distance(unpremul(texture(uTex, vUv + o)).rgb, c0);
        if (m > 0.75) dF = min(dF, dc); else if (m < 0.25) dB = min(dB, dc);
      }
      alpha = dF > 8.0 || dB > 8.0 ? smoothstep(0.5, 0.78, m0) // one side missing nearby: trust the mask
        : smoothstep(0.45, 0.8, dB / (dF + dB + 1e-4));
    }
    a *= alpha;
  }
  if (uMaskShape > 0) a *= shapeMask(vQuad);
  if (uHasWipe == 1) {
    vec2 asp = vec2(uRes.x / uRes.y, 1.0);
    float s = uWipe.y > 2.5 ? abs(vCanvas.x - 0.5) * 2.0 // doors: opens from the centre
      : uWipe.y > 1.5 ? length((vCanvas - 0.5) * asp) / (0.5 * length(asp)) // circle (iris) from the centre
      : uWipe.x > 0.5 ? vCanvas.x : uWipe.x < -0.5 ? 1.0 - vCanvas.x : uWipe.y > 0.5 ? vCanvas.y : 1.0 - vCanvas.y;
    a *= 1.0 - smoothstep(uWipe.z - 0.01, uWipe.z + 0.01, s);
  }
  a *= uOpacity;
  outColor = vec4(c * a, a);
}`;

// A decoder frame as WebGL takes it, turned upright at the slot's size (`Compositor.fromFrame`). Shrinking, each output
// pixel averages a box of taps across its footprint, so a 4K frame drawn small does not shimmer.
const VS_FRAME = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos * 2.0, 0.0, 1.0); }`;

const FS_FRAME = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uOut;
uniform int uTurn;
uniform float uMirror;
uniform int uTaps;
uniform int uHdr;
uniform int uDecodeMatrix;
out vec4 outColor;
// HDR (BT.2100) to SDR, once, where the frame enters: everything after it sees ordinary video (preview and export alike).
// Diffuse white is 203 nits (BT.2408); the highlights above it roll off instead of clipping.
const mat3 BT2020_TO_709 = mat3(1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187);
// A BT.601 video the browser decoded with the BT.709 matrix (hdr.ts, decodedAs709); GLSL takes the columns.
const mat3 BT709_AS_601 = mat3(${[0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => BT709_AS_601[i]).join(', ')});
const mat3 BT709_AS_2020 = mat3(${[0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => BT709_AS_2020[i]).join(', ')});
float hlgToScene(float e) { return e <= 0.5 ? e * e / 3.0 : (exp((e - 0.55991073) / 0.17883277) + 0.28466892) / 12.0; }
float pqToNits(float e) { float p = pow(max(e, 0.0), 1.0 / 78.84375); return 10000.0 * pow(max(p - 0.8359375, 0.0) / (18.8515625 - 18.6875 * p), 1.0 / 0.1593017578125); }
vec3 toSdr(vec3 c) {
  vec3 l;
  if (uHdr == 1) {
    vec3 s = vec3(hlgToScene(c.r), hlgToScene(c.g), hlgToScene(c.b));
    l = s * pow(max(dot(s, vec3(0.2627, 0.678, 0.0593)), 1e-6), 0.2) * 1000.0 / 203.0; // the OOTF of a 1000-nit display
  } else l = vec3(pqToNits(c.r), pqToNits(c.g), pqToNits(c.b)) / 203.0;
  float m = max(l.r, max(l.g, l.b));
  if (m > 0.85) l *= (0.85 + 0.15 * (1.0 - exp(-1.5 * (m - 0.85) / 0.15))) / m;
  vec3 o = clamp(BT2020_TO_709 * l, 0.0, 1.0);
  return mix(o * 12.92, 1.055 * pow(o, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, o));
}
// Upright position (row 0 at the top, as texImage2D puts a canvas) → position in the frame as decoded.
vec2 decoded(vec2 p) {
  p.x = mix(p.x, 1.0 - p.x, uMirror);
  return uTurn == 1 ? vec2(p.y, 1.0 - p.x) : uTurn == 2 ? 1.0 - p : uTurn == 3 ? vec2(1.0 - p.y, p.x) : p;
}
void main() {
  vec4 acc = vec4(0.0);
  float n = float(uTaps);
  for (int i = 0; i < 4; i++) {
    if (i >= uTaps) break;
    for (int j = 0; j < 4; j++) {
      if (j >= uTaps) break;
      acc += texture(uSrc, decoded((gl_FragCoord.xy + (vec2(float(i), float(j)) + 0.5) / n - 0.5) / uOut));
    }
  }
  outColor = acc / (n * n);
  if (uDecodeMatrix == 1) outColor.rgb = clamp(BT709_AS_601 * outColor.rgb, 0.0, 1.0);
  else if (uDecodeMatrix == 2) outColor.rgb = clamp(BT709_AS_2020 * outColor.rgb, 0.0, 1.0);
  if (uHdr != 0) outColor.rgb = toSdr(outColor.rgb);
}`;

/** What a layer draws; with `turn`, `image` is a decoder frame (`Picture` in media.ts), drawn upright by `fromFrame`. */
export type Source = Drawable & { turn?: Turn; hdr?: HdrFrame; as601?: boolean };

/** WebGL refused a decoder frame once (an untried format, say): from then on every video comes through a 2D canvas. */
let framesRefused = false;

const FULL = { x: 0, y: 0, w: 1, h: 1 };

export interface LayerBounds { id: string; cx: number; cy: number; w: number; h: number; rot: number; hidden: boolean }

interface Slot { tex: WebGLTexture; key: string; w: number; h: number; mips: boolean; lastFrame: number; seg?: WebGLTexture; segKey?: string }

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', '').padEnd(6, '0').slice(0, 6), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function slotOf(l: Layer): string | null {
  switch (l.source.kind) {
    case 'video': return `v:${l.source.clipId}`;
    case 'image': return `i:${l.source.assetId}`;
    case 'text': return `t:${l.source.clip.id}`;
    case 'caption': return `c:${l.source.clip.id}`;
    case 'solid': return null;
  }
}

export const GPU_LOST = 'The graphics of this device were reset during the export (usually too little memory). Close other apps and export again.';
/** A context was had in this page: a later refusal is a reset, not a browser without WebGL. */
let hadContext = false;

export class Compositor {
  private gl!: WebGL2RenderingContext;
  private prog!: WebGLProgram;
  private u = new Map<string, WebGLUniformLocation | null>();
  private slots = new Map<string, Slot>();
  private luts = new Map<string, WebGLTexture>();
  private emptyLut: WebGLTexture | null = null;
  private frameNo = 0;
  /** Decoder frames: the program that turns them upright and the target it draws to. */
  private frameProg!: WebGLProgram;
  private frameU!: Record<'uOut' | 'uTurn' | 'uMirror' | 'uTaps' | 'uHdr' | 'uDecodeMatrix', WebGLUniformLocation | null>;
  private target!: WebGLFramebuffer;
  /**
   * Textures decoder frames arrive in, one per frame size: clips of one size share it (a 4K one is 33 MB), and a size
   * that alternates with another every frame is not reallocated twice a frame.
   */
  private raws = new Map<string, { tex: WebGLTexture; lastFrame: number }>();
  /** A decoder frame was refused while drawing: an export starts again, through canvases (`FrameRenderer.check`). */
  framesFailed = false;
  /**
   * Decoder frames up to this size on the long side go to WebGL as they are (the texture limit). 0 elsewhere: every
   * video comes through a 2D canvas, which Chromium hands to WebGL on the GPU (there a frame as it is, often 4K, plus
   * the pass to turn it upright, measured slower: 11.1 s against 8.7 s for a 30 s export with a 4K overlay).
   */
  frameMax = 0;
  lost = false;
  /** The context was lost at some point: a restore brings a new context, but not the textures and LUTs of the old one. */
  everLost = false;
  onLost: (() => void) | null = null;
  onRestored: (() => void) | null = null;

  constructor(readonly canvas: HTMLCanvasElement, private preserve = false) {
    try {
      this.init();
    } catch (e) {
      this.releaseContext();
      throw e;
    }
    canvas.addEventListener('webglcontextlost', this.contextLost);
    canvas.addEventListener('webglcontextrestored', this.contextRestored);
  }

  private readonly contextLost = (e: Event) => {
    e.preventDefault();
    this.lost = true;
    this.everLost = true;
    this.onLost?.();
  };

  private readonly contextRestored = () => {
    // Nothing of the old context survives: textures made in it are invalid objects in the new one.
    this.slots.clear(); this.luts.clear(); this.raws.clear(); this.u.clear();
    try {
      this.init();
    } catch (e) {
      // A second loss during recovery leaves the preview's existing canvas-replacement timer in charge.
      if (e instanceof MediaError && e.message === GPU_LOST) return;
      throw e;
    }
    this.onRestored?.();
  };

  private init(): void {
    try {
      this.initResources();
    } catch (e) {
      // Under a reset, shader or program creation can fail before the loss event reaches the page.
      if (this.gl?.isContextLost()) throw new MediaError(GPU_LOST);
      throw e;
    }
    if (this.gl.isContextLost()) throw new MediaError(GPU_LOST);
    this.lost = false;
  }

  private initResources(): void {
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: this.preserve, premultipliedAlpha: true });
    // After a reset the GPU can refuse a new context for a moment: that is the reset, not a browser without WebGL (audit V-156).
    if (!gl) throw new MediaError(hadContext && this.preserve ? GPU_LOST : 'WebGL2 is not available in this browser');
    hadContext = true;
    this.gl = gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`Shader: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const link = (vs: string, fs: string) => {
      const prog = gl.createProgram()!;
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
      gl.bindAttribLocation(prog, 0, 'aPos'); // both programs draw the same quad
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`Program: ${gl.getProgramInfoLog(prog)}`);
      return prog;
    };
    const fp = (this.frameProg = link(VS_FRAME, FS_FRAME));
    gl.useProgram(fp);
    gl.uniform1i(gl.getUniformLocation(fp, 'uSrc'), 0);
    this.frameU = { uOut: gl.getUniformLocation(fp, 'uOut'), uTurn: gl.getUniformLocation(fp, 'uTurn'), uMirror: gl.getUniformLocation(fp, 'uMirror'), uTaps: gl.getUniformLocation(fp, 'uTaps'), uHdr: gl.getUniformLocation(fp, 'uHdr'), uDecodeMatrix: gl.getUniformLocation(fp, 'uDecodeMatrix') };
    const prog = link(VS, FS);
    this.prog = prog;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.enable(gl.BLEND);
    this.u.clear();
    this.slots.clear();
    this.luts.clear();
    this.raws.clear();
    // Something must always be bound to the 3D sampler unit, even when no layer uses a LUT.
    this.emptyLut = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, this.emptyLut);
    this.upload3d(1, new Uint8Array(3));
    gl.activeTexture(gl.TEXTURE0);
    this.target = gl.createFramebuffer()!;
    this.frameMax = WEBKIT && this.takesFrames() ? (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) : 0;
  }

  /** Whether this browser's WebGL takes a `VideoFrame` (tried once with a 2×2 one). */
  private takesFrames(): boolean {
    if (typeof VideoFrame === 'undefined' || framesRefused) return false;
    const gl = this.gl;
    const tex = gl.createTexture();
    let f: VideoFrame | null = null;
    try {
      f = new VideoFrame(new Uint8Array(16), { format: 'RGBA', codedWidth: 2, codedHeight: 2, timestamp: 0 });
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, f);
      return gl.getError() === gl.NO_ERROR;
    } catch {
      return false;
    } finally {
      f?.close();
      gl.deleteTexture(tex);
    }
  }

  private loc(name: string): WebGLUniformLocation | null {
    if (!this.u.has(name)) this.u.set(name, this.gl.getUniformLocation(this.prog, name));
    return this.u.get(name)!;
  }

  /** The slot holding the drawable's picture; null when there is none to draw yet (a decoder frame was refused). */
  private upload(slotId: string, d: Source, mips: boolean): Slot | null {
    const gl = this.gl;
    let s = this.slots.get(slotId);
    if (!s) {
      const tex = gl.createTexture()!;
      s = { tex, key: '', w: 0, h: 0, mips: false, lastFrame: 0 };
      this.slots.set(slotId, s);
    }
    gl.bindTexture(gl.TEXTURE_2D, s.tex);
    if (s.key !== d.key || (mips && !s.mips)) {
      if (!d.turn && !d.hdr && !d.as601) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, d.image);
      else if (!this.fromFrame(s, d as Source & { image: VideoFrame | HTMLCanvasElement })) return s.key ? s : null; // keeps its last picture
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (mips) gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      Object.assign(s, { key: d.key, w: d.w, h: d.h, mips });
    }
    s.lastFrame = this.frameNo;
    if (d.seg && s.segKey !== d.seg.key) {
      s.seg ??= gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, s.seg);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, d.seg.w, d.seg.h, 0, gl.RED, gl.UNSIGNED_BYTE, d.seg.data);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.activeTexture(gl.TEXTURE0);
      s.segKey = d.seg.key;
    }
    return s;
  }

  /**
   * Draws a decoder frame into the slot's texture (bound), upright and at the drawable's size, as a 2D canvas would hold
   * it. The frame itself goes to WebGL as it is: WebKit uploads a `VideoFrame` on the GPU, while a 2D canvas it copied
   * back through the CPU on every frame (`Picture` in media.ts). False when the frame did not go in.
   */
  private fromFrame(s: Slot, d: Source & { image: VideoFrame | HTMLCanvasElement }): boolean {
    const gl = this.gl, f = d.image;
    const [imageW, imageH] = 'displayWidth' in f ? [f.displayWidth, f.displayHeight] : [f.width, f.height]; // an HDR picture can be a canvas
    if (!imageW) return false; // closed under us (never expected)
    const size = `${imageW}x${imageH}`;
    let raw = this.raws.get(size);
    const first = !raw;
    if (!raw) {
      raw = { tex: gl.createTexture()!, lastFrame: 0 };
      this.raws.set(size, raw);
      gl.bindTexture(gl.TEXTURE_2D, raw.tex);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    } else gl.bindTexture(gl.TEXTURE_2D, raw.tex);
    raw.lastFrame = this.frameNo;
    let ok = true;
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, f);
      // The probe took a 2×2 RGBA frame; a decoder's own (NV12, 10-bit) is checked once per size. getError waits for
      // the GPU process in WebKit, so not every frame.
      if (first && gl.getError() !== gl.NO_ERROR) ok = false;
    } catch (e) {
      console.warn('WebGL refused a decoder frame', e);
      ok = false;
    }
    if (!ok) {
      // A GPU reset answers getError with CONTEXT_LOST_WEBGL too: that is no refusal, decoder frames stay on. The export
      // starts again on a fresh context all the same (FrameRenderer.check sees the loss).
      if (gl.isContextLost()) return false;
      // Refused: from now on through canvases; an export starts again (FrameRenderer.check).
      framesRefused = true;
      this.frameMax = 0;
      this.framesFailed = true;
      gl.bindTexture(gl.TEXTURE_2D, s.tex);
      return false;
    }
    gl.bindTexture(gl.TEXTURE_2D, s.tex);
    if (s.w !== d.w || s.h !== d.h || !s.key) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, d.w, d.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, raw.tex);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, s.tex, 0);
    gl.viewport(0, 0, d.w, d.h);
    gl.useProgram(this.frameProg);
    gl.disable(gl.BLEND);
    const quarter = (d.turn?.rotation ?? 0) / 90;
    const [fw, fh] = quarter % 2 ? [imageH, imageW] : [imageW, imageH];
    const u = this.frameU;
    gl.uniform2f(u.uOut, d.w, d.h);
    gl.uniform1i(u.uTurn, quarter);
    gl.uniform1f(u.uMirror, d.turn?.flip ? 1 : 0);
    gl.uniform1i(u.uHdr, d.hdr?.transfer === 'hlg' ? 1 : d.hdr?.transfer === 'pq' ? 2 : 0);
    gl.uniform1i(u.uDecodeMatrix, d.hdr?.as2020 ? 2 : !d.hdr && d.as601 ? 1 : 0);
    gl.uniform1i(u.uTaps, Math.min(4, Math.max(1, Math.ceil(Math.max(fw / d.w, fh / d.h) / 2 - 0.01))));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0); // a swept slot is not kept alive
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.prog);
    gl.enable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D, s.tex);
    return true;
  }

  /** Fills the bound 3D texture. WebGL2 rejects ArrayBufferView uploads while UNPACK_PREMULTIPLY_ALPHA is on. */
  private upload3d(size: number, data: Uint8Array): void {
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, size, size, size, 0, gl.RGB, gl.UNSIGNED_BYTE, data);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
  }

  /** Uploads a LUT once per id as an RGB8 3D texture (red fastest, as in .cube files). */
  private lutTexture(id: string, lut: LutData): WebGLTexture {
    const gl = this.gl;
    let tex = this.luts.get(id);
    gl.activeTexture(gl.TEXTURE2);
    if (!tex) {
      tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_3D, tex);
      this.upload3d(lut.size, fromBase64(lut.data));
      this.luts.set(id, tex);
    } else gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.activeTexture(gl.TEXTURE0);
    return tex;
  }

  private blend(mode: BlendMode): void {
    const gl = this.gl;
    switch (mode) {
      case 'screen': gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR); break;
      case 'multiply': gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA); break;
      case 'add': gl.blendFunc(gl.ONE, gl.ONE); break;
      default: gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
  }

  /** The context is gone now (the browser's event can come later than the loss itself). */
  isLost(): boolean { return this.lost || this.gl.isContextLost(); }

  /** Draws the frame; returns on-canvas bounds of selectable layers (for hit testing). */
  draw(desc: FrameDesc, sources: Map<string, Source>): LayerBounds[] {
    if (this.isLost()) return [];
    const gl = this.gl;
    const W = this.canvas.width, H = this.canvas.height;
    this.frameNo++;
    gl.viewport(0, 0, W, H);
    const [br, bg, bb] = hexToRgb(desc.background);
    gl.clearColor(br, bg, bb, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(this.loc('uRes'), W, H);
    gl.uniform1f(this.loc('uSeed'), (desc.t * 60) % 97);
    gl.uniform1i(this.loc('uTex'), 0);
    gl.uniform1i(this.loc('uSegTex'), 1);
    gl.uniform1i(this.loc('uLut'), 2);
    const needMips = new Set(desc.layers.filter((l) => l.blur || l.privacy || l.fx?.code === 3).map(slotOf));
    const bounds: LayerBounds[] = [];

    for (const l of desc.layers) {
      const slotId = slotOf(l);
      const d = l.source.kind === 'solid' ? null : slotId ? sources.get(slotId) : undefined;
      if (d === undefined) continue;
      const cr = l.crop ?? FULL;
      const sw = d ? d.w * cr.w : W, sh = d ? d.h * cr.h : H;
      const base = l.fit === 'native' ? 1 : l.fit === 'contain' ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh);
      const w = sw * base * l.scale, h = sh * base * l.scale;
      const cx = W / 2 + l.x * W, cy = H / 2 + l.y * H;
      const rot = (l.rotation * Math.PI) / 180;
      // Bounds even for layers that are momentarily invisible (e.g. text fading in), so they stay editable.
      if (l.selectable) bounds.push({ id: l.id, cx, cy, w, h, rot, hidden: l.opacity <= 0.001 });
      if (l.opacity <= 0.001) continue;
      if (!d || !slotId) {
        gl.uniform1i(this.loc('uSolid'), 1);
        gl.uniform1i(this.loc('uHasSeg'), 0);
        const [r, g, b] = hexToRgb((l.source as { color: string }).color);
        gl.uniform4f(this.loc('uColor'), r, g, b, 1);
      } else {
        const s = this.upload(slotId, d, needMips.has(slotId));
        if (!s) continue;
        const seg = l.removeBg && d.seg && s.seg ? s.seg : null;
        gl.uniform1i(this.loc('uHasSeg'), seg ? 1 : 0);
        if (seg && d.seg) gl.uniform2f(this.loc('uSegTexel'), 1 / d.seg.w, 1 / d.seg.h);
        if (seg) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, seg); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, s.tex); }
        gl.uniform1i(this.loc('uSolid'), 0);
        gl.uniform2f(this.loc('uTexel'), 1 / s.w, 1 / s.h);
      }
      gl.uniform4f(this.loc('uCrop'), cr.x, cr.y, cr.w, cr.h);
      gl.uniform2f(this.loc('uFlip'), l.flip[0], l.flip[1]);
      gl.uniform2f(this.loc('uCenter'), cx, cy);
      gl.uniform2f(this.loc('uSize'), w, h);
      gl.uniform1f(this.loc('uRot'), rot);
      gl.uniform1f(this.loc('uOpacity'), l.opacity);
      gl.uniform1f(this.loc('uBlurLod'), l.blur ? Math.max(1, Math.log2(Math.max(sw, sh) / 20)) : 0);
      gl.uniform1i(this.loc('uHasAdj'), l.adjust ? 1 : 0);
      if (l.adjust) gl.uniform1fv(this.loc('uAdj'), ADJUST_KEYS.map((k) => l.adjust![k]));
      gl.uniform1i(this.loc('uHasKey'), l.chroma ? 1 : 0);
      if (l.chroma) {
        gl.uniform4f(this.loc('uKey'), ...hexToRgb(l.chroma.color), l.chroma.similarity);
        gl.uniform1f(this.loc('uKeySoft'), l.chroma.smoothness);
      }
      const mk = l.mask;
      gl.uniform1i(this.loc('uMaskShape'), mk ? { circle: 1, rect: 2, linear: 3 }[mk.shape] : 0);
      if (mk) {
        gl.uniform4f(this.loc('uMaskRect'), mk.x, mk.y, mk.w, mk.h);
        gl.uniform4f(this.loc('uMaskParams'), (mk.rotation * Math.PI) / 180, mk.feather, mk.roundness, mk.invert ? 1 : 0);
      }
      const fx = d ? l.fx : null;
      gl.uniform1i(this.loc('uFx'), fx?.code ?? 0);
      gl.uniform1f(this.loc('uFxScale'), fxScale(Math.max(sw, sh)));
      if (fx) {
        gl.uniform1f(this.loc('uFxAmt'), fx.amount);
        gl.uniform1f(this.loc('uFxTime'), fx.time);
        gl.uniform1f(this.loc('uFxSeed'), fx.seed);
        gl.uniform1f(this.loc('uFxLod'), fxLod(fx.amount, Math.max(sw, sh)));
      }
      gl.uniform1i(this.loc('uHasLut'), d && l.lut ? 1 : 0);
      if (d && l.lut) {
        this.lutTexture(l.lut.id, l.lut.lut);
        gl.uniform1f(this.loc('uLutAmt'), l.lut.intensity);
        gl.uniform1f(this.loc('uLutSize'), l.lut.lut.size);
      } else {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_3D, this.emptyLut);
        gl.activeTexture(gl.TEXTURE0);
      }
      // Hidden areas: user areas are in layer space; detected faces (source UV) are mapped through the crop.
      const pv = d ? l.privacy : null;
      const rects = pv ? fitRects([
        ...pv.areas,
        ...(d?.faces ?? []).map((f) => [(f.x + f.w / 2 - cr.x) / cr.w, (f.y + f.h / 2 - cr.y) / cr.h, f.w / cr.w, f.h / cr.h] as const),
      ], 8) : [];
      gl.uniform1i(this.loc('uPrivN'), rects.length);
      if (rects.length && d) {
        gl.uniform4fv(this.loc('uPriv'), rects.flat());
        const blockPx = Math.max(6, Math.min(sw, sh) / 20);
        gl.uniform1i(this.loc('uPrivPix'), pv!.pixelate ? 1 : 0);
        gl.uniform1f(this.loc('uPrivLod'), Math.log2(blockPx));
        gl.uniform2f(this.loc('uPrivBlk'), blockPx / d.w, blockPx / d.h);
      }
      gl.uniform1i(this.loc('uHasWipe'), l.wipe ? 1 : 0);
      gl.uniform3f(this.loc('uWipe'), ...(l.wipe ?? [0, 0, 0]));
      this.blend(l.blend);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    for (const [id, s] of this.slots) {
      if (this.frameNo - s.lastFrame > 90) { gl.deleteTexture(s.tex); if (s.seg) gl.deleteTexture(s.seg); this.slots.delete(id); }
    }
    for (const [size, r] of this.raws) if (this.frameNo - r.lastFrame > 90) { gl.deleteTexture(r.tex); this.raws.delete(size); }
    return bounds;
  }

  /** Frees textures; `loseContext` also releases the GPU context (only for canvases that are thrown away). */
  dispose(loseContext = false): void {
    this.canvas.removeEventListener('webglcontextlost', this.contextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.contextRestored);
    for (const s of this.slots.values()) { this.gl.deleteTexture(s.tex); if (s.seg) this.gl.deleteTexture(s.seg); }
    for (const tex of this.luts.values()) this.gl.deleteTexture(tex);
    for (const r of this.raws.values()) this.gl.deleteTexture(r.tex);
    this.raws.clear();
    this.gl.deleteFramebuffer(this.target);
    this.slots.clear();
    this.luts.clear();
    if (loseContext) this.releaseContext();
  }

  /**
   * Gives the GPU context and its buffers back now, not when the garbage collector gets to it (only for canvases that
   * are thrown away). The canvas is made 0×0 first: WebKit keeps a lost context's buffers whatever is done to the canvas
   * afterwards. Four 4K canvases held 530 MB of its GPU process with their contexts lost and then made 0×0; four made
   * 0×0 while live gave back 383 of their 511 MB at once (SW-L-2). A 4K export that came after other 4K exports lost
   * its GPU at its start on an iPhone 15.
   */
  releaseContext(): void {
    letGo(this.canvas);
    if (this.gl && !this.gl.isContextLost()) this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
