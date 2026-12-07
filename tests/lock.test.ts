import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageError } from '../src/storage/errors.js';
import { sha256Hex } from '../src/storage/hash.js';
import { withFileLock } from '../src/storage/lock.js';

let dir: string;
let lockDir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai lock '));
  lockDir = path.join(dir, 'lock dir');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Mirrors the documented lock file name for a key. */
function lockPathFor(key: string): string {
  let normalised = key.replaceAll('\\', '/');
  if (process.platform === 'win32') normalised = normalised.toLowerCase();
  return path.join(lockDir, `${sha256Hex(normalised).slice(0, 32)}.lock`);
}

/** A pid that certainly belonged to a process which has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '0']);
  expect(child.pid).toBeGreaterThan(0);
  return child.pid;
}

function writeLock(key: string, content: string, ageMs = 0): string {
  fs.mkdirSync(lockDir, { recursive: true });
  const file = lockPathFor(key);
  fs.writeFileSync(file, content);
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
  }
  return file;
}

const lockJson = (pid: number, acquiredAt = new Date().toISOString()): string =>
  JSON.stringify({ pid, token: 'foreign-token', acquiredAt, key: 'k' });

describe('withFileLock', () => {
  it('serialises 20 concurrent read-modify-write cycles on one key without lost updates', async () => {
    const counter = path.join(dir, 'counter.txt');
    fs.writeFileSync(counter, '0');
    await Promise.all(
      Array.from({ length: 20 }, () =>
        withFileLock(lockDir, 'note/counter.md', async () => {
          const current = Number(await fs.promises.readFile(counter, 'utf8'));
          await sleep(2);
          await fs.promises.writeFile(counter, String(current + 1));
        }),
      ),
    );
    expect(fs.readFileSync(counter, 'utf8')).toBe('20');
  }, 30_000);

  it('returns the value of fn', async () => {
    await expect(withFileLock(lockDir, 'k', async () => 42)).resolves.toBe(42);
  });

  it('different keys do not block each other', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      firstHeld = resolve;
    });
    const first = withFileLock(lockDir, 'a.md', async () => {
      firstHeld();
      await gate;
    });
    await held;
    // The second key must run to completion while the first is still held.
    await expect(withFileLock(lockDir, 'b.md', async () => 'ran', { timeoutMs: 1000 })).resolves.toBe('ran');
    releaseFirst();
    await first;
  });

  it('releases the lock when fn throws', async () => {
    await expect(
      withFileLock(lockDir, 'k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(fs.existsSync(lockPathFor('k'))).toBe(false);
    await expect(withFileLock(lockDir, 'k', async () => 'again', { timeoutMs: 500 })).resolves.toBe('again');
  });

  it('times out with LOCK_TIMEOUT while a live holder keeps the lock', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      firstHeld = resolve;
    });
    const first = withFileLock(lockDir, 'busy.md', async () => {
      firstHeld();
      await gate;
    });
    await held;
    const err = await withFileLock(lockDir, 'busy.md', async () => 'never', { timeoutMs: 200, retryMs: 10 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    expect((err as StorageError).message).toContain('busy.md');
    releaseFirst();
    await first;
  });

  it('takes over a lock whose owner pid is dead', async () => {
    const file = writeLock('dead.md', lockJson(deadPid()));
    let ran = false;
    await withFileLock(lockDir, 'dead.md', async () => {
      ran = true;
      const mine = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number };
      expect(mine.pid).toBe(process.pid);
    });
    expect(ran).toBe(true);
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('does not take over an old lock whose owner pid is alive', async () => {
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const file = writeLock('alive.md', lockJson(process.pid, old), 3_600_000);
    const before = fs.readFileSync(file, 'utf8');
    let ran = false;
    const err = await withFileLock(
      lockDir,
      'alive.md',
      async () => {
        ran = true;
      },
      { timeoutMs: 200, retryMs: 10, staleMs: 50 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    expect(ran).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('a garbled lock file is not taken over until older than staleMs', async () => {
    const file = writeLock('garbled.md', '{"pid": 12');
    // Fresh garbled file (maybe a contender mid-write): must not be taken over.
    const err = await withFileLock(lockDir, 'garbled.md', async () => 'x', {
      timeoutMs: 150,
      retryMs: 10,
      staleMs: 60_000,
    }).catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"pid": 12');

    // An empty file counts as garbled too; once it is old enough it is taken over.
    fs.writeFileSync(file, '');
    const when = new Date(Date.now() - 120_000);
    fs.utimesSync(file, when, when);
    await expect(
      withFileLock(lockDir, 'garbled.md', async () => 'ok', { timeoutMs: 1000, staleMs: 60_000 }),
    ).resolves.toBe('ok');
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('two contenders racing to take over the same dead lock: exactly one runs fn at a time', async () => {
    for (let round = 0; round < 5; round++) {
      writeLock('race.md', lockJson(deadPid()));
      let active = 0;
      let maxActive = 0;
      let completed = 0;
      await Promise.all(
        Array.from({ length: 6 }, () =>
          withFileLock(
            lockDir,
            'race.md',
            async () => {
              active++;
              maxActive = Math.max(maxActive, active);
              await sleep(15);
              active--;
              completed++;
            },
            { timeoutMs: 5000, retryMs: 5 },
          ),
        ),
      );
      expect(maxActive).toBe(1);
      expect(completed).toBe(6);
      expect(fs.readdirSync(lockDir)).toEqual([]);
    }
  }, 30_000);

  it('does not remove a lock that was taken over while fn ran, and still returns fn result', async () => {
    const file = lockPathFor('stolen.md');
    const result = await withFileLock(lockDir, 'stolen.md', async () => {
      fs.writeFileSync(file, lockJson(process.pid));
      return 'value';
    });
    expect(result).toBe('value');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe('foreign-token');
  });

  it('normalises backslashes (and case on Windows) so equivalent keys share one lock', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      firstHeld = resolve;
    });
    const first = withFileLock(lockDir, 'Notes\\Idea.md', async () => {
      firstHeld();
      await gate;
    });
    await held;
    const other = process.platform === 'win32' ? 'notes/idea.md' : 'Notes/Idea.md';
    const err = await withFileLock(lockDir, other, async () => 1, { timeoutMs: 100, retryMs: 10 }).catch(
      (e: unknown) => e,
    );
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    releaseFirst();
    await first;
  });

  it('leaves no .lock files behind after all work finished', async () => {
    await Promise.all(
      ['a', 'b', 'c', 'a', 'b', 'c'].map((k) => withFileLock(lockDir, k, async () => sleep(3))),
    );
    await withFileLock(lockDir, 'a', async () => {
      throw new Error('x');
    }).catch(() => undefined);
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Deterministic race regressions. fs.promises calls are wrapped (vi.spyOn) so that exact
// interleavings are forced with gates instead of relying on scheduling luck. Gates carry a
// timeout so an interleaving that cannot occur in the implementation under test (for example
// "a lock file is briefly empty") simply falls through instead of hanging.
// ---------------------------------------------------------------------------------------------

type AnyFn = (...args: unknown[]) => Promise<unknown>;

function makeGate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Resolves when `gate` opens or after `ms`, whichever is first. */
const passed = (gate: Promise<void>, ms: number): Promise<unknown> => Promise.race([gate, sleep(ms)]);

