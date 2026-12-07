import { describe, expect, it } from 'vitest';
import { createPathMutex } from '../src/ops/path-mutex.js';
import { StorageError } from '../src/storage/errors.js';

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('path mutex', () => {
  it('runs same-key calls one at a time in arrival order (keys compared ASCII-case-insensitively), other keys in parallel', async () => {
    const m = createPathMutex();
    const log: string[] = [];
    const job = (key: string, name: string) =>
      m(key, async () => {
        log.push(`${name}+`);
        await tick();
        log.push(`${name}-`);
      });
    await Promise.all([job('03-Knowledge/A.md', 'a'), job('03-knowledge/a.md', 'b'), job('03-Knowledge/A.md', 'c')]);
    expect(log).toEqual(['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
    const par: string[] = [];
    await Promise.all([
      m('x', async () => {
        par.push('x+');
        await tick();
        par.push('x-');
      }),
      m('y', async () => {
        par.push('y+');
        await tick();
        par.push('y-');
      }),
    ]);
    expect(par.slice(0, 2).sort()).toEqual(['x+', 'y+']);
  });

  it('a failing holder releases the key, and the map is empty when idle', async () => {
    const m = createPathMutex();
    const a = m('k', async () => {
      throw new Error('boom');
    });
    const b = m('k', async () => 'ok');
    await expect(a).rejects.toThrow('boom');
    await expect(b).resolves.toBe('ok');
    await tick(0);
    expect(m.size()).toBe(0);
  });

  it('a waiter gives up after waitMs with LOCK_TIMEOUT; later callers still wait for the holder', async () => {
    const m = createPathMutex({ waitMs: 20 });
    let release!: () => void;
    const holder = m('k', () => new Promise<void>((r) => (release = r)));
    const err = await m('k', async () => 'never').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('LOCK_TIMEOUT');
    let ran = false;
    const later = m('k', async () => {
      ran = true;
    });
    await tick(5);
    expect(ran).toBe(false);
    release();
    await holder;
    await later;
    expect(ran).toBe(true);
    await tick(0); // the entry is dropped once the queue's tail settles
    expect(m.size()).toBe(0);
  });
});
