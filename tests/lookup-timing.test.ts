/**
 * A read of a hidden path and a read of a missing path in the same folder must look alike from outside: the same
 * file-system calls (so the same work and about the same time). What cannot be hidden (whether the FOLDER exists)
 * is documented in docs/operations.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { caught, ID, open, useServiceFixture, vault } from './helpers/service-fixture.js';

useServiceFixture();

afterEach(() => {
  vi.restoreAllMocks();
});

const HIDDEN = '03-Knowledge/private.md'; // seeded: sensitivity private
const SECRET = '04-Memory/secret.md'; // seeded: sensitivity secret
const MISSING = '03-Knowledge/Missing One.md';
const MISSING_SECRET_FOLDER = '04-Memory/Missing Two.md';
const ACTOR = 'gemini' as const;

type Call = string;

/** The file-system calls one read makes, with the path reduced to its role (target, its folder, the vault root). */
async function callsOf(svc: Awaited<ReturnType<typeof open>>, ref: string): Promise<Call[]> {
  const abs = path.join(vault, ...ref.split('/'));
  const role = (p: unknown): string => {
    const s = String(p);
    if (s === abs) return 'target';
    if (s === path.dirname(abs)) return 'folder';
    if (s === vault) return 'root';
    return 'other';
  };
  const calls: Call[] = [];
  const realNative = fs.realpath.native;
  const realLstat = fs.promises.lstat;
  const realStat = fs.promises.stat;
  const realReadFile = fs.promises.readFile;
  const realOpen = fs.promises.open;
  const realReaddir = fs.promises.readdir;
  vi.spyOn(fs.realpath, 'native').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    calls.push(`realpath ${role(p)}`);
    return (realNative as (...a: unknown[]) => unknown)(p, ...rest);
  }) as never);
  vi.spyOn(fs.promises, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    calls.push(`lstat ${role(p)}`);
    return (realLstat as (...a: unknown[]) => unknown)(p, ...rest);
  }) as never);
  vi.spyOn(fs.promises, 'stat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    calls.push(`stat ${role(p)}`);
    return (realStat as (...a: unknown[]) => unknown)(p, ...rest);
  }) as never);
  vi.spyOn(fs.promises, 'readFile').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    calls.push(`readFile ${role(p)}`);
    return (realReadFile as (...a: unknown[]) => unknown)(p, ...rest);
  }) as never);
  vi.spyOn(fs.promises, 'open').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    calls.push(`open ${role(p)}`);
    return (realOpen as (...a: unknown[]) => unknown)(p, ...rest);
  }) as never);
  vi.spyOn(fs.promises, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    calls.push(`readdir ${role(p)}`);
    return (realReaddir as (...a: unknown[]) => unknown)(p, ...rest);
  }) as never);
  try {
    const err = await caught(svc.read({ actor: ACTOR, ref }));
    expect(err.code).toBe('NOT_FOUND');
  } finally {
    vi.restoreAllMocks();
  }
  return calls;
}

describe('hidden and missing paths take the same file-system steps', () => {
  it('a hidden (private) path, a hidden (secret) path and a missing path in the same folder make the same calls', async () => {
    const svc = await open({ syncStaleMs: 60_000 });
    await svc.search({ actor: 'owner', query: 'zebracorn' }); // one sync up front
    const hidden = await callsOf(svc, HIDDEN);
    const missing = await callsOf(svc, MISSING);
    expect(hidden.length).toBeGreaterThan(0); // not vacuous: path resolution does touch the disk
    expect(hidden).toEqual(missing);
    const secret = await callsOf(svc, SECRET);
    const missingOther = await callsOf(svc, MISSING_SECRET_FOLDER);
    expect(secret).toEqual(missingOther);
  });

  it('the same holds for update and history refs, which resolve the path the same way', async () => {
    const svc = await open({ syncStaleMs: 60_000 });
    await svc.search({ actor: 'owner', query: 'zebracorn' });
    const calls = async (ref: string): Promise<Call[]> => {
      const abs = path.join(vault, ...ref.split('/'));
      const seen: Call[] = [];
      const real = fs.realpath.native;
      const realLstat = fs.promises.lstat;
      vi.spyOn(fs.realpath, 'native').mockImplementation(((p: unknown, ...r: unknown[]) => {
        seen.push(`realpath ${p === abs ? 'target' : p === path.dirname(abs) ? 'folder' : 'other'}`);
        return (real as (...a: unknown[]) => unknown)(p, ...r);
      }) as never);
      vi.spyOn(fs.promises, 'lstat').mockImplementation(((p: unknown, ...r: unknown[]) => {
        seen.push(`lstat ${p === abs ? 'target' : p === path.dirname(abs) ? 'folder' : 'other'}`);
        return (realLstat as (...a: unknown[]) => unknown)(p, ...r);
      }) as never);
      try {
        expect((await caught(svc.update({ actor: ACTOR, ref, baseHash: '0'.repeat(64), set: { title: 'x' } }))).code).toBe('NOT_FOUND');
        expect((await caught(svc.history({ actor: ACTOR, ref }))).code).toBe('NOT_FOUND');
      } finally {
        vi.restoreAllMocks();
      }
      return seen;
    };
    expect(await calls(HIDDEN)).toEqual(await calls(MISSING));
  });

  it('by id there is no file-system work at all, hidden or missing', async () => {
    const svc = await open({ syncStaleMs: 60_000 });
    await svc.search({ actor: 'owner', query: 'zebracorn' });
    const noFs = async (ref: string): Promise<void> => {
      const spy = vi.spyOn(fs.promises, 'lstat');
      const spy2 = vi.spyOn(fs.realpath, 'native');
      await caught(svc.read({ actor: ACTOR, ref }));
      expect(spy.mock.calls.length + spy2.mock.calls.length).toBe(0);
      vi.restoreAllMocks();
    };
    await noFs(ID.priv);
    await noFs('mem-99999999-9999-4999-8999-999999999999');
  });
});

describe('hidden and missing paths take about the same time', () => {
  it('median read time differs by less than 15 percent over interleaved samples', { timeout: 60_000 }, async () => {
    const svc = await open({ syncStaleMs: 600_000 });
    await svc.search({ actor: 'owner', query: 'zebracorn' });
    const hidden: number[] = [];
    const missing: number[] = [];
    const time = async (ref: string, into: number[]): Promise<void> => {
      const t0 = performance.now();
      try {
        await svc.read({ actor: ACTOR, ref });
      } catch {
        // NOT_FOUND is the point
      }
      into.push(performance.now() - t0);
    };
    for (let i = 0; i < 50; i++) {
      await time(HIDDEN, hidden);
      await time(MISSING, missing); // warm-up
    }
    hidden.length = 0;
    missing.length = 0;
    for (let i = 0; i < 300; i++) {
      // interleaved, alternating which goes first, so drift and cache effects hit both alike
      if (i % 2 === 0) {
        await time(HIDDEN, hidden);
        await time(MISSING, missing);
      } else {
        await time(MISSING, missing);
        await time(HIDDEN, hidden);
      }
    }
    const median = (a: number[]): number => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
    const h = median(hidden);
    const m = median(missing);
    const diff = Math.abs(h - m) / Math.max(h, m);
    expect(diff, `hidden ${h.toFixed(3)} ms, missing ${m.toFixed(3)} ms`).toBeLessThan(0.15);
  });
});
