import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ActorId } from '../src/agents.js';
import { OpError } from '../src/ops/errors.js';
import { NOTE_ID_PATTERN } from '../src/ops/schemas.js';
import { createFtsProvider } from '../src/search/fts.js';
import type { SearchProvider } from '../src/search/types.js';
import { PathSecurityError } from '../src/security/vault-path.js';
import { StorageError } from '../src/storage/errors.js';
import { createVaultStore, type VaultStore } from '../src/storage/vault-store.js';
import {
  agentPath,
  auditEntries,
  auditText,
  caught,
  created,
  exists,
  ID,
  managed,
  open,
  opEntries,
  PRIVATE_BODY,
  providers,
  read,
  SECRET_BODY,
  snapshot,
  state,
  tmp,
  UNMANAGED_BODY,
  useServiceFixture,
  vault,
  write,
} from './helpers/service-fixture.js';

useServiceFixture();

describe('MemoryService create', () => {
  it('create writes a draft/auto note with generated id, agent, source and returns hash; it is immediately findable by search', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    // Warm the index (one sync), so the search below relies on indexPath, not on a fresh sync.
    await s.search({ actor: 'chatgpt', query: 'anything' });

    const r = created(
      await s.create({ actor: 'chatgpt', title: 'Rust borrow notes', type: 'knowledge', body: 'Ownership moves values. glimmerword', tags: ['rust'] }),
    );
    expect(r.id).toMatch(NOTE_ID_PATTERN);
    expect(r.path).toMatch(agentPath('03-Knowledge', 'Rust borrow notes'));
    expect(r.write.path).toBe(r.path);
    expect(r.write.noteId).toBe(r.id);

    const store = createVaultStore({ vaultPath: vault, statePath: state });
    const note = await store.readNote(r.path);
    expect(note.hash).toBe(r.hash);
    expect(note.meta).toMatchObject({
      id: r.id,
      type: 'knowledge',
      title: 'Rust borrow notes',
      status: 'draft',
      tier: 'auto',
      sensitivity: 'normal',
      created_by: 'chatgpt',
      updated_by: 'chatgpt',
      source: 'agent:chatgpt',
      tags: ['rust'],
    });
    expect(note.body).toBe('Ownership moves values. glimmerword');

    const hits = (await s.search({ actor: 'chatgpt', query: 'glimmerword' })).hits;
    expect(hits.map((h) => h.id)).toEqual([r.id]);
    expect((await s.read({ actor: 'chatgpt', ref: r.id })).note.hash).toBe(r.hash);
  });

  it('derives the folder from the type, honours source, subject and attribute, and puts agent notes in the agent folder', async () => {
    const s = await open();
    const p = created(await s.create({ actor: 'gemini', title: 'Yosai', type: 'project', body: 'project body' }));
    expect(p.path).toMatch(agentPath('02-Projects', 'Yosai'));
    const i = created(await s.create({ actor: 'gemini', title: 'Idea', type: 'inbox', body: 'inbox body' }));
    expect(i.path).toMatch(agentPath('06-Inbox', 'Idea'));
    const a = created(await s.create({ actor: 'gemini', title: 'Scratch', type: 'agent', body: 'agent body' }));
    expect(a.path).toMatch(agentPath('05-Agents/gemini', 'Scratch'));
    const k = created(
      await s.create({
        actor: 'gemini',
        title: 'Fact',
        type: 'knowledge',
        body: 'fact body',
        source: 'https://example.org/page',
        subject: 'owner',
        attribute: 'editor',
        sensitivity: 'private',
      }),
    );
    expect(read(k.path)).toContain('source: https://example.org/page');
    const meta = (await createVaultStore({ vaultPath: vault, statePath: state }).readNote(k.path)).meta;
    expect(meta).toMatchObject({ subject: 'owner', attribute: 'editor', sensitivity: 'private' });
  });

  it("create with a title like '../../.obsidian/evil' stays inside the allowed folder", async () => {
    const s = await open();
    for (const title of ['../../.obsidian/evil', 'CON', 'a/b', 'trailing dots...', 'a::$DATA']) {
      const r = created(await s.create({ actor: 'chatgpt', title, type: 'knowledge', body: `body for ${title}` }));
      expect(r.path.startsWith('03-Knowledge/'), title).toBe(true);
      expect(r.path.split('/'), title).toHaveLength(2);
      expect(exists(r.path), title).toBe(true);
    }
    expect(exists('.obsidian')).toBe(false);
    expect(exists('.git')).toBe(false);
    expect(fs.readdirSync(tmp).sort()).toEqual(['Yosai Memory', '_gateway-state']);
  });

  it('a folder outside the allowed area or with traversal is refused without echoing it, and nothing is written', async () => {
    const s = await open();
    const before = snapshot();
    const bad = ['../outside', '03-Knowledge/../../outside', '.obsidian', '03-Knowledge/.git', 'C:/Windows', '/abs', '\\\\server\\share', 'a:b', 'con', '03-Knowledge/x.'];
    for (const folder of bad) {
      const err = await caught(s.create({ actor: 'chatgpt', title: 'T', type: 'knowledge', body: 'b', folder }));
      expect(err, folder).toBeInstanceOf(OpError);
      expect(['INVALID_INPUT', 'POLICY_DENIED'], folder).toContain(err.code);
      expect(err.message, folder).not.toContain(folder);
    }
    // The owner is not bound by folder policy but still cannot leave the vault.
    for (const folder of ['../outside', '.obsidian', 'C:/Windows']) {
      const err = await caught(s.create({ actor: 'owner', title: 'T', type: 'knowledge', body: 'b', folder }));
      expect(err.code, folder).toBe('INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
    expect(fs.readdirSync(tmp).sort()).toEqual(['Yosai Memory', '_gateway-state']);
  });

  it('policy is checked on the canonical path: a mixed-case folder neither bypasses nor mis-routes it', async () => {
    const s = await open();
    const before = snapshot();
    for (const folder of ['01-identity', '01-IDENTITY/sub', '04-memory', '07-DECISIONS', '08-daily', '09-archive', '00-system', '99-meta', '05-agents/gemini', 'Random']) {
      const err = await caught(s.create({ actor: 'chatgpt', title: 'T', type: 'knowledge', body: `b ${folder}`, folder }));
      expect(err.code, folder).toBe('POLICY_DENIED');
    }
    expect(snapshot()).toEqual(before);

    // An allowed folder in another case lands in the folder as it is spelled on disk.
    const r = created(await s.create({ actor: 'chatgpt', title: 'Cased', type: 'knowledge', body: 'cased body', folder: '03-knowledge' }));
    expect(r.path).toMatch(agentPath('03-Knowledge', 'Cased'));
    const own = created(await s.create({ actor: 'chatgpt', title: 'Mine', type: 'agent', body: 'mine body', folder: '05-AGENTS/chatgpt/sub' }));
    expect(own.path).toMatch(agentPath('05-Agents/chatgpt/sub', 'Mine'));
    const sub = created(await s.create({ actor: 'chatgpt', title: 'Deep', type: 'knowledge', body: 'deep body', folder: '03-Knowledge/rust/borrowing' }));
    expect(sub.path).toMatch(agentPath('03-Knowledge/rust/borrowing', 'Deep'));
  });

  it('two notes with the same title in parallel get distinct paths and both exist', async () => {
    const s = await open();
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => s.create({ actor: 'owner', title: 'Same Title', type: 'knowledge', body: `parallel body ${n}` })),
    );
    const paths = results.map((r) => created(r).path);
    expect(new Set(paths).size).toBe(5);
    expect([...paths].sort()).toEqual([
      '03-Knowledge/Same Title (2).md',
      '03-Knowledge/Same Title (3).md',
      '03-Knowledge/Same Title (4).md',
      '03-Knowledge/Same Title (5).md',
      '03-Knowledge/Same Title.md',
    ]);
    for (const p of paths) expect(exists(p)).toBe(true);
    // A file that exists in another case counts as taken (NTFS is case-insensitive).
    if (process.platform === 'win32') {
      write('03-Knowledge/case clash.md', managed({ id: 'mem-44444444-4444-4444-8444-444444444444', title: 'x', body: 'clash' }));
      const r = created(await s.create({ actor: 'owner', title: 'CASE CLASH', type: 'knowledge', body: 'new clash body' }));
      expect(r.path).toBe('03-Knowledge/CASE CLASH (2).md');
    }
  });

  it('an agent asking for type identity/decision/memory/proposal/daily or tier canonical or status approved is refused (POLICY_DENIED / INVALID_INPUT)', async () => {
    const s = await open();
    const before = snapshot();
    const base = { actor: 'chatgpt' as ActorId, title: 'Escalate', body: 'escalation body' };
    for (const type of ['identity', 'decision', 'memory', 'proposal', 'daily', 'preference']) {
      const err = await caught(s.create({ ...base, type } as never));
      expect(err.code, type).toBe('INVALID_INPUT');
    }
    for (const extra of [{ tier: 'canonical' }, { status: 'approved' }, { id: 'mem-55555555-5555-4555-8555-555555555555' }, { created_by: 'owner' }]) {
      const err = await caught(s.create({ ...base, type: 'knowledge', ...extra } as never));
      expect(err.code, JSON.stringify(extra)).toBe('INVALID_INPUT');
    }
    const secret = await caught(s.create({ ...base, type: 'knowledge', sensitivity: 'secret' }));
    expect(secret.code).toBe('POLICY_DENIED');
    for (const folder of ['01-Identity', '04-Memory', '07-Decisions', '08-Daily']) {
      const err = await caught(s.create({ ...base, type: 'knowledge', folder }));
      expect(err.code, folder).toBe('POLICY_DENIED');
      expect(err.hint, folder).toBeDefined();
    }
    expect(snapshot()).toEqual(before);
    const denied = opEntries('memory_create').filter((e) => e.result === 'denied');
    expect(denied.length).toBeGreaterThanOrEqual(5);
    for (const e of denied) expect(e.detail).toBe('policy-denied');

    // The owner may write anywhere inside the vault (still draft/auto through create).
    const owner = created(await s.create({ actor: 'owner', title: 'Owner note', type: 'knowledge', body: 'owner body', folder: '01-Identity' }));
    expect(owner.path).toBe('01-Identity/Owner note.md');
  });

  it('exact duplicate body returns created:false with duplicateOf; force creates it', async () => {
    const s = await open();
    const first = created(await s.create({ actor: 'chatgpt', title: 'Original', type: 'knowledge', body: 'The Same   text\nhere.' }));
    const dup = await s.create({ actor: 'claude-code', title: 'Copy', type: 'inbox', body: '  the same text here.  ' });
    expect(dup).toEqual({ created: false, duplicateOf: { id: first.id, path: first.path } });
    expect(fs.readdirSync(path.join(vault, '06-Inbox'))).toEqual([]);
    expect(opEntries('memory_create').at(-1)).toMatchObject({ result: 'ok', detail: 'duplicate', path: first.path });

    const forced = created(await s.create({ actor: 'claude-code', title: 'Copy', type: 'inbox', body: 'the same text here.', force: true }));
    expect(forced.path).toMatch(agentPath('06-Inbox', 'Copy'));

    // Empty bodies never count as duplicates of each other.
    created(await s.create({ actor: 'chatgpt', title: 'Empty one', type: 'knowledge', body: '' }));
    created(await s.create({ actor: 'chatgpt', title: 'Empty two', type: 'knowledge', body: '  \n\t ' }));
  });

  it('a duplicate of a private note the agent cannot see is NOT reported as a duplicate', async () => {
    const s = await open();
    for (const [body, title] of [
      [PRIVATE_BODY, 'P copy'],
      [SECRET_BODY, 'S copy'],
      [UNMANAGED_BODY, 'U copy'],
    ] as const) {
      const r = await s.create({ actor: 'chatgpt', title, type: 'knowledge', body });
      expect(r.created, title).toBe(true);
      const text = JSON.stringify(r);
      for (const hidden of ['private.md', 'secret.md', 'Welcome.md', ID.priv, ID.secret]) expect(text).not.toContain(hidden);
    }
    // The owner is cleared for private notes and does see the duplicate (but never a secret one).
    const owner = await s.create({ actor: 'owner', title: 'Owner P copy', type: 'knowledge', body: PRIVATE_BODY });
    expect(owner.created).toBe(false);
    expect(auditText()).not.toContain('secret.md');
  });

  it('a duplicate is confirmed against the file on disk: a note made private since it was indexed is not reported', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    const first = created(await s.create({ actor: 'chatgpt', title: 'Becomes private', type: 'knowledge', body: 'turncoat body text' }));
    // The long stale interval means no sync runs before the duplicate check: the index row still says normal.
    const raw = read(first.path);
    expect(raw).toContain('sensitivity: normal');
    write(first.path, raw.replace('sensitivity: normal', 'sensitivity: private'));
    const r = await s.create({ actor: 'claude-code', title: 'Again', type: 'knowledge', body: 'turncoat body text' });
    expect(r.created).toBe(true);
    expect(JSON.stringify(r)).not.toContain(first.path);
  });

  it('create with a body over the limit is INVALID_INPUT; a 5-tag-of-60-chars input is INVALID_INPUT', async () => {
    const s = await open();
    const before = snapshot();
    const base = { actor: 'chatgpt' as ActorId, title: 'Big', type: 'knowledge' as const };
    const cases: Array<Record<string, unknown>> = [
      { ...base, body: 'q'.repeat(200_001) },
      { ...base, body: 'ok', tags: Array.from({ length: 5 }, (_, i) => `${i}${'t'.repeat(59)}`) },
      { ...base, body: 'ok', tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
      { ...base, body: 'ok', tags: ['has space'] },
      { ...base, body: 'ok', title: 'x'.repeat(201) },
      { ...base, body: 'ok', title: '   ' },
      { ...base, body: 'ok', title: 'line\nbreak' },
      { ...base, body: 'ok', folder: 'x'.repeat(300) },
      { ...base, body: 'ok', source: '' },
      { ...base, body: 'ok', force: 'yes' },
      { ...base, body: 42 },
    ];
    for (const input of cases) {
      const err = await caught(s.create(input as never));
      expect(err.code, JSON.stringify(input).slice(0, 80)).toBe('INVALID_INPUT');
      expect(err.message.length).toBeLessThan(300);
      expect(err.message).not.toContain('qqqq');
    }
    created(await s.create({ ...base, body: 'q'.repeat(200_000) }));
    created(await s.create({ ...base, title: 'Tags ok', body: 'ok tags', tags: Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(50, 'x')) }));
    expect(Object.keys(snapshot()).length).toBe(Object.keys(before).length + 2);
  });

  it('every create, capture and daily log is audited once, with no title or body text outside the path', async () => {
    const s = await open({ now: () => new Date(2026, 11, 6, 8, 30) });
    await s.create({ actor: 'chatgpt', title: 'Saffron Title', type: 'knowledge', body: 'bodyword-alpha content' });
    await s.create({ actor: 'chatgpt', title: 'Saffron Title', type: 'knowledge', body: 'bodyword-alpha content' }); // duplicate
    await caught(s.create({ actor: 'chatgpt', title: 'Denied Ochre', type: 'knowledge', body: 'bodyword-beta', folder: '01-Identity' }));
    await caught(s.create({ actor: 'chatgpt', title: 'Invalid Umber', type: 'knowledge', body: 'bodyword-gamma', tags: ['a b'] }));
    await s.capture({ actor: 'chatgpt', text: 'Capture Cobalt line\nbodyword-delta rest', project: 'yosai' });
    await s.dailyLog({ actor: 'chatgpt', entry: 'bodyword-epsilon daily' });

    expect(opEntries('memory_create').map((e) => [e.result, e.detail ?? null])).toEqual([
      ['ok', null],
      ['ok', 'duplicate'],
      ['denied', 'policy-denied'],
      ['error', 'invalid-input'],
    ]);
    expect(opEntries('memory_capture')).toHaveLength(1);
    expect(opEntries('memory_daily_log')).toHaveLength(1);
    // The store's own write entries carry the actor and the operation (they become the git trailers).
    expect(auditEntries().filter((e) => e.hashAfter !== undefined).map((e) => [e.agent, e.operation])).toEqual([
      ['chatgpt', 'memory_create'],
      ['chatgpt', 'memory_capture'],
      ['chatgpt', 'memory_daily_log'],
    ]);

    const raw = auditText();
    for (const word of ['bodyword', 'Ochre', 'Umber', 'content', 'rest'])expect(raw, word).not.toContain(word);
    for (const e of auditEntries()) {
      const { path: p, backup, ...rest } = e;
      void p;
      void backup;
      expect(JSON.stringify(rest)).not.toMatch(/Saffron|Cobalt/);
    }
  });

  it('an index failure (provider throws) does not fail the write and is audited', async () => {
    const real = await createFtsProvider(path.join(tmp, 'side index', 'search.sqlite'));
    providers.push(real);
    let failing = true;
    const flaky: SearchProvider = {
      ...real,
      search: (q) => real.search(q),
      list: (f) => real.list(f),
      findById: (id, o) => real.findById(id, o),
      findByPath: (p) => real.findByPath(p),
      findByContentHash: (h, o) => real.findByContentHash(h, o),
      upsert: async (n, b) => {
        if (failing && n.path.includes('Fragile')) throw new Error('disk full');
        return real.upsert(n, b);
      },
      remove: (p) => real.remove(p),
      manifest: () => real.manifest(),
      clear: () => real.clear(),
      close: () => real.close(),
    };
    const s = await open({ provider: flaky, syncStaleMs: 60_000 });
    const r = created(await s.create({ actor: 'chatgpt', title: 'Fragile', type: 'knowledge', body: 'fragileword text' }));
    expect(exists(r.path)).toBe(true);
    expect(opEntries('memory_create').at(-1)).toMatchObject({ result: 'ok', detail: 'index-stale', path: r.path, noteId: r.id });

    const c = created(await s.capture({ actor: 'chatgpt', text: 'Fragile capture text' }));
    expect(exists(c.path)).toBe(true);
    expect(opEntries('memory_capture').at(-1)).toMatchObject({ result: 'ok', detail: 'index-stale' });

    // The next sync repairs the index.
    failing = false;
    await s.reindex({ actor: 'owner' });
    expect((await s.search({ actor: 'chatgpt', query: 'fragileword' })).hits.map((h) => h.path)).toEqual([r.path]);
  });

  it('a junction that makes an allowed folder point at a protected one is judged by its target', async () => {
    fs.symlinkSync(path.join(vault, '01-Identity'), path.join(vault, '03-Knowledge', 'ref'), 'junction');
    fs.renameSync(path.join(vault, '08-Daily'), path.join(vault, 'daily-real'));
    fs.symlinkSync(path.join(vault, '01-Identity'), path.join(vault, '08-Daily'), 'junction');
    const s = await open({ now: () => new Date(2026, 11, 6, 10, 0) });
    const before = snapshot();
    const err = await caught(s.create({ actor: 'chatgpt', title: 'Sneaky', type: 'knowledge', body: 'sneaky body', folder: '03-Knowledge/ref' }));
    expect(err.code).toBe('POLICY_DENIED');
    expect(err.message).not.toContain('ref');
    const daily = await caught(s.dailyLog({ actor: 'chatgpt', entry: 'through the junction' }));
    expect(daily.code).toBe('POLICY_DENIED');
    expect(snapshot()).toEqual(before);
    expect(fs.readdirSync(path.join(vault, '01-Identity'))).toEqual([]);
  });
});

