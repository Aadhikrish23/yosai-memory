import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_IDS, type ActorId } from '../src/agents.js';
import { OpError } from '../src/ops/errors.js';
import { createMemoryService, type MemoryService } from '../src/ops/service.js';
import { createFtsProvider } from '../src/search/fts.js';
import type { SearchProvider } from '../src/search/types.js';
import { StorageError } from '../src/storage/errors.js';
import { createVaultStore } from '../src/storage/vault-store.js';

type Service = MemoryService & { close(): Promise<void> };

let tmp: string;
let vault: string;
let state: string;
let services: Service[];
let providers: SearchProvider[];

const ID = {
  rust: 'mem-11111111-1111-4111-8111-111111111111',
  identity: 'mem-22222222-2222-4222-8222-222222222222',
  secret: 'mem-33333333-3333-4333-8333-333333333333',
  crlf: 'mem-44444444-4444-4444-8444-444444444444',
  archived: 'mem-55555555-5555-4555-8555-555555555555',
  rejected: 'mem-66666666-6666-4666-8666-666666666666',
  missing: 'mem-99999999-9999-4999-8999-999999999999',
};

function managed(o: {
  id: string;
  title: string;
  body: string;
  type?: string;
  tier?: string;
  status?: string;
  sensitivity?: string;
  eol?: string;
}): string {
  const eol = o.eol ?? '\n';
  const lines = [
    '---',
    `id: ${o.id}`,
    `type: ${o.type ?? 'knowledge'}`,
    `title: ${o.title}`,
    `status: ${o.status ?? 'draft'}`,
    `tier: ${o.tier ?? 'auto'}`,
    'created: 2026-12-01T10:00:00.000Z',
    'updated: 2026-12-02T10:00:00.000Z',
    'created_by: claude-code',
    'updated_by: claude-code',
    'source: test',
  ];
  if (o.sensitivity) lines.push(`sensitivity: ${o.sensitivity}`);
  lines.push('---', '', o.body, '');
  return lines.join(eol);
}

function write(rel: string, content: string): string {
  const abs = path.join(vault, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

/** Moves the mtime so a rewrite is seen as a change even within the same millisecond. */
function touch(abs: string, secondsAhead: number): void {
  const t = new Date(Date.now() + secondsAhead * 1000);
  fs.utimesSync(abs, t, t);
}

const RUST = managed({ id: ID.rust, title: 'Rust ownership', body: 'Borrowing and lifetimes explained. sharedword' });

function seedVault(): void {
  write('Welcome.md', '# Welcome Gamma\n\nobsidianwelcome text for the owner. sharedword\n');
  write('03-Knowledge/rust.md', RUST);
  write(
    '01-Identity/me.md',
    managed({
      id: ID.identity,
      type: 'identity',
      tier: 'canonical',
      status: 'approved',
      title: 'Private Identity Zeta',
      body: 'privatetext about me. sharedword',
    }),
  );
  write(
    '04-Memory/secret.md',
    managed({ id: ID.secret, type: 'memory', title: 'Secret Omega', body: 'secrettext hidden. sharedword', sensitivity: 'secret' }),
  );
  write('03-Knowledge/crlf.md', managed({ id: ID.crlf, title: 'Windows Lines', body: 'crlfword line', eol: '\r\n' }));
  write('03-Knowledge/old.md', managed({ id: ID.archived, title: 'Old Thing', body: 'archivedword sharedword', status: 'archived' }));
  write('06-Inbox/rej.md', managed({ id: ID.rejected, title: 'Rejected Thing', body: 'rejectedword', status: 'rejected' }));
}

/** Text that must never reach an agent in any result, error or audit line. */
const PRIVATE_TEXT = ['Zeta', 'privatetext', 'Omega', 'secrettext', 'obsidianwelcome', 'Gamma'];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai service '));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  fs.mkdirSync(vault, { recursive: true });
  seedVault();
  services = [];
  providers = [];
});

