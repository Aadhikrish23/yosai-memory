import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathSecurityError } from '../src/security/vault-path.js';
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
let outside: string;
let savedEnv: Record<string, string | undefined>;

const ISOLATED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];
const TEST_FLAGS = ['-c', 'user.name=yosai-test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

const NOW = new Date('2026-12-06T10:15:30.000Z');
const CTX: WriteContext = { agent: 'owner', operation: 'memory_move' };
const ID = 'mem-11111111-1111-4111-8111-111111111111';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...TEST_FLAGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitCount(): number {
  return Number(git(vault, 'rev-list', '--count', 'HEAD'));
}

function makeStore(opts: Parameters<typeof createVaultStore>[1] = {}): VaultStore {
  return createVaultStore({ vaultPath: vault, statePath: state }, { now: () => NOW, ...opts });
}

async function audit(): Promise<AuditEntry[]> {
  return createAuditLog(state, { now: () => NOW }).read({ date: '2026-12-06' });
}

function noteLines(id = ID): string[] {
  return [
    '---',
    '# a human comment',
    `id: ${id}`,
    'type: proposal',
    'title: Rust notes',
    'status: draft',
    'tier: auto',
    'created: 2026-12-01T09:00:00.000Z',
    'updated: 2026-12-01T09:00:00.000Z',
    'created_by: claude-code',
    'updated_by: claude-code',
    'source: chat',
    'custom_key: keep me # trailing comment',
    '---',
    'Body line one',
    '---',
    'still body',
  ];
}

const FROM = '05-Agents/claude-code/rust.md';
const TO = '03-Knowledge/rust.md';
const NOTE = noteLines().join('\n'); // no trailing newline on purpose

function abs(rel: string): string {
  return path.join(vault, ...rel.split('/'));
}

function put(rel: string, raw: string | Buffer, fromDir = vault): void {
  const file = path.join(fromDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw);
}

async function initGit(): Promise<void> {
  await ensureVaultGit(vault, { apply: true });
}

function bytes(rel: string): Buffer {
  return fs.readFileSync(abs(rel));
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (e: unknown) => e,
  );
}

function code(err: unknown): string | undefined {
  return err instanceof StorageError ? err.code : undefined;
}

