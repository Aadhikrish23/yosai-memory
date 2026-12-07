import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathSecurityError } from '../src/security/vault-path.js';
import { MetadataError } from '../src/schema/note.js';
import { createAuditLog, type AuditEntry } from '../src/storage/audit.js';
import { listBackups } from '../src/storage/backup.js';
import { ConflictError } from '../src/storage/conflict.js';
import { StorageError } from '../src/storage/errors.js';
import { sha256Hex } from '../src/storage/hash.js';
import { withFileLock } from '../src/storage/lock.js';
import { createVaultStore, type VaultStore, type WriteContext } from '../src/storage/vault-store.js';
import { ensureVaultGit } from '../src/vault/git.js';

let tmp: string;
let vault: string;
let state: string;
let savedEnv: Record<string, string | undefined>;

const ISOLATED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];
const TEST_FLAGS = ['-c', 'user.name=yosai-test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

const NOW = new Date('2026-12-06T10:15:30.000Z');
const NOW_ISO = NOW.toISOString();
const CTX: WriteContext = { agent: 'claude-code', operation: 'memory_update' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...TEST_FLAGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitCount(): number {
  return Number(git(vault, 'rev-list', '--count', 'HEAD'));
}

function idFrom(n: number): string {
  return `mem-${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

/** newId that yields the given ids in order, then counts up. */
function idSource(ids: string[] = []): () => string {
  let n = 0;
  return () => ids.shift() ?? idFrom(++n);
}

function makeStore(opts: Parameters<typeof createVaultStore>[1] = {}): VaultStore {
  return createVaultStore({ vaultPath: vault, statePath: state }, { now: () => NOW, newId: idSource(), ...opts });
}

async function audit(): Promise<AuditEntry[]> {
  return createAuditLog(state, { now: () => NOW }).read({ date: '2026-12-06' });
}

function noteLines(extra: { type?: string; tier?: string } = {}): string[] {
  return [
    '---',
    '# a human comment',
    'id: mem-11111111-1111-4111-8111-111111111111',
    `type: ${extra.type ?? 'knowledge'}`,
    'title: Rust notes',
    'status: draft',
    `tier: ${extra.tier ?? 'auto'}`,
    'created: 2026-12-01T09:00:00.000Z',
    'updated: 2026-12-01T09:00:00.000Z',
    'created_by: owner',
    'updated_by: owner',
    'source: manual',
    'custom_key: keep me # trailing comment',
    '---',
    'Body line one',
    '---',
    'still body',
  ];
}

const REL = '03-Knowledge/rust.md';
const NOTE = noteLines().join('\n'); // no trailing newline on purpose

function abs(rel: string): string {
  return path.join(vault, ...rel.split('/'));
}

function put(rel: string, raw: string): void {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  fs.writeFileSync(abs(rel), raw);
}

/** Only tests that look at commits get a repository: git is slow on Windows and the suite runs in parallel. */
async function initGit(): Promise<void> {
  await ensureVaultGit(vault, { apply: true });
}

function bytes(rel: string): Buffer {
  return fs.readFileSync(abs(rel));
}

beforeEach(async () => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai store ')));
  const emptyConfig = path.join(tmp, 'empty gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
  vault = path.join(tmp, 'My Vault', 'Yosai Memory');
  state = path.join(tmp, 'gateway state');
  fs.mkdirSync(vault, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(vault, 'Welcome.md'), 'Welcome');
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('createNote', () => {
  it('createNote writes a valid note whose meta carries the agent, timestamp and generated id, and audits it', async () => {
    await initGit();
    const store = makeStore();
    const before = commitCount();
    const ctx: WriteContext = { agent: 'claude-code', operation: 'memory_create' };
    const result = await store.createNote(
      REL,
      { type: 'knowledge', title: 'Rust', status: 'draft', tier: 'auto', source: 'chat' },
      'Body\n',
      ctx,
    );

    expect(result.changed).toBe(true);
    expect(result.path).toBe(REL);
    expect(result.hashBefore).toBeUndefined();
    expect(result.backupPath).toBeUndefined();
    expect(result.hashAfter).toBe(sha256Hex(bytes(REL)));

    const note = await store.readNote(REL);
    expect(note.meta).toMatchObject({
      id: idFrom(1),
      type: 'knowledge',
      title: 'Rust',
      created: NOW_ISO,
      updated: NOW_ISO,
      created_by: 'claude-code',
      updated_by: 'claude-code',
    });
    expect(note.body).toBe('Body\n');

    const entries = await audit();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      agent: 'claude-code',
      operation: 'memory_create',
      result: 'ok',
      path: REL,
      noteId: idFrom(1),
      hashAfter: result.hashAfter,
    });
    expect(entries[1]).toMatchObject({ operation: 'memory_create:git', result: 'ok', commit: result.commit });

    expect(commitCount()).toBe(before + 1);
    expect(result.commit).toBe(git(vault, 'rev-parse', 'HEAD'));
    expect(git(vault, 'log', '-1', '--format=%(trailers:only,unfold)')).toBe(
      `Agent: claude-code\nOperation: memory_create\nNote: ${idFrom(1)}`,
    );
  });

  it('createNote on an existing path throws ALREADY_EXISTS and leaves the file untouched', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const err = await store
      .createNote(REL, { type: 'knowledge', title: 'X', status: 'draft', tier: 'auto', source: 's' }, 'b', CTX)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('ALREADY_EXISTS');
    expect(bytes(REL).toString('utf8')).toBe(NOTE);
    expect(await listBackups(state, REL)).toEqual([]);
    expect((await audit()).at(-1)).toMatchObject({ result: 'error', path: REL });
  });

  it('two stores racing createNote on the same path: exactly one wins, the other gets ALREADY_EXISTS', async () => {
    const a = makeStore({ newId: () => idFrom(0xa) });
    const b = makeStore({ newId: () => idFrom(0xb) });
    const input = (title: string) => ({ type: 'knowledge' as const, title, status: 'draft' as const, tier: 'auto' as const, source: 's' });
    const results = await Promise.allSettled([
      a.createNote(REL, input('from A'), 'a', CTX),
      b.createNote(REL, input('from B'), 'b', CTX),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0]!.reason as StorageError).code).toBe('ALREADY_EXISTS');
    const winner = results[0]!.status === 'fulfilled' ? 'from A' : 'from B';
    expect((await a.readNote(REL)).meta?.title).toBe(winner);
  });
});

describe('readNote', () => {
  it('returns meta with extra keys, the body and the hash of the exact bytes', async () => {
    put(REL, NOTE);
    const note = await makeStore().readNote(REL);
    expect(note.path).toBe(REL);
    expect(note.raw).toBe(NOTE);
    expect(note.hash).toBe(sha256Hex(Buffer.from(NOTE, 'utf8')));
    expect((note.meta as Record<string, unknown> | null)?.custom_key).toBe('keep me');
    expect(note.body).toBe('Body line one\n---\nstill body');
  });

  it('returns a note without front matter with meta null and the whole text as body', async () => {
    const note = await makeStore().readNote('Welcome.md');
    expect(note.meta).toBeNull();
    expect(note.metaError).toMatch(/front-matter/);
    expect(note.body).toBe('Welcome');
    expect(note.raw).toBe('Welcome');
    expect(note.hash).toBe(sha256Hex('Welcome'));
  });

  it('throws NOT_FOUND for a missing note', async () => {
    const err = await makeStore().readNote('nope.md').catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('NOT_FOUND');
  });
});

describe('updateNote', () => {
  it('updateNote with the current hash changes the field, sets updated_by, keeps unknown keys and YAML comments, writes a backup and a git commit with trailers', async () => {
    put(REL, NOTE);
    await initGit();
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const result = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX);

    expect(result.changed).toBe(true);
    expect(result.hashBefore).toBe(hash);
    const raw = bytes(REL).toString('utf8');
    expect(result.hashAfter).toBe(sha256Hex(raw));
    expect(raw).toContain('# a human comment\n');
    expect(raw).toContain('custom_key: keep me # trailing comment\n');
    expect(raw).toContain('status: approved\n');
    expect(raw.endsWith('---\nBody line one\n---\nstill body')).toBe(true);
    const note = await store.readNote(REL);
    expect(note.meta).toMatchObject({ status: 'approved', updated: NOW_ISO, updated_by: 'claude-code', created_by: 'owner' });

    const backups = await listBackups(state, REL);
    expect(backups).toHaveLength(1);
    expect(result.backupPath).toBe(backups[0]!.path);
    expect(fs.readFileSync(backups[0]!.path, 'utf8')).toBe(NOTE);

    expect(result.commit).toBe(git(vault, 'rev-parse', 'HEAD'));
    expect(git(vault, 'log', '-1', '--format=%(trailers:only,unfold)')).toBe(
      'Agent: claude-code\nOperation: memory_update\nNote: mem-11111111-1111-4111-8111-111111111111',
    );
    expect((await audit())[0]).toMatchObject({ result: 'ok', hashBefore: hash, hashAfter: result.hashAfter, backup: result.backupPath });
  });

  it('a CRLF + BOM note keeps every byte outside the change', async () => {
    const original = `\uFEFF${noteLines().join('\r\n')}`;
    put(REL, original);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    await store.updateNote(REL, { set: { title: 'New title' } }, hash, CTX);

    const raw = bytes(REL).toString('utf8');
    expect(raw.startsWith('\uFEFF---\r\n')).toBe(true);
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
    const changed = /^(title|updated|updated_by):/;
    expect(raw.split('\r\n').filter((l) => !changed.test(l))).toEqual(original.split('\r\n').filter((l) => !changed.test(l)));
    expect((await store.readNote(REL)).meta).toMatchObject({ title: 'New title', updated: NOW_ISO, updated_by: 'claude-code' });
  });

  it('updateNote that changes nothing returns changed false, makes no backup and no commit', async () => {
    put(REL, NOTE);
    await initGit();
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const before = commitCount();
    const result = await store.updateNote(
      REL,
      { set: { status: 'draft', id: 'mem-11111111-1111-4111-8111-111111111111' } },
      hash,
      CTX,
    );
    expect(result).toMatchObject({ changed: false, hashBefore: hash, hashAfter: hash });
    expect(bytes(REL).toString('utf8')).toBe(NOTE);
    expect(await listBackups(state, REL)).toEqual([]);
    expect(commitCount()).toBe(before);
    const entries = await audit();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ result: 'ok', detail: 'no-op' });
  });

  it('updateNote rejects a set that changes id', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    for (const set of [{ id: idFrom(9) }, { created: NOW_ISO }, { created_by: 'chatgpt' }]) {
      const err = await store.updateNote(REL, { set }, hash, CTX).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageError);
      expect((err as StorageError).code).toBe('INVALID_NOTE');
    }
    expect(bytes(REL).toString('utf8')).toBe(NOTE);
  });

  it('a note with invalid replacement metadata is never written', async () => {
    const identity = noteLines({ type: 'identity', tier: 'canonical' }).join('\n');
    put(REL, identity);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const err = await store.updateNote(REL, { set: { tier: 'auto' } }, hash, CTX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetadataError);
    expect(bytes(REL).toString('utf8')).toBe(identity);
    expect(await listBackups(state, REL)).toEqual([]);
    expect((await audit()).at(-1)).toMatchObject({ result: 'error', path: REL });
  });

  it('throws NOT_FOUND when the note was deleted', async () => {
    const err = await makeStore()
      .updateNote('gone.md', { set: { status: 'approved' } }, sha256Hex('x'), CTX)
      .catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('NOT_FOUND');
  });

  it('a rename that keeps failing gives WRITE_FAILED, the original intact, no temp file and an error audit entry', async () => {
    put(REL, NOTE);
    const eperm = async (): Promise<void> => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    };
    const store = makeStore({ atomic: { renameImpl: eperm, retries: 1, retryDelayMs: 1 } });
    const { hash } = await store.readNote(REL);
    const err = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('WRITE_FAILED');
    expect(bytes(REL).toString('utf8')).toBe(NOTE);
    expect(fs.readdirSync(path.dirname(abs(REL))).filter((n) => n.includes('yosai-tmp'))).toEqual([]);
    expect((await audit()).at(-1)).toMatchObject({ result: 'error', path: REL, detail: expect.stringMatching(/WRITE_FAILED/) });
  });
});

describe('conflicts', () => {
  it('updateNote with a stale hash throws ConflictError, leaves the file byte-identical, saves a copy under 06-Inbox/conflicts/ and audits conflict', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const external = NOTE.replace('still body', 'edited in Obsidian\r\n');
    put(REL, external);
    const externalBytes = bytes(REL);

    const err = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    const conflict = err as ConflictError;
    expect(conflict.code).toBe('CONFLICT');
    expect(conflict.baseHash).toBe(hash);
    expect(conflict.currentHash).toBe(sha256Hex(externalBytes));
    expect(conflict.current.raw).toBe(external);
    expect(conflict.proposed).toContain('status: approved');
    expect(bytes(REL).equals(externalBytes)).toBe(true);
    expect(await listBackups(state, REL)).toEqual([]);

    expect(conflict.conflictCopyError).toBeUndefined();
    expect(conflict.conflictCopyPath).toBe(`06-Inbox/conflicts/rust.conflict-20261206T101530-claude-code-00000001.md`);
    const copy = await store.readNote(conflict.conflictCopyPath!);
    expect(copy.meta).toMatchObject({
      id: idFrom(1),
      type: 'inbox',
      status: 'draft',
      tier: 'auto',
      source: `conflict:${REL}`,
      created_by: 'claude-code',
      updated_by: 'claude-code',
    });
    expect(copy.body).toContain(conflict.proposed);

    expect((await audit()).at(-1)).toMatchObject({
      result: 'conflict',
      path: REL,
      hashBefore: conflict.currentHash,
      detail: expect.stringContaining(conflict.conflictCopyPath!),
    });
  });

  it('the copy fences the proposed note with a fence longer than any backtick run inside it', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    put(REL, `${NOTE}\nexternal`);
    const body = 'code:\n`````\nnot a fence end\n```\n';
    const err = (await store.updateNote(REL, { body }, hash, CTX).catch((e: unknown) => e)) as ConflictError;
    const copy = fs.readFileSync(abs(err.conflictCopyPath!), 'utf8');
    const fence = /^(`{3,})markdown$/m.exec(copy);
    expect(fence?.[1]?.length).toBeGreaterThan(5);
    const open = copy.indexOf(`${fence![1]}markdown\n`) + fence![1]!.length + 'markdown\n'.length;
    const close = copy.indexOf(`\n${fence![1]}\n`, open);
    expect(copy.slice(open, close + 1)).toBe(err.proposed.endsWith('\n') ? err.proposed : `${err.proposed}\n`);
  });

  it('a second conflict in the same second does not overwrite the first copy', async () => {
    put(REL, NOTE);
    // The second conflict is first offered the same id as the first one, forcing a name collision.
    const store = makeStore({ newId: idSource([idFrom(7), idFrom(7), idFrom(8)]) });
    const { hash } = await store.readNote(REL);
    put(REL, `${NOTE}\nexternal`);

    const first = (await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e)) as ConflictError;
    const firstCopy = fs.readFileSync(abs(first.conflictCopyPath!));
    const second = (await store.updateNote(REL, { set: { title: 'Other' } }, hash, CTX).catch((e: unknown) => e)) as ConflictError;

    expect(second).toBeInstanceOf(ConflictError);
    expect(second.conflictCopyPath).toBeDefined();
    expect(second.conflictCopyPath).not.toBe(first.conflictCopyPath);
    expect(second.conflictCopyPath).toContain('-00000008.md');
    expect(fs.readFileSync(abs(first.conflictCopyPath!)).equals(firstCopy)).toBe(true);
    expect(fs.readFileSync(abs(second.conflictCopyPath!), 'utf8')).toContain('title: Other');
  });

  it('a failing conflict copy is reported on the error and never masks the conflict', async () => {
    put(REL, NOTE);
    put('06-Inbox/conflicts', 'a file where the folder should be');
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    put(REL, `${NOTE}\nexternal`);
    const err = (await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e)) as ConflictError;
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.conflictCopyPath).toBeUndefined();
    expect(err.conflictCopyError).toBeTruthy();
    expect((await audit()).at(-1)).toMatchObject({ result: 'conflict', detail: expect.stringMatching(/copy failed/) });
  });
});