afterEach(async () => {
  for (const s of services) await s.close();
  for (const p of providers) await p.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function open(opts: Parameters<typeof createMemoryService>[1] = {}): Promise<Service> {
  const s = await createMemoryService({ vaultPath: vault, statePath: state }, opts);
  services.push(s);
  return s;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
}

function errorShape(err: unknown): Record<string, unknown> {
  const e = err as OpError;
  return {
    isOpError: e instanceof OpError,
    name: e.name,
    code: e.code,
    message: e.message,
    hint: e.hint,
    cause: (e as { cause?: unknown }).cause,
    ownKeys: Object.getOwnPropertyNames(e)
      .filter((k) => k !== 'stack')
      .sort(),
  };
}

function auditText(): string {
  const dir = path.join(state, 'audit');
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('');
}

function auditEntries(): Array<Record<string, unknown>> {
  return auditText()
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const ALL_AGENTS: ActorId[] = [...AGENT_IDS];

describe('MemoryService search', () => {
  it('search finds a managed note and never returns private, secret or unmanaged notes to an agent; the owner also sees private but never secret', async () => {
    const s = await open();
    for (const actor of ALL_AGENTS) {
      const res = await s.search({ actor, query: 'sharedword' });
      expect(res.hits.map((h) => h.path)).toEqual(['03-Knowledge/rust.md']);
      expect(res.limit).toBe(10);
      expect(res.offset).toBe(0);
      const hit = res.hits[0]!;
      expect(hit).toMatchObject({ id: ID.rust, title: 'Rust ownership', type: 'knowledge', status: 'draft' });
      expect(Object.keys(hit).sort()).toEqual(['id', 'path', 'score', 'snippet', 'status', 'title', 'type']);
      for (const q of ['privatetext', 'secrettext', 'obsidianwelcome', 'Zeta', 'Omega', 'Gamma', 'Welcome', 'Identity']) {
        const r = await s.search({ actor, query: q });
        expect(r.hits, `${actor} ${q}`).toEqual([]);
      }
      // Filters cannot be used to reach hidden rows either.
      for (const filters of [{ types: ['identity' as const] }, { pathPrefix: '01-Identity' }, { tags: [] }, { pathPrefix: '' }]) {
        const r = await s.search({ actor, query: 'sharedword', filters });
        expect(JSON.stringify(r)).not.toMatch(/Zeta|privatetext|Omega|secrettext|obsidianwelcome|Gamma/);
      }
    }

    const owner = await s.search({ actor: 'owner', query: 'sharedword' });
    expect(owner.hits.map((h) => h.path).sort()).toEqual(['01-Identity/me.md', '03-Knowledge/rust.md', 'Welcome.md']);
    const welcome = owner.hits.find((h) => h.path === 'Welcome.md')!;
    expect(welcome).toMatchObject({ id: null, type: null, status: null, title: 'Welcome Gamma' });
    expect((await s.search({ actor: 'owner', query: 'secrettext' })).hits).toEqual([]);
    expect((await s.search({ actor: 'owner', query: 'Omega' })).hits).toEqual([]);
    expect(JSON.stringify(owner)).not.toMatch(/Omega|secrettext/);
    // The gateway actor has default agent clearance.
    expect((await s.search({ actor: 'gateway', query: 'privatetext' })).hits).toEqual([]);
  });

  it('results never contain the full body, only a snippet', async () => {
    const long = Array.from({ length: 200 }, (_, i) => `filler${i}`).join(' ');
    write('03-Knowledge/long.md', managed({ id: 'mem-77777777-7777-4777-8777-777777777777', title: 'Long', body: `needleword ${long} tailword` }));
    const s = await open();
    const res = await s.search({ actor: 'chatgpt', query: 'needleword' });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]!.snippet).toContain('[needleword]');
    expect(JSON.stringify(res)).not.toContain('tailword');
    expect(JSON.stringify(res)).not.toContain('filler150');
  });

  it('search sees an Obsidian edit and a deleted file after the stale interval without a manual reindex', async () => {
    const s = await open({ syncStaleMs: 0 });
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toHaveLength(1);
    const abs = write(
      '03-Knowledge/rust.md',
      managed({ id: ID.rust, title: 'Rust ownership', body: 'Borrowing plus brandnewword now' }),
    );
    touch(abs, 5);
    expect((await s.search({ actor: 'chatgpt', query: 'brandnewword' })).hits.map((h) => h.path)).toEqual([
      '03-Knowledge/rust.md',
    ]);
    fs.rmSync(abs);
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toEqual([]);
  });

  it('a long stale interval does not re-sync, and concurrent searches share one sync', async () => {
    const real = await createFtsProvider(path.join(state, 'index', 'search.sqlite'));
    providers.push(real);
    let manifests = 0;
    const counting: SearchProvider = {
      ...real,
      async manifest() {
        manifests++;
        return real.manifest();
      },
    };
    const s = await open({ provider: counting, syncStaleMs: 60_000 });
    const results = await Promise.all(Array.from({ length: 20 }, () => s.search({ actor: 'chatgpt', query: 'borrowing' })));
    expect(results.every((r) => r.hits.length === 1)).toBe(true);
    expect(manifests).toBe(1);
    await s.search({ actor: 'owner', query: 'borrowing' });
    expect(manifests).toBe(1);

    // syncStaleMs 0: every search syncs, but searches that overlap share the sync in flight.
    const s0 = await open({ provider: counting, syncStaleMs: 0 });
    manifests = 0;
    await Promise.all(Array.from({ length: 20 }, () => s0.search({ actor: 'chatgpt', query: 'borrowing' })));
    expect(manifests).toBeGreaterThanOrEqual(1);
    expect(manifests).toBeLessThan(20);

    // close() does not close an injected provider.
    await s.close();
    await s0.close();
    expect(await real.findById(ID.rust)).toBeDefined();
  });

  it('hostile query strings return hits or INVALID_INPUT, never an SQLite error', async () => {
    const s = await open();
    const hostile = [
      '"',
      '""',
      'AND',
      'OR',
      'NOT',
      'NEAR(',
      'NEAR(a b, 2)',
      '*',
      '-x',
      'a:b',
      'title:alpha',
      '(',
      ')',
      '^',
      '_',
      "'; DROP TABLE notes; --",
      '',
      '   ',
      '\n\t',
      '!!!???',
      'a'.repeat(10_000),
      'word '.repeat(2_000),
      'héllo wörld 日本語 ключ',
      '😀',
      'x\u0000y',
    ];
    for (const query of hostile) {
      try {
        const res = await s.search({ actor: 'owner', query });
        expect(Array.isArray(res.hits)).toBe(true);
      } catch (err) {
        expect(err, JSON.stringify(query.slice(0, 20))).toBeInstanceOf(OpError);
        expect((err as OpError).code).toBe('INVALID_INPUT');
      }
    }
    expect((await s.search({ actor: 'owner', query: '!!!' })).hits).toEqual([]);
    expect((await s.search({ actor: 'owner', query: 'borrowing' })).hits).toHaveLength(1);
  });

  it('oversized query, empty query and limit above 50 are INVALID_INPUT', async () => {
    const s = await open();
    const bad: Array<Record<string, unknown>> = [
      { query: 'a'.repeat(501) },
      { query: '' },
      { query: '   ' },
      { query: 'x', limit: 51 },
      { query: 'x', limit: 0 },
      { query: 'x', limit: 1.5 },
      { query: 'x', limit: '10' },
      { query: 'x', offset: -1 },
      { query: 'x', offset: 0.5 },
      { query: 42 },
    ];
    for (const extra of bad) {
      const err = await caught(s.search({ actor: 'chatgpt', ...extra } as never));
      expect(err, JSON.stringify(extra).slice(0, 60)).toBeInstanceOf(OpError);
      expect((err as OpError).code).toBe('INVALID_INPUT');
    }
    // Exactly 500 characters after trimming is fine, and so are limit 50 and an offset.
    expect((await s.search({ actor: 'chatgpt', query: `  ${'b'.repeat(500)}  ` })).hits).toEqual([]);
    const res = await s.search({ actor: 'owner', query: 'sharedword', limit: 50, offset: 1 });
    expect(res.limit).toBe(50);
    expect(res.offset).toBe(1);
    expect(res.hits).toHaveLength(2);
  });

  it('archived and rejected notes are hidden unless filtered for', async () => {
    const s = await open();
    expect((await s.search({ actor: 'chatgpt', query: 'archivedword' })).hits).toEqual([]);
    expect((await s.search({ actor: 'chatgpt', query: 'rejectedword' })).hits).toEqual([]);
    expect(
      (await s.search({ actor: 'chatgpt', query: 'archivedword', filters: { statuses: ['archived'] } })).hits.map((h) => h.path),
    ).toEqual(['03-Knowledge/old.md']);
    expect(
      (await s.search({ actor: 'chatgpt', query: 'rejectedword', filters: { statuses: ['rejected', 'draft'] } })).hits.map(
        (h) => h.path,
      ),
    ).toEqual(['06-Inbox/rej.md']);
    // Pagination after the status filter stays consistent.
    const page1 = await s.search({ actor: 'owner', query: 'sharedword', limit: 1 });
    const page2 = await s.search({ actor: 'owner', query: 'sharedword', limit: 1, offset: 1 });
    const page3 = await s.search({ actor: 'owner', query: 'sharedword', limit: 1, offset: 2 });
    const page4 = await s.search({ actor: 'owner', query: 'sharedword', limit: 1, offset: 3 });
    const paged = [...page1.hits, ...page2.hits, ...page3.hits].map((h) => h.path).sort();
    expect(paged).toEqual(['01-Identity/me.md', '03-Knowledge/rust.md', 'Welcome.md']);
    expect(page4.hits).toEqual([]);
  });

  it('a custom clearance can grant private to an agent, but secret never', async () => {
    const s = await open({
      clearance: (actor) => (actor === 'chatgpt' ? ['normal', 'private', 'secret'] : ['normal']),
    });
    expect((await s.search({ actor: 'chatgpt', query: 'privatetext' })).hits.map((h) => h.path)).toEqual(['01-Identity/me.md']);
    expect((await s.search({ actor: 'chatgpt', query: 'secrettext' })).hits).toEqual([]);
    expect((await s.search({ actor: 'gemini', query: 'privatetext' })).hits).toEqual([]);
    expect((await s.read({ actor: 'chatgpt', ref: ID.identity })).note.meta?.id).toBe(ID.identity);
    expect((await caught(s.read({ actor: 'chatgpt', ref: ID.secret })) as OpError).code).toBe('NOT_FOUND');
    expect((await caught(s.read({ actor: 'chatgpt', ref: '04-Memory/secret.md' })) as OpError).code).toBe('NOT_FOUND');
  });

  it('deleting search.sqlite while the service runs: the next search rebuilds and still works', async () => {
    const dbPath = path.join(state, 'index', 'search.sqlite');
    const opened: SearchProvider[] = [];
    const s = await open({
      openProvider: async (file) => {
        const p = await createFtsProvider(file);
        opened.push(p);
        return p;
      },
    });
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toHaveLength(1);
    // NTFS refuses to delete an open SQLite file, so take the handle away first, then delete the files.
    await opened[0]!.close();
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });

    const results = await Promise.all(Array.from({ length: 5 }, () => s.search({ actor: 'chatgpt', query: 'borrowing' })));
    expect(results.every((r) => r.hits.map((h) => h.path).join() === '03-Knowledge/rust.md')).toBe(true);
    expect(opened).toHaveLength(2);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect((await s.read({ actor: 'chatgpt', ref: ID.rust })).note.meta?.id).toBe(ID.rust);
  });

  it('20 parallel searches while a file changes all succeed', async () => {
    const s = await open({ syncStaleMs: 0 });
    const writer = (async () => {
      for (let i = 0; i < 20; i++) {
        const abs = write('03-Knowledge/rust.md', managed({ id: ID.rust, title: 'Rust ownership', body: `Borrowing round ${i}` }));
        touch(abs, i + 1);
        await new Promise((r) => setTimeout(r, 2));
      }
    })();
    const searches = Array.from({ length: 20 }, (_, i) =>
      s.search({ actor: i % 2 ? 'owner' : 'chatgpt', query: 'borrowing' }),
    );
    const results = await Promise.all(searches);
    await writer;
    for (const r of results) expect(r.hits.length).toBeLessThanOrEqual(1);
    const final = await s.search({ actor: 'chatgpt', query: 'round' });
    expect(final.hits[0]!.snippet).toContain('19');
  });
});

