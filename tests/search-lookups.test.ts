/**
 * Index lookups added for findings (Sprint 4 task 2): `list` by subject + attribute (folded keys), `search` with
 * `matchMode: 'any'`, `findByContentHash` with `allowedSensitivities`, and the schema version 3 migration.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sensitivity } from '../src/schema/note.js';
import { buildMatchExpression, createFtsProvider, metaKey } from '../src/search/fts.js';
import type { IndexedNote, SearchProvider } from '../src/search/types.js';

let dir: string;
let dbPath: string;
let providers: SearchProvider[];

const ALL: Sensitivity[] = ['normal', 'private', 'secret'];
const NORMAL: Sensitivity[] = ['normal'];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai lookups '));
  dbPath = path.join(dir, 'index', 'search.sqlite');
  providers = [];
});

afterEach(async () => {
  for (const p of providers) await p.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function open(): Promise<SearchProvider> {
  const p = await createFtsProvider(dbPath);
  providers.push(p);
  return p;
}

function note(over: Partial<IndexedNote> & { path: string }): IndexedNote {
  return {
    managed: true,
    id: null,
    type: 'knowledge',
    title: 'Untitled',
    status: 'draft',
    tier: 'auto',
    sensitivity: 'normal',
    tags: [],
    createdBy: 'chatgpt',
    updated: '2026-12-06T10:00:00.000Z',
    hash: `hash-${over.path}`,
    contentHash: `content-${over.path}`,
    mtimeMs: 1_000,
    size: 10,
    ...over,
  };
}

describe('metaKey', () => {
  it('folds case, outer and inner whitespace and full-width forms; empty gives undefined', () => {
    expect(metaKey('  Favourite   Colour ')).toBe('favourite colour');
    expect(metaKey('FAVOURITE\tcolour')).toBe('favourite colour');
    expect(metaKey('ＡＢＣ')).toBe('abc');
    expect(metaKey('Ünï')).toBe('ünï');
    expect(metaKey('Alice\u200b')).toBe('alice'); // zero-width space
    expect(metaKey('Ali\u00adce\ufeff')).toBe('alice'); // soft hyphen, BOM
    expect(metaKey('\u200b\u200e')).toBeUndefined();
    expect(metaKey('a\u200db')).toBe('a\u200db'); // ZWJ and ZWNJ stay: scripts need them
    expect(metaKey('a\u200cb')).toBe('a\u200cb');
    expect(metaKey('   ')).toBeUndefined();
    expect(metaKey('')).toBeUndefined();
  });

  it('is linear on a huge run of whitespace', () => {
    const t0 = performance.now();
    expect(metaKey(`a${' \n'.repeat(100_000)}b`)).toBe('a b');
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

describe('list by subject and attribute', () => {
  it('matches the folded subject and attribute, only for allowed sensitivities', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md', subject: 'Alice', attribute: 'Favourite Colour' }), 'blue');
    await p.upsert(note({ path: 'b.md', subject: ' alice ', attribute: 'favourite   colour' }), 'green');
    await p.upsert(note({ path: 'c.md', subject: 'Alice', attribute: 'Favourite Food' }), 'pizza');
    await p.upsert(note({ path: 'd.md', subject: 'Bob', attribute: 'Favourite Colour' }), 'red');
    await p.upsert(note({ path: 'e.md', subject: 'ALICE', attribute: 'favourite colour', sensitivity: 'private' }), 'hidden');
    await p.upsert(note({ path: 'f.md' }), 'no subject');

    const base = { subject: 'alice', attribute: 'FAVOURITE COLOUR', limit: 50 };
    const agent = await p.list({ ...base, allowedSensitivities: NORMAL });
    expect(agent.map((n) => n.path).sort()).toEqual(['a.md', 'b.md']);
    const owner = await p.list({ ...base, allowedSensitivities: ['normal', 'private'] });
    expect(owner.map((n) => n.path).sort()).toEqual(['a.md', 'b.md', 'e.md']);
    expect(await p.list({ ...base, allowedSensitivities: [] })).toEqual([]);
  });

  it('combines with statuses and with only one of subject/attribute; an empty key matches nothing', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md', subject: 'Alice', attribute: 'x', status: 'approved' }), 'one');
    await p.upsert(note({ path: 'b.md', subject: 'Alice', attribute: 'x', status: 'archived' }), 'two');
    await p.upsert(note({ path: 'c.md', subject: 'Alice', attribute: 'y', status: 'draft' }), 'three');
    const f = { allowedSensitivities: NORMAL, limit: 50 };
    expect(
      (await p.list({ ...f, subject: 'alice', attribute: 'x', statuses: ['approved', 'draft', 'proposed'] })).map((n) => n.path),
    ).toEqual(['a.md']);
    expect((await p.list({ ...f, subject: 'ALICE' })).map((n) => n.path).sort()).toEqual(['a.md', 'b.md', 'c.md']);
    expect((await p.list({ ...f, attribute: 'Y' })).map((n) => n.path)).toEqual(['c.md']);
    expect(await p.list({ ...f, subject: '   ' })).toEqual([]);
  });

  it('a row is findable after its subject changes (upsert replaces the keys) and not after remove', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md', subject: 'Old', attribute: 'x' }), 'one');
    await p.upsert(note({ path: 'a.md', subject: 'New', attribute: 'x' }), 'one');
    const f = { allowedSensitivities: NORMAL, limit: 50, attribute: 'x' };
    expect(await p.list({ ...f, subject: 'old' })).toEqual([]);
    expect((await p.list({ ...f, subject: 'new' })).map((n) => n.path)).toEqual(['a.md']);
    await p.remove('a.md');
    expect(await p.list({ ...f, subject: 'new' })).toEqual([]);
  });

  it('uses an index (no table scan) for the subject lookup', async () => {
    const p = await open();
    await p.upsert(note({ path: 'a.md', subject: 'A', attribute: 'x' }), 'one');
    const raw = new DatabaseSync(dbPath);
    try {
      const plan = raw
        .prepare("EXPLAIN QUERY PLAN SELECT * FROM notes WHERE subject_key = 'a' AND attribute_key = 'x'")
        .all() as Array<{ detail: string }>;
      expect(plan.map((r) => r.detail).join(' ')).toMatch(/USING (COVERING )?INDEX notes_subject_key/);
    } finally {
      raw.close();
    }
  });
});

describe('search matchMode any', () => {
  it('buildMatchExpression: any joins the words with OR and has no prefix match; all is unchanged', () => {
    expect(buildMatchExpression('red green', 'any')).toBe('"red" OR "green"');
    expect(buildMatchExpression('red green')).toBe('"red" AND "green"*');
    expect(buildMatchExpression('red green', 'all')).toBe('"red" AND "green"*');
    expect(buildMatchExpression('--', 'any')).toBeUndefined();
  });

  it('finds notes that share some of the words and ranks the better match first; syntax stays inert', async () => {
    const p = await open();
    await p.upsert(note({ path: 'one.md', title: 'x' }), 'alpha beta gamma delta');
    await p.upsert(note({ path: 'two.md', title: 'y' }), 'alpha beta');
    await p.upsert(note({ path: 'three.md', title: 'z' }), 'unrelated text');
    const q = { text: 'alpha beta gamma NEAR( OR "', allowedSensitivities: NORMAL };
    expect(await p.search(q)).toEqual([]); // all words required: nothing matches
    const hits = await p.search({ ...q, matchMode: 'any' });
    expect(hits.map((h) => h.note.path)).toEqual(['one.md', 'two.md']);
  });

  it('never returns a row of a sensitivity that is not allowed', async () => {
    const p = await open();
    await p.upsert(note({ path: 'n.md' }), 'shared words here');
    await p.upsert(note({ path: 'p.md', sensitivity: 'private' }), 'shared words here');
    const hits = await p.search({ text: 'shared words', matchMode: 'any', allowedSensitivities: NORMAL });
    expect(hits.map((h) => h.note.path)).toEqual(['n.md']);
  });
});

describe('findByContentHash with allowedSensitivities', () => {
  it('filters in the query; without the option every row is returned as before', async () => {
    const p = await open();
    await p.upsert(note({ path: 'n.md', contentHash: 'H' }), 'a');
    await p.upsert(note({ path: 'p.md', contentHash: 'H', sensitivity: 'private' }), 'a');
    expect((await p.findByContentHash('H')).map((n) => n.path)).toEqual(['n.md', 'p.md']);
    expect((await p.findByContentHash('H', { allowedSensitivities: NORMAL })).map((n) => n.path)).toEqual(['n.md']);
    expect(await p.findByContentHash('H', { allowedSensitivities: [] })).toEqual([]);
    expect(
      (await p.findByContentHash('H', { allowedSensitivities: ALL, excludePath: 'n.md' })).map((n) => n.path),
    ).toEqual(['p.md']);
  });
});

describe('schema version 3', () => {
  it('an index made by schema version 2 is moved aside and rebuilt empty', async () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE notes (rid INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, managed INTEGER NOT NULL, id TEXT,
        type TEXT, title TEXT NOT NULL, status TEXT, tier TEXT, sensitivity TEXT NOT NULL, tags_json TEXT NOT NULL,
        subject TEXT, attribute TEXT, created_by TEXT, updated TEXT, hash TEXT NOT NULL, content_hash TEXT NOT NULL,
        mtime_ms REAL NOT NULL, size INTEGER NOT NULL);
      INSERT INTO notes (path, managed, title, sensitivity, tags_json, subject, attribute, hash, content_hash, mtime_ms, size)
        VALUES ('old.md', 1, 'Old', 'normal', '[]', 'Alice', 'x', 'h', 'c', 1, 1);
      PRAGMA user_version = 2;
    `);
    old.close();

    const p = await open();
    expect(await p.manifest()).toEqual([]); // the old rows are gone: the indexer refills the index from the vault
    expect(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.startsWith('search.sqlite.corrupt-'))).toHaveLength(0);
    await p.upsert(note({ path: 'new.md', subject: 'Alice', attribute: 'x' }), 'fresh');
    expect((await p.list({ subject: 'alice', attribute: 'x', allowedSensitivities: NORMAL, limit: 10 })).map((n) => n.path)).toEqual([
      'new.md',
    ]);
    const raw = new DatabaseSync(dbPath);
    try {
      expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(3);
    } finally {
      raw.close();
    }
  });
});
