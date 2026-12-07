import { describe, expect, it } from 'vitest';
import { ConflictError } from '../src/storage/conflict.js';
import type { StoredNote } from '../src/storage/vault-store.js';
import { createVaultStore, type VaultStore } from '../src/storage/vault-store.js';
import { caught, managed, open, state, useServiceFixture, vault, write } from './helpers/service-fixture.js';

useServiceFixture();

const PRIVATE = 'PRIVATE note text quokka';

function leakyConflict(path: string): ConflictError {
  const current: StoredNote = {
    path,
    body: PRIVATE,
    raw: `---\nid: x\n---\n${PRIVATE}\n`,
    hash: 'b'.repeat(64),
    meta: null,
    metaError: null,
  } as unknown as StoredNote;
  const err = new ConflictError({
    path,
    baseHash: 'a'.repeat(64),
    currentHash: 'b'.repeat(64),
    current,
    proposed: `${PRIVATE} proposed`,
    reason: 'changed-during-write',
  });
  err.conflictCopyPath = '06-Inbox/conflicts/x.md';
  err.conflictCopyError = `ENOSPC ${vault}`;
  return err;
}

/** A store whose given write methods throw a ConflictError that carries both versions. */
function conflictingStore(methods: Array<'appendToNote' | 'createNote' | 'updateNote'>): VaultStore {
  const real = createVaultStore({ vaultPath: vault, statePath: state });
  const wrapped = { ...real } as VaultStore;
  for (const m of methods) {
    (wrapped as unknown as Record<string, unknown>)[m] = (rel: string) => Promise.reject(leakyConflict(rel));
  }
  return wrapped;
}

function dump(err: unknown): string {
  const e = err as Error;
  return JSON.stringify({ ...e, message: e.message, stack: e.stack });
}

describe('the operation boundary strips conflict versions for agents, whichever operation threw', () => {
  it('dailyLog (append): an agent gets path, hashes and reason only; the owner keeps both versions', async () => {
    const now = () => new Date(2026, 11, 6, 9, 5);
    const first = await open({ now });
    await first.dailyLog({ actor: 'owner', entry: 'seed' });
    const s = await open({ now, store: conflictingStore(['appendToNote']) });

    const err = await caught(s.dailyLog({ actor: 'gemini', entry: 'agent entry' }));
    expect(err).toBeInstanceOf(ConflictError);
    const c = err as unknown as ConflictError;
    expect(c.path).toBe('08-Daily/2026-12-06.md');
    expect(c.reason).toBe('changed-during-write');
    expect(c.current.raw).toBe('');
    expect(c.current.metaError).toBe('withheld');
    expect(c.proposed).toBe('');
    expect(c.conflictCopyPath).toBe('06-Inbox/conflicts/x.md');
    expect(c.conflictCopyError).toBe('conflict copy failed');
    const text = dump(err);
    expect(text).not.toContain('PRIVATE');
    expect(text).not.toContain(vault);
    expect(text).not.toContain('ENOSPC');

    const own = (await caught(s.dailyLog({ actor: 'owner', entry: 'owner entry' }))) as unknown as ConflictError;
    expect(own).toBeInstanceOf(ConflictError);
    expect(own.current.raw).toContain(PRIVATE);
    expect(own.proposed).toContain(PRIVATE);
  });

  it('create (store throws a conflict): an agent gets no versions', async () => {
    const s = await open({ store: conflictingStore(['createNote', 'appendToNote']) });
    const err = (await caught(s.create({ actor: 'gemini', title: 'Whatever', type: 'knowledge', body: 'text' }))) as unknown as ConflictError;
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.proposed).toBe('');
    expect(err.current.raw).toBe('');
    expect(dump(err)).not.toContain('PRIVATE');
    expect(dump(err)).not.toContain(vault);
    const day = await caught(s.dailyLog({ actor: 'gemini', entry: 'first of the day' }));
    expect(dump(day)).not.toContain('PRIVATE');
    expect(dump(day)).not.toContain(vault);
  });

  it('update (no regression): an agent still gets no versions, the owner both', async () => {
    const id = 'mem-a0000000-0000-4000-8000-000000000001';
    write('03-Knowledge/alpha.md', managed({ id, title: 'Alpha', body: 'Alpha body' }));
    const s = await open();
    const agent = (await caught(
      s.update({ actor: 'chatgpt', ref: id, baseHash: 'a'.repeat(64), body: 'agent text platypus\n' }),
    )) as unknown as ConflictError;
    expect(agent).toBeInstanceOf(ConflictError);
    expect(agent.current.raw).toBe('');
    expect(agent.proposed).toBe('');
    expect(dump(agent)).not.toContain('platypus');
    const owner = (await caught(
      s.update({ actor: 'owner', ref: id, baseHash: 'a'.repeat(64), body: 'owner text platypus\n' }),
    )) as unknown as ConflictError;
    expect(owner.proposed).toContain('platypus');
  });
});
