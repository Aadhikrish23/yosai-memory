import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atomicWriteFile } from '../src/storage/atomic.js';
import { StorageError } from '../src/storage/errors.js';
import { sha256Hex } from '../src/storage/hash.js';

let dir: string;
let target: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai test '));
  target = path.join(dir, 'My Note.md');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const tmpLeftovers = (): string[] => fs.readdirSync(dir).filter((n) => n.endsWith('.yosai-tmp'));

function fsError(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: simulated`);
  err.code = code;
  return err;
}

describe('sha256Hex', () => {
  it("matches the known digest of 'abc' (ba7816bf…15ad)", () => {
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(sha256Hex('abc')).toBe(expected);
    expect(sha256Hex(Buffer.from('abc'))).toBe(expected);
  });

  it('hashes strings as UTF-8 bytes', () => {
    expect(sha256Hex('é')).toBe(sha256Hex(Buffer.from([0xc3, 0xa9])));
  });
});

describe('atomicWriteFile', () => {
  it('creates a new file with exactly the given bytes (including CRLF)', async () => {
    const data = '---\r\ntitle: Héllo\r\n---\r\nbody\r\n';
    await atomicWriteFile(target, data);
    expect(fs.readFileSync(target).equals(Buffer.from(data, 'utf8'))).toBe(true);
    expect(tmpLeftovers()).toEqual([]);
  });

  it('replaces an existing file', async () => {
    fs.writeFileSync(target, 'old');
    await atomicWriteFile(target, 'new');
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(tmpLeftovers()).toEqual([]);
  });

  it('a failure in the beforeRename hook leaves the original file untouched and no *.yosai-tmp file behind', async () => {
    fs.writeFileSync(target, 'original');
    const boom = new Error('hook boom');
    await expect(
      atomicWriteFile(target, 'new', {
        hooks: {
          beforeRename: () => {
            expect(tmpLeftovers().length).toBe(1);
            throw boom;
          },
        },
      }),
    ).rejects.toBe(boom);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(tmpLeftovers()).toEqual([]);
  });

  it('a rename that fails with EBUSY twice then succeeds is retried', async () => {
    fs.writeFileSync(target, 'original');
    let calls = 0;
    const renameImpl: typeof fs.promises.rename = async (from, to) => {
      calls += 1;
      if (calls <= 2) throw fsError('EBUSY');
      await fs.promises.rename(from, to);
    };
    await atomicWriteFile(target, 'new', { renameImpl, retryDelayMs: 1 });
    expect(calls).toBe(3);
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(tmpLeftovers()).toEqual([]);
  });

  it('a rename that always fails with EPERM ends in StorageError WRITE_FAILED, original intact, temp removed', async () => {
    fs.writeFileSync(target, 'original');
    let calls = 0;
    const renameImpl: typeof fs.promises.rename = async () => {
      calls += 1;
      throw fsError('EPERM');
    };
    const err = await atomicWriteFile(target, 'new', { renameImpl, retries: 3, retryDelayMs: 1 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('WRITE_FAILED');
    expect((err as StorageError).message).toContain('My Note.md');
    expect((err as StorageError).message).toMatch(/another program/i);
    expect(((err as StorageError).cause as NodeJS.ErrnoException).code).toBe('EPERM');
    expect(calls).toBe(4);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(tmpLeftovers()).toEqual([]);
  });

  it('beforeRename runs before every rename attempt, retries included', async () => {
    fs.writeFileSync(target, 'original');
    let renames = 0;
    let hooks = 0;
    const renameImpl: typeof fs.promises.rename = async (from, to) => {
      renames += 1;
      expect(hooks).toBe(renames); // the hook ran right before this attempt
      if (renames <= 2) throw fsError('EBUSY');
      await fs.promises.rename(from, to);
    };
    await atomicWriteFile(target, 'new', { renameImpl, retryDelayMs: 1, hooks: { beforeRename: () => void hooks++ } });
    expect(hooks).toBe(3);
    expect(renames).toBe(3);
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
  });

  it('a beforeRename that fails on the 3rd attempt aborts with its own error, original intact, temp removed', async () => {
    fs.writeFileSync(target, 'original');
    let renames = 0;
    let hooks = 0;
    const changed = new Error('target changed during the retries');
    const renameImpl: typeof fs.promises.rename = async () => {
      renames += 1;
      throw fsError('EPERM');
    };
    const beforeRename = (): void => {
      hooks += 1;
      if (hooks === 3) throw changed;
    };
    await expect(atomicWriteFile(target, 'new', { renameImpl, retryDelayMs: 1, hooks: { beforeRename } })).rejects.toBe(
      changed,
    );
    expect(hooks).toBe(3);
    expect(renames).toBe(2);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(tmpLeftovers()).toEqual([]);
  });

  it('does not retry a non-transient rename error and wraps it as WRITE_FAILED', async () => {
    let calls = 0;
    const renameImpl: typeof fs.promises.rename = async () => {
      calls += 1;
      throw fsError('ENOSPC');
    };
    await expect(atomicWriteFile(target, 'new', { renameImpl, retryDelayMs: 1 })).rejects.toMatchObject({
      name: 'StorageError',
      code: 'WRITE_FAILED',
    });
    expect(calls).toBe(1);
    expect(fs.existsSync(target)).toBe(false);
    expect(tmpLeftovers()).toEqual([]);
  });

  it('a missing parent directory is WRITE_FAILED and no directory is created', async () => {
    const missing = path.join(dir, 'nope dir', 'x.md');
    await expect(atomicWriteFile(missing, 'x')).rejects.toMatchObject({
      name: 'StorageError',
      code: 'WRITE_FAILED',
    });
    expect(fs.existsSync(path.join(dir, 'nope dir'))).toBe(false);
  });
});
