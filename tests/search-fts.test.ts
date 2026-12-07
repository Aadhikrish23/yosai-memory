import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildMatchExpression, createFtsProvider } from '../src/search/fts.js';
import { StorageError } from '../src/storage/errors.js';
import type { IndexedNote, SearchProvider } from '../src/search/types.js';
import type { Sensitivity } from '../src/schema/note.js';

let dir: string;
let dbPath: string;
let providers: SearchProvider[];

const ALL: Sensitivity[] = ['normal', 'private', 'secret'];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai search '));
  dbPath = path.join(dir, 'index', 'search.sqlite');
  providers = [];
});

afterEach(async () => {
  // Close every handle first: an open SQLite file cannot be deleted on NTFS.
  for (const p of providers) await p.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function open(file = dbPath, opts?: { busyTimeoutMs?: number }): Promise<SearchProvider> {
  const p = await createFtsProvider(file, opts);
  providers.push(p);
  return p;
}

function note(over: Partial<IndexedNote> & { path: string }): IndexedNote {
  return {
    managed: true,
    id: `mem-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}-0000-0000-0000-000000000000`,
    type: 'knowledge',
    title: 'Untitled',
    status: 'draft',
    tier: 'auto',
    sensitivity: 'normal',
    tags: [],
    createdBy: 'claude-code',
    updated: '2026-12-06T10:00:00.000Z',
    hash: `hash-${over.path}`,
    contentHash: `content-${over.path}`,
    mtimeMs: 1_000,
    size: 10,
    ...over,
  };
}

describe('snippets are bounded', () => {
  it('a huge note full of the searched word is searched in bounded time and the snippet holds the match', async () => {
    const p = await open();
    // FTS5 snippet() took several seconds here (quadratic in the number of matches); the snippet is cut in code.
    const body = `${'lorem ipsum dolor '.repeat(25_000)}the final marker is zebrafinch`;
    await p.upsert(note({ path: 'big.md', title: 'Big' }), body);
    const t0 = performance.now();
    const common = await p.search({ text: 'lorem', allowedSensitivities: ALL });
    const ms = performance.now() - t0;
    expect(ms, `search took ${Math.round(ms)} ms`).toBeLessThan(1500);
    expect(common).toHaveLength(1);
    expect(common[0]!.snippet).toMatch(/^\[lorem\] ipsum dolor \[lorem\]/);
    const tail = await p.search({ text: 'zebrafin', allowedSensitivities: ALL });
    expect(tail[0]!.snippet).toBe('…the final marker is [zebrafinch]');
  });

  it('snippets keep case, match without diacritics and mark every matched word', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md', title: 'Short' }), 'Résumé of the Café guide');
    const r = await p.search({ text: 'resume cafe', allowedSensitivities: ALL });
    expect(r[0]!.snippet).toBe('[Résumé] of the [Café] guide');
  });
});

describe('sqlite fts5 provider', () => {
  it('an upserted note is found by a word in its body, title or a tag, with a snippet containing the match', async () => {
    const p = await open();
    await p.upsert(
      note({ path: '03-Knowledge/a.md', title: 'Gardening guide', tags: ['botany'] }),
      'Tomatoes need plenty of sunlight and regular watering.',
    );

    const byBody = await p.search({ text: 'sunlight', allowedSensitivities: ALL });
    expect(byBody).toHaveLength(1);
    expect(byBody[0]!.note.path).toBe('03-Knowledge/a.md');
    expect(byBody[0]!.snippet).toContain('[sunlight]');
    expect(byBody[0]!.score).toBeGreaterThan(0);

    const byTitle = await p.search({ text: 'gardening', allowedSensitivities: ALL });
    expect(byTitle.map((h) => h.note.path)).toEqual(['03-Knowledge/a.md']);
    expect(byTitle[0]!.snippet).toContain('[Gardening]');

    const byTag = await p.search({ text: 'botany', allowedSensitivities: ALL });
    expect(byTag.map((h) => h.note.path)).toEqual(['03-Knowledge/a.md']);
    expect(byTag[0]!.snippet).toContain('[botany]');
  });

  it('title matches rank above body matches', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a-body.md', title: 'Something else' }), 'This note talks about kubernetes in the body.');
    await p.upsert(note({ path: 'b-title.md', title: 'Kubernetes' }), 'Nothing relevant in here at all.');
    await p.upsert(note({ path: 'c-tag.md', title: 'Other', tags: ['kubernetes'] }), 'Nothing relevant in here at all.');

    const hits = await p.search({ text: 'kubernetes', allowedSensitivities: ALL });
    expect(hits.map((h) => h.note.path)).toEqual(['b-title.md', 'c-tag.md', 'a-body.md']);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[1]!.score).toBeGreaterThan(hits[2]!.score);
  });

  it('filters narrow by type, status, tags (all must match), pathPrefix and createdBy', async () => {
    const p = await open();
    await p.upsert(
      note({ path: '03-Knowledge/a.md', type: 'knowledge', status: 'approved', tags: ['x', 'y'], createdBy: 'owner' }),
      'shared word',
    );
    await p.upsert(
      note({ path: '03-Knowledge/b.md', type: 'memory', status: 'draft', tags: ['x'], createdBy: 'chatgpt' }),
      'shared word',
    );
    await p.upsert(
      note({ path: '03-Knowledgebase/c.md', type: 'knowledge', status: 'draft', tags: ['xy'], createdBy: 'chatgpt' }),
      'shared word',
    );
    await p.upsert(note({ path: '04_50%/d_1.md', type: 'knowledge', status: 'draft' }), 'shared word');
    await p.upsert(note({ path: '04x50x/d_1.md', type: 'knowledge', status: 'draft' }), 'shared word');
    const paths = async (filters: Parameters<SearchProvider['search']>[0]['filters']): Promise<string[]> =>
      (await p.search({ text: 'shared', filters, allowedSensitivities: ALL })).map((h) => h.note.path).sort();

    expect(await paths(undefined)).toHaveLength(5);
    expect(await paths({ types: ['memory'] })).toEqual(['03-Knowledge/b.md']);
    expect(await paths({ types: ['memory', 'identity'] })).toEqual(['03-Knowledge/b.md']);
    expect(await paths({ statuses: ['approved'] })).toEqual(['03-Knowledge/a.md']);
    expect(await paths({ tags: ['x'] })).toEqual(['03-Knowledge/a.md', '03-Knowledge/b.md']);
    expect(await paths({ tags: ['x', 'y'] })).toEqual(['03-Knowledge/a.md']);
    expect(await paths({ tags: ['x', 'nope'] })).toEqual([]);
    expect(await paths({ tags: ['xy'] })).toEqual(['03-Knowledgebase/c.md']);
    expect(await paths({ createdBy: ['chatgpt'] })).toEqual(['03-Knowledge/b.md', '03-Knowledgebase/c.md']);
    expect(await paths({ createdBy: ['owner'], types: ['knowledge'], statuses: ['approved'] })).toEqual([
      '03-Knowledge/a.md',
    ]);
    // Whole segments only: 03-Knowledge must not match 03-Knowledgebase.
    expect(await paths({ pathPrefix: '03-Knowledge' })).toEqual(['03-Knowledge/a.md', '03-Knowledge/b.md']);
    expect(await paths({ pathPrefix: '03-Knowledge/' })).toEqual(['03-Knowledge/a.md', '03-Knowledge/b.md']);
    expect(await paths({ pathPrefix: '03-Knowledge/a.md' })).toEqual(['03-Knowledge/a.md']);
    // % and _ are literal, not LIKE wildcards.
    expect(await paths({ pathPrefix: '04_50%' })).toEqual(['04_50%/d_1.md']);
    expect(await paths({ pathPrefix: '%' })).toEqual([]);
    // An empty list matches nothing for types, statuses and createdBy; tags: [] means "no tag required".
    expect(await paths({ types: [] })).toEqual([]);
    expect(await paths({ statuses: [] })).toEqual([]);
    expect(await paths({ createdBy: [] })).toEqual([]);
    expect(await paths({ tags: [] })).toHaveLength(5);
  });

  it('pathPrefix ignores case and slash direction, and an empty or root prefix means no filter', async () => {
    const p = await open();
    await p.upsert(note({ path: '03-Knowledge/Sub Dir/a.md' }), 'shared word');
    await p.upsert(note({ path: 'Ünï/b.md' }), 'shared word');
    await p.upsert(note({ path: '03-Knowledgebase/c.md' }), 'shared word');
    const paths = async (pathPrefix: string): Promise<string[]> =>
      (await p.search({ text: 'shared', filters: { pathPrefix }, allowedSensitivities: ALL })).map((h) => h.note.path).sort();

    expect(await paths('03-knowledge')).toEqual(['03-Knowledge/Sub Dir/a.md']);
    expect(await paths('03-KNOWLEDGE/sub dir')).toEqual(['03-Knowledge/Sub Dir/a.md']);
    expect(await paths('03-Knowledge\\Sub Dir\\')).toEqual(['03-Knowledge/Sub Dir/a.md']);
    expect(await paths('ünï')).toEqual(['Ünï/b.md']);
    expect(await paths('/03-Knowledge/')).toEqual(['03-Knowledge/Sub Dir/a.md']);
    expect(await paths('')).toHaveLength(3);
    expect(await paths('/')).toHaveLength(3);
    expect(await paths('\\')).toHaveLength(3);
    const listed = await p.list({ pathPrefix: '03-KNOWLEDGE', allowedSensitivities: ALL, limit: 10 });
    expect(listed.map((n) => n.path)).toEqual(['03-Knowledge/Sub Dir/a.md']);
  });

  it('a note whose sensitivity is not in allowedSensitivities is never returned, even by exact title', async () => {
    const p = await open();
    await p.upsert(note({ path: 'n.md', title: 'Plain note', sensitivity: 'normal' }), 'body text');
    await p.upsert(note({ path: 'p.md', title: 'Private ledger', sensitivity: 'private' }), 'body text');
    await p.upsert(note({ path: 's.md', title: 'Secret recipe', sensitivity: 'secret' }), 'body text');

    const normalOnly = { allowedSensitivities: ['normal' as const] };
    expect((await p.search({ text: 'Private ledger', ...normalOnly })).map((h) => h.note.path)).toEqual([]);
    expect((await p.search({ text: 'Secret recipe', ...normalOnly })).map((h) => h.note.path)).toEqual([]);
    expect((await p.search({ text: 'body', ...normalOnly })).map((h) => h.note.path)).toEqual(['n.md']);

    const cleared = await p.search({ text: 'body', allowedSensitivities: ['normal', 'private'] });
    expect(cleared.map((h) => h.note.path).sort()).toEqual(['n.md', 'p.md']);

    expect(await p.search({ text: 'body', allowedSensitivities: [] })).toEqual([]);
    const listed = await p.list({ allowedSensitivities: ['normal'], limit: 50 });
    expect(listed.map((n) => n.path)).toEqual(['n.md']);
    expect(await p.list({ allowedSensitivities: [], limit: 50 })).toEqual([]);
  });

  it('hostile queries never throw: quote, operators, NEAR(, wildcard, column filters, parens, long and unicode text', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md', title: 'Alpha and beta' }), 'a b x near not or and');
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
    for (const text of hostile) {
      const hits = await p.search({ text, allowedSensitivities: ALL });
      expect(Array.isArray(hits), JSON.stringify(text.slice(0, 20))).toBe(true);
    }
    // Operator words are plain words: this still finds the note that contains them.
    expect((await p.search({ text: 'near not or and', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual([
      'a.md',
    ]);
    expect(await p.search({ text: '', allowedSensitivities: ALL })).toEqual([]);
    expect(await p.search({ text: '!!!', allowedSensitivities: ALL })).toEqual([]);
    // Unicode is searchable, and the table is still there after the injection attempt.
    await p.upsert(note({ path: 'u.md', title: 'Ünïcode' }), '日本語 テスト');
    expect((await p.search({ text: 'ünïcode', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual(['u.md']);
    expect((await p.search({ text: '日本語', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual(['u.md']);
    expect(await p.findByPath('a.md')).toBeDefined();
  });

  it('a multi-word query requires all words (AND) and the last word matches as a prefix', async () => {
    const p = await open();
    await p.upsert(note({ path: 'both.md', title: 'T1' }), 'memory search engine');
    await p.upsert(note({ path: 'one.md', title: 'T2' }), 'memory only here');
    await p.upsert(note({ path: 'other.md', title: 'T3' }), 'search only here');

    const hits = await p.search({ text: 'memory sear', allowedSensitivities: ALL });
    expect(hits.map((h) => h.note.path)).toEqual(['both.md']);
    // Only the last word is a prefix: a truncated first word does not match.
    expect(await p.search({ text: 'memo search', allowedSensitivities: ALL })).toEqual([]);
    expect((await p.search({ text: 'mem', allowedSensitivities: ALL })).map((h) => h.note.path).sort()).toEqual([
      'both.md',
      'one.md',
    ]);
  });

  it('limit is clamped to 1..50 (default 10) and offset pages through results', async () => {
    const p = await open();
    for (let i = 0; i < 60; i++) {
      await p.upsert(note({ path: `n${String(i).padStart(2, '0')}.md`, title: 'Common' }), 'common word');
    }
    const q = { text: 'common', allowedSensitivities: ALL };
    expect(await p.search(q)).toHaveLength(10);
    expect(await p.search({ ...q, limit: 1000 })).toHaveLength(50);
    expect(await p.search({ ...q, limit: 0 })).toHaveLength(1);
    expect(await p.search({ ...q, limit: -5 })).toHaveLength(1);
    expect(await p.search({ ...q, limit: Number.NaN })).toHaveLength(10);
    const page1 = await p.search({ ...q, limit: 5 });
    const page2 = await p.search({ ...q, limit: 5, offset: 5 });
    expect(page2).toHaveLength(5);
    expect(new Set([...page1, ...page2].map((h) => h.note.path)).size).toBe(10);
    expect(await p.search({ ...q, offset: -3 })).toHaveLength(10);
    expect(await p.list({ allowedSensitivities: ALL, limit: 1000 })).toHaveLength(50);
  });

  it('findById, findByPath and findByContentHash work; remove deletes from both tables; upsert of the same path replaces it', async () => {
    const p = await open();
    const a = note({ path: 'a.md', id: 'mem-aaaaaaaa-0000-0000-0000-000000000000', contentHash: 'same', tags: ['t1'] });
    const b = note({ path: 'b.md', id: 'mem-bbbbbbbb-0000-0000-0000-000000000000', contentHash: 'same', subject: 'S', attribute: 'A' });
    const c = note({ path: 'c.md', id: null, managed: false, type: null, status: null, tier: null, createdBy: null, updated: null, contentHash: 'other' });
    await p.upsert(a, 'alpha uniqueword');
    await p.upsert(b, 'beta');
    await p.upsert(c, 'gamma');

    expect(await p.findById(a.id!)).toEqual(a);
    expect(await p.findById('mem-nope')).toBeUndefined();
    expect(await p.findByPath('b.md')).toEqual(b);
    expect(await p.findByPath('nope.md')).toBeUndefined();
    expect(await p.findByPath('c.md')).toEqual(c);
    expect((await p.findByContentHash('same')).map((n) => n.path).sort()).toEqual(['a.md', 'b.md']);
    expect((await p.findByContentHash('same', { excludePath: 'a.md' })).map((n) => n.path)).toEqual(['b.md']);
    expect(await p.findByContentHash('missing')).toEqual([]);

    // Same path again: replaced, not duplicated, and the old text and tags are gone.
    const a2 = { ...a, title: 'Renamed', tags: ['t2'], hash: 'new-hash' };
    await p.upsert(a2, 'replacement text');
    expect(await p.findByPath('a.md')).toEqual(a2);
    expect(await p.search({ text: 'uniqueword', allowedSensitivities: ALL })).toEqual([]);
    expect((await p.search({ text: 'replacement', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual(['a.md']);
    expect(await p.search({ text: 'replacement', filters: { tags: ['t1'] }, allowedSensitivities: ALL })).toEqual([]);
    expect(await p.manifest()).toHaveLength(3);

    await p.remove('a.md');
    expect(await p.findByPath('a.md')).toBeUndefined();
    expect(await p.search({ text: 'replacement', allowedSensitivities: ALL })).toEqual([]);
    expect(await p.search({ text: 'renamed', allowedSensitivities: ALL })).toEqual([]);
    await p.remove('a.md'); // removing something absent is a no-op
    expect(await p.manifest()).toHaveLength(2);

    // Nothing is left behind in the side tables (a raw look at the file).
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const count = (sql: string): number => (raw.prepare(sql).get() as { c: number }).c;
      expect(count('SELECT count(*) AS c FROM notes')).toBe(2);
      expect(count('SELECT (SELECT count(*) FROM notes_fts_normal) + (SELECT count(*) FROM notes_fts_private) + (SELECT count(*) FROM notes_fts_secret) AS c')).toBe(2);
      expect(count("SELECT count(*) AS c FROM note_tags WHERE tag IN ('t1','t2')")).toBe(0);
    } finally {
      raw.close();
    }
  });

  it('statistics are partitioned by sensitivity: rows a caller cannot see never change its scores or order', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md' }), 'alphaterm alphaterm betaterm');
    await p.upsert(note({ path: 'b.md' }), 'alphaterm betaterm betaterm');
    const query = { text: 'alphaterm betaterm', allowedSensitivities: ['normal'] as Sensitivity[] };
    const before = await p.search(query);
    const beforePrefix = await p.search({ ...query, text: 'alphat' });
    for (let i = 0; i < 12; i++) {
      await p.upsert(note({ path: `p${i}.md`, sensitivity: 'private' }), 'betaterm betaterm betaterm');
      await p.upsert(note({ path: `s${i}.md`, sensitivity: 'secret' }), 'betaterm alphaterm');
    }
    expect(await p.search(query)).toEqual(before);
    expect(await p.search({ ...query, text: 'alphat' })).toEqual(beforePrefix);
    // Callers cleared for more see the merged result, best first, with offset/limit after the merge.
    const all = await p.search({ text: 'betaterm', allowedSensitivities: ['normal', 'private'], limit: 50 });
    expect(all).toHaveLength(14);
    for (let i = 1; i < all.length; i++) expect(all[i - 1]!.score).toBeGreaterThanOrEqual(all[i]!.score);
    const paged = [
      ...(await p.search({ text: 'betaterm', allowedSensitivities: ['normal', 'private'], limit: 5 })),
      ...(await p.search({ text: 'betaterm', allowedSensitivities: ['normal', 'private'], limit: 5, offset: 5 })),
      ...(await p.search({ text: 'betaterm', allowedSensitivities: ['normal', 'private'], limit: 5, offset: 10 })),
    ];
    expect(paged.map((h) => h.note.path)).toEqual(all.map((h) => h.note.path));
    // A note that changes sensitivity moves partition.
    await p.upsert(note({ path: 'p0.md', sensitivity: 'normal' }), 'betaterm');
    expect((await p.search({ text: 'betaterm', allowedSensitivities: ['normal'] })).map((h) => h.note.path)).toContain('p0.md');
    expect((await p.search({ text: 'betaterm', allowedSensitivities: ['private'], limit: 50 })).map((h) => h.note.path)).not.toContain('p0.md');
  });

  it('findById can be limited to visible sensitivities, so a hidden twin does not shadow a visible note', async () => {
    const p = await open();
    const id = 'mem-aaaaaaaa-0000-0000-0000-000000000000';
    await p.upsert(note({ path: 'a-private.md', id, sensitivity: 'private' }), 'x');
    await p.upsert(note({ path: 'b-normal.md', id }), 'y');
    expect((await p.findById(id))?.path).toBe('a-private.md');
    expect((await p.findById(id, { allowedSensitivities: ['normal'] }))?.path).toBe('b-normal.md');
    expect(await p.findById(id, { allowedSensitivities: [] })).toBeUndefined();
  });

  it('manifest lists path, mtimeMs, size and hash of every row; clear empties the index', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md', mtimeMs: 1234.5, size: 7, hash: 'ha' }), 'one');
    await p.upsert(note({ path: 'b.md', mtimeMs: 99, size: 8, hash: 'hb' }), 'two');
    const m = await p.manifest();
    expect(m.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: 'a.md', mtimeMs: 1234.5, size: 7, hash: 'ha' },
      { path: 'b.md', mtimeMs: 99, size: 8, hash: 'hb' },
    ]);
    await p.clear();
    expect(await p.manifest()).toEqual([]);
    expect(await p.search({ text: 'one', allowedSensitivities: ALL })).toEqual([]);
    await p.upsert(note({ path: 'c.md' }), 'three');
    expect((await p.search({ text: 'three', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual(['c.md']);
  });

  it('a garbage file in place of the database is discarded and a fresh index works', async () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, Buffer.from('this is definitely not an sqlite database '.repeat(50)));
    const p = await open();
    await p.upsert(note({ path: 'a.md', title: 'Fresh' }), 'works');
    expect((await p.search({ text: 'works', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual(['a.md']);
    const aside = fs.readdirSync(path.dirname(dbPath)).filter((f) => /^search\.sqlite\.corrupt-\d{8}T\d{6}/.test(f));
    expect(aside).toHaveLength(0);
  });

  it('a database with another schema version is discarded and a fresh index is created', async () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const old = new DatabaseSync(dbPath);
    old.exec('CREATE TABLE notes (x); PRAGMA user_version = 99;');
    old.close();
    const p = await open();
    expect(await p.manifest()).toEqual([]);
    const aside = fs.readdirSync(path.dirname(dbPath)).filter((f) => f.startsWith('search.sqlite.corrupt-'));
    expect(aside).toHaveLength(0);
    await p.upsert(note({ path: 'a.md' }), 'ok');
    expect(await p.manifest()).toHaveLength(1);
  });

  it('reopening an existing index keeps its rows and does not move it aside', async () => {
    const p1 = await open();
    await p1.upsert(note({ path: 'a.md' }), 'persisted');
    await p1.close();
    const p2 = await open();
    expect((await p2.search({ text: 'persisted', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual(['a.md']);
    expect(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.includes('corrupt'))).toEqual([]);
  });

  it("two providers on the same file see each other's writes", async () => {
    const a = await open();
    const b = await open();
    await a.upsert(note({ path: 'from-a.md' }), 'written by the first provider');
    expect((await b.search({ text: 'first provider', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual([
      'from-a.md',
    ]);
    await b.upsert(note({ path: 'from-b.md' }), 'written by the second provider');
    expect((await a.manifest()).map((m) => m.path).sort()).toEqual(['from-a.md', 'from-b.md']);
    await b.remove('from-a.md');
    expect(await a.findByPath('from-a.md')).toBeUndefined();
  });

  describe('unicode words', () => {
    it('keeps combining marks inside tokens', () => {
      expect(buildMatchExpression('हिन्दी')).toBe('"हिन्दी"*');
      expect(buildMatchExpression('re\u0301sume\u0301 x')).toBe('"re\u0301sume\u0301" AND "x"*');
    });

    it('Indic words are matched as whole words, not as their scattered letters', async () => {
      const p = await open();
      await p.upsert(note({ path: 'hindi.md', title: 'Bhasha' }), 'यह हिन्दी भाषा है');
      await p.upsert(note({ path: 'scattered.md', title: 'Letters' }), 'ह कुछ न और द अलग अक्षर');
      await p.upsert(note({ path: 'tamil.md', title: 'Tamil' }), 'இது தமிழ் மொழி');
      await p.upsert(note({ path: 'telugu.md', title: 'Telugu' }), 'ఇది తెలుగు భాష');
      const find = async (text: string): Promise<string[]> =>
        (await p.search({ text, allowedSensitivities: ALL })).map((h) => h.note.path).sort();

      expect(await find('हिन्दी')).toEqual(['hindi.md']);
      expect(await find('தமிழ்')).toEqual(['tamil.md']);
      expect(await find('தமிழ் மொழி')).toEqual(['tamil.md']);
      expect(await find('తెలుగు')).toEqual(['telugu.md']);
    });

    it('decomposed and precomposed forms find each other, and plain letters find accented words', async () => {
      const p = await open();
      await p.upsert(note({ path: 'nfc.md', title: 'T1' }), 'my r\u00e9sum\u00e9 is attached');
      await p.upsert(note({ path: 'nfd.md', title: 'T2' }), 'your re\u0301sume\u0301 is attached');
      const find = async (text: string): Promise<string[]> =>
        (await p.search({ text, allowedSensitivities: ALL })).map((h) => h.note.path).sort();

      expect(await find('re\u0301sume\u0301')).toEqual(['nfc.md', 'nfd.md']);
      expect(await find('r\u00e9sum\u00e9')).toEqual(['nfc.md', 'nfd.md']);
      expect(await find('resume')).toEqual(['nfc.md', 'nfd.md']);
    });
  });

  describe('opening and recovery', () => {
    it('an index that is locked by another writer is not treated as corrupt: open fails, nothing is moved', async () => {
      const first = await open();
      await first.upsert(note({ path: 'keep.md' }), 'must survive');
      await first.close();

      const holder = new DatabaseSync(dbPath);
      holder.exec('PRAGMA busy_timeout = 5000');
      holder.exec('BEGIN IMMEDIATE');
      try {
        const err = await createFtsProvider(dbPath, { busyTimeoutMs: 100 }).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(StorageError);
        expect((err as StorageError).cause).toBeInstanceOf(Error);
        expect(((err as StorageError).cause as { errcode?: number }).errcode! & 0xff).toBe(5);
      } finally {
        holder.exec('ROLLBACK');
        holder.close();
      }
      expect(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.includes('corrupt'))).toEqual([]);
      const again = await open();
      expect((await again.search({ text: 'survive', allowedSensitivities: ALL })).map((h) => h.note.path)).toEqual([
        'keep.md',
      ]);
    });

    it('a truncated database file is discarded and rebuilt', async () => {
      const first = await open();
      for (let i = 0; i < 40; i++) await first.upsert(note({ path: `n${i}.md` }), `body number ${i} `.repeat(200));
      await first.close();
      expect(fs.statSync(dbPath).size).toBeGreaterThan(20_000);
      fs.writeFileSync(dbPath, fs.readFileSync(dbPath).subarray(0, 9_000));

      const p = await open();
      expect(await p.manifest()).toEqual([]);
      expect(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.startsWith('search.sqlite.corrupt-'))).toHaveLength(0);
      await p.upsert(note({ path: 'a.md' }), 'fresh');
      expect(await p.manifest()).toHaveLength(1);
    });

    it('a damaged full-text index is detected at open, discarded and rebuilt', async () => {
      const first = await open();
      await first.upsert(note({ path: 'a.md' }), 'original words in the body');
      await first.upsert(note({ path: 'b.md' }), 'more original words');
      await first.close();
      const raw = new DatabaseSync(dbPath);
      try {
        // Remove the index segments but keep the structure record: the b-trees stay valid (quick_check
        // passes) while the full-text index no longer matches the content.
        raw.enableDefensive(false);
        raw.exec('DELETE FROM notes_fts_normal_data WHERE id > 1');
      } finally {
        raw.close();
      }

      const p = await open();
      expect(await p.manifest()).toEqual([]);
      expect(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.startsWith('search.sqlite.corrupt-'))).toHaveLength(0);
    });

    it('orphan -wal and -shm files without a database are removed so they cannot replay into a fresh index', async () => {
      const first = await open();
      await first.upsert(note({ path: 'stale.md' }), 'stale content');
      // Snapshot the live WAL (not yet checkpointed), then drop the database as if only the side files survived.
      const walCopy = fs.readFileSync(`${dbPath}-wal`);
      expect(walCopy.length).toBeGreaterThan(0);
      await first.close();
      for (const ext of ['', '-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });
      fs.writeFileSync(`${dbPath}-wal`, walCopy);
      fs.writeFileSync(`${dbPath}-shm`, Buffer.alloc(32 * 1024));

      const p = await open();
      expect(await p.manifest()).toEqual([]);
      expect(await p.search({ text: 'stale', allowedSensitivities: ALL })).toEqual([]);
    });
  });
});
