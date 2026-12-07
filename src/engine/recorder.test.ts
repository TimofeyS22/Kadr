import { afterEach, expect, it, vi } from 'vitest';
import { VoiceRecorder } from './recorder';

const discard = vi.hoisted(() => vi.fn());
vi.mock('../storage/db', () => ({ TakeWriter: class { discard = discard; } }));

afterEach(() => vi.unstubAllGlobals());

it('releases the microphone, level meter and unfinished take if the encoder refuses to start', async () => {
  const stop = vi.fn();
  const close = vi.fn().mockResolvedValue(undefined);
  const failure = new DOMException('Cannot start encoder', 'NotSupportedError');
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
  vi.stubGlobal('AudioContext', class {
    createAnalyser() { return {}; }
    createMediaStreamSource() { return { connect() {} }; }
    close = close;
  });
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true; }
    state = 'inactive';
    start() { throw failure; }
  });
  await expect(new VoiceRecorder().start('project', () => 0)).rejects.toBe(failure);
  expect(stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(discard).toHaveBeenCalledOnce();
});
