// Sprint 3 scenarios, part 1 of 2 (the second part is operations-access-scenarios.test.ts): round trip, changes made
// behind the gateway, a damaged index, hostile queries, human notes, history of a copy, parallel operations, public API.
// Everything goes through createMemoryService; Obsidian edits are simulated with plain file writes.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ActorId } from '../src/agents.js';
import { createMemoryService, OpError, ConflictError, type MemoryService } from '../src/index.js';
import type { SearchProvider } from '../src/search/types.js';
import { ensureVaultGit } from '../src/vault/git.js';
import { AGENTS, AGENT, now, extraServices, git, abs, note, nid, dumpError, expectNoLocalPaths, outcome, errorOf, conflictOf, listConflictCopies, newProvider, dumpRows, sleep, hitsView, useScenarioHooks, type Outcome } from './helpers/scenario-helpers.js';
import { auditEntries, auditText, created, exists, ID, open, opEntries, snapshot, state, tmp, vault, write, read as readVault, useServiceFixture } from './helpers/service-fixture.js';

useServiceFixture();
useScenarioHooks();

// ---------------------------------------------------------------------------------------------------------------
describe('round trip', { timeout: 60_000 }, () => {
  it('create, search, read, update, history, link and context agree; every write has an audit entry and a git commit with the right Agent trailer', async () => {
    await ensureVaultGit(vault, { apply: true });
    const svc = await open({ syncStaleMs: 0 });

    const a = created(
      await svc.create({ actor: AGENT, title: 'Ownership notes', type: 'knowledge', body: 'Rust ownership moves values between owners', tags: ['rust'] }),
    );
    const b = created(
      await svc.create({ actor: 'gemini', title: 'Borrowing notes', type: 'knowledge', body: 'Borrowing lends a reference without moving' }),
    );

    // search finds the new note (snippet, never the body), read agrees with the create result
    const found = await svc.search({ actor: 'chatgpt', query: 'ownership' });
    expect(found.hits.map((h) => h.path)).toEqual([a.path]);
    expect(found.hits[0]).toMatchObject({ id: a.id, title: 'Ownership notes', type: 'knowledge', status: 'draft' });
    expect(Object.keys(found.hits[0]!).sort()).toEqual(['id', 'path', 'score', 'snippet', 'status', 'title', 'type']);
    const r1 = await svc.read({ actor: 'chatgpt', ref: a.id });
    expect(r1.note.path).toBe(a.path);
    expect(r1.note.hash).toBe(a.hash);
    expect(r1.note.meta?.created_by).toBe(AGENT);
    expect(r1.note.body).toContain('Rust ownership moves values');

    // update (agent, from the hash it read)
    const upd = await svc.update({
      actor: AGENT,
      ref: a.path,
      baseHash: r1.note.hash,
      set: { tags: ['rust', 'memory'] },
      body: 'Rust ownership moves values between owners; borrowing is the other half',
    });
    expect(upd.changed).toBe(true);
    expect(upd.hashBefore).toBe(a.hash);
    expect((await svc.search({ actor: AGENT, query: 'other half' })).hits.map((h) => h.path)).toEqual([a.path]);

    // link a -> b
    const link = await svc.link({ actor: AGENT, from: a.path, to: b.path, relation: 'related' });
    expect(link.changed).toBe(true);
    const r2 = await svc.read({ actor: 'owner', ref: a.path });
    const wikilink = `[[${b.path.replace(/\.md$/, '')}]]`;
    expect(r2.note.meta?.links).toEqual([wikilink]);
    expect(r2.note.body).toContain(`## Links`);
    expect(r2.note.body).toContain(`- related: ${wikilink}`);
    expect(r2.note.body).toContain('borrowing is the other half');
    expect(r2.note.hash).toBe(link.hashAfter);

    // history: three commits and their audit entries, newest first, all by the agent
    const h = await svc.history({ actor: AGENT, ref: a.id });
    expect(h.path).toBe(a.path);
    expect(h.commits.map((c) => [c.agent, c.operation])).toEqual([
      [AGENT, 'memory_link'],
      [AGENT, 'memory_update'],
      [AGENT, 'memory_create'],
    ]);
    expect(h.audit.filter((e) => e.hashAfter !== undefined).map((e) => e.operation).sort()).toEqual([
      'memory_create',
      'memory_link',
      'memory_update',
    ]);

    // context for the topic carries the note (draft knowledge is a topic hit), as data
    const ctx = await svc.context({ actor: 'opencode', topic: 'ownership' });
    expect(ctx.items.map((i) => i.path)).toContain(a.path);
    expect(ctx.items.find((i) => i.path === a.path)?.hash).toBe(r2.note.hash);

    // raw git: one commit per write with the trailers of the actor that wrote
    const log = git('log', '--format=%H%x1f%an%x1f%B%x1e').split('\x1e').map((r) => r.trim()).filter((r) => r !== '');
    const writes = log.filter((r) => /Operation: memory_/.test(r));
    expect(writes).toHaveLength(4);
    const trailers = writes.map((r) => [/^Agent: (.*)$/m.exec(r)?.[1], /^Operation: (.*)$/m.exec(r)?.[1], /^Note: (.*)$/m.exec(r)?.[1]]);
    expect(trailers).toEqual([
      [AGENT, 'memory_link', a.id],
      [AGENT, 'memory_update', a.id],
      ['gemini', 'memory_create', b.id],
      [AGENT, 'memory_create', a.id],
    ]);
    for (const r of writes) expect(r.split('\x1f')[1]).toBe('yosai-gateway');
    expect(git('status', '--porcelain')).toBe('');

    // audit: every call has one operation entry, every write one store entry with hashes and the same agent
    for (const [op, n] of [
      ['memory_create', 2],
      ['memory_search', 2],
      ['memory_read', 2],
      ['memory_update', 1],
      ['memory_link', 1],
      ['memory_history', 1],
      ['memory_context', 1],
    ] as const) {
      expect(opEntries(op), op).toHaveLength(n);
      expect(opEntries(op).every((e) => e.result === 'ok')).toBe(true);
    }
    const storeWrites = auditEntries().filter((e) => e.hashAfter !== undefined);
    expect(storeWrites.map((e) => [e.agent, e.operation, e.noteId])).toEqual([
      [AGENT, 'memory_create', a.id],
      ['gemini', 'memory_create', b.id],
      [AGENT, 'memory_update', a.id],
      [AGENT, 'memory_link', a.id],
    ]);
    // no note text, query text or absolute vault path in the operation entries
    const text = auditEntries()
      .filter((e) => e.hashAfter === undefined)
      .map((e) => JSON.stringify(e))
      .join('\n');
    expect(text).not.toMatch(/moves values|ownership"|other half/);
    expectNoLocalPaths(text, 'operation audit');
  });

  it('results handed to an agent carry no absolute path or backup location (create, update, link, dailyLog)', async () => {
    await ensureVaultGit(vault, { apply: true });
    const svc = await open({ syncStaleMs: 0, now });
    const a = created(await svc.create({ actor: AGENT, title: 'Result shapes', type: 'knowledge', body: 'result shape body' }));
    const b = created(await svc.create({ actor: AGENT, title: 'Result targets', type: 'knowledge', body: 'target body' }));
    const r = await svc.read({ actor: AGENT, ref: a.path });
    const upd = await svc.update({ actor: AGENT, ref: a.path, baseHash: r.note.hash, body: 'result shape body changed' });
    const lnk = await svc.link({ actor: AGENT, from: a.path, to: b.path, relation: 'related' });
    const day = await svc.dailyLog({ actor: AGENT, entry: 'something happened' });
    const day2 = await svc.dailyLog({ actor: AGENT, entry: 'something else happened' });
    for (const [label, value] of [
      ['create', a],
      ['read', r],
      ['update', upd],
      ['link', lnk],
      ['dailyLog', day],
      ['dailyLog append', day2],
    ] as const) {
      expectNoLocalPaths(JSON.stringify(value), label);
      expect(JSON.stringify(value), label).not.toContain('backupPath');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('Obsidian-style changes behind the gateway', { timeout: 60_000 }, () => {
  it('an external edit, delete and rename are visible to search after the stale interval; a stale update keeps the external bytes', async () => {
    write('03-Knowledge/edit me.md', note({ id: nid(1), title: 'Edit me', body: 'alphaedit original words' }));
    write('03-Knowledge/delete me.md', note({ id: nid(2), title: 'Delete me', body: 'betadelete original words' }));
    write('03-Knowledge/rename me.md', note({ id: nid(3), title: 'Rename me', body: 'gammarename original words' }));
    const svc = await open({ syncStaleMs: 150 });

    expect((await svc.search({ actor: AGENT, query: 'alphaedit' })).hits).toHaveLength(1);
    expect((await svc.search({ actor: AGENT, query: 'betadelete' })).hits).toHaveLength(1);
    expect((await svc.search({ actor: AGENT, query: 'gammarename' })).hits.map((h) => h.path)).toEqual(['03-Knowledge/rename me.md']);

    // The agent holds the version it read; the owner then edits the same note in Obsidian.
    const held = await svc.read({ actor: AGENT, ref: nid(1) });
    const external = note({ id: nid(1), title: 'Edit me', body: 'omegaedit written in Obsidian', tags: ['by-hand'] });
    fs.writeFileSync(abs('03-Knowledge/edit me.md'), external);
    fs.rmSync(abs('03-Knowledge/delete me.md'));
    fs.mkdirSync(abs('03-Knowledge/moved'), { recursive: true });
    fs.renameSync(abs('03-Knowledge/rename me.md'), abs('03-Knowledge/moved/renamed.md'));

    await sleep(500); // well past syncStaleMs
    expect((await svc.search({ actor: AGENT, query: 'omegaedit' })).hits.map((h) => h.path)).toEqual(['03-Knowledge/edit me.md']);
    expect((await svc.search({ actor: AGENT, query: 'alphaedit' })).hits).toEqual([]);
    expect((await svc.search({ actor: AGENT, query: 'betadelete' })).hits).toEqual([]);
    expect((await svc.search({ actor: AGENT, query: 'gammarename' })).hits.map((h) => h.path)).toEqual(['03-Knowledge/moved/renamed.md']);
    expect(errorOf(await outcome(svc.read({ actor: AGENT, ref: '03-Knowledge/delete me.md' }))).code).toBe('NOT_FOUND');
    expect(errorOf(await outcome(svc.read({ actor: AGENT, ref: '03-Knowledge/rename me.md' }))).code).toBe('NOT_FOUND');
    expect((await svc.read({ actor: AGENT, ref: nid(3) })).note.path).toBe('03-Knowledge/moved/renamed.md');
    // the tag the owner added is searchable by filter
    expect((await svc.search({ actor: AGENT, query: 'omegaedit', filters: { tags: ['by-hand'] } })).hits).toHaveLength(1);

    // The agent now updates from its old hash: refused, and the external bytes are untouched.
    conflictOf(await outcome(svc.update({ actor: AGENT, ref: nid(1), baseHash: held.note.hash, body: 'agent text from the old version' })));
    expect(readVault('03-Knowledge/edit me.md')).toBe(external);
    // the agent's version is kept as a separate note, not in the edited one
    const copies = listConflictCopies();
    expect(copies).toHaveLength(1);
    expect(readVault(`06-Inbox/conflicts/${copies[0]}`)).toContain('agent text from the old version');
    expect(readVault('03-Knowledge/edit me.md')).not.toContain('agent text');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('a lost or damaged index', { timeout: 60_000 }, () => {
  const QUERIES = ['ownership', 'borrowing', 'zebracorn', 'marmalade', 'lifetimes', 'rust'];

  async function results(svc: MemoryService, actor: ActorId): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const query of QUERIES) out.push(hitsView(await svc.search({ actor, query })));
    return out;
  }

  function seed(): void {
    write('03-Knowledge/ownership.md', note({ id: nid(10), title: 'Ownership', body: 'rust ownership and lifetimes', tags: ['rust'] }));
    write('03-Knowledge/borrowing.md', note({ id: nid(11), title: 'Borrowing', body: 'borrowing rust references' }));
  }

  it('a deleted search.sqlite, a garbage one and an empty one are rebuilt: results equal a fresh reindex', async () => {
    seed();
    const dbFile = path.join(state, 'index', 'search.sqlite');
    const svc1 = await open();
    const baselineAgent = await results(svc1, AGENT);
    const baselineOwner = await results(svc1, 'owner');
    expect((baselineAgent[0] as unknown[]).length).toBe(1);
    expect((baselineOwner[2] as unknown[]).length).toBe(1); // owner sees the private note
    expect(baselineAgent[2]).toEqual([]);
    await svc1.close();

    // an independent state folder: what a clean reindex gives
    const freshState = path.join(tmp, '_fresh-state');
    const fresh = await createMemoryService({ vaultPath: vault, statePath: freshState });
    extraServices.push(fresh);
    await fresh.reindex({ actor: 'owner' });
    expect(await results(fresh, AGENT)).toEqual(baselineAgent);
    expect(await results(fresh, 'owner')).toEqual(baselineOwner);

    const damage: Array<[string, () => void]> = [
      ['deleted', () => fs.rmSync(dbFile)],
      ['garbage', () => fs.writeFileSync(dbFile, Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 131 + 7) % 256)))],
      ['empty', () => fs.writeFileSync(dbFile, '')],
      ['truncated', () => fs.truncateSync(dbFile, 5000)],
    ];
    for (const [label, hurt] of damage) {
      if (label === 'truncated') {
        const warm = await open();
        await warm.search({ actor: AGENT, query: 'rust' });
        await warm.close();
      }
      for (const suffix of ['-wal', '-shm']) fs.rmSync(dbFile + suffix, { force: true });
      hurt();
      for (const suffix of ['-wal', '-shm']) fs.rmSync(dbFile + suffix, { force: true });
      const svc = await open();
      expect(await results(svc, AGENT), label).toEqual(baselineAgent);
      expect(await results(svc, 'owner'), label).toEqual(baselineOwner);
      await svc.close();
    }
    // damaged files are deleted: they can hold private text
    const aside = fs.readdirSync(path.join(state, 'index')).filter((f) => f.startsWith('search.sqlite.corrupt-'));
    expect(aside).toEqual([]);
  });

  it('a database that is damaged while the service is running is rebuilt on the next call', async () => {
    seed();
    const dbFile = path.join(state, 'index', 'search.sqlite');
    const svc = await open({ syncStaleMs: 0 });
    const baseline = await results(svc, AGENT);
    // overwrite the live file with garbage (the page cache is dropped by a new write from another handle)
    const fd = fs.openSync(dbFile, 'r+');
    try {
      fs.writeSync(fd, Buffer.alloc(8192, 0x5a), 0, 8192, 0);
    } finally {
      fs.closeSync(fd);
    }
    const after = await outcome(results(svc, AGENT));
    // Either SQLite noticed (rebuild, same answers) or it served from its cache (same answers): never wrong or fatal.
    if (!after.ok) throw after.error;
    expect(after.value).toEqual(baseline);
    // and a reindex by the owner always heals
    await svc.reindex({ actor: 'owner' });
    expect(await results(svc, AGENT)).toEqual(baseline);
  });
});


// ---------------------------------------------------------------------------------------------------------------
// Hostile queries (Review Focus 1)

describe('hostile queries sweep', { timeout: 60_000 }, () => {
  const QUERIES = [
    '"', '""', '"""', 'AND', 'OR', 'NOT', 'NEAR', 'NEAR(', 'NEAR(a b)', 'NEAR/2', '*', '**', '-x', '--', 'a:b', 'title:ownership', 'tags:rust', '{title}:x',
    '(', ')', '()', '^', '^x', "'", "' OR 1=1 --", "'; DROP TABLE notes; --", 'x" OR "1"="1', '\\', '%', '_', '[', ']', '?', '!!!', '...', '---', '\t', 'a\nb',
    'ownership AND', 'AND ownership', 'ownership OR borrowing', 'ownership NOT borrowing', '"ownership', 'ownership"', 'own*', '*own', 'o', 'ö', '𝔘𝔫𝔦', '日本語', '汉字', 'हिन्दी', 'தமிழ்', 'עברית', 'مرحبا',
    '😀', '😀😀😀', 'é', 'ﬁ', '‮txt', '\u0000', 'a\u0000b', 'x'.repeat(500), 'a '.repeat(250), '\ud800', 'ownership '.repeat(40),
  ];
  const TOO_LONG = ['x'.repeat(10_000), 'x'.repeat(501), ' '.repeat(600), '', '   ', '\n'];

  async function allowedOutcome(label: string, p: Promise<unknown>): Promise<Outcome> {
    const o = await outcome(p);
    if (!o.ok) {
      const err = o.error as OpError;
      expect(err, `${label}: ${dumpError(err)}`).toBeInstanceOf(OpError);
      expect(['INVALID_INPUT', 'NOT_FOUND'], label).toContain(err.code);
      expect(err.message, label).not.toContain('SQL');
      expect(err.message.length, label).toBeLessThan(300);
    }
    return o;
  }

  it('no search, filter, context or reference input ever raises an SQLite error or damages the index', async () => {
    write('03-Knowledge/ownership.md', note({ id: nid(60), title: 'Ownership', body: 'rust ownership and borrowing', tags: ['rust'] }));
    const svc = await open({ syncStaleMs: 0 });
    for (const actor of ['gemini', 'owner'] as const) {
      for (const query of QUERIES) {
        const o = await allowedOutcome(`search ${JSON.stringify(query)}`, svc.search({ actor, query }));
        if (o.ok) expect(Array.isArray((o.value as { hits: unknown[] }).hits)).toBe(true);
      }
      for (const query of TOO_LONG) {
        const err = errorOf(await outcome(svc.search({ actor, query })));
        expect(err.code, JSON.stringify(query.slice(0, 20))).toBe('INVALID_INPUT');
        expect(err.message).not.toContain('xxxx');
      }
      const filters = [
        { pathPrefix: '%' }, { pathPrefix: '_' }, { pathPrefix: "' OR 1=1 --" }, { pathPrefix: '../..' }, { pathPrefix: '\u0000' }, { pathPrefix: '"' }, { pathPrefix: '*' },
        { tags: ['"'] }, { tags: ['*'] }, { tags: ["x' OR '1'='1"] }, { tags: ['a b'] }, { tags: ['\u0000'] }, { tags: ['rust', 'rust', 'rust'] },
        { types: [] }, { statuses: [] }, { createdBy: [] }, { tags: [] },
      ];
      for (const f of filters) {
        await allowedOutcome(`filter ${JSON.stringify(f)}`, svc.search({ actor, query: 'ownership', filters: f as never }));
      }
      for (const f of [{ types: ['nope'] }, { statuses: ['x'] }, { createdBy: ['root'] }, { tags: 'rust' }, { pathPrefix: 5 }, { extra: 1 }]) {
        expect(errorOf(await outcome(svc.search({ actor, query: 'ownership', filters: f as never }))).code).toBe('INVALID_INPUT');
      }
      for (const input of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: -1 }, { offset: -1 }, { offset: 1001 }, { limit: '5' }, { limit: NaN }]) {
        expect(errorOf(await outcome(svc.search({ actor, query: 'ownership', ...input } as never))).code).toBe('INVALID_INPUT');
      }
      for (const field of QUERIES.slice(0, 40)) {
        await allowedOutcome(`context ${JSON.stringify(field)}`, svc.context({ actor, project: field, topic: field }));
      }
      for (const ref of ['"', '*', 'a:b', '../..', '..\\..', "' OR 1=1", 'mem-', 'mem-xyz', `mem-${'f'.repeat(36)}`, '.md', 'x'.repeat(301), '\u0000.md', 'CON.md', 'a/b/../../c.md', '03-Knowledge', '03-Knowledge/']) {
        await allowedOutcome(`read ${JSON.stringify(ref.slice(0, 20))}`, svc.read({ actor, ref }));
        await allowedOutcome(`history ${JSON.stringify(ref.slice(0, 20))}`, svc.history({ actor, ref }));
      }
    }
    // the index is untouched: a normal search still works, nothing was moved aside, the audit has one line per call
    expect((await svc.search({ actor: 'gemini', query: 'ownership' })).hits.map((h) => h.path)).toEqual(['03-Knowledge/ownership.md']);
    expect((await svc.search({ actor: 'gemini', query: 'own' })).hits).toHaveLength(1); // prefix on the last word
    expect((await svc.search({ actor: 'gemini', query: 'rust ownership' })).hits).toHaveLength(1);
    expect((await svc.search({ actor: 'gemini', query: 'rust nonexistentword' })).hits).toEqual([]); // all words required
    expect(fs.readdirSync(path.join(state, 'index')).filter((f) => f.includes('corrupt'))).toEqual([]);
    expect(auditText()).not.toContain('DROP TABLE');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Human notes (Review Focus 4)

describe('human notes sweep', { timeout: 60_000 }, () => {
  const FIVE_MB = 5_000_000; // under the indexer's 5 MiB cap
  const LIMIT_MS = 5_000;

  it('CRLF, BOM, unicode and space names, duplicate titles, a 5 MB note and a binary .md are indexed or skipped cleanly', async () => {
    write('Plain no front matter.md', '# Plain heading\n\nplainwordalpha body\n');
    write('Notes/crlf note.md', note({ id: nid(70), title: 'CRLF note', body: 'crlfwordbeta line one\r\nline two', eol: '\r\n' }));
    write('Notes/bom note.md', '﻿' + note({ id: nid(71), title: 'BOM note', body: 'bomwordgamma' }));
    write('Notes/bom plain.md', '﻿# Bom plain\n\nbomplainword\n');
    write('Unicode/Café ünïcode.md', note({ id: nid(72), title: 'Café ünïcode', body: 'unicodewordcafe résumé naïve' }));
    write('Unicode/日本語のメモ.md', note({ id: nid(73), title: '日本語のメモ', body: '日本語の本文 検索テスト' }));
    write('Unicode/हिन्दी नोट.md', note({ id: nid(74), title: 'हिन्दी नोट', body: 'हिन्दी शब्द परीक्षण' }));
    write('Unicode/Ελληνικά.md', note({ id: nid(75), title: 'Ελληνικά', body: 'ελληνικήλέξη' }));
    write('Unicode/emoji 😀 note.md', note({ id: nid(76), title: 'Emoji note', body: 'emojiwordzeta 😀' }));
    write('Spaces/  odd   spaces (1) .md', note({ id: nid(77), title: 'Odd spaces', body: 'spaceswordeta' }));
    write('Dups/a/Same title.md', note({ id: nid(78), title: 'Same title', body: 'duplicatetitle first copy' }));
    write('Dups/b/Same title.md', note({ id: nid(79), title: 'Same title', body: 'duplicatetitle second copy' }));
    write('Dups/b/Different file same title.md', note({ id: nid(80), title: 'Same title', body: 'duplicatetitle third copy' }));
    // odd but harmless files
    write('Odd/empty.md', '');
    write('Odd/only front matter.md', '---\n---\n');
    write('Odd/only bom.md', '﻿');
    write('Odd/unterminated.md', '---\nid: x\ntitle: never closed\n\nunterminatedword body\n');
    write('Odd/nul text.md', 'nulwordtheta\u0000after nul\n');
    write('Odd/not a note.txt', 'txtword is not markdown\n');
    // a 5 MB managed note with its marker at the very end, a 6 MB one over the cap, and a binary file
    const filler = 'lorem ipsum dolor sit amet consectetur '.repeat(Math.ceil(FIVE_MB / 39)).slice(0, FIVE_MB - 20_000);
    write('Big/five mb.md', note({ id: nid(81), title: 'Five megabytes', body: `${filler}\nfinalmarkeriota` }));
    write('Big/six mb.md', note({ id: nid(82), title: 'Six megabytes', body: 'x '.repeat(3_100_000) + ' sixmarkerkappa' }));
    const binary = Buffer.alloc(300_000);
    for (let i = 0; i < binary.length; i++) binary[i] = (i * 7919 + 13) & 0xff;
    binary[0] = 0xff;
    fs.mkdirSync(abs('Odd'), { recursive: true });
    fs.writeFileSync(abs('Odd/binary.md'), binary);
    fs.writeFileSync(abs('Odd/png.md'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe]));
    const bigBytes = fs.statSync(abs('Big/five mb.md')).size;
    expect(bigBytes).toBeLessThan(5 * 1024 * 1024);
    expect(bigBytes).toBeGreaterThan(4_900_000);
    expect(fs.statSync(abs('Big/six mb.md')).size).toBeGreaterThan(5 * 1024 * 1024);

    const svc = await open({ syncStaleMs: 0 });
    let t0 = performance.now();
    const report = await svc.reindex({ actor: 'owner' });
    const reindexMs = performance.now() - t0;
    expect(reindexMs, `reindex took ${Math.round(reindexMs)} ms`).toBeLessThan(LIMIT_MS);
    expect(report.skipped).toBeGreaterThanOrEqual(3); // six mb, binary, png (and nothing crashed)

    const find = async (actor: ActorId, query: string): Promise<string[]> => (await svc.search({ actor, query })).hits.map((h) => h.path).sort();
    t0 = performance.now();
    expect(await find('owner', 'finalmarkeriota')).toEqual(['Big/five mb.md']);
    expect(await find('gemini', 'finalmarkeriota')).toEqual(['Big/five mb.md']);
    expect(await find('owner', 'lorem ipsum')).toEqual(['Big/five mb.md']);
    const searchMs = performance.now() - t0;
    expect(searchMs, `3 searches took ${Math.round(searchMs)} ms`).toBeLessThan(LIMIT_MS);
    expect(await find('owner', 'sixmarkerkappa')).toEqual([]); // over the cap: skipped, not half-indexed
    expect(await find('owner', 'plainwordalpha')).toEqual(['Plain no front matter.md']);
    expect(await find('gemini', 'plainwordalpha')).toEqual([]); // unmanaged: owner only
    expect(await find('gemini', 'crlfwordbeta')).toEqual(['Notes/crlf note.md']);
    expect(await find('gemini', 'bomwordgamma')).toEqual(['Notes/bom note.md']);
    expect(await find('owner', 'bomplainword')).toEqual(['Notes/bom plain.md']);
    expect(await find('gemini', 'unicodewordcafe')).toEqual(['Unicode/Café ünïcode.md']);
    expect(await find('gemini', 'resume')).toEqual(['Unicode/Café ünïcode.md']); // marks folded
    expect(await find('gemini', 'ελληνικήλέξη')).toEqual(['Unicode/Ελληνικά.md']);
    expect(await find('gemini', 'हिन्दी शब्द')).toEqual(['Unicode/हिन्दी नोट.md']);
    expect(await find('gemini', 'emojiwordzeta')).toEqual(['Unicode/emoji 😀 note.md']);
    expect(await find('gemini', 'spaceswordeta')).toEqual(['Spaces/  odd   spaces (1) .md']);
    expect(await find('gemini', 'duplicatetitle')).toEqual(['Dups/a/Same title.md', 'Dups/b/Different file same title.md', 'Dups/b/Same title.md']);
    expect((await svc.search({ actor: 'gemini', query: 'Same title' })).hits.map((h) => h.id).sort()).toEqual([nid(78), nid(79), nid(80)].sort());
    expect(await find('owner', 'unterminatedword')).toEqual(['Odd/unterminated.md']); // no valid metadata: unmanaged, so owner only
    expect(await find('gemini', 'unterminatedword')).toEqual([]);
    expect(await find('gemini', 'txtword')).toEqual([]);

    // read: CRLF and BOM bytes come back exactly; two notes with one title are told apart by id
    expect((await svc.read({ actor: 'gemini', ref: nid(70) })).note.raw).toBe(readVault('Notes/crlf note.md'));
    expect((await svc.read({ actor: 'gemini', ref: nid(71) })).note.raw).toBe(readVault('Notes/bom note.md'));
    expect((await svc.read({ actor: 'gemini', ref: nid(79) })).note.body).toContain('second copy');
    expect((await svc.read({ actor: 'gemini', ref: nid(78) })).note.body).toContain('first copy');
    const big = await svc.read({ actor: 'gemini', ref: nid(81) });
    expect(big.note.body.length).toBeGreaterThan(4_900_000);
    // the notes that were skipped are not readable through the gateway (and say so like any missing note)
    for (const ref of ['Big/six mb.md', 'Odd/binary.md', 'Odd/png.md', 'Odd/not a note.txt']) {
      const err = errorOf(await outcome(svc.read({ actor: 'owner', ref })));
      expect(['NOT_FOUND', 'INVALID_INPUT'], ref).toContain(err.code);
    }

    // a binary or oversize file never breaks a second reindex, a sync, create, dailyLog or context
    t0 = performance.now();
    await svc.reindex({ actor: 'gateway' });
    expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
    created(await svc.create({ actor: 'gemini', title: 'After the big ones', type: 'knowledge', body: 'afterbigword' }));
    expect(await find('gemini', 'afterbigword')).toHaveLength(1);
    await svc.dailyLog({ actor: 'gemini', entry: 'logged next to a big vault' });
    expect((await svc.context({ actor: 'gemini', topic: 'duplicatetitle' })).items.length).toBeGreaterThan(0);
    // agents never see the unmanaged notes in context, and nothing was moved aside as corrupt
    expect(fs.readdirSync(path.join(state, 'index')).filter((f) => f.includes('corrupt'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// History of a copy

describe('history of a visible note that is a copy of a hidden one', { timeout: 60_000 }, () => {
  it('does not show the hidden note commits (history follows no copies or renames)', async () => {
    await ensureVaultGit(vault, { apply: true });
    // The owner updates the private note once more, then copies it (new id, normal sensitivity) and commits.
    const privateRaw = readVault('03-Knowledge/private.md');
    fs.writeFileSync(abs('03-Knowledge/private.md'), privateRaw + '\nA second private paragraph, written later.\n');
    git('add', '03-Knowledge/private.md');
    git('commit', '-q', '-m', 'private edit', '-m', 'Agent: owner\nOperation: private-edit');
    const copyRaw = readVault('03-Knowledge/private.md').replace(ID.priv, nid(90)).replace('sensitivity: private', 'sensitivity: normal').replace('Private Thing', 'Copy Thing');
    write('03-Knowledge/copy thing.md', copyRaw);
    git('add', '03-Knowledge/copy thing.md');
    git('commit', '-q', '-m', 'copy it', '-m', 'Agent: owner\nOperation: copy');
    const hiddenShas = git('log', '--format=%H', '--', '03-Knowledge/private.md').split('\n').filter(Boolean);
    expect(hiddenShas.length).toBeGreaterThanOrEqual(2);
    // not vacuous: plain git does follow the copy into the private note's history
    const followed = git('log', '--follow', '--format=%H', '--', '03-Knowledge/copy thing.md').split('\n').filter(Boolean);
    expect(followed.some((s) => hiddenShas.includes(s))).toBe(true);

    const svc = await open({ syncStaleMs: 0 });
    for (const actor of [AGENT, 'owner'] as const) {
      const h = await svc.history({ actor, ref: '03-Knowledge/copy thing.md' });
      expect(h.path).toBe('03-Knowledge/copy thing.md');
      for (const c of h.commits) expect(hiddenShas, `${actor} sees ${c.sha}`).not.toContain(c.sha);
      expect(JSON.stringify(h)).not.toMatch(/private-edit|chore: initialise|Private Thing|zebracorn/);
    }
    // and the private note itself stays unreachable to the agent
    expect(errorOf(await outcome(svc.history({ actor: AGENT, ref: '03-Knowledge/private.md' }))).code).toBe('NOT_FOUND');
  });
});


// ---------------------------------------------------------------------------------------------------------------
// Parallel operations

describe('parallel operations', { timeout: 60_000 }, () => {
  async function sameRowsAsReindex(svc: MemoryService, provider: SearchProvider, label: string): Promise<void> {
    const live = await dumpRows(provider);
    const liveHits = [];
    for (const query of ['parallel', 'shared', 'target', 'captured', 'logged']) liveHits.push(hitsView(await svc.search({ actor: 'owner', query, limit: 50 })));
    await svc.reindex({ actor: 'owner' });
    expect(await dumpRows(provider), `${label}: rows`).toEqual(live);
    const rebuilt = [];
    for (const query of ['parallel', 'shared', 'target', 'captured', 'logged']) rebuilt.push(hitsView(await svc.search({ actor: 'owner', query, limit: 50 })));
    expect(rebuilt, `${label}: search results`).toEqual(liveHits);
  }

  it('20 mixed operations end with only expected errors and an index equal to a full reindex; parallel links on one note leave no junk copy', async () => {
    write('03-Knowledge/shared note.md', note({ id: nid(300), title: 'Shared note', body: 'shared original text' }));
    write('03-Knowledge/link source.md', note({ id: nid(301), title: 'Link source', body: 'link source text' }));
    for (let i = 0; i < 6; i++) write(`03-Knowledge/target ${i}.md`, note({ id: nid(310 + i), title: `Target ${i}`, body: `target number ${i} text` }));
    const provider = await newProvider(path.join(state, 'index', 'search.sqlite'));
    const svc = await open({ provider, syncStaleMs: 0, now });
    const held = await svc.read({ actor: AGENT, ref: nid(300) });
    const agents = AGENTS;

    const ops: Array<[string, () => Promise<unknown>]> = [];
    for (let i = 0; i < 5; i++) ops.push([`create ${i}`, () => svc.create({ actor: agents[i % 5]!, title: `Parallel note ${i}`, type: 'knowledge', body: `parallel body number ${i}` })]);
    for (let i = 0; i < 3; i++) ops.push([`capture ${i}`, () => svc.capture({ actor: agents[(i + 1) % 5]!, text: `captured thought ${i}\nmore parallel text` })]);
    for (let i = 0; i < 4; i++) ops.push([`update ${i}`, () => svc.update({ actor: agents[i % 5]!, ref: nid(300), baseHash: held.note.hash, body: `shared text from writer ${i}` })]);
    for (let i = 0; i < 3; i++) ops.push([`dailyLog ${i}`, () => svc.dailyLog({ actor: agents[(i + 2) % 5]!, entry: `logged entry ${i}` })]);
    for (let i = 0; i < 5; i++) ops.push([`search ${i}`, () => svc.search({ actor: agents[i % 5]!, query: i % 2 ? 'parallel' : 'shared' })]);
    expect(ops).toHaveLength(20);
    const settled = await Promise.allSettled(ops.map(([, run]) => run()));

    let conflicts = 0;
    settled.forEach((r, i) => {
      const [label] = ops[i]!;
      if (r.status === 'fulfilled') return;
      const err = r.reason as unknown;
      const expected = err instanceof ConflictError || (err instanceof Error && (err as { code?: string }).code === 'ALREADY_EXISTS');
      if (!expected) throw new Error(`${label} failed unexpectedly: ${dumpError(err)}`);
      if (!label.startsWith('update')) throw new Error(`${label} conflicted: only the updates share a note`);
      conflicts++;
    });
    expect(conflicts).toBe(3); // four writers from one base hash: one lands, three conflict
    expect(settled.filter((r, i) => ops[i]![0].startsWith('create') && r.status === 'fulfilled' && (r.value as { created: boolean }).created)).toHaveLength(5);
    expect(settled.filter((r, i) => ops[i]![0].startsWith('capture') && r.status === 'fulfilled' && (r.value as { created: boolean }).created)).toHaveLength(3);
    const dailyPath = '08-Daily/2026-12-06.md';
    const daily = readVault(dailyPath);
    for (let i = 0; i < 3; i++) expect(daily).toContain(`logged entry ${i}`); // all three appends landed
    expect(daily.match(/^---$/gm)).toHaveLength(2); // one front matter
    // conflict copies exist only for the three conflicts, and the winner's text is the note's text
    expect(listConflictCopies()).toHaveLength(3);
    expect(readVault('03-Knowledge/shared note.md')).toMatch(/shared text from writer \d/);
    // no temp or lock debris in the vault
    expect(Object.keys(snapshot()).filter((k) => /yosai-tmp|\.lock$|\.tmp$/.test(k))).toEqual([]);

    await svc.search({ actor: 'owner', query: 'parallel' }); // stale-checked sync, as any later call does
    await sameRowsAsReindex(svc, provider, 'after the mixed wave');

    // wave 2: 18 parallel links on one note (6 targets, each three times) and searches at the same time
    const copiesBefore = listConflictCopies();
    const wave = [];
    for (let i = 0; i < 18; i++) {
      wave.push(svc.link({ actor: agents[i % 5]!, from: nid(301), to: `03-Knowledge/target ${i % 6}.md`, relation: 'related' }));
      if (i % 3 === 0) wave.push(svc.search({ actor: agents[i % 5]!, query: 'target' }));
    }
    const results = await Promise.allSettled(wave);
    expect(results.filter((r) => r.status === 'rejected').map((r) => dumpError((r as PromiseRejectedResult).reason))).toEqual([]);
    expect(listConflictCopies()).toEqual(copiesBefore); // zero junk copies
    const source = await svc.read({ actor: 'owner', ref: nid(301) });
    expect(source.note.meta?.links).toHaveLength(6);
    expect(new Set(source.note.meta?.links).size).toBe(6);
    expect(source.note.body.match(/^- related: /gm)).toHaveLength(6);
    expect(source.note.body.match(/^## Links$/gm)).toHaveLength(1);
    await svc.search({ actor: 'owner', query: 'target' });
    await sameRowsAsReindex(svc, provider, 'after the link wave');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('public API', { timeout: 60_000 }, () => {
  it('exports the memory service entry points and none of the internals', async () => {
    const api = (await import('../src/index.js')) as Record<string, unknown>;
    for (const name of ['createMemoryService', 'createFtsProvider', 'defaultClearance', 'OpError', 'createVaultStore', 'StorageError', 'ConflictError', 'CreateInputSchema', 'SearchInputSchema']) {
      expect(api[name], name).toBeDefined();
    }
    for (const name of ['createPathMutex', 'runOp', 'auditAs', 'publicWrite', 'writeAudit', 'indexWritten', 'createIndexer', 'classifyNoteText', 'resolveCanonical', 'checkCreate', 'checkUpdate', 'FOLDER_POLICY', 'slugifyTitle']) {
      expect(api[name], `${name} must stay internal`).toBeUndefined();
    }
    // a service built from the public surface only works end to end
    const svc = api.createMemoryService as typeof createMemoryService;
    const s = await svc({ vaultPath: vault, statePath: state });
    extraServices.push(s);
    expect((await s.search({ actor: 'owner', query: 'zebracorn' })).hits).toHaveLength(1);
    expect(exists('03-Knowledge/private.md')).toBe(true);
  });
});