describe('MemoryService capture', () => {
  it('capture lands in 06-Inbox with agent and project tags and dedupes', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    const text = '\n\n   # A captured discovery that is longer than sixty characters for sure, yes\nDetails follow here.\n';
    const r = created(await s.capture({ actor: 'claude-code', text, project: 'yosai' }));
    expect(r.path.startsWith('06-Inbox/')).toBe(true);
    const meta = (await createVaultStore({ vaultPath: vault, statePath: state }).readNote(r.path)).meta!;
    expect(meta).toMatchObject({
      type: 'inbox',
      status: 'draft',
      tier: 'auto',
      source: 'capture:claude-code',
      created_by: 'claude-code',
      tags: ['agent:claude-code', 'project:yosai'],
    });
    expect(meta.title).toBe('A captured discovery that is longer than sixty characters fo');
    expect(Array.from(meta.title).length).toBeLessThanOrEqual(60);
    expect((await s.search({ actor: 'claude-code', query: 'captured discovery' })).hits.map((h) => h.id)).toEqual([r.id]);

    const again = await s.capture({ actor: 'chatgpt', text: text.toUpperCase() });
    expect(again).toEqual({ created: false, duplicateOf: { id: r.id, path: r.path } });
    const forced = created(await s.capture({ actor: 'chatgpt', text, force: true }));
    expect(forced.path).not.toBe(r.path);

    const noProject = created(await s.capture({ actor: 'gemini', text: 'quick thought' }));
    const m2 = (await createVaultStore({ vaultPath: vault, statePath: state }).readNote(noProject.path)).meta!;
    expect(m2.tags).toEqual(['agent:gemini']);
    expect(noProject.path).toMatch(agentPath('06-Inbox', 'quick thought'));
  });

  it('capture refuses empty text, oversized text and bad project names', async () => {
    const s = await open();
    for (const input of [
      { actor: 'chatgpt', text: '' },
      { actor: 'chatgpt', text: '  \n ' },
      { actor: 'chatgpt', text: 'x'.repeat(200_001) },
      { actor: 'chatgpt', text: 'ok', project: 'has/slash' },
      { actor: 'chatgpt', text: 'ok', project: 'p'.repeat(60) },
      { actor: 'chatgpt', text: 'ok', folder: '01-Identity' },
    ]) {
      expect((await caught(s.capture(input as never))).code).toBe('INVALID_INPUT');
    }
  });
});