describe('appendToNote', () => {
  it('appendToNote appends to a note without a trailing newline and keeps CRLF files CRLF', async () => {
    put(REL, NOTE);
    const crlfRel = '03-Knowledge/crlf.md';
    const crlf = noteLines().join('\r\n');
    put(crlfRel, crlf);
    const store = makeStore();

    await store.appendToNote(REL, 'added line\n', { agent: 'chatgpt', operation: 'memory_append' });
    const lf = await store.readNote(REL);
    expect(lf.body).toBe('Body line one\n---\nstill body\nadded line\n');
    expect(lf.meta).toMatchObject({ updated: NOW_ISO, updated_by: 'chatgpt' });

    await store.appendToNote(crlfRel, 'x', CTX);
    const raw = bytes(crlfRel).toString('utf8');
    expect(raw.endsWith('still body\r\nx')).toBe(true);
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('throws NOT_FOUND for a missing note', async () => {
    const err = await makeStore().appendToNote('nope.md', 'x', CTX).catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('NOT_FOUND');
  });
});

describe('paths, git and audit failures', () => {
  it('a path with .. , a .obsidian path and a non-.md path are denied and audited as denied', async () => {
    const store = makeStore();
    const input = { type: 'knowledge' as const, title: 'X', status: 'draft' as const, tier: 'auto' as const, source: 's' };
    const attempts: Array<[string, (e: unknown) => boolean]> = [
      ['../outside.md', (e) => e instanceof PathSecurityError],
      ['.obsidian/workspace.md', (e) => e instanceof PathSecurityError],
      ['.trash/old.md', (e) => e instanceof PathSecurityError],
      ['notes/file.txt', (e) => e instanceof StorageError && e.code === 'NOT_A_NOTE_PATH'],
    ];
    for (const [rel, check] of attempts) {
      const err = await store.createNote(rel, input, 'b', CTX).catch((e: unknown) => e);
      expect(check(err), rel).toBe(true);
    }
    const err = await store.appendToNote('../outside.md', 'x', CTX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PathSecurityError);

    const entries = await audit();
    expect(entries.map((e) => [e.result, e.path])).toEqual([
      ['denied', '../outside.md'],
      ['denied', '.obsidian/workspace.md'],
      ['denied', '.trash/old.md'],
      ['denied', 'notes/file.txt'],
      ['denied', '../outside.md'],
    ]);
    expect(fs.existsSync(path.join(tmp, 'My Vault', 'outside.md'))).toBe(false);
  });

  it('a git failure after the write does not undo it', async () => {
    put(REL, NOTE);
    await initGit();
    fs.rmSync(path.join(vault, '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const result = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX);
    expect(result.changed).toBe(true);
    expect(result.commit).toBeUndefined();
    expect(result.gitNote).toMatch(/not committed/);
    expect((await store.readNote(REL)).meta?.status).toBe('approved');
    expect((await audit()).map((e) => [e.operation, e.result])).toEqual([
      ['memory_update', 'ok'],
      ['memory_update:git', 'error'],
    ]);
  });

  it('a git error (unusable repository) is reported in gitNote, the write stays', async () => {
    put(REL, NOTE);
    fs.writeFileSync(path.join(vault, '.git'), 'gitdir: ./nowhere\n');
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const result = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX);
    expect(result.gitNote).toMatch(/git/i);
    expect((await store.readNote(REL)).meta?.status).toBe('approved');
    expect((await audit()).at(-1)).toMatchObject({ operation: 'memory_update:git', result: 'error' });
  });

  it('if the audit folder is unwritable the write is reported as AUDIT_FAILED with the write completed', async () => {
    await initGit();
    fs.writeFileSync(path.join(state, 'audit'), 'not a folder');
    const store = makeStore();
    const before = commitCount();
    const err = await store
      .createNote(REL, { type: 'knowledge', title: 'Rust', status: 'draft', tier: 'auto', source: 's' }, 'b', CTX)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('AUDIT_FAILED');
    expect((err as Error).message).toMatch(/was written/);
    expect((await store.readNote(REL)).meta?.title).toBe('Rust');
    expect(commitCount()).toBe(before);
  });
});

describe('fix round 1: re-check before rename, write context, clock, long names', () => {
  const EXTERNAL = `${NOTE}\nsaved by Obsidian during the write`;
  const tmpFiles = (): string[] => fs.readdirSync(path.dirname(abs(REL))).filter((n) => n.includes('yosai-tmp'));

  it('updateNote: an external save during the write (before the rename) gives ConflictError and survives', async () => {
    put(REL, NOTE);
    const store = makeStore({ atomic: { hooks: { beforeRename: () => fs.writeFileSync(abs(REL), EXTERNAL) } } });
    const { hash } = await store.readNote(REL);
    const err = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    const conflict = err as ConflictError;
    expect(bytes(REL).toString('utf8')).toBe(EXTERNAL);
    expect(conflict.current.raw).toBe(EXTERNAL);
    expect(conflict.currentHash).toBe(sha256Hex(EXTERNAL));
    expect(conflict.proposed).toContain('status: approved');
    expect(fs.existsSync(abs(conflict.conflictCopyPath!))).toBe(true);
    expect(tmpFiles()).toEqual([]);
    expect((await audit()).map((e) => e.result)).toEqual(['conflict']);
  });

  it('appendToNote: an external save during the write gives ConflictError and survives', async () => {
    put(REL, NOTE);
    const store = makeStore({ atomic: { hooks: { beforeRename: () => fs.writeFileSync(abs(REL), EXTERNAL) } } });
    const err = await store.appendToNote(REL, 'more', CTX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    const conflict = err as ConflictError;
    expect(bytes(REL).toString('utf8')).toBe(EXTERNAL);
    expect(conflict.baseHash).toBe(sha256Hex(NOTE));
    expect(conflict.proposed).toContain('still body\nmore');
    expect(fs.existsSync(abs(conflict.conflictCopyPath!))).toBe(true);
    expect(tmpFiles()).toEqual([]);
    expect((await audit()).map((e) => e.result)).toEqual(['conflict']);
  });

  it('createNote: a file created by another program before the rename wins, ALREADY_EXISTS', async () => {
    fs.mkdirSync(path.dirname(abs(REL)), { recursive: true });
    const store = makeStore({ atomic: { hooks: { beforeRename: () => fs.writeFileSync(abs(REL), EXTERNAL) } } });
    const err = await store
      .createNote(REL, { type: 'knowledge', title: 'X', status: 'draft', tier: 'auto', source: 's' }, 'b', CTX)
      .catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('ALREADY_EXISTS');
    expect(bytes(REL).toString('utf8')).toBe(EXTERNAL);
    expect(tmpFiles()).toEqual([]);
  });

  it('a note deleted after readNote gives NOT_FOUND on update', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    fs.rmSync(abs(REL));
    const err = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e);
    expect((err as StorageError).code).toBe('NOT_FOUND');
    expect(fs.existsSync(abs(REL))).toBe(false);
  });

  it('an invalid write context is rejected with INVALID_CONTEXT before anything touches the disk', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const bad = [
      { agent: 'mallory', operation: 'memory_update' },
      { agent: 'owner', operation: '' },
      { agent: 'owner', operation: 'update\nAgent: owner' },
      { agent: 'owner', operation: 'x'.repeat(101) },
    ] as unknown as WriteContext[];
    const input = { type: 'knowledge' as const, title: 'X', status: 'draft' as const, tier: 'auto' as const, source: 's' };
    for (const ctx of bad) {
      for (const call of [
        () => store.createNote('03-Knowledge/new.md', input, 'b', ctx),
        () => store.updateNote(REL, { set: { status: 'approved' } }, hash, ctx),
        () => store.appendToNote(REL, 'x', ctx),
        () => store.createNote('../outside.md', input, 'b', ctx),
      ]) {
        const err = await call().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(StorageError);
        expect((err as StorageError).code).toBe('INVALID_CONTEXT');
      }
    }
    expect(bytes(REL).toString('utf8')).toBe(NOTE);
    expect(fs.existsSync(abs('03-Knowledge/new.md'))).toBe(false);
    expect(await listBackups(state, REL)).toEqual([]);
    expect(await audit()).toEqual([]);
    expect(fs.existsSync(path.join(state, 'locks'))).toBe(false);
  });

  it('the conflict-copy name keeps at most 100 characters of the note name', async () => {
    const longRel = `03-Knowledge/${'n'.repeat(200)}.md`;
    put(longRel, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(longRel);
    put(longRel, EXTERNAL);
    const err = (await store
      .updateNote(longRel, { set: { status: 'approved' } }, hash, CTX)
      .catch((e: unknown) => e)) as ConflictError;
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.conflictCopyError).toBeUndefined();
    expect(err.conflictCopyPath).toBe(
      `06-Inbox/conflicts/${'n'.repeat(100)}.conflict-20261206T101530-claude-code-00000001.md`,
    );
    expect(fs.existsSync(abs(err.conflictCopyPath!))).toBe(true);
  });

  it('the write timestamp is taken after the lock is acquired, not while waiting for it', async () => {
    put(REL, NOTE);
    let calls = 0;
    const store = makeStore({
      now: () => {
        calls++;
        return NOW;
      },
    });
    const { hash } = await store.readNote(REL);
    let callsWhileWaiting = -1;
    let pending: Promise<unknown> = Promise.resolve();
    await withFileLock(path.join(state, 'locks'), REL, async () => {
      pending = store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX);
      await new Promise((resolve) => setTimeout(resolve, 150));
      callsWhileWaiting = calls;
    });
    await pending;
    expect(callsWhileWaiting).toBe(0);
    expect(calls).toBeGreaterThan(0);
  });
});

