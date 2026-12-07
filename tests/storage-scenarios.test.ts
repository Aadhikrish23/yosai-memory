import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConflictError,
  StorageError,
  VERSION,
  createVaultStore,
  type ActorId,
  type StoredNote,
  type VaultStore,
  type WriteContext,
  type WriteResult,
} from '../src/index.js';
import { createAuditLog, type AuditEntry } from '../src/storage/audit.js';
import { listBackups } from '../src/storage/backup.js';
import { sha256Hex } from '../src/storage/hash.js';
import { ensureVaultGit } from '../src/vault/git.js';

// End-to-end scenarios for the storage core (Review Focus 1-5 of the Sprint 2 plan). Everything goes
// through `createVaultStore`, the public entry point; the only internals used are the read-only
// helpers that inspect what the store left on disk (audit log, backup listing, git).
// The create-race and 10-writer tests are also backstopped by the pre-rename re-check; lock correctness
// itself is covered in tests/lock.test.ts.

let tmp: string;
let vault: string;
let state: string;
let savedEnv: Record<string, string | undefined>;

const ISOLATED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];
const TEST_FLAGS = ['-c', 'user.name=yosai-test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

const NOW = new Date('2026-12-06T10:15:30.000Z');
const AUDIT_DATE = '2026-12-06';
const REL = '03-Knowledge/rust.md';
const HEAVY_TIMEOUT = 30_000;

const AGENTS: ActorId[] = ['claude-chat', 'claude-code', 'chatgpt', 'gemini', 'opencode'];
const CTX: WriteContext = { agent: 'claude-code', operation: 'memory_update' };
const INPUT = { type: 'knowledge', title: 'Rust', status: 'draft', tier: 'auto', source: 'chat' } as const;

function git(...args: string[]): string {
  return execFileSync('git', [...TEST_FLAGS, ...args], { cwd: vault, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function idFrom(n: number): string {
  return `mem-${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

/** Unique, deterministic note ids. */
function idSource(): () => string {
  let n = 0;
  return () => idFrom(++n);
}

function makeStore(opts: Parameters<typeof createVaultStore>[1] = {}): VaultStore {
  return createVaultStore(
    { vaultPath: vault, statePath: state },
    { now: () => NOW, newId: idSource(), lock: { timeoutMs: 20_000 }, ...opts },
  );
}

async function auditEntries(): Promise<AuditEntry[]> {
  return createAuditLog(state, { now: () => NOW }).read({ date: AUDIT_DATE });
}

function abs(rel: string): string {
  return path.join(vault, ...rel.split('/'));
}

function put(rel: string, raw: string): void {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  fs.writeFileSync(abs(rel), raw);
}

function bytes(rel: string): Buffer {
  return fs.readFileSync(abs(rel));
}

/** Every file below `dir` (relative, forward slashes), skipping `.git`. */
function walk(dir: string, prefix = ''): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

/** Temp files, lock files and takeover guards that a finished (or failed) write must not leave behind. */
function strayFiles(): string[] {
  return [...walk(vault), ...walk(path.join(state, 'locks'), 'locks')].filter((f) =>
    /\.yosai-tmp$|\.lock$|\.tmp$|\.takeover/.test(f),
  );
}

async function initGit(): Promise<void> {
  await ensureVaultGit(vault, { apply: true });
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai scenario ')));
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

describe('public entry point', () => {
  it('src/index.ts exports the storage API', () => {
    expect(VERSION).toBe('0.1.0');
    expect(typeof createVaultStore).toBe('function');
    expect(new StorageError('NOT_FOUND', 'x').code).toBe('NOT_FOUND');
    expect(Object.getPrototypeOf(ConflictError.prototype)).toBe(StorageError.prototype);
  });
});

describe('Review Focus 4: two writers create the same note at once', () => {
  it('two simultaneous createNote calls on the same path: exactly one succeeds, the other gets ALREADY_EXISTS', async () => {
    const a = makeStore();
    const b = makeStore();
    const results = await Promise.allSettled([
      a.createNote(REL, { ...INPUT, title: 'from A' }, 'a\n', { agent: 'claude-chat', operation: 'memory_create' }),
      b.createNote(REL, { ...INPUT, title: 'from B' }, 'b\n', { agent: 'gemini', operation: 'memory_create' }),
    ]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<WriteResult> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(StorageError);
    expect((rejected[0]!.reason as StorageError).code).toBe('ALREADY_EXISTS');

    const winnerIsA = results[0].status === 'fulfilled';
    const note = await a.readNote(REL);
    expect(note.meta?.title).toBe(winnerIsA ? 'from A' : 'from B');
    expect(note.meta?.created_by).toBe(winnerIsA ? 'claude-chat' : 'gemini');
    expect(note.hash).toBe(fulfilled[0]!.value.hashAfter);

    const entries = await auditEntries();
    const writes = entries.filter((e) => !e.operation.endsWith(':git')); // no git repository in this test
    expect(writes.filter((e) => e.result === 'ok')).toHaveLength(1);
    expect(writes.filter((e) => e.result === 'error')).toMatchObject([{ path: REL, detail: 'ALREADY_EXISTS' }]);
    expect(await listBackups(state, REL)).toEqual([]);
    expect(strayFiles()).toEqual([]);
  });
});

describe('Review Focus 1: Obsidian edits a note under the agent', () => {
  it('an external edit between read and update (a direct fs write, as Obsidian would do): updateNote throws ConflictError, the external bytes are intact, the Inbox copy holds the agent\'s version', async () => {
    await initGit();
    const store = makeStore();
    await store.createNote(REL, INPUT, 'Original body\n', { agent: 'claude-chat', operation: 'memory_create' });
    const read = await store.readNote(REL);

    // Obsidian saves the note after the agent read it.
    const external = Buffer.from(read.raw.replace('Original body', 'Original body\nTyped by a human in Obsidian'), 'utf8');
    fs.writeFileSync(abs(REL), external);

    const agentCtx: WriteContext = { agent: 'gemini', operation: 'memory_update' };
    const err = await store
      .updateNote(REL, { set: { title: 'Agent title' }, body: 'The agent version of the body\n' }, read.hash, agentCtx)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    const conflict = err as ConflictError;
    expect(conflict.code).toBe('CONFLICT');
    expect(conflict.baseHash).toBe(read.hash);
    expect(conflict.currentHash).toBe(sha256Hex(external));
    expect(conflict.current.raw).toBe(external.toString('utf8'));
    expect(conflict.proposed).toContain('The agent version of the body');

    // The external edit survives byte for byte; nothing else touched the note.
    expect(bytes(REL).equals(external)).toBe(true);
    expect(await listBackups(state, REL)).toEqual([]);

    // The agent's version is saved in the Inbox.
    expect(conflict.conflictCopyError).toBeUndefined();
    expect(conflict.conflictCopyPath).toMatch(/^06-Inbox\/conflicts\/rust\.conflict-20261206T101530-gemini-[0-9a-f]{8}\.md$/);
    const copy = fs.readFileSync(abs(conflict.conflictCopyPath!), 'utf8');
    expect(copy).toContain('The agent version of the body');
    expect(copy).toContain('title: Agent title');
    expect(copy).toContain(conflict.proposed);
    const copyNote = await store.readNote(conflict.conflictCopyPath!);
    expect(copyNote.meta).toMatchObject({ type: 'inbox', created_by: 'gemini', source: `conflict:${REL}` });

    // The audit log records the conflict, with the copy's location and without any note content.
    const entry = (await auditEntries()).find((e) => e.result === 'conflict');
    expect(entry).toMatchObject({ agent: 'gemini', operation: 'memory_update', path: REL, hashBefore: sha256Hex(external) });
    expect(entry?.detail).toContain(conflict.conflictCopyPath);
    expect(JSON.stringify(entry)).not.toContain('The agent version');

    // Retrying with the fresh hash then succeeds and goes on top of the human's text.
    const fresh = await store.readNote(REL);
    expect(fresh.hash).toBe(sha256Hex(external));
    await store.updateNote(REL, { body: `${fresh.body}Merged by the agent\n` }, fresh.hash, agentCtx);
    expect((await store.readNote(REL)).body).toBe('Original body\nTyped by a human in Obsidian\nMerged by the agent\n');
    expect(strayFiles()).toEqual([]);
  });

  it('an edit that lands after the decision but before the rename is detected too (update, append) and loses nothing', async () => {
    let interfere: (() => void) | undefined;
    const store = makeStore({ atomic: { hooks: { beforeRename: () => interfere?.() } } });
    await store.createNote(REL, INPUT, 'Original body\n', { agent: 'claude-chat', operation: 'memory_create' });
    const read = await store.readNote(REL);

    const external = Buffer.from(`${read.raw}Human line\n`, 'utf8');
    interfere = () => fs.writeFileSync(abs(REL), external);

    const viaUpdate = await store.updateNote(REL, { body: 'Agent body\n' }, read.hash, CTX).catch((e: unknown) => e);
    expect(viaUpdate).toBeInstanceOf(ConflictError);
    expect(bytes(REL).equals(external)).toBe(true);
    expect((viaUpdate as ConflictError).baseHash).toBe(read.hash);
    expect((viaUpdate as ConflictError).currentHash).toBe(sha256Hex(external));
    expect(fs.readFileSync(abs((viaUpdate as ConflictError).conflictCopyPath!), 'utf8')).toContain('Agent body');

    // append has no caller-supplied hash; the hash it decided on under the lock plays that role.
    const externalAgain = Buffer.from(`${external.toString('utf8')}Another human line\n`, 'utf8');
    interfere = () => fs.writeFileSync(abs(REL), externalAgain);
    const viaAppend = await store.appendToNote(REL, 'Agent addition\n', CTX).catch((e: unknown) => e);
    expect(viaAppend).toBeInstanceOf(ConflictError);
    expect(bytes(REL).equals(externalAgain)).toBe(true);
    expect(fs.readFileSync(abs((viaAppend as ConflictError).conflictCopyPath!), 'utf8')).toContain('Agent addition');

    expect((await auditEntries()).filter((e) => e.result === 'conflict')).toHaveLength(2);
    expect(strayFiles()).toEqual([]);
  });

  it('a file that appears between the existence check and the rename is never replaced by createNote', async () => {
    const human = Buffer.from('written by a human\n', 'utf8');
    const store = makeStore({ atomic: { hooks: { beforeRename: () => fs.writeFileSync(abs(REL), human) } } });
    fs.mkdirSync(path.dirname(abs(REL)), { recursive: true });

    const err = await store.createNote(REL, INPUT, 'Agent body\n', CTX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('ALREADY_EXISTS');
    expect(bytes(REL).equals(human)).toBe(true);
    expect(strayFiles()).toEqual([]);
  });
});

describe('Review Focus 5 and 3: many writers, crashes and a refused rename', () => {
  it('10 writers each read, append a distinct line with their base hash and retry on ConflictError: the final note contains all 10 lines, none lost, with at least one conflict seen', async () => {
    await initGit();
    const store = makeStore();
    await store.createNote(REL, INPUT, 'start\n', { agent: 'claude-chat', operation: 'memory_create' });

    // Barrier: all ten read the same version first, so at most one of them can win the first round and
    // the other nine are guaranteed a real conflict; after that they race with real concurrency.
    const firstReads = await Promise.all(Array.from({ length: 10 }, () => store.readNote(REL)));
    expect(new Set(firstReads.map((n) => n.hash)).size).toBe(1);

    let conflictsSeen = 0;
    async function writer(i: number, first: StoredNote): Promise<WriteResult> {
      const ctx: WriteContext = { agent: AGENTS[i % AGENTS.length]!, operation: 'memory_update' };
      let note = first;
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          return await store.updateNote(REL, { body: `${note.body}line-${i}\n` }, note.hash, ctx);
        } catch (err) {
          if (!(err instanceof ConflictError)) throw err;
          conflictsSeen++;
          note = await store.readNote(REL);
        }
      }
      throw new Error(`writer ${i} never got through`);
    }
    const results = await Promise.all(firstReads.map((note, i) => writer(i, note)));
    expect(results.every((r) => r.changed)).toBe(true);

    const final = await store.readNote(REL);
    const lines = final.body.split('\n').filter((l) => l !== '');
    expect(lines).toHaveLength(11);
    expect(lines[0]).toBe('start');
    for (let i = 0; i < 10; i++) expect(lines.filter((l) => l === `line-${i}`)).toHaveLength(1);
    expect(conflictsSeen).toBeGreaterThanOrEqual(9);
    expect(final.meta?.created_by).toBe('claude-chat');

    // The audit log shows an unbroken chain of hashes: every write built on the one before it.
    const entries = await auditEntries();
    const writes = entries.filter((e) => e.result === 'ok' && !e.operation.endsWith(':git'));
    expect(writes).toHaveLength(11);
    for (let k = 1; k < writes.length; k++) expect(writes[k]!.hashBefore).toBe(writes[k - 1]!.hashAfter);
    expect(writes.at(-1)!.hashAfter).toBe(final.hash);
    expect(entries.filter((e) => e.result === 'conflict')).toHaveLength(conflictsSeen);
    expect(await listBackups(state, REL)).toHaveLength(10);

    // Every conflict left a copy. Git commits inside the note lock, so every write is its own commit
    // under its own writer's trailers: 1 create + 10 updates, and none of them found nothing to commit.
    expect(fs.readdirSync(abs('06-Inbox/conflicts'))).toHaveLength(conflictsSeen);
    expect(Number(git('rev-list', '--count', 'HEAD', '--', REL))).toBe(11);
    expect(new Set(results.map((r) => r.commit)).size).toBe(10);
    results.forEach((r, i) => {
      expect(git('log', '-1', '--format=%(trailers:key=Agent,valueonly)', r.commit!)).toBe(AGENTS[i % AGENTS.length]);
    });
    expect(entries.filter((e) => e.operation.endsWith(':git') && e.detail === 'no-changes')).toEqual([]);
    expect(git('show', `HEAD:${REL}`)).toBe(final.raw.trim());
    expect(git('status', '--porcelain', '--', REL)).toBe('');
    expect(strayFiles()).toEqual([]);
  }, HEAVY_TIMEOUT);

  it('a crash simulated in the atomic write (beforeRename hook throws) leaves the note, its backup history and the lock folder consistent: original bytes intact, no *.yosai-tmp, no stale .lock, and a following write succeeds', async () => {
    let crash = false;
    const store = makeStore({
      lock: { timeoutMs: 3000 },
      atomic: {
        hooks: {
          beforeRename: () => {
            if (crash) throw new Error('simulated crash');
          },
        },
      },
    });
    await store.createNote(REL, INPUT, 'Original body\n', { agent: 'claude-chat', operation: 'memory_create' });
    const original = bytes(REL);
    const read = await store.readNote(REL);

    crash = true;
    await expect(store.updateNote(REL, { body: 'Never lands\n' }, read.hash, CTX)).rejects.toThrow('simulated crash');
    await expect(store.appendToNote(REL, 'Never lands either\n', CTX)).rejects.toThrow('simulated crash');

    expect(bytes(REL).equals(original)).toBe(true);
    expect(strayFiles()).toEqual([]);
    // The backups taken before the failed writes hold exactly the original bytes.
    const backups = await listBackups(state, REL);
    expect(backups).toHaveLength(2);
    for (const b of backups) {
      expect(fs.readFileSync(b.path).equals(original)).toBe(true);
      expect(b.hash8).toBe(read.hash.slice(0, 8));
    }
    const failed = (await auditEntries()).filter((e) => e.result === 'error' && !e.operation.endsWith(':git'));
    expect(failed).toHaveLength(2);
    expect(failed.every((e) => e.path === REL && e.hashBefore === read.hash)).toBe(true);

    // The lock was released and the note is still at the version the writer read.
    crash = false;
    const result = await store.updateNote(REL, { body: 'Lands now\n' }, read.hash, CTX);
    expect(result.changed).toBe(true);
    expect((await store.readNote(REL)).body).toBe('Lands now\n');
    expect(strayFiles()).toEqual([]);
  }, HEAVY_TIMEOUT);

  it('a rename refused with EPERM forever fails with WRITE_FAILED: original bytes intact, no temp file, no stale lock, and a following write succeeds', async () => {
    let renameCalls = 0;
    const refused = makeStore({
      lock: { timeoutMs: 3000 },
      atomic: {
        retries: 2,
        retryDelayMs: 1,
        renameImpl: () => {
          renameCalls++;
          return Promise.reject(Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }));
        },
      },
    });
    // Created with a store whose rename works, so the note exists.
    const store = makeStore({ lock: { timeoutMs: 3000 } });
    await store.createNote(REL, INPUT, 'Original body\n', { agent: 'claude-chat', operation: 'memory_create' });
    const original = bytes(REL);
    const read = await store.readNote(REL);

    const err = await refused.updateNote(REL, { body: 'Never lands\n' }, read.hash, CTX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('WRITE_FAILED');
    expect((err as StorageError).message).toMatch(/after 3 attempts/);
    expect(renameCalls).toBe(3);

    expect(bytes(REL).equals(original)).toBe(true);
    expect(strayFiles()).toEqual([]);

    const result = await store.updateNote(REL, { body: 'Lands now\n' }, read.hash, CTX);
    expect(result.changed).toBe(true);
    expect((await store.readNote(REL)).body).toBe('Lands now\n');
    expect(strayFiles()).toEqual([]);
  }, HEAVY_TIMEOUT);
});

describe('audit, backups and git for every write', () => {
  it('every successful write has an audit entry with agent, operation and hashes; every update of an existing note has a backup whose bytes equal the previous content', async () => {
    await initGit();
    let tick = NOW.getTime();
    const store = makeStore({ now: () => new Date((tick += 1000)) });

    const steps: Array<{ ctx: WriteContext; run: (prev: string | undefined) => Promise<WriteResult> }> = [
      {
        ctx: { agent: 'claude-chat', operation: 'memory_create' },
        run: () => store.createNote(REL, INPUT, 'One\n', { agent: 'claude-chat', operation: 'memory_create' }),
      },
      {
        ctx: { agent: 'claude-code', operation: 'memory_update' },
        run: (h) => store.updateNote(REL, { set: { title: 'Rust 2' } }, h!, { agent: 'claude-code', operation: 'memory_update' }),
      },
      {
        ctx: { agent: 'chatgpt', operation: 'memory_append' },
        run: () => store.appendToNote(REL, 'Two\n', { agent: 'chatgpt', operation: 'memory_append' }),
      },
      {
        ctx: { agent: 'gemini', operation: 'memory_update' },
        run: (h) => store.updateNote(REL, { body: 'One\nTwo\nThree\n' }, h!, { agent: 'gemini', operation: 'memory_update' }),
      },
    ];

    const states: Buffer[] = [];
    const results: WriteResult[] = [];
    for (const step of steps) {
      const prevHash = states.length > 0 ? sha256Hex(states.at(-1)!) : undefined;
      results.push(await step.run(prevHash));
      states.push(bytes(REL));
    }

    // A change that is already there is a no-op: audited, but no backup, no write and no commit.
    const noop = await store.updateNote(REL, { set: { title: 'Rust 2' } }, sha256Hex(states.at(-1)!), { agent: 'opencode', operation: 'memory_update' });
    expect(noop).toMatchObject({ changed: false, hashBefore: sha256Hex(states.at(-1)!), hashAfter: sha256Hex(states.at(-1)!) });
    expect(bytes(REL).equals(states.at(-1)!)).toBe(true);

    const entries = await auditEntries();
    const mainEntries = entries.filter((e) => !e.operation.endsWith(':git'));
    const gitEntries = entries.filter((e) => e.operation.endsWith(':git'));
    expect(mainEntries).toHaveLength(5);
    expect(gitEntries).toHaveLength(4);

    const noteId = idFrom(1);
    const kinds = ['create', 'update', 'append', 'update'];
    steps.forEach((step, i) => {
      const result = results[i]!;
      const entry = mainEntries[i]!;
      expect(result.changed).toBe(true);
      expect(entry).toMatchObject({
        agent: step.ctx.agent,
        operation: step.ctx.operation,
        result: 'ok',
        path: REL,
        noteId,
        hashAfter: sha256Hex(states[i]!),
      });
      expect(result.hashAfter).toBe(sha256Hex(states[i]!));
      expect(entry.ts).toMatch(/^2026-12-06T/);

      if (i === 0) {
        // A new note has nothing to back up.
        expect(entry.hashBefore).toBeUndefined();
        expect(entry.backup).toBeUndefined();
        expect(result.backupPath).toBeUndefined();
      } else {
        const previous = states[i - 1]!;
        expect(entry.hashBefore).toBe(sha256Hex(previous));
        expect(entry.backup).toBe(result.backupPath);
        expect(fs.readFileSync(result.backupPath!).equals(previous)).toBe(true);
        expect(path.basename(result.backupPath!)).toMatch(new RegExp(`^\\d{8}T\\d{9}-${sha256Hex(previous).slice(0, 8)}\\.bak$`));
      }

      // The git side: one commit per write, trailers with agent, operation and note id, and its own audit line.
      expect(git('log', '-1', '--format=%B', result.commit!)).toBe(
        `${kinds[i]}: ${REL}` +
          `\n\nAgent: ${step.ctx.agent}\nOperation: ${step.ctx.operation}\nNote: ${noteId}`,
      );
      expect(gitEntries[i]).toMatchObject({ operation: `${step.ctx.operation}:git`, result: 'ok', commit: result.commit });
    });

    expect(mainEntries[4]).toMatchObject({ agent: 'opencode', result: 'ok', detail: 'no-op', hashAfter: sha256Hex(states.at(-1)!) });
    expect(await listBackups(state, REL)).toHaveLength(3); // the create and the no-op took none
    expect(strayFiles()).toEqual([]);
  }, HEAVY_TIMEOUT);
});

describe('notes a human wrote and paths with unusual characters', () => {
  it('a CRLF note with a BOM, a YAML comment and a --- line in the body keeps all of them after updateNote', async () => {
    const lines = [
      '---',
      '# a human comment',
      'id: mem-11111111-1111-4111-8111-111111111111',
      'type: knowledge',
      'title: Rust notes',
      'status: draft',
      'tier: auto',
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
    const original = `\uFEFF${lines.join('\r\n')}`; // BOM, CRLF, no trailing newline
    put(REL, original);
    const store = makeStore();
    const read = await store.readNote(REL);
    expect(read.meta?.title).toBe('Rust notes');

    await store.updateNote(REL, { set: { title: 'Rust notes v2' } }, read.hash, CTX);

    const updated = bytes(REL).toString('utf8');
    expect(updated.startsWith('\uFEFF---\r\n')).toBe(true);
    expect(updated).not.toMatch(/(?<!\r)\n/); // still CRLF everywhere
    expect(updated).toContain('# a human comment\r\n');
    expect(updated).toContain('custom_key: keep me # trailing comment\r\n');
    expect(updated.endsWith('\r\n---\r\nBody line one\r\n---\r\nstill body')).toBe(true);
    const before = original.split('\r\n');
    const after = updated.split('\r\n');
    expect(after).toHaveLength(before.length);
    const changed = before.map((l, i) => (l === after[i] ? -1 : i)).filter((i) => i >= 0);
    expect(changed.map((i) => before[i]!.split(':')[0])).toEqual(['title', 'updated', 'updated_by']);
    const note = await store.readNote(REL);
    expect(note.meta).toMatchObject({ title: 'Rust notes v2', updated: NOW.toISOString(), updated_by: 'claude-code', created_by: 'owner' });
    expect(note.body).toBe('Body line one\r\n---\r\nstill body');

    // Appending to a body without a trailing newline starts a new line in the note's own style.
    await store.appendToNote(REL, 'appended', CTX);
    const appended = bytes(REL).toString('utf8');
    expect(appended.startsWith('\uFEFF---\r\n')).toBe(true);
    expect(appended).not.toMatch(/(?<!\r)\n/);
    expect(appended.endsWith('\r\n---\r\nstill body\r\nappended')).toBe(true);
    expect(appended).toContain('# a human comment\r\n');
  });

  it('unicode and spaces in the note path round-trip', async () => {
    await initGit();
    const rel = '03-Knowledge/Caf\u00e9 notes \u2713.md';
    const store = makeStore();

    const created = await store.createNote(rel, INPUT, 'caf\u00e9 \u2713\n', { agent: 'claude-chat', operation: 'memory_create' });
    expect(created.path).toBe(rel);
    expect(fs.existsSync(path.join(vault, '03-Knowledge', 'Caf\u00e9 notes \u2713.md'))).toBe(true);

    const read = await store.readNote(rel);
    expect(read.path).toBe(rel);
    expect(read.body).toBe('caf\u00e9 \u2713\n');

    const updated = await store.updateNote(rel, { body: 'caf\u00e9 \u2713 updated\n' }, read.hash, CTX);
    expect(updated.changed).toBe(true);
    expect((await store.readNote(rel)).body).toBe('caf\u00e9 \u2713 updated\n');

    const backups = await listBackups(state, rel);
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(backups[0]!.path, 'utf8')).toBe(read.raw);
    expect(git('-c', 'core.quotepath=false', 'ls-files')).toContain(rel);
    expect(git('show', `HEAD:${rel}`)).toBe((await store.readNote(rel)).raw.trim());
    expect((await auditEntries()).filter((e) => e.path === rel && !e.operation.endsWith(':git'))).toHaveLength(2);
    expect(strayFiles()).toEqual([]);
  });
});
