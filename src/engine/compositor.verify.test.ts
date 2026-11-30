// Sweep lane E2 (docs/21 §5): a reproducing test for audit V-156 — after a GPU reset the export's new WebGL context was
// refused for a moment and the export failed with "WebGL2 is not available in this browser", which is untrue on a page
// that had a context and is not an error the export starts again on. The export's retry is in e2e/qa-verify-media.spec.ts.
import { describe, expect, it, vi } from 'vitest';

vi.mock('./media', () => ({ MediaError: class extends Error {} }));
vi.mock('../lib/device', () => ({ WEBKIT: false }));
const { Compositor, GPU_LOST } = await import('./compositor');

/** A WebGL2 context that answers every call (the shaders compile, the program links): enough for the compositor to start. */
const fakeGl = (overrides: Record<string, unknown> = {}) => new Proxy({
  isContextLost: () => false, getExtension: () => null, ...overrides,
}, { get: (props, k) => Reflect.has(props, k) ? Reflect.get(props, k) : (typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? 1 : () => ({})) });
const canvas = (gl: unknown) => Object.assign(new EventTarget(), { getContext: vi.fn(() => gl) });
const htmlCanvas = (target: ReturnType<typeof canvas>) => target as unknown as HTMLCanvasElement;

describe('a context refused after the page had one (audit V-156)', () => {
  it('the export is told the graphics were reset, which it starts again on; never "no WebGL"', () => {
    expect(() => new Compositor(htmlCanvas(canvas(fakeGl())))).not.toThrow(); // the preview had its context
    expect(() => new Compositor(htmlCanvas(canvas(null)), true)).toThrow(GPU_LOST); // the export's new one is refused
  });
  it('a page that never had a context still says the browser has no WebGL2', async () => {
    vi.resetModules();
    const fresh = await import('./compositor');
    expect(() => new fresh.Compositor(htmlCanvas(canvas(null)), true)).toThrow('WebGL2 is not available in this browser');
  });
});

describe('the compositor handles a context loss throughout its life', () => {
  it('tells an export the context was lost when it dies during shader compilation', () => {
    let lost = false;
    const gl = fakeGl({ isContextLost: () => lost, compileShader: () => { lost = true; }, getShaderParameter: () => false, getShaderInfoLog: () => null });
    expect(() => new Compositor(htmlCanvas(canvas(gl)), true)).toThrow(GPU_LOST);
  });

  it('keeps the compiler error and releases its canvas when the context is still usable', () => {
    const loseContext = vi.fn();
    const gl = fakeGl({ getShaderParameter: () => false, getShaderInfoLog: () => 'bad source', getExtension: () => ({ loseContext }) });
    const target = Object.assign(canvas(gl), { width: 100, height: 100 });
    expect(() => new Compositor(htmlCanvas(target), true)).toThrow('Shader: bad source');
    expect([target.width, target.height]).toEqual([0, 0]);
    expect(loseContext).toHaveBeenCalledOnce();
  });

  it('stops handling loss and restoration after the compositor is disposed', () => {
    const target = canvas(fakeGl());
    const comp = new Compositor(htmlCanvas(target));
    const restored = comp.onRestored = vi.fn();
    const activeLoss = new Event('webglcontextlost', { cancelable: true });
    target.dispatchEvent(activeLoss);
    expect(activeLoss.defaultPrevented).toBe(true);
    target.dispatchEvent(new Event('webglcontextrestored'));
    expect(restored).toHaveBeenCalledOnce();

    comp.dispose();
    const retiredLoss = new Event('webglcontextlost', { cancelable: true });
    target.dispatchEvent(retiredLoss);
    target.dispatchEvent(new Event('webglcontextrestored'));
    expect(retiredLoss.defaultPrevented).toBe(false);
    expect(target.getContext).toHaveBeenCalledTimes(2);
    expect(restored).toHaveBeenCalledOnce();
  });

  it('leaves the preview lost when the GPU resets again during restoration', () => {
    let lost = false, restoring = false;
    const gl = fakeGl({
      isContextLost: () => lost,
      compileShader: () => { if (restoring) lost = true; },
      getShaderParameter: () => !lost,
      getShaderInfoLog: () => null,
    });
    const target = canvas(gl);
    const listeners = vi.spyOn(target, 'addEventListener');
    const comp = new Compositor(htmlCanvas(target));
    const restored = comp.onRestored = vi.fn();
    target.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    const restore = listeners.mock.calls.find(([name]) => name === 'webglcontextrestored')?.[1] as EventListener;
    restoring = true;
    expect(() => restore(new Event('webglcontextrestored'))).not.toThrow();
    expect(comp.isLost()).toBe(true);
    expect(restored).not.toHaveBeenCalled();
  });

  it('shrinks the canvas without requesting a second loss when its context is already lost', () => {
    let lost = false;
    const loseContext = vi.fn();
    const target = Object.assign(canvas(fakeGl({ isContextLost: () => lost, getExtension: () => ({ loseContext }) })), { width: 100, height: 100 });
    const comp = new Compositor(htmlCanvas(target));
    lost = true;
    comp.dispose(true);
    expect([target.width, target.height]).toEqual([0, 0]);
    expect(loseContext).not.toHaveBeenCalled();
  });
});