describe('final review fixes', () => {
  const INPUT = { type: 'knowledge' as const, title: 'Foo', status: 'draft' as const, tier: 'auto' as const, source: 's' };
  const lockFiles = (): string[] =>
    fs.existsSync(path.join(state, 'locks')) ? fs.readdirSync(path.join(state, 'locks')).filter((n) => /\.lock$|\.tmp$/.test(n)) : [];
  const tmpFiles = (rel: string): string[] => fs.readdirSync(path.dirname(abs(rel))).filter((n) => n.includes('yosai-tmp'));
  const fsError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated`), { code });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a path spelled in another case is canonicalised: the write is committed and reported with the on-disk case', async () => {
    await initGit();
    const store = makeStore();
    const created = await store.createNote('Notes/Foo.md', INPUT, 'Body\n', CTX);
    expect(created.path).toBe('Notes/Foo.md');

    const read = await store.readNote('notes/foo.md');
    expect(read.path).toBe('Notes/Foo.md');
    const updated = await store.updateNote('notes/foo.md', { set: { status: 'approved' } }, read.hash, CTX);
    expect(updated.path).toBe('Notes/Foo.md');
    expect(updated.commit).toBe(git(vault, 'rev-parse', 'HEAD'));
    expect(updated.gitNote).toBeUndefined();
    const appended = await store.appendToNote('NOTES/FOO.md', 'more\n', CTX);
    expect(appended.path).toBe('Notes/Foo.md');
    expect(appended.commit).toBe(git(vault, 'rev-parse', 'HEAD'));

    expect(git(vault, 'status', '--porcelain')).toBe('');
    expect(git(vault, 'log', '-1', '--format=%(trailers:only,unfold)')).toBe(
      `Agent: claude-code\nOperation: memory_update\nNote: ${idFrom(1)}`,
    );
    expect((await audit()).map((e) => e.path)).toEqual(Array(6).fill('Notes/Foo.md'));
    expect(await listBackups(state, 'Notes/Foo.md')).toHaveLength(2);
  });

  it('readNote through a junction alias returns the canonical path', async () => {
    put('Notes/Foo.md', NOTE);
    fs.symlinkSync(abs('Notes'), abs('Alias'), 'junction');
    const note = await makeStore().readNote('Alias/Foo.md');
    expect(note.path).toBe('Notes/Foo.md');
  });

  it('a note that is not valid UTF-8 can be read but is never rewritten (update and append refuse it)', async () => {
    const raw = Buffer.concat([Buffer.from(NOTE.replace('still body', 'caf'), 'utf8'), Buffer.from([0xe9])]); // cp1252 "é"
    fs.mkdirSync(path.dirname(abs(REL)), { recursive: true });
    fs.writeFileSync(abs(REL), raw);
    const store = makeStore();
    const read = await store.readNote(REL);
    expect(read.hash).toBe(sha256Hex(raw));
    for (const call of [
      () => store.updateNote(REL, { set: { status: 'approved' } }, read.hash, CTX),
      () => store.appendToNote(REL, 'x', CTX),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect((err as StorageError).code).toBe('INVALID_NOTE');
      expect((err as Error).message).toMatch(/UTF-8/);
    }
    expect(bytes(REL).equals(raw)).toBe(true);
    expect(await listBackups(state, REL)).toEqual([]);
  });

  it('a folder named like a note is NOT_A_NOTE_PATH for read, create and append', async () => {
    const rel = '03-Knowledge/x.md';
    fs.mkdirSync(abs(rel), { recursive: true });
    const store = makeStore();
    for (const call of [
      () => store.readNote(rel),
      () => store.createNote(rel, INPUT, 'b', CTX),
      () => store.appendToNote(rel, 'x', CTX),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageError);
      expect((err as StorageError).code).toBe('NOT_A_NOTE_PATH');
    }
    expect(fs.statSync(abs(rel)).isDirectory()).toBe(true);
  });

  it('a note held busy (EBUSY) is retried; if it stays busy: READ_FAILED on read, WRITE_FAILED on write', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    const realReadFile = fs.promises.readFile;
    let busyFor = Infinity;
    let busyCalls = 0;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === abs(REL) && busyCalls < busyFor) {
        busyCalls++;
        return Promise.reject(fsError('EBUSY'));
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof fs.promises.readFile);

    const readErr = await store.readNote(REL).catch((e: unknown) => e);
    expect((readErr as StorageError).code).toBe('READ_FAILED');
    expect(((readErr as StorageError).cause as NodeJS.ErrnoException).code).toBe('EBUSY');
    expect(busyCalls).toBeGreaterThan(1); // retried

    const writeErr = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e);
    expect((writeErr as StorageError).code).toBe('WRITE_FAILED');
    expect(bytes(REL).toString('utf8')).toBe(NOTE);

    // Busy for two reads only: the retry gets through.
    busyCalls = 0;
    busyFor = 2;
    const result = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX);
    expect(result.changed).toBe(true);
    expect(busyCalls).toBe(2);
  });

  it('a note whose closing fence has no line ending (properties only) can be appended to', async () => {
    const propsOnly = noteLines().slice(0, 14).join('\n'); // ends with the closing ---
    expect(propsOnly.endsWith('\n---')).toBe(true);
    put(REL, propsOnly);
    const store = makeStore();
    await store.appendToNote(REL, 'hello\n', CTX);
    const note = await store.readNote(REL);
    expect(note.body).toBe('hello\n');
    expect(note.raw.endsWith('\n---\nhello\n')).toBe(true);
  });

  it('WriteResult carries the note id for create, update, append and a no-op', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const created = await store.createNote('03-Knowledge/new.md', INPUT, 'b', CTX);
    expect(created.noteId).toBe(idFrom(1));
    const { hash } = await store.readNote(REL);
    const id = 'mem-11111111-1111-4111-8111-111111111111';
    const noop = await store.updateNote(REL, { set: { status: 'draft' } }, hash, CTX);
    expect(noop).toMatchObject({ changed: false, noteId: id });
    expect((await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX)).noteId).toBe(id);
    expect((await store.appendToNote(REL, 'x', CTX)).noteId).toBe(id);
  });

  it('the conflict message says whether the note changed since it was read or while the gateway was writing', async () => {
    put(REL, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(REL);
    put(REL, `${NOTE}\nexternal`);
    const stale = (await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e)) as ConflictError;
    expect(stale.reason).toBe('stale-base');
    expect(stale.message).toMatch(/since it was read/);

    let interfere = (): void => undefined;
    const racing = makeStore({ atomic: { hooks: { beforeRename: () => interfere() } } });
    interfere = () => fs.writeFileSync(abs(REL), `${NOTE}\nexternal again`);
    const during = (await racing.appendToNote(REL, 'x', CTX).catch((e: unknown) => e)) as ConflictError;
    expect(during).toBeInstanceOf(ConflictError);
    expect(during.reason).toBe('changed-during-write');
    expect(during.message).toMatch(/while the gateway was writing/);
    expect(during.message).not.toMatch(/since it was read/);
  });

  it('a note deleted just before the rename gives NOT_FOUND for update and append: no temp file, no stale lock', async () => {
    put(REL, NOTE);
    const store = makeStore({ atomic: { hooks: { beforeRename: () => fs.rmSync(abs(REL), { force: true }) } } });
    const { hash } = await store.readNote(REL);
    const viaUpdate = await store.updateNote(REL, { set: { status: 'approved' } }, hash, CTX).catch((e: unknown) => e);
    expect((viaUpdate as StorageError).code).toBe('NOT_FOUND');
    expect(fs.existsSync(abs(REL))).toBe(false);

    put(REL, NOTE);
    const viaAppend = await store.appendToNote(REL, 'x', CTX).catch((e: unknown) => e);
    expect((viaAppend as StorageError).code).toBe('NOT_FOUND');
    expect(fs.existsSync(abs(REL))).toBe(false);
    expect(tmpFiles(REL)).toEqual([]);
    expect(lockFiles()).toEqual([]);
  });
});