describe('MemoryService read', () => {
  it('read by id and by path returns the note with hash equal to the store hash; an unknown id gives NOT_FOUND', async () => {
    const s = await open();
    const store = createVaultStore({ vaultPath: vault, statePath: state });
    const byId = await s.read({ actor: 'chatgpt', ref: ID.rust });
    const byPath = await s.read({ actor: 'chatgpt', ref: '03-Knowledge/rust.md' });
    const fromStore = await store.readNote('03-Knowledge/rust.md');
    expect(byId.note.hash).toBe(fromStore.hash);
    expect(byPath.note.hash).toBe(fromStore.hash);
    expect(byId.note.path).toBe('03-Knowledge/rust.md');
    expect(byId.note.body).toContain('Borrowing');
    expect(byId.indexed).toBe(true);
    // Other spellings of the same path: backslashes and (on NTFS) a different case.
    expect((await s.read({ actor: 'chatgpt', ref: '03-Knowledge\\rust.md' })).note.hash).toBe(fromStore.hash);
    if (process.platform === 'win32') {
      const other = await s.read({ actor: 'chatgpt', ref: '03-knowledge/RUST.md' });
      expect(other.note.path).toBe('03-Knowledge/rust.md');
    }
    const crlf = await s.read({ actor: 'chatgpt', ref: ID.crlf });
    expect(crlf.note.hash).toBe((await store.readNote('03-Knowledge/crlf.md')).hash);
    expect(crlf.note.raw).toContain('\r\n');

    const err = await caught(s.read({ actor: 'chatgpt', ref: ID.missing }));
    expect(err).toBeInstanceOf(OpError);
    expect((err as OpError).code).toBe('NOT_FOUND');
  });

  it('read of a hidden note and of a missing note give the identical NOT_FOUND error for every agent', async () => {
    const s = await open();
    const refs = [
      ID.identity,
      '01-Identity/me.md',
      'Welcome.md',
      ID.secret,
      '04-Memory/secret.md',
      ID.missing,
      '03-Knowledge/nope.md',
      'Nowhere/deep/nope.md',
    ];
    let reference: Record<string, unknown> | undefined;
    for (const actor of ALL_AGENTS) {
      for (const ref of refs) {
        const err = await caught(s.read({ actor, ref }));
        const shape = errorShape(err);
        reference ??= shape;
        expect(shape, `${actor} ${ref}`).toEqual(reference);
        expect(JSON.stringify({ ...shape, stack: undefined })).not.toMatch(/Zeta|Omega|Gamma|privatetext|secrettext/);
        expect((err as Error).message).not.toContain(ref);
      }
    }
    expect(reference).toMatchObject({ isOpError: true, code: 'NOT_FOUND', hint: undefined, cause: undefined });
    // The owner: same error for a secret note, but private and unmanaged notes are readable.
    expect(errorShape(await caught(s.read({ actor: 'owner', ref: ID.secret })))).toEqual(reference);
    expect(errorShape(await caught(s.read({ actor: 'owner', ref: '04-Memory/secret.md' })))).toEqual(reference);
    expect((await s.read({ actor: 'owner', ref: ID.identity })).note.meta?.title).toBe('Private Identity Zeta');
    const welcome = await s.read({ actor: 'owner', ref: 'Welcome.md' });
    expect(welcome.note.meta).toBeNull();
    expect(welcome.note.body).toContain('obsidianwelcome');
  });

  it('read re-checks the fresh metadata: a note made private or secret in Obsidian is hidden at once', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    expect((await s.read({ actor: 'chatgpt', ref: ID.rust })).note.meta?.id).toBe(ID.rust);
    // Same size and mtime as before would fool sync; the read must not trust the index anyway.
    const abs = path.join(vault, '03-Knowledge', 'rust.md');
    const st = fs.statSync(abs);
    fs.writeFileSync(abs, managed({ id: ID.rust, title: 'Rust ownership', body: 'Borrowing and lifetimes explained. sharedword', sensitivity: 'private' }));
    fs.utimesSync(abs, st.atime, st.mtime);
    const shapeHidden = errorShape(await caught(s.read({ actor: 'chatgpt', ref: ID.rust })));
    const shapeMissing = errorShape(await caught(s.read({ actor: 'chatgpt', ref: ID.missing })));
    expect(shapeHidden).toEqual(shapeMissing);
    expect((await caught(s.read({ actor: 'chatgpt', ref: '03-Knowledge/rust.md' })) as OpError).code).toBe('NOT_FOUND');
    expect((await s.read({ actor: 'owner', ref: ID.rust })).note.meta?.sensitivity).toBe('private');

    fs.writeFileSync(abs, managed({ id: ID.rust, title: 'Rust ownership', body: 'now secret', sensitivity: 'secret' }));
    expect(errorShape(await caught(s.read({ actor: 'owner', ref: ID.rust })))).toEqual(shapeMissing);
    expect(errorShape(await caught(s.read({ actor: 'owner', ref: '03-Knowledge/rust.md' })))).toEqual(shapeMissing);

    // Broken front matter that still says secret is never shown as an unmanaged note either.
    fs.writeFileSync(abs, '---\nsensitivity: secret\ntitle: [unclosed\n---\nbroken secret\n');
    expect(errorShape(await caught(s.read({ actor: 'owner', ref: '03-Knowledge/rust.md' })))).toEqual(shapeMissing);
  });

  it('read of a file that was deleted after indexing is NOT_FOUND', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    await s.search({ actor: 'chatgpt', query: 'x' });
    fs.rmSync(path.join(vault, '03-Knowledge', 'rust.md'));
    const shapeGone = errorShape(await caught(s.read({ actor: 'chatgpt', ref: ID.rust })));
    expect(shapeGone).toEqual(errorShape(await caught(s.read({ actor: 'chatgpt', ref: ID.missing }))));
    expect((await caught(s.read({ actor: 'chatgpt', ref: '03-Knowledge/rust.md' })) as OpError).code).toBe('NOT_FOUND');
  });

  it('read of a path with .. or inside .obsidian is denied', async () => {
    write('.obsidian/app.md', '# app\n');
    const s = await open();
    for (const ref of [
      '../outside.md',
      '03-Knowledge/../../outside.md',
      '.obsidian/app.md',
      '.OBSIDIAN/app.md',
      '.git/config.md',
      '_gateway-state/x.md',
      'C:/Windows/x.md',
      '/etc/passwd.md',
      'CON.md',
      'notes.txt',
      '03-Knowledge/rust',
    ]) {
      const err = await caught(s.read({ actor: 'owner', ref }));
      expect(err, ref).toBeInstanceOf(OpError);
      expect((err as OpError).code, ref).toBe('INVALID_INPUT');
    }
  });

  it('invalid input is INVALID_INPUT: unknown keys, bad actor, huge ref, NUL, bad filters', async () => {
    const s = await open();
    const reads: unknown[] = [
      { actor: 'owner', ref: ID.rust, extra: 1 },
      { actor: 'mallory', ref: ID.rust },
      { actor: 'owner', ref: 'a'.repeat(298) + '.md' + 'x' },
      { actor: 'owner', ref: '' },
      { actor: 'owner', ref: '03-Knowledge/ru\u0000st.md' },
      { actor: 'owner', ref: 42 },
      { actor: 'owner' },
      null,
      'owner',
    ];
    for (const input of reads) {
      const err = await caught(s.read(input as never));
      expect(err, JSON.stringify(input)?.slice(0, 60)).toBeInstanceOf(OpError);
      expect((err as OpError).code).toBe('INVALID_INPUT');
    }
    const searches: unknown[] = [
      { actor: 'owner', query: 'x', extra: true },
      { actor: 'Owner', query: 'x' },
      { actor: 'owner', query: 'x', filters: { types: ['bogus'] } },
      { actor: 'owner', query: 'x', filters: { statuses: ['done'] } },
      { actor: 'owner', query: 'x', filters: { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) } },
      { actor: 'owner', query: 'x', filters: { tags: ['t'.repeat(51)] } },
      { actor: 'owner', query: 'x', filters: { pathPrefix: 'p'.repeat(201) } },
      { actor: 'owner', query: 'x', filters: { createdBy: ['mallory'] } },
      { actor: 'owner', query: 'x', filters: { sensitivity: ['secret'] } },
      { actor: 'owner', query: 'x', filters: null },
    ];
    for (const input of searches) {
      const err = await caught(s.search(input as never));
      expect(err, JSON.stringify(input).slice(0, 80)).toBeInstanceOf(OpError);
      expect((err as OpError).code).toBe('INVALID_INPUT');
    }
    for (const input of [{ actor: 'mallory' }, { actor: 'owner', force: true }]) {
      const err = await caught(s.reindex(input as never));
      expect((err as OpError).code).toBe('INVALID_INPUT');
    }
    // An invalid actor is never audited (there is no actor to audit as).
    expect(auditText()).not.toMatch(/mallory|Owner"/);
    // A valid but long ref (300 chars) is accepted as input.
    const longRef = `${'a'.repeat(297)}.md`;
    expect((await caught(s.read({ actor: 'owner', ref: longRef })) as OpError).code).toMatch(/NOT_FOUND|INVALID_INPUT/);
  });
});