/** Every file under `dir` (relative, forward slashes, sorted), ignoring `.git`. */
function snapshot(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(`${r}/`, ...snapshot(dir, r));
    else out.push(`${r} ${sha256Hex(fs.readFileSync(path.join(dir, r)))}`);
  }
  return out.sort();
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai move ')));
  const emptyConfig = path.join(tmp, 'empty gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
  vault = path.join(tmp, 'My Vault', 'Yosai Memory');
  state = path.join(tmp, 'gateway state');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(vault, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(vault, 'Welcome.md'), 'Welcome');
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('moveNote: the happy path', () => {
  it('moves a note byte for byte, removes the source, makes one git commit with both paths and trailers, backs up the source and audits it', async () => {
    put(FROM, NOTE);
    await initGit();
    const store = makeStore();
    const before = bytes(FROM);
    const { hash } = await store.readNote(FROM);
    const commits = commitCount();

    const result = await store.moveNote(FROM, TO, hash, CTX);

    expect(result.path).toBe(TO);
    expect(result.fromPath).toBe(FROM);
    expect(result.changed).toBe(true);
    expect(result.noteId).toBe(ID);
    expect(result.hashBefore).toBe(hash);
    expect(result.hashAfter).toBe(hash);
    expect(bytes(TO).equals(before)).toBe(true);
    expect(fs.existsSync(abs(FROM))).toBe(false);
    expect((await store.readNote(TO)).hash).toBe(hash);

    expect(commitCount()).toBe(commits + 1);
    expect(result.commit).toBe(git(vault, 'rev-parse', 'HEAD'));
    expect(git(vault, 'show', '--no-renames', '--name-status', '--format=', 'HEAD').split(/\r?\n/).sort()).toEqual(
      [`A\t${TO}`, `D\t${FROM}`].sort(),
    );
    expect(git(vault, 'log', '-1', '--format=%(trailers:only,unfold)')).toBe(
      `Agent: owner\nOperation: memory_move\nNote: ${ID}`,
    );
    expect(git(vault, 'status', '--porcelain')).toBe('');

    const backups = await listBackups(state, FROM);
    expect(backups).toHaveLength(1);
    expect(result.backupPath).toBe(backups[0]!.path);
    expect(fs.readFileSync(backups[0]!.path).equals(before)).toBe(true);

    const entries = await audit();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      agent: 'owner',
      operation: 'memory_move',
      result: 'ok',
      path: TO,
      noteId: ID,
      hashBefore: hash,
      hashAfter: hash,
      backup: result.backupPath,
    });
    expect(entries[0]!.detail).toContain(FROM);
    expect(entries[0]!.detail).toContain(TO);
    expect(entries[1]).toMatchObject({ operation: 'memory_move:git', result: 'ok', commit: result.commit });
  });

  it('creates the missing target folders, and the note can be updated at the new path but not the old one', async () => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const to = '03-Knowledge/deep/er/rust.md';
    await store.moveNote(FROM, to, hash, CTX);
    expect(fs.existsSync(abs(to))).toBe(true);
    await store.updateNote(to, { set: { status: 'approved' } }, hash, { agent: 'owner', operation: 'memory_update' });
    const err = await failure(store.updateNote(FROM, { set: { status: 'approved' } }, hash, CTX));
    expect(code(err)).toBe('NOT_FOUND');
  });

  it('returns canonical paths whatever the caller spelling', async () => {
    put(FROM, NOTE);
    fs.mkdirSync(abs('09-Archive'), { recursive: true });
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const result = await store.moveNote('05-AGENTS\\Claude-Code/RUST.md', '09-archive/rust.md', hash, CTX);
    expect(result.fromPath).toBe(FROM);
    expect(result.path).toBe('09-Archive/rust.md');
    expect(fs.existsSync(abs('09-Archive/rust.md'))).toBe(true);
  });

  it('keeps a BOM + CRLF note byte for byte, and unicode names and long paths work', async () => {
    const crlf = Buffer.from(`\uFEFF${noteLines().join('\r\n')}\r\n`, 'utf8');
    put(FROM, crlf);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const to = '03-Knowledge/Ünï côdé/日本語 ノート 😀.md';
    const result = await store.moveNote(FROM, to, hash, CTX);
    expect(result.path).toBe(to);
    expect(bytes(to).equals(crlf)).toBe(true);

    const long = ['03-Knowledge', ...Array.from({ length: 6 }, (_, i) => `${'d'.repeat(30)}${i}`), `${'n'.repeat(60)}.md`].join('/');
    const next = await store.moveNote(to, long, hash, CTX);
    expect(next.path).toBe(long);
    expect(bytes(long).equals(crlf)).toBe(true);
    expect(fs.existsSync(abs(to))).toBe(false);
  });

  it('can move a note out and back', async () => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    await store.moveNote(FROM, TO, hash, CTX);
    await store.moveNote(TO, FROM, hash, CTX);
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
    expect(fs.existsSync(abs(TO))).toBe(false);
  });
});

describe('moveNote: git', () => {
  it('commits only the move: other modified or staged files stay out of the commit', async () => {
    put(FROM, NOTE);
    put('Other.md', 'one');
    await initGit();
    fs.writeFileSync(abs('Other.md'), 'two');
    git(vault, 'add', 'Other.md');
    fs.writeFileSync(abs('Welcome.md'), 'changed');
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    await store.moveNote(FROM, TO, hash, CTX);
    expect(git(vault, 'show', '--no-renames', '--name-only', '--format=', 'HEAD').split(/\r?\n/).sort()).toEqual([FROM, TO].sort());
    expect(git(vault, 'status', '--porcelain').split(/\r?\n/).sort()).toEqual([' M Welcome.md', 'M  Other.md']);
  });

  it('a source that was never committed still gets its new path committed', async () => {
    await initGit();
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const result = await store.moveNote(FROM, TO, hash, CTX);
    expect(result.commit).toBeDefined();
    expect(git(vault, 'show', '--no-renames', '--name-status', '--format=', 'HEAD')).toBe(`A\t${TO}`);
  });

  it('a source that was staged but never committed: the new path is committed and nothing stays staged for the old one', async () => {
    await initGit();
    put(FROM, NOTE);
    git(vault, 'add', '--', FROM);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const result = await store.moveNote(FROM, TO, hash, CTX);
    expect(result.commit).toBeDefined();
    expect(result.gitNote).toBeUndefined();
    expect(git(vault, 'show', '--no-renames', '--name-status', '--format=', 'HEAD')).toBe(`A	${TO}`);
    expect(git(vault, 'status', '--porcelain')).toBe('');
  });

  it('without a git repository the move still happens and gitNote says why', async () => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const result = await store.moveNote(FROM, TO, hash, CTX);
    expect(result.commit).toBeUndefined();
    expect(result.gitNote).toMatch(/no git repository/);
    expect(fs.existsSync(abs(TO))).toBe(true);
  });
});