type Wrapped = 'open' | 'link' | 'rename' | 'unlink';

/** Replaces fs.promises[name] with `around(original, args)`. */
function wrap(name: Wrapped, around: (orig: AnyFn, args: unknown[]) => Promise<unknown>): void {
  const orig = (fs.promises[name] as unknown as AnyFn).bind(fs.promises);
  vi.spyOn(fs.promises, name).mockImplementation(((...args: unknown[]) => around(orig, args)) as never);
}

/** Counts concurrent fn executions across contenders. */
function makeProbe(holdMs: number): { run: () => Promise<void>; stats: () => { max: number; done: number } } {
  let active = 0;
  let max = 0;
  let done = 0;
  return {
    run: async () => {
      active++;
      max = Math.max(max, active);
      await sleep(holdMs);
      active--;
      done++;
    },
    stats: () => ({ max, done }),
  };
}

const emptyOldLock = (key: string): string => writeLock(key, '', 7_200_000);

describe('withFileLock deterministic race regressions', { timeout: 30_000 }, () => {
  it('Critical 1: an empty stale lock is never removed after another contender replaced it', async () => {
    // L1: empty, old. A and B both judge it stale. A removes it and creates L2; B, delayed
    // before it takes the takeover guard, must not remove L2 (which may still be empty on
    // implementations that create-then-write).
    const lockFile = emptyOldLock('crit.md');
    const opts = { timeoutMs: 8000, staleMs: 1000, retryMs: 5 };
    const l2Created = makeGate();
    const l2Removed = makeGate();
    let guardAttempts = 0;
    let lockOpensSeen = 0;
    let l2Exists = false;

    const onGuardAttempt = async (): Promise<void> => {
      guardAttempts++;
      if (guardAttempts === 2) await passed(l2Created.promise, 600);
    };
    wrap('open', async (orig, args) => {
      const target = String(args[0]);
      const isGuard = target.endsWith('.takeover') && args[1] === 'wx';
      if (isGuard) await onGuardAttempt();
      const handle = (await orig(...args)) as fs.promises.FileHandle;
      if (target.endsWith('.lock') && args[1] === 'wx' && lockOpensSeen++ === 0) {
        l2Exists = true;
        l2Created.open();
        const realWrite = handle.writeFile.bind(handle);
        handle.writeFile = (async (...a: Parameters<typeof realWrite>) => {
          await passed(l2Removed.promise, 600); // write only after a rival removed the file
          return realWrite(...a);
        }) as typeof handle.writeFile;
      }
      return handle;
    });
    wrap('link', async (orig, args) => {
      const target = String(args[1]);
      if (target.endsWith('.takeover')) await onGuardAttempt();
      const result = await orig(...args);
      if (target.endsWith('.lock')) {
        l2Exists = true;
        l2Created.open();
      }
      return result;
    });
    wrap('unlink', async (orig, args) => {
      const result = await orig(...args);
      if (String(args[0]) === lockFile && l2Exists) l2Removed.open();
      return result;
    });

    const probe = makeProbe(250);
    await Promise.all([
      withFileLock(lockDir, 'crit.md', probe.run, opts),
      withFileLock(lockDir, 'crit.md', probe.run, opts),
    ]);
    expect(probe.stats()).toEqual({ max: 1, done: 2 });
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('Important 2: discarding an abandoned guard cannot remove a different live guard', async () => {
    // G1: guard of a dead process. Two contenders both judge it abandoned. The first discards
    // it and later holds a fresh guard G2; the second's delayed discard must not displace G2.
    const lockFile = writeLock('aba.md', lockJson(deadPid()));
    const guardFile = `${lockFile}.takeover`;
    fs.writeFileSync(guardFile, JSON.stringify({ pid: deadPid(), token: 'dead-guard' }));
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(guardFile, old, old);

    const opts = { timeoutMs: 8000, staleMs: 1000, retryMs: 5 };
    const g2Created = makeGate();
    const l2Created = makeGate();
    let renames = 0;
    wrap('rename', async (orig, args) => {
      if (String(args[0]).endsWith('.takeover') && ++renames === 2) await passed(g2Created.promise, 1500);
      return orig(...args);
    });
    const afterCreate = (target: string): void => {
      if (target.endsWith('.takeover') && renames >= 1) g2Created.open();
      if (target.endsWith('.lock')) l2Created.open();
    };
    wrap('open', async (orig, args) => {
      const result = await orig(...args);
      if (args[1] === 'wx') afterCreate(String(args[0]));
      return result;
    });
    wrap('link', async (orig, args) => {
      const result = await orig(...args);
      afterCreate(String(args[1]));
      return result;
    });
    let unlinks = 0;
    wrap('unlink', async (orig, args) => {
      // The first holder of a guard stalls before removing the stale lock, long enough for a
      // displaced-guard rival (if the implementation allows one) to take over and run.
      if (String(args[0]) === lockFile && unlinks++ === 0) await passed(l2Created.promise, 600);
      return orig(...args);
    });

    const probe = makeProbe(250);
    await Promise.all([
      withFileLock(lockDir, 'aba.md', probe.run, opts),
      withFileLock(lockDir, 'aba.md', probe.run, opts),
    ]);
    expect(probe.stats()).toEqual({ max: 1, done: 2 });
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('Important 3: a stalled guard holder whose pid is alive keeps its guard however old it gets', async () => {
    const lockFile = writeLock('stall.md', lockJson(deadPid()));
    const guardFile = `${lockFile}.takeover`;
    const parked = makeGate();
    const resume = makeGate();
    let unlinks = 0;
    wrap('unlink', async (orig, args) => {
      if (String(args[0]) === lockFile && unlinks++ === 0) {
        parked.open(); // holder has verified the stale lock and now stalls before removing it
        await passed(resume.promise, 8000);
      }
      return orig(...args);
    });

    const opts = { timeoutMs: 8000, staleMs: 1000, retryMs: 5 };
    const probe = makeProbe(400);
    const holder = withFileLock(lockDir, 'stall.md', probe.run, opts);
    await parked.promise;
    expect(fs.existsSync(guardFile)).toBe(true);
    const old = new Date(Date.now() - 3_600_000); // far beyond any age-based abandonment rule
    fs.utimesSync(guardFile, old, old);
    const rival = withFileLock(lockDir, 'stall.md', probe.run, opts);
    await sleep(250); // rival polls many times and must be unable to proceed
    resume.open();
    await Promise.all([holder, rival]);
    expect(probe.stats()).toEqual({ max: 1, done: 2 });
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('a guard owned by a live pid is never discarded, even when old', async () => {
    const lockFile = writeLock('liveguard.md', lockJson(deadPid()));
    const guardFile = `${lockFile}.takeover`;
    // A live pid that is not ours: our own pid with an unknown token would be a leaked guard.
    const guardText = JSON.stringify({ pid: process.ppid, token: 'live-guard' });
    fs.writeFileSync(guardFile, guardText);
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(guardFile, old, old);
    const err = await withFileLock(lockDir, 'liveguard.md', async () => 1, {
      timeoutMs: 200,
      retryMs: 10,
    }).catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    expect(fs.readFileSync(guardFile, 'utf8')).toBe(guardText);
  });

  it('a guard owned by a dead pid is discarded and the takeover proceeds', async () => {
    const lockFile = writeLock('deadguard.md', lockJson(deadPid()));
    fs.writeFileSync(`${lockFile}.takeover`, JSON.stringify({ pid: deadPid(), token: 'dead-guard' }));
    await expect(
      withFileLock(lockDir, 'deadguard.md', async () => 'ok', { timeoutMs: 2000, retryMs: 5 }),
    ).resolves.toBe('ok');
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('a garbled guard is abandoned only once older than 5 s', async () => {
    const lockFile = writeLock('garbledguard.md', lockJson(deadPid()));
    const guardFile = `${lockFile}.takeover`;
    fs.writeFileSync(guardFile, '');
    const fresh = await withFileLock(lockDir, 'garbledguard.md', async () => 1, {
      timeoutMs: 150,
      retryMs: 10,
    }).catch((e: unknown) => e);
    expect((fresh as StorageError).code).toBe('LOCK_TIMEOUT');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(guardFile, old, old);
    await expect(
      withFileLock(lockDir, 'garbledguard.md', async () => 'ok', { timeoutMs: 2000, retryMs: 5 }),
    ).resolves.toBe('ok');
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('a garbled lock replaced by a live lock between inspection and takeover is left alone', async () => {
    // The staleness verdict is re-applied under the guard to what is on disk now: identity,
    // age and parseability. Here the stale empty file is swapped for a live lock while the
    // contender is about to take the guard.
    const lockFile = emptyOldLock('replaced.md');
    const live = lockJson(process.pid);
    const atGuard = makeGate();
    const swapped = makeGate();
    wrap('link', async (orig, args) => {
      if (String(args[1]).endsWith('.takeover')) {
        atGuard.open();
        await passed(swapped.promise, 3000);
      }
      return orig(...args);
    });
    const contender = withFileLock(lockDir, 'replaced.md', async () => 'never', {
      timeoutMs: 400,
      staleMs: 1000,
      retryMs: 5,
    }).catch((e: unknown) => e);
    await atGuard.promise;
    fs.unlinkSync(lockFile);
    fs.writeFileSync(lockFile, live);
    swapped.open();
    const err = await contender;
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    expect(fs.readFileSync(lockFile, 'utf8')).toBe(live);
  });

  it('falls back to exclusive create when hard links are unsupported, and still serialises', async () => {
    wrap('link', async () => {
      throw Object.assign(new Error('ENOSYS: simulated'), { code: 'ENOSYS' });
    });
    const probe = makeProbe(10);
    await Promise.all(
      Array.from({ length: 6 }, () => withFileLock(lockDir, 'nolink.md', probe.run, { timeoutMs: 5000 })),
    );
    expect(probe.stats()).toEqual({ max: 1, done: 6 });
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('EISDIR from link (exFAT/FAT) also triggers the exclusive-create fallback', async () => {
    wrap('link', async () => {
      throw Object.assign(new Error('EISDIR: simulated'), { code: 'EISDIR' });
    });
    const probe = makeProbe(10);
    await Promise.all(
      Array.from({ length: 4 }, () => withFileLock(lockDir, 'eisdir.md', probe.run, { timeoutMs: 5000 })),
    );
    expect(probe.stats()).toEqual({ max: 1, done: 4 });
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('a guard with our pid and an unknown token (failed release) does not block a takeover', async () => {
    const lockFile = writeLock('leaked.md', lockJson(deadPid()));
    // Fresh mtime on purpose: nothing about it looks old; only the token is not held by us.
    fs.writeFileSync(`${lockFile}.takeover`, JSON.stringify({ pid: process.pid, token: 'leaked-token' }));
    await expect(
      withFileLock(lockDir, 'leaked.md', async () => 'ok', { timeoutMs: 2000, retryMs: 5 }),
    ).resolves.toBe('ok');
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('a guard whose token is active in this process is never discarded', async () => {
    const lockFile = writeLock('active.md', lockJson(deadPid()));
    const guardFile = `${lockFile}.takeover`;
    const parked = makeGate();
    const resume = makeGate();
    let unlinks = 0;
    wrap('unlink', async (orig, args) => {
      if (String(args[0]) === lockFile && unlinks++ === 0) {
        parked.open();
        await passed(resume.promise, 8000);
      }
      return orig(...args);
    });
    const probe = makeProbe(50);
    const holder = withFileLock(lockDir, 'active.md', probe.run, { timeoutMs: 8000, retryMs: 5 });
    await parked.promise;
    const guardText = fs.readFileSync(guardFile, 'utf8');
    const err = await withFileLock(lockDir, 'active.md', probe.run, { timeoutMs: 300, retryMs: 5 }).catch(
      (e: unknown) => e,
    );
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    expect(fs.readFileSync(guardFile, 'utf8')).toBe(guardText); // untouched
    resume.open();
    await holder;
    expect(probe.stats()).toEqual({ max: 1, done: 1 });
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('a guard that could not be removed on release is cleared by the next takeover', async () => {
    const lockFile = writeLock('relfail.md', lockJson(deadPid()));
    const guardFile = `${lockFile}.takeover`;
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementation(((target: string) =>
      target === guardFile
        ? Promise.reject(Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' }))
        : realUnlink(target)) as never);
    // The first takeover succeeds even though its guard cannot be removed afterwards.
    await expect(
      withFileLock(lockDir, 'relfail.md', async () => 'first', { timeoutMs: 3000, retryMs: 5 }),
    ).resolves.toBe('first');
    expect(fs.existsSync(guardFile)).toBe(true); // leaked on purpose
    vi.restoreAllMocks();

    // A second dead lock for the same key: the leaked guard (our pid, no active token) must not block it.
    writeLock('relfail.md', lockJson(deadPid()));
    await expect(
      withFileLock(lockDir, 'relfail.md', async () => 'second', { timeoutMs: 3000, retryMs: 5 }),
    ).resolves.toBe('second');
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('a guard is already registered as active while its publish is still finishing', async () => {
    // publishFile removes its temp file AFTER the guard became visible. A rival in the same
    // process that looks at the guard in that window must not judge it a leaked guard.
    const lockFile = writeLock('window.md', lockJson(deadPid()));
    const aInPublish = makeGate();
    const releaseA = makeGate();
    const lockParked = makeGate();
    const releaseLock = makeGate();
    const aRunning = makeGate();
    let tmpUnlinks = 0;
    let lockUnlinks = 0;
    wrap('unlink', async (orig, args) => {
      const target = String(args[0]);
      if (target.endsWith('.tmp') && path.basename(target).includes('.takeover.') && tmpUnlinks++ === 0) {
        aInPublish.open(); // guard G1 is visible; A has not finished publishing yet
        await passed(releaseA.promise, 5000);
      } else if (target === lockFile && lockUnlinks++ === 0) {
        lockParked.open(); // the first taker to remove the stale lock stalls here
        await passed(releaseLock.promise, 600);
      }
      return orig(...args);
    });
    const probe = makeProbe(300);
    const run = async (): Promise<void> => {
      aRunning.open();
      await probe.run();
    };
    const opts = { timeoutMs: 8000, retryMs: 5 };
    const a = withFileLock(lockDir, 'window.md', run, opts);
    await aInPublish.promise;
    const b = withFileLock(lockDir, 'window.md', run, opts);
    await sleep(150); // B polls many times while A's guard is half-published
    releaseA.open();
    await passed(aRunning.promise, 2000);
    releaseLock.open();
    await Promise.all([a, b]);
    expect(probe.stats()).toEqual({ max: 1, done: 2 });
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });

  it('never leaves temp files behind when publishing loses the race', async () => {
    const probe = makeProbe(5);
    await Promise.all(
      Array.from({ length: 10 }, () => withFileLock(lockDir, 'tmp.md', probe.run, { timeoutMs: 5000 })),
    );
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });
});

describe('withFileLock across processes', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const helper = path.join(root, 'tests', 'helpers', 'lock-worker.ts');
  const spawnWorker = (...args: string[]): ReturnType<typeof spawn> =>
    spawn(process.execPath, ['--import', 'tsx', helper, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

  it('4 processes x 25 increments of one counter under one lock lose no update', async () => {
    const counter = path.join(dir, 'counter.txt');
    fs.writeFileSync(counter, '0');
    const exits = Array.from({ length: 4 }, () => {
      const child = spawnWorker('increment', lockDir, 'shared-counter', counter, '25');
      let stderr = '';
      child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
      return new Promise<{ code: number | null; stderr: string }>((resolve) =>
        child.on('close', (code) => resolve({ code, stderr })),
      );
    });
    const results = await Promise.all(exits);
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0]);
    expect(fs.readFileSync(counter, 'utf8')).toBe('100');
    expect(fs.readdirSync(lockDir)).toEqual([]);
  }, 60_000);

  it('takes over the lock of a process that was killed while holding it', async () => {
    const child = spawnWorker('hold', lockDir, 'killed-holder');
    await new Promise<void>((resolve, reject) => {
      let out = '';
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
        if (out.includes('held')) resolve();
      });
      child.on('close', () => reject(new Error('worker exited before holding the lock')));
    });
    const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
    child.kill('SIGKILL');
    await exited;
    const started = Date.now();
    await expect(
      withFileLock(lockDir, 'killed-holder', async () => 'taken', { timeoutMs: 8000, retryMs: 10 }),
    ).resolves.toBe('taken');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fs.readdirSync(lockDir)).toEqual([]);
  }, 60_000);
});
