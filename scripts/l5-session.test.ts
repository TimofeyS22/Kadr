import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error a plain ES module script, no types
import { connect } from './l5-session.mjs';

const { append, kill, request, spawn } = vi.hoisted(() => ({
  append: vi.fn(),
  kill: vi.fn(),
  request: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn }));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  appendFileSync: append,
  mkdirSync: vi.fn(),
}));

const opts = { url: 'http://127.0.0.1:8000/', out: 'unused-l5-test-output', port: 4454 };
const failure = (message: string, error = 'session not created') => ({ json: async () => ({ value: { error, message } }) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  request.mockReset();
  spawn.mockReturnValue({ kill });
  vi.stubGlobal('fetch', request);
  vi.stubEnv('L5_PW', undefined);
  vi.stubEnv('L5_MAC', undefined);
  vi.stubEnv('L5_UDID', undefined);
  vi.stubEnv('L5_TRACE', '1');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('failed SafariDriver session requests', () => {
  it('keeps retrying ordinary failures and keeps device identities out of diagnostics', async () => {
    const selected = 'synthetic-device-selector';
    const modern = 'A1B2C3D4-0011223344556677';
    const legacy = '0123456789abcdef0123456789abcdef01234567';
    const lockedDevice = "Fixture owner's phone (lab)";
    const unreachableDevice = 'Fixture spare phone';
    const prefix = 'Could not create session: some devices were found, but could not be used. Check whether Allow Remote Automation is enabled.';
    vi.stubEnv('L5_UDID', selected);
    request.mockResolvedValueOnce(failure(`${prefix}\n- ${lockedDevice} (${modern}): device is locked`));
    request.mockResolvedValue(failure(
      `${prefix}\n- ${unreachableDevice} (${legacy}): could not connect to device\nsafari:deviceName: ${unreachableDevice}`,
      `session not created (${selected})`,
    ));

    const result = connect(opts).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();

    const error = await result as Error;
    expect(error.message).toContain('- [device]: could not connect to device');
    expect(kill).toHaveBeenCalledOnce();
    const logs = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(logs).toContain('device is locked');
    expect(logs).toContain('could not connect to device');
    const diagnostics = logs + error.message + append.mock.calls.flat().join('\n');
    for (const value of [selected, modern, legacy, lockedDevice, unreachableDevice]) expect(diagnostics).not.toContain(value);
  });

  it('stops after the first explicit Remote Automation permission failure', async () => {
    vi.stubEnv('L5_MAC', '1');
    const permission = "You must enable the 'Allow Remote Automation' option in Safari's Develop menu.";
    request.mockResolvedValue(failure(permission));
    const failed = vi.fn();
    const result = connect(opts).catch(failed);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(failed).toHaveBeenCalledWith(new Error(`no session: session not created: ${permission}`));
    expect(request).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalled();
    await result;
  });
});