describe('MemoryService reindex, audit and lifecycle', () => {
  it('reindex rebuilds the index and returns counts', async () => {
    const s = await open();
    const report = await s.reindex({ actor: 'owner' });
    expect(report.scanned).toBe(7);
    expect(report.skipped).toBeGreaterThanOrEqual(1); // the secret note
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toHaveLength(1);
  });

  it('every operation writes one audit entry that contains no query text and no note text', async () => {
    const s = await open();
    await s.search({ actor: 'chatgpt', query: 'borrowing' });
    await s.search({ actor: 'chatgpt', query: 'privatetext' });
    await s.read({ actor: 'chatgpt', ref: ID.rust });
    await caught(s.read({ actor: 'chatgpt', ref: ID.identity }));
    await caught(s.read({ actor: 'chatgpt', ref: ID.missing }));
    await caught(s.read({ actor: 'chatgpt', ref: '01-Identity/me.md' }));
    await caught(s.read({ actor: 'chatgpt', ref: '03-Knowledge/nope.md' }));
    await caught(s.read({ actor: 'chatgpt', ref: '../x.md' }));
    await caught(s.search({ actor: 'chatgpt', query: '' }));
    await s.reindex({ actor: 'owner' });
    await caught(s.read({ actor: 'mallory' as ActorId, ref: ID.rust }));

    const entries = auditEntries();
    expect(entries.map((e) => e.operation)).toEqual([
      'memory_search',
      'memory_search',
      'memory_read',
      'memory_read',
      'memory_read',
      'memory_read',
      'memory_read',
      'memory_read',
      'memory_search',
      'memory_reindex',
    ]);
    const strip = (e: Record<string, unknown>) => ({ ...e, ts: undefined });
    expect(entries[0]).toMatchObject({ agent: 'chatgpt', result: 'ok', detail: 'results=1' });
    expect(entries[1]).toMatchObject({ result: 'ok', detail: 'results=0' });
    expect(entries[2]).toMatchObject({ result: 'ok', path: '03-Knowledge/rust.md', noteId: ID.rust });
    // Hidden and missing reads are audited identically, so the log is not an oracle either.
    expect(strip(entries[3]!)).toEqual(strip(entries[4]!));
    expect(strip(entries[3]!)).toEqual(strip(entries[5]!));
    expect(strip(entries[3]!)).toEqual(strip(entries[6]!));
    expect(entries[3]).toMatchObject({ result: 'error', detail: 'not-found' });
    expect(entries[7]).toMatchObject({ result: 'denied' });
    expect(entries[8]).toMatchObject({ result: 'error', detail: 'invalid-input' });
    expect(entries[9]).toMatchObject({ agent: 'owner', result: 'ok' });

    const raw = auditText();
    for (const text of [...PRIVATE_TEXT, 'borrowing', 'Borrowing', 'ownership', 'lifetimes', '[', '…']) {
      expect(raw, text).not.toContain(text);
    }
  });

  it('a failing audit log does not fail a read or a search', async () => {
    fs.mkdirSync(state, { recursive: true });
    // A file where the audit folder should be: every append fails.
    fs.writeFileSync(path.join(state, 'audit'), 'not a folder');
    const s = await open();
    expect((await s.read({ actor: 'chatgpt', ref: ID.rust })).note.meta?.id).toBe(ID.rust);
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toHaveLength(1);
  });

  it('close is idempotent and creates the index under the state folder', async () => {
    const s = await open();
    await s.search({ actor: 'owner', query: 'x' });
    expect(fs.existsSync(path.join(state, 'index', 'search.sqlite'))).toBe(true);
    await s.close();
    await s.close();
    // The file is no longer held open (NTFS would refuse to delete it otherwise).
    fs.rmSync(path.join(state, 'index'), { recursive: true, force: true });
  });
});