describe('moveNote: concurrency and stale hashes', () => {
  it('a stale baseHash gives ConflictError, nothing moves, and it is audited as a conflict', async () => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    fs.writeFileSync(abs(FROM), `${NOTE}\nan Obsidian edit`); // between the read and the move
    const edited = bytes(FROM);

    const err = await failure(store.moveNote(FROM, TO, hash, CTX));
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).baseHash).toBe(hash);
    expect((err as ConflictError).currentHash).toBe(sha256Hex(edited));
    expect(bytes(FROM).equals(edited)).toBe(true);
    expect(fs.existsSync(abs(TO))).toBe(false);
    expect(fs.existsSync(abs('03-Knowledge'))).toBe(false);
    expect(await listBackups(state, FROM)).toEqual([]);
    expect(await fsList(path.join(vault, '06-Inbox'))).toEqual([]); // a move proposes no content: no conflict copy
    expect((await audit()).at(-1)).toMatchObject({ result: 'conflict', path: FROM });
    expect((await audit()).at(-1)!.detail).toContain(`to=${TO}`);
  });

  it('an edit made after the check but before the rename is caught by the re-check', async () => {
    put(FROM, NOTE);
    const store = makeStore({
      atomic: { hooks: { beforeRename: () => void fs.writeFileSync(abs(FROM), `${NOTE}\nedited in Obsidian`) } },
    });
    const { hash } = await store.readNote(FROM);
    const err = await failure(store.moveNote(FROM, TO, hash, CTX));
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).reason).toBe('changed-during-write');
    expect(bytes(FROM).toString('utf8')).toBe(`${NOTE}\nedited in Obsidian`);
    expect(fs.existsSync(abs(TO))).toBe(false);
  });

  it('a target that appears after the check but before the rename is not overwritten', async () => {
    put(FROM, NOTE);
    const store = makeStore({
      atomic: {
        hooks: {
          beforeRename: () => {
            fs.mkdirSync(path.dirname(abs(TO)), { recursive: true });
            fs.writeFileSync(abs(TO), 'someone else wrote this');
          },
        },
      },
    });
    const { hash } = await store.readNote(FROM);
    const err = await failure(store.moveNote(FROM, TO, hash, CTX));
    expect(code(err)).toBe('ALREADY_EXISTS');
    expect(bytes(TO).toString('utf8')).toBe('someone else wrote this');
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
  });

  it('a source that vanishes before the rename gives NOT_FOUND', async () => {
    put(FROM, NOTE);
    const store = makeStore({ atomic: { hooks: { beforeRename: () => void fs.rmSync(abs(FROM)) } } });
    const { hash } = await store.readNote(FROM);
    expect(code(await failure(store.moveNote(FROM, TO, hash, CTX)))).toBe('NOT_FOUND');
    expect(fs.existsSync(abs(TO))).toBe(false);
  });

  it('two parallel moves of the same note: exactly one succeeds, the other fails cleanly, no file is lost', async () => {
    put(FROM, NOTE);
    const a = makeStore();
    const b = makeStore();
    const { hash } = await a.readNote(FROM);
    const results = await Promise.allSettled([
      a.moveNote(FROM, '03-Knowledge/a.md', hash, CTX),
      b.moveNote(FROM, '03-Knowledge/b.md', hash, CTX),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(['NOT_FOUND', 'CONFLICT']).toContain(code(bad[0]!.reason));
    const files = snapshot(vault).filter((f) => /^03-Knowledge\/[ab]\.md /.test(f));
    expect(files).toHaveLength(1);
    expect(fs.existsSync(abs(FROM))).toBe(false);
  });

  it('two different notes moved to the same target: one wins, the other gets ALREADY_EXISTS and keeps its file', async () => {
    put('01.md', noteLines('mem-aaaaaaaa-1111-4111-8111-111111111111').join('\n'));
    put('02.md', noteLines('mem-bbbbbbbb-1111-4111-8111-111111111111').join('\n'));
    const a = makeStore();
    const b = makeStore();
    const h1 = (await a.readNote('01.md')).hash;
    const h2 = (await a.readNote('02.md')).hash;
    const results = await Promise.allSettled([a.moveNote('01.md', TO, h1, CTX), b.moveNote('02.md', TO, h2, CTX)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
    expect(code(bad.reason)).toBe('ALREADY_EXISTS');
    const loser = results[0]!.status === 'rejected' ? '01.md' : '02.md';
    expect(fs.existsSync(abs(loser))).toBe(true);
    expect(fs.existsSync(abs(TO))).toBe(true);
  });

  it('opposite moves at the same time (a to b, b to a) do not deadlock and lose nothing', async () => {
    put('a.md', noteLines('mem-aaaaaaaa-1111-4111-8111-111111111111').join('\n'));
    put('b.md', noteLines('mem-bbbbbbbb-1111-4111-8111-111111111111').join('\n'));
    const store = makeStore();
    const ha = (await store.readNote('a.md')).hash;
    const hb = (await store.readNote('b.md')).hash;
    const before = snapshot(vault);
    const results = await Promise.allSettled([store.moveNote('a.md', 'b.md', ha, CTX), makeStore().moveNote('b.md', 'a.md', hb, CTX)]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(results.map((r) => code((r as PromiseRejectedResult).reason))).toEqual(['ALREADY_EXISTS', 'ALREADY_EXISTS']);
    expect(snapshot(vault)).toEqual(before);
  });

  it('a move racing createNote at the target: one wins, no file is overwritten', async () => {
    put(FROM, NOTE);
    const a = makeStore();
    const b = makeStore();
    const { hash } = await a.readNote(FROM);
    const results = await Promise.allSettled([
      a.moveNote(FROM, TO, hash, CTX),
      b.createNote(TO, { type: 'knowledge', title: 'Created', status: 'draft', tier: 'auto', source: 's' }, 'b', {
        agent: 'owner',
        operation: 'memory_create',
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
    expect(code(bad.reason)).toBe('ALREADY_EXISTS');
    if (results[0]!.status === 'fulfilled') {
      expect(bytes(TO).toString('utf8')).toBe(NOTE);
      expect(fs.existsSync(abs(FROM))).toBe(false);
    } else {
      expect(bytes(TO).toString('utf8')).toContain('title: Created');
      expect(bytes(FROM).toString('utf8')).toBe(NOTE);
    }
  });

  it('waits for a held note lock and times out with LOCK_TIMEOUT like update; nothing moves', async () => {
    put(FROM, NOTE);
    const store = makeStore({ lock: { timeoutMs: 150, retryMs: 10 } });
    const { hash } = await store.readNote(FROM);
    for (const key of [FROM, TO]) {
      const err = await failure(withFileLock(path.join(state, 'locks'), key, () => store.moveNote(FROM, TO, hash, CTX)));
      expect(code(err)).toBe('LOCK_TIMEOUT');
    }
    expect(fs.existsSync(abs(TO))).toBe(false);
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
    // released: the move now works
    await store.moveNote(FROM, TO, hash, CTX);
    expect(fs.existsSync(abs(TO))).toBe(true);
  });

  it('waits for a lock held a short while, then moves', async () => {
    put(FROM, NOTE);
    const store = makeStore({ lock: { timeoutMs: 5000, retryMs: 10 } });
    const { hash } = await store.readNote(FROM);
    const lockDir = path.join(state, 'locks');
    let release!: () => void;
    const held = withFileLock(lockDir, TO, () => new Promise<void>((resolve) => (release = resolve)));
    await new Promise((r) => setTimeout(r, 50));
    const moving = store.moveNote(FROM, TO, hash, CTX);
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(abs(FROM))).toBe(true); // still waiting
    release();
    await held;
    await moving;
    expect(fs.existsSync(abs(TO))).toBe(true);
  });
});

describe('moveNote: the target', () => {
  it('refuses an existing target, also with a different case or a hard link, and changes nothing', async () => {
    put(FROM, NOTE);
    put('03-Knowledge/Rust.md', 'someone else');
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const before = snapshot(vault);
    for (const to of [TO, '03-Knowledge/Rust.md', '03-KNOWLEDGE/RUST.md', '03-knowledge/rust.md']) {
      const err = await failure(store.moveNote(FROM, to, hash, CTX));
      expect(code(err), to).toBe('ALREADY_EXISTS');
      expect((err as Error).message).not.toContain(vault);
    }
    expect(snapshot(vault)).toEqual(before);
    expect(await listBackups(state, FROM)).toEqual([]);
    expect((await audit()).at(-1)).toMatchObject({ result: 'error', detail: expect.stringMatching(/^ALREADY_EXISTS; to=03-Knowledge\/rust\.md$/i) });
  });

  it('refuses a target that is a hard link to another file', async () => {
    put(FROM, NOTE);
    put('elsewhere.md', 'x');
    fs.linkSync(abs('elsewhere.md'), abs('linked.md'));
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    expect(code(await failure(store.moveNote(FROM, 'linked.md', hash, CTX)))).toBe('ALREADY_EXISTS');
    expect(bytes('linked.md').toString('utf8')).toBe('x');
  });

  it('refuses a name that differs only by case in a case-sensitive directory listing (readdir check)', async () => {
    put(FROM, NOTE);
    put('03-Knowledge/Rust Notes.md', 'x');
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    expect(code(await failure(store.moveNote(FROM, '03-Knowledge/rust notes.md', hash, CTX)))).toBe('ALREADY_EXISTS');
  });

  it('refuses a target that is a folder', async () => {
    put(FROM, NOTE);
    fs.mkdirSync(abs('03-Knowledge/folder.md'), { recursive: true });
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    expect(code(await failure(store.moveNote(FROM, '03-Knowledge/folder.md', hash, CTX)))).toBe('NOT_A_NOTE_PATH');
    expect(fs.existsSync(abs(FROM))).toBe(true);
  });

  it('refuses a target in a folder whose parent is a file', async () => {
    put(FROM, NOTE);
    put('afile.md', 'x');
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const err = await failure(store.moveNote(FROM, 'afile.md/inside.md', hash, CTX));
    expect(err).toBeInstanceOf(Error);
    expect(fs.existsSync(abs(FROM))).toBe(true);
    expect(bytes('afile.md').toString('utf8')).toBe('x');
  });

  it('refuses moving a note onto itself, also with another spelling', async () => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    for (const to of [FROM, FROM.toUpperCase().replace('.MD', '.md'), `./05-Agents//claude-code\\rust.md`]) {
      const err = await failure(store.moveNote(FROM, to, hash, CTX));
      expect(code(err), to).toBe('ALREADY_EXISTS');
      expect((err as Error).message).toMatch(/itself|same/);
    }
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
    expect(await listBackups(state, FROM)).toEqual([]);
  });

  it.each([
    ['outside the vault', '../escaped.md'],
    ['deeper traversal', '03-Knowledge/../../escaped.md'],
    ['an absolute path', 'C:\\Windows\\escaped.md'],
    ['a rooted path', '/escaped.md'],
    ['.git', '.git/escaped.md'],
    ['.obsidian', '.obsidian/escaped.md'],
    ['the gateway state folder', '_gateway-state/escaped.md'],
    ['.trash', '.trash/escaped.md'],
    ['a device name', '03-Knowledge/CON.md'],
    ['an alternate data stream', '03-Knowledge/a.md:stream.md'],
    ['a trailing dot', '03-Knowledge/dot..md.'],
  ])('refuses a target %s with a path error and moves nothing', async (_label, to) => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const before = snapshot(vault);
    const err = await failure(store.moveNote(FROM, to, hash, CTX));
    expect(err instanceof PathSecurityError || code(err) === 'NOT_A_NOTE_PATH', String(err)).toBe(true);
    expect(snapshot(vault)).toEqual(before);
    expect(fs.existsSync(path.join(tmp, 'escaped.md'))).toBe(false);
    expect((await audit())[0]).toMatchObject({ operation: 'memory_move', result: 'denied' });
  });

  it('refuses a target through a junction that leaves the vault', async () => {
    put(FROM, NOTE);
    fs.symlinkSync(outside, abs('link'), 'junction');
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const err = await failure(store.moveNote(FROM, 'link/new/escaped.md', hash, CTX));
    expect(err).toBeInstanceOf(PathSecurityError);
    expect((err as PathSecurityError).code).toBe('ESCAPES_VAULT');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
  });

  it('a junction inside the vault is followed to its real folder, and the result path is canonical', async () => {
    put(FROM, NOTE);
    fs.mkdirSync(abs('Real Folder'));
    fs.symlinkSync(abs('Real Folder'), abs('alias'), 'junction');
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const result = await store.moveNote(FROM, 'alias/rust.md', hash, CTX);
    expect(result.path).toBe('Real Folder/rust.md');
    expect(bytes('Real Folder/rust.md').toString('utf8')).toBe(NOTE);
  });

  it('refuses a non-.md target', async () => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    expect(code(await failure(store.moveNote(FROM, '03-Knowledge/rust.txt', hash, CTX)))).toBe('NOT_A_NOTE_PATH');
    expect(fs.existsSync(abs(FROM))).toBe(true);
  });
});

describe('moveNote: the source', () => {
  it('refuses a missing source with NOT_FOUND', async () => {
    const store = makeStore();
    const err = await failure(store.moveNote('nope.md', TO, 'a'.repeat(64), CTX));
    expect(code(err)).toBe('NOT_FOUND');
    expect((err as Error).message).not.toContain(vault);
    expect(fs.existsSync(abs(TO))).toBe(false);
    expect((await audit()).at(-1)).toMatchObject({ result: 'error', detail: `NOT_FOUND; to=${TO}` });
  });

  it('refuses a folder as the source', async () => {
    fs.mkdirSync(abs('folder.md'));
    const store = makeStore();
    expect(code(await failure(store.moveNote('folder.md', TO, 'a'.repeat(64), CTX)))).toBe('NOT_A_NOTE_PATH');
    expect(fs.existsSync(abs('folder.md'))).toBe(true);
  });

  it('refuses a non-.md source and a source in a refused folder', async () => {
    put('data.txt', 'x');
    const store = makeStore();
    expect(code(await failure(store.moveNote('data.txt', TO, 'a'.repeat(64), CTX)))).toBe('NOT_A_NOTE_PATH');
    expect(await failure(store.moveNote('.git/config.md', TO, 'a'.repeat(64), CTX))).toBeInstanceOf(PathSecurityError);
    expect(await failure(store.moveNote('../x.md', TO, 'a'.repeat(64), CTX))).toBeInstanceOf(PathSecurityError);
  });

  it('refuses a note that is not valid UTF-8 (like update) and leaves it where it is', async () => {
    const bad = Buffer.concat([Buffer.from(`${NOTE}\n`, 'utf8'), Buffer.from([0xff, 0xfe, 0x80])]);
    put(FROM, bad);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const err = await failure(store.moveNote(FROM, TO, hash, CTX));
    expect(code(err)).toBe('INVALID_NOTE');
    expect(bytes(FROM).equals(bad)).toBe(true);
    expect(fs.existsSync(abs(TO))).toBe(false);
  });

  it('refuses a note without valid Yosai front matter (like update)', async () => {
    const store = makeStore();
    const { hash } = await store.readNote('Welcome.md');
    const err = await failure(store.moveNote('Welcome.md', TO, hash, CTX));
    expect(err).toBeInstanceOf(Error);
    expect(bytes('Welcome.md').toString('utf8')).toBe('Welcome');
    expect(fs.existsSync(abs(TO))).toBe(false);
  });

  it('checks the hash before the front matter, so a stale hash on any note is a ConflictError', async () => {
    const store = makeStore();
    const err = await failure(store.moveNote('Welcome.md', TO, 'b'.repeat(64), CTX));
    expect(err).toBeInstanceOf(ConflictError);
  });
});

describe('moveNote: crashes and failures', () => {
  it('a rename that fails leaves the source intact, no partial target and no temp file', async () => {
    put(FROM, NOTE);
    const eio = Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
    const store = makeStore({ atomic: { renameImpl: () => Promise.reject(eio) } });
    const { hash } = await store.readNote(FROM);
    const before = snapshot(vault);
    const err = await failure(store.moveNote(FROM, TO, hash, CTX));
    expect(code(err)).toBe('WRITE_FAILED');
    expect((err as Error).message).not.toContain(vault);
    expect((err as Error).cause).toBe(eio);
    expect(fs.existsSync(abs(TO))).toBe(false);
    // the folder created for the target may remain (empty); no file may
    expect(snapshot(vault).filter((f) => !f.endsWith('/'))).toEqual(before.filter((f) => !f.endsWith('/')));
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
    expect((await audit()).at(-1)).toMatchObject({ result: 'error', detail: `WRITE_FAILED; to=${TO}`, path: FROM });
  });

  it('retries a rename that Windows refuses while another program holds the file, then succeeds', async () => {
    put(FROM, NOTE);
    let calls = 0;
    const store = makeStore({
      atomic: {
        retryDelayMs: 1,
        renameImpl: (from, to) => {
          calls++;
          if (calls <= 2) return Promise.reject(Object.assign(new Error('EPERM: busy'), { code: 'EPERM' }));
          return fs.promises.rename(from, to);
        },
      },
    });
    const { hash } = await store.readNote(FROM);
    await store.moveNote(FROM, TO, hash, CTX);
    expect(calls).toBe(3);
    expect(fs.existsSync(abs(TO))).toBe(true);
    expect(fs.existsSync(abs(FROM))).toBe(false);
  });

  it('gives up with WRITE_FAILED after the retries are used up, source intact', async () => {
    put(FROM, NOTE);
    let calls = 0;
    const store = makeStore({
      atomic: {
        retries: 2,
        retryDelayMs: 1,
        renameImpl: () => {
          calls++;
          return Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
        },
      },
    });
    const { hash } = await store.readNote(FROM);
    const err = await failure(store.moveNote(FROM, TO, hash, CTX));
    expect(code(err)).toBe('WRITE_FAILED');
    expect(calls).toBe(3);
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
    expect(fs.existsSync(abs(TO))).toBe(false);
  });

  it('an unwritable audit log after the rename fails with AUDIT_FAILED and does not commit', async () => {
    put(FROM, NOTE);
    await initGit();
    fs.writeFileSync(path.join(state, 'audit'), 'not a folder'); // the audit folder cannot be created
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const commits = commitCount();
    const err = await failure(store.moveNote(FROM, TO, hash, CTX));
    expect(code(err)).toBe('AUDIT_FAILED');
    expect((err as Error).message).toMatch(/was moved/);
    expect(commitCount()).toBe(commits);
    expect(fs.existsSync(abs(TO))).toBe(true);
  });

  it('refuses an invalid context before touching the disk', async () => {
    put(FROM, NOTE);
    const store = makeStore();
    const { hash } = await store.readNote(FROM);
    const err = await failure(store.moveNote(FROM, TO, hash, { agent: 'nobody', operation: 'x' } as unknown as WriteContext));
    expect(code(err)).toBe('INVALID_CONTEXT');
    expect(bytes(FROM).toString('utf8')).toBe(NOTE);
  });
});

async function fsList(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}