describe('fix round 1', () => {
  /** A real store with some methods replaced. */
  function storeWith(over: Partial<VaultStore>): VaultStore {
    const real = createVaultStore({ vaultPath: vault, statePath: state });
    return {
      readNote: (p) => real.readNote(p),
      createNote: (p, i, b, c) => real.createNote(p, i, b, c),
      updateNote: (p, ch, h, c) => real.updateNote(p, ch, h, c),
      appendToNote: (p, t, c) => real.appendToNote(p, t, c),
      moveNote: (f, t, h, c) => real.moveNote(f, t, h, c),
      restoreNote: (p, r, h, c) => real.restoreNote(p, r, h, c),
      ...over,
    };
  }

  function expectNoLocalPaths(err: unknown): void {
    const e = err as Error & { cause?: unknown };
    const text = [e.message, String(e.cause ?? ''), JSON.stringify(e), JSON.stringify(Object.getOwnPropertyNames(e))].join('\n');
    for (const p of [vault, state, tmp, vault.replace(/\\/g, '/'), 'Yosai Memory']) expect(text).not.toContain(p);
    expect(e.cause).toBeUndefined();
  }

  function expectAuditFreeOfLocalPaths(): void {
    const raw = auditText();
    for (const p of [vault, state, tmp, JSON.stringify(vault).slice(1, -1), 'Yosai Memory']) expect(raw).not.toContain(p);
  }

  it('an agent file name always carries a random suffix, so a hidden file with the same name changes nothing', async () => {
    write('03-Knowledge/Clash P.md', managed({ id: 'mem-77777777-7777-4777-8777-777777777777', title: 'p', body: 'p body', sensitivity: 'private' }));
    write('03-Knowledge/Clash S.md', managed({ id: 'mem-88888888-8888-4888-8888-888888888888', title: 's', body: 's body', sensitivity: 'secret' }));
    write('03-Knowledge/Clash U.md', 'unmanaged clash\n');
    const s = await open();
    const paths: string[] = [];
    for (const t of ['P', 'S', 'U', 'N']) {
      const r = created(await s.create({ actor: 'chatgpt', title: `Clash ${t}`, type: 'knowledge', body: `new ${t} body` }));
      expect(r.path).toMatch(agentPath('03-Knowledge', `Clash ${t}`));
      paths.push(r.path);
    }
    // Same shape whether or not something was there; never the plain name or a counter.
    expect(paths.some((p) => /\(\d\)\.md$|Clash [PSUN]\.md$/.test(p))).toBe(false);
    // The owner and the gateway keep clean names with counters.
    expect(created(await s.create({ actor: 'owner', title: 'Clash P', type: 'knowledge', body: 'owner p' })).path).toBe('03-Knowledge/Clash P (2).md');
    expect(created(await s.create({ actor: 'gateway', title: 'Fresh', type: 'knowledge', body: 'gw' })).path).toBe('03-Knowledge/Fresh.md');
  });

  it('an agent name collision is retried with a new suffix', async () => {
    const tried: string[] = [];
    const real = createVaultStore({ vaultPath: vault, statePath: state });
    const s = await open({
      store: storeWith({
        createNote: async (p, i, b, c) => {
          tried.push(p);
          if (tried.length === 1) throw new StorageError('ALREADY_EXISTS', `Note "${p}" already exists`);
          return real.createNote(p, i, b, c);
        },
      }),
    });
    const r = created(await s.create({ actor: 'chatgpt', title: 'Retry me', type: 'knowledge', body: 'retry body' }));
    expect(tried).toHaveLength(2);
    expect(tried[0]).not.toBe(tried[1]);
    for (const p of tried) expect(p).toMatch(agentPath('03-Knowledge', 'Retry me'));
    expect(r.path).toBe(tried[1]);
  });

  it('five lost races end in a generic ALREADY_EXISTS without a path, for agents and the owner', async () => {
    let attempts = 0;
    const s = await open({
      store: storeWith({
        createNote: async () => {
          attempts++;
          throw new StorageError('ALREADY_EXISTS', `Note "${vault}\\03-Knowledge\\x.md" already exists`);
        },
      }),
    });
    for (const actor of ['chatgpt', 'owner'] as const) {
      attempts = 0;
      const err = await caught(s.create({ actor, title: 'Busy', type: 'knowledge', body: `busy ${actor}` }));
      expect(err).toBeInstanceOf(StorageError);
      expect(err.code).toBe('ALREADY_EXISTS');
      expect(attempts).toBe(5);
      expect(err.message).not.toContain('03-Knowledge');
      expectNoLocalPaths(err);
    }
    expectAuditFreeOfLocalPaths();
  });

  it('a path check that keeps failing is INVALID_INPUT after bounded retries (create and dailyLog)', async () => {
    let attempts = 0;
    let reads = 0;
    const s = await open({
      now: () => new Date(2026, 7, 1, 1, 1),
      store: storeWith({
        createNote: async () => {
          attempts++;
          throw new PathSecurityError('ESCAPES_VAULT', 'path goes through an unresolvable link');
        },
        readNote: async () => {
          reads++;
          throw new PathSecurityError('ESCAPES_VAULT', 'path goes through an unresolvable link');
        },
      }),
    });
    const err = await caught(s.create({ actor: 'chatgpt', title: 'Linky', type: 'knowledge', body: 'linky' }));
    expect(err.code).toBe('INVALID_INPUT');
    expect(attempts).toBe(5);
    const daily = await caught(s.dailyLog({ actor: 'chatgpt', entry: 'linky' }));
    expect(daily.code).toBe('INVALID_INPUT');
    expect(reads).toBe(3);
  });

  it('storage errors leave the service with their code but no local paths, messages or causes', async () => {
    const boom = (): never => {
      throw new StorageError('WRITE_FAILED', `failed at ${vault}\\x and ${state}\\locks`, { cause: new Error(`inner ${vault}`) });
    };
    const s = await open({
      now: () => new Date(2026, 7, 2, 1, 1),
      store: storeWith({ createNote: async () => boom(), appendToNote: async () => boom() }),
    });
    for (const call of [
      () => s.create({ actor: 'chatgpt', title: 'W', type: 'knowledge', body: 'w body' }),
      () => s.capture({ actor: 'chatgpt', text: 'w capture' }),
      () => s.dailyLog({ actor: 'chatgpt', entry: 'w entry' }),
    ]) {
      const err = await caught(call());
      expect(err).toBeInstanceOf(StorageError);
      expect(err.code).toBe('WRITE_FAILED');
      expect(err.message).toBe('storage operation failed');
      expectNoLocalPaths(err);
    }
    write('08-Daily/2026-08-02.md', managed({ id: 'mem-99999999-9999-4999-8999-999999999999', type: 'daily', title: 'd', body: 'day' }));
    const append = await caught(s.dailyLog({ actor: 'chatgpt', entry: 'w entry' }));
    expect(append.code).toBe('WRITE_FAILED');
    expectNoLocalPaths(append);
    expectAuditFreeOfLocalPaths();
  });

  it('read and search sanitise storage and provider errors too', async () => {
    const real = await createFtsProvider(path.join(tmp, 'side index', 'search.sqlite'));
    providers.push(real);
    let failSearch = false;
    const provider: SearchProvider = {
      ...real,
      search: async (q) => {
        if (failSearch) throw new StorageError('READ_FAILED', `index at ${state}\\index broke`);
        return real.search(q);
      },
      list: (f) => real.list(f),
      findById: (id, o) => real.findById(id, o),
      findByPath: (p) => real.findByPath(p),
      findByContentHash: (h, o) => real.findByContentHash(h, o),
      upsert: (n, b) => real.upsert(n, b),
      remove: (p) => real.remove(p),
      manifest: () => real.manifest(),
      clear: () => real.clear(),
      close: () => real.close(),
    };
    let failRead = false;
    const realStore = createVaultStore({ vaultPath: vault, statePath: state });
    const s = await open({
      provider,
      store: storeWith({
        readNote: async (p) => {
          if (failRead) throw new StorageError('READ_FAILED', `cannot read ${vault}\\${p}`);
          return realStore.readNote(p);
        },
      }),
    });
    const r = created(await s.create({ actor: 'chatgpt', title: 'Readable', type: 'knowledge', body: 'readable body' }));
    failRead = true;
    const readErr = await caught(s.read({ actor: 'chatgpt', ref: r.id }));
    expect(readErr.code).toBe('READ_FAILED');
    expect(readErr.message).toBe('storage operation failed');
    expectNoLocalPaths(readErr);
    failSearch = true;
    const searchErr = await caught(s.search({ actor: 'chatgpt', query: 'readable' }));
    expect(searchErr.code).toBe('READ_FAILED');
    expectNoLocalPaths(searchErr);
    expectAuditFreeOfLocalPaths();
  });

  it('a folder where the daily note should be gives a generic NOT_A_NOTE_PATH-style error without paths', async () => {
    fs.mkdirSync(path.join(vault, '08-Daily', '2026-08-03.md'), { recursive: true });
    const s = await open({ now: () => new Date(2026, 7, 3, 1, 1) });
    const err = await caught(s.dailyLog({ actor: 'chatgpt', entry: 'into a folder' }));
    expect(err).toBeInstanceOf(StorageError);
    expect(err.message).toBe('storage operation failed');
    expectNoLocalPaths(err);
    expect(err.message).not.toContain('08-Daily');
  });

  it('values containing the word sensitivity are refused in tags, subject and attribute for every actor', async () => {
    const s = await open();
    for (const actor of ['chatgpt', 'owner'] as const) {
      for (const extra of [
        { tags: ['sensitivity:secret'] },
        { tags: ['ok', 'SENSITIVITY'] },
        { subject: 'my Sensitivity' },
        { attribute: 'x, sensitivity: secret' },
      ]) {
        const err = await caught(s.create({ actor, title: 'Sens', type: 'knowledge', body: 'sens body', ...extra }));
        expect(err.code, JSON.stringify(extra)).toBe('INVALID_INPUT');
      }
    }
    created(await s.create({ actor: 'chatgpt', title: 'Sensitive topic', type: 'knowledge', body: 'title may say sensitivity' }));
  });

  it('folders may be at most 5 levels below their area', async () => {
    const s = await open();
    created(await s.create({ actor: 'chatgpt', title: 'Deep5', type: 'knowledge', body: 'd5', folder: '03-Knowledge/a/b/c/d/e' }));
    created(await s.create({ actor: 'chatgpt', title: 'Own5', type: 'agent', body: 'o5', folder: '05-Agents/chatgpt/a/b/c/d/e' }));
    for (const folder of ['03-Knowledge/a/b/c/d/e/f', '05-Agents/chatgpt/a/b/c/d/e/f']) {
      expect((await caught(s.create({ actor: 'chatgpt', title: 'Deep6', type: 'knowledge', body: 'd6', folder }))).code).toBe('INVALID_INPUT');
    }
    expect((await caught(s.create({ actor: 'owner', title: 'Deep6', type: 'knowledge', body: 'd6', folder: 'x/a/b/c/d/e/f' }))).code).toBe(
      'INVALID_INPUT',
    );
  });

  it('line and paragraph separators, NEL and BOM are refused in single-line values and daily entries', async () => {
    const s = await open();
    const base = { actor: 'chatgpt' as ActorId, title: 'T', type: 'knowledge' as const, body: 'b' };
    for (const bad of ['\u2028', '\u2029', '\u0085', '\ufeff']) {
      for (const input of [
        { ...base, title: `a${bad}b` },
        { ...base, source: `src${bad}x` },
        { ...base, tags: [`t${bad}`] },
      ]) {
        expect((await caught(s.create(input))).code, JSON.stringify(input)).toBe('INVALID_INPUT');
      }
      expect((await caught(s.dailyLog({ actor: 'chatgpt', entry: `a${bad}b` }))).code).toBe('INVALID_INPUT');
    }
  });

  it('capture projects must start with a letter or digit and contain only letters, digits, _, . and -', async () => {
    const s = await open();
    for (const project of ['-x', '.x', 'a..b', 'a/b', '_x', ' x', 'a:b', 'a b', 'a  b', 'ab ', 'p'.repeat(43)]) {
      expect((await caught(s.capture({ actor: 'chatgpt', text: `p ${project}`, project }))).code, project).toBe('INVALID_INPUT');
    }
    const r = created(await s.capture({ actor: 'chatgpt', text: 'proj ok', project: 'Yosai_core-2.0' }));
    const meta = (await createVaultStore({ vaultPath: vault, statePath: state }).readNote(r.path)).meta!;
    expect(meta.tags).toContain('project:Yosai_core-2.0');
  });
});