describe('MemoryService fix round 1: side channels, policy and recovery', () => {
  function hiddenNotes(n: number, body: string): void {
    for (let i = 0; i < n; i++) {
      const hex = i.toString(16).padStart(12, '0');
      write(
        `01-Identity/hidden-${i}.md`,
        managed({ id: `mem-abcdef00-0000-4000-8000-${hex}`, type: 'identity', tier: 'canonical', status: 'approved', title: `H${i}`, body }),
      );
      write(`Loose ${i}.md`, `# Loose ${i}\n\n${body}\n`);
    }
  }

  it('an agent sees identical scores and order with and without hidden notes containing the terms', async () => {
    write('03-Knowledge/a.md', managed({ id: 'mem-a0000000-0000-4000-8000-000000000001', title: 'A', body: 'alphaterm alphaterm betaterm' }));
    write('03-Knowledge/b.md', managed({ id: 'mem-b0000000-0000-4000-8000-000000000002', title: 'B', body: 'alphaterm betaterm betaterm' }));
    const s = await open({ syncStaleMs: 0 });
    const before = await s.search({ actor: 'chatgpt', query: 'alphaterm betaterm' });
    const beforePrefix = await s.search({ actor: 'chatgpt', query: 'alphat' });
    expect(before.hits.map((h) => h.path).sort()).toEqual(['03-Knowledge/a.md', '03-Knowledge/b.md']);
    // Scores are positions, not raw bm25.
    expect(before.hits.map((h) => h.score)).toEqual([1, 1 / 2]);
    expect((await s.search({ actor: 'chatgpt', query: 'alphaterm', offset: 1 })).hits.map((h) => h.score)).toEqual([1 / 2]);

    // The owner adds many private and unmanaged notes that make 'betaterm' common and 'alphaterm' rare.
    hiddenNotes(12, 'betaterm betaterm betaterm');
    write('01-Identity/one.md', managed({ id: 'mem-c0000000-0000-4000-8000-000000000003', type: 'identity', tier: 'canonical', status: 'approved', title: 'C', body: 'alphaterm' }));
    const after = await s.search({ actor: 'chatgpt', query: 'alphaterm betaterm' });
    const afterPrefix = await s.search({ actor: 'chatgpt', query: 'alphat' });
    expect(after).toEqual(before);
    expect(afterPrefix).toEqual(beforePrefix);
    // The owner still sees everything.
    expect((await s.search({ actor: 'owner', query: 'betaterm', limit: 50 })).hits).toHaveLength(26);
  });

  it('a path read of a missing note and of a hidden note take the same lookups (no manifest scan)', async () => {
    const real = await createFtsProvider(path.join(state, 'index', 'search.sqlite'));
    providers.push(real);
    const calls: string[] = [];
    const spy: SearchProvider = {
      ...real,
      async manifest() {
        calls.push('manifest');
        return real.manifest();
      },
      async findByPath(p) {
        calls.push('findByPath');
        return real.findByPath(p);
      },
      async findById(id, o) {
        calls.push('findById');
        return real.findById(id, o);
      },
    };
    const s = await open({ provider: spy, syncStaleMs: 60_000 });
    await s.search({ actor: 'owner', query: 'x' });
    const traces: string[][] = [];
    for (const ref of ['01-Identity/me.md', '01-identity/ME.md', '03-Knowledge/nope.md', 'welcome.md']) {
      calls.length = 0;
      expect((await caught(s.read({ actor: 'chatgpt', ref })) as OpError).code).toBe('NOT_FOUND');
      traces.push([...calls]);
    }
    for (const t of traces) expect(t).toEqual(['findByPath']);
  });

  it('reindex is for the owner and the gateway only; agents get POLICY_DENIED, audited as denied without counts', async () => {
    const s = await open();
    for (const actor of ALL_AGENTS) {
      const err = await caught(s.reindex({ actor }));
      expect(err).toBeInstanceOf(OpError);
      expect((err as OpError).code).toBe('POLICY_DENIED');
    }
    expect((await s.reindex({ actor: 'gateway' })).scanned).toBe(7);
    const entries = auditEntries();
    expect(entries.slice(0, 5).every((e) => e.result === 'denied' && e.operation === 'memory_reindex')).toBe(true);
    expect(JSON.stringify(entries.slice(0, 5))).not.toMatch(/scanned|skipped/);
  });

  it('a note rewritten as private is gone from an agent search at once, without waiting for the stale interval', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toHaveLength(1);
    const abs = write(
      '03-Knowledge/rust.md',
      managed({ id: ID.rust, title: 'Rust ownership', body: 'Borrowing now private text', sensitivity: 'private' }),
    );
    touch(abs, 5);
    const res = await s.search({ actor: 'chatgpt', query: 'borrowing' });
    expect(res.hits).toEqual([]);
    expect(JSON.stringify(res)).not.toContain('private text');
    fs.rmSync(abs);
    expect((await s.search({ actor: 'owner', query: 'borrowing' })).hits).toEqual([]);
  });

  it('a call that fails during a recovery waits for the rebuild to finish before retrying', async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    let releaseRebuild!: () => void;
    const gateRebuild = new Promise<void>((r) => (releaseRebuild = r));
    const reals: SearchProvider[] = [];
    let searchCalls = 0;
    const s = await open({
      syncStaleMs: 60_000,
      openProvider: async (file) => {
        const real = await createFtsProvider(file);
        reals.push(real);
        const n = reals.length;
        return {
          ...real,
          async search(q) {
            if (n === 1 && ++searchCalls === 2) await gateA; // the second search on provider 1 waits
            return real.search(q);
          },
          async manifest() {
            if (n === 2) await gateRebuild; // the rebuild on provider 2 waits
            return real.manifest();
          },
        };
      },
    });
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toHaveLength(1);
    const a = s.search({ actor: 'chatgpt', query: 'borrowing' }); // parked on gateA
    await new Promise((r) => setTimeout(r, 20));
    await reals[0]!.close();
    // The rebuilt index starts empty, so a retry before the rebuild finishes would find nothing.
    const dbFile = path.join(state, 'index', 'search.sqlite');
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true });
    const b = s.search({ actor: 'chatgpt', query: 'borrowing' }); // fails, starts the recovery
    await new Promise((r) => setTimeout(r, 50));
    releaseA(); // a now fails on the closed provider while the rebuild is still parked
    await new Promise((r) => setTimeout(r, 50));
    releaseRebuild();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.hits.map((h) => h.path)).toEqual(['03-Knowledge/rust.md']);
    expect(rb.hits.map((h) => h.path)).toEqual(['03-Knowledge/rust.md']);
    expect(reals).toHaveLength(2);
  });

  it('a busy index is not rebuilt (generic error); a corrupt one is', async () => {
    let failWith: number | undefined;
    let opened = 0;
    const s = await open({
      syncStaleMs: 60_000,
      openProvider: async (file) => {
        const real = await createFtsProvider(file);
        opened++;
        providers.push(real);
        return {
          ...real,
          async search(q) {
            if (failWith !== undefined) {
              const errcode = failWith;
              failWith = undefined;
              throw new StorageError('READ_FAILED', `search index search failed at ${file}`, {
                cause: Object.assign(new Error('sqlite says no'), { errcode }),
              });
            }
            return real.search(q);
          },
        };
      },
    });
    await s.search({ actor: 'chatgpt', query: 'borrowing' });
    failWith = 5; // SQLITE_BUSY
    const err = await caught(s.search({ actor: 'chatgpt', query: 'borrowing' }));
    expect(err).toBeInstanceOf(StorageError);
    expect((err as Error).message).not.toContain(state);
    expect(opened).toBe(1);
    failWith = 11; // SQLITE_CORRUPT
    expect((await s.search({ actor: 'chatgpt', query: 'borrowing' })).hits).toHaveLength(1);
    expect(opened).toBe(2);
  });

  it('a hidden private twin with the same id does not hide the visible note', async () => {
    write(
      '01-Identity/aaa-twin.md',
      managed({ id: ID.rust, type: 'identity', tier: 'canonical', status: 'approved', title: 'Twin Zeta', body: 'privatetext' }),
    );
    const s = await open();
    const res = await s.read({ actor: 'chatgpt', ref: ID.rust });
    expect(res.note.path).toBe('03-Knowledge/rust.md');
  });

  it('the audited actor is the one the operation ran as, even with a getter that changes its answer', async () => {
    const s = await open();
    let reads = 0;
    const input = {
      ref: ID.identity,
      get actor() {
        reads++;
        return reads === 1 ? 'chatgpt' : 'owner';
      },
    };
    let outcome: string;
    try {
      const r = await s.read(input as never);
      outcome = `ok:${r.note.path}`;
    } catch (err) {
      outcome = `err:${(err as OpError).code}`;
    }
    const entry = auditEntries().at(-1)!;
    // Whatever actor was used, the audit must name the same one: chatgpt cannot read the private note.
    if (outcome.startsWith('ok')) expect(entry.agent).toBe('owner');
    else expect(entry.agent).toBe('chatgpt');
    expect(reads).toBe(1);
  });
});
