import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const connect = vi.hoisted(() => vi.fn());
vi.mock('./l5-session.mjs', () => ({ connect, sleep: vi.fn(), probe: vi.fn(), volume: vi.fn() }));

let out: string;
const argv = process.argv;
const exitCode = process.exitCode;
beforeEach(() => {
  vi.resetModules();
  connect.mockReset();
  out = mkdtempSync(join(tmpdir(), 'kadr-pre-'));
  process.argv = ['node', 'l5-prerelease.mjs'];
  vi.stubEnv('L5_CANDIDATE', 'abcdef0');
  vi.stubEnv('L5_OUT', out);
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllEnvs();
  rmSync(out, { recursive: true });
});

// @ts-expect-error plain release script
const run = () => import('./l5-prerelease.mjs');

it('never edits or cleans up the wrong build and checks the current candidate origin', async () => {
  const session = {
    session: { capabilities: {} }, home: vi.fn(), close: vi.fn(), fresh: vi.fn(),
    cleanup: vi.fn(async () => {}), shot: vi.fn(async () => {}),
    js: vi.fn(async () => ({ footer: 'next · 1234567', secure: true, encoder: true, decoder: true, opfs: true })),
  };
  connect.mockResolvedValue(session);
  await run();
  expect(process.exitCode).toBe(1);
  const { validateFooter } = session.home.mock.calls[0]![0];
  expect(() => validateFooter('next · 1234567')).toThrow('Wrong candidate');
  expect(() => validateFooter('next · abcdef0')).not.toThrow();
  expect(session.fresh).not.toHaveBeenCalled();
  expect(session.cleanup).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledWith({ url: 'https://chetko-montazh.ru/next/', out });
  expect(session.close).toHaveBeenCalledOnce();
});

it.each(['L5_ONLY', 'L5_PRICE', 'L5_CANDIDATE'])('rejects a partial or unidentified gate (%s)', async (key) => {
  vi.stubEnv(key, 'unknown');
  await expect(run()).rejects.toThrow(key);
  expect(connect).not.toHaveBeenCalled();
});

it.each(['L5_MAC', 'L5_PW'])('does not accept a successful rehearsal as a physical release check (%s)', async (key) => {
  vi.stubEnv(key, '1');
  vi.doMock('./l5-sweep.mjs', () => ({ sweep: async () => { process.exitCode = 0; } }));
  try {
    await run();
    expect(process.exitCode).toBe(2);
  } finally {
    vi.doUnmock('./l5-sweep.mjs');
  }
});