describe('fix round 2', () => {
  it('the word sensitivity is refused in create titles and sources; capture neutralises it in the derived title', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    for (const extra of [{ title: 'a, sensitivity: x' }, { title: '{sensitivity: x} foo' }, { source: 'x, sensitivity: y' }]) {
      const err = await caught(s.create({ actor: 'owner', title: 'T', type: 'knowledge', body: 'b', ...extra }));
      expect(err.code, JSON.stringify(extra)).toBe('INVALID_INPUT');
    }
    const r = created(await s.capture({ actor: 'chatgpt', text: 'foo, Sensitivity: y\nbody quokkaword', project: 'sensitivity' }));
    const note = await createVaultStore({ vaultPath: vault, statePath: state }).readNote(r.path);
    expect(note.meta!.title).toBe('foo, Sens-itivity: y');
    expect(note.meta!.tags).toContain('project:sens-itivity');
    expect(note.body).toContain('foo, Sensitivity: y');
    expect((await s.search({ actor: 'chatgpt', query: 'quokkaword' })).hits.map((h) => h.path)).toEqual([r.path]);
  });

  it('folder segments follow the slug rules: a letter or digit, no edge spaces or dots, nothing invisible', async () => {
    const s = await open();
    const before = snapshot();
    for (const seg of ['\u200b', '\u3164', ' a', 'a ', '.a', 'a.', '--', '()', '\u200ba\u200b']) {
      for (const actor of ['chatgpt', 'owner'] as const) {
        const err = await caught(s.create({ actor, title: 'T', type: 'knowledge', body: `b ${seg}`, folder: `03-Knowledge/${seg}` }));
        expect(err.code, JSON.stringify(seg)).toBe('INVALID_INPUT');
      }
    }
    expect(snapshot()).toEqual(before);
    created(await s.create({ actor: 'chatgpt', title: 'Fine', type: 'knowledge', body: 'fine', folder: '03-Knowledge/Rust (2026)_v-1.5' }));
  });
});
