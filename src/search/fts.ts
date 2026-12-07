import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { StorageError } from '../storage/errors.js';
import { SENSITIVITIES, type Sensitivity } from '../schema/note.js';
import { trimEndChars } from '../security/trim.js';
import type { IndexedNote, SearchFilters, SearchHit, SearchProvider, SearchQuery } from './types.js';

/** Bump when the table layout changes: an index with another version is moved aside and rebuilt. */
const SCHEMA_VERSION = 3;
const BUSY_TIMEOUT_MS = 5000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
/**
 * Upper bound on words in one MATCH expression. SQLite accepted 2 000 AND-ed terms when probed, so this
 * is not about errors: it bounds the cost of one query, since a 10 000 character query of one-letter
 * words would otherwise make FTS5 intersect thousands of posting lists. Words after the 32nd are ignored
 * (documented on the service SearchInputSchema). Callers also cap query length.
 */
const MAX_QUERY_TOKENS = 32;
/** Words in a snippet, and how many of them may come before the first match. */
const SNIPPET_TOKENS = 12;
const SNIPPET_LEAD_TOKENS = 4;

// `rid` ties the three tables together; `path` is the natural key the rest of the gateway uses.
// bm25 column order in the search query (title, tags, body) must match the FTS column order below.
const SCHEMA_SQL = `
  CREATE TABLE notes (
    rid INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    managed INTEGER NOT NULL,
    id TEXT,
    type TEXT,
    title TEXT NOT NULL,
    status TEXT,
    tier TEXT,
    sensitivity TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    subject TEXT,
    attribute TEXT,
    subject_key TEXT,
    attribute_key TEXT,
    created_by TEXT,
    updated TEXT,
    hash TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL
  );
  CREATE INDEX notes_id ON notes (id);
  CREATE INDEX notes_content_hash ON notes (content_hash);
  CREATE INDEX notes_subject_key ON notes (subject_key, attribute_key);
  CREATE TABLE note_tags (
    rid INTEGER NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (rid, tag)
  ) WITHOUT ROWID;
  CREATE INDEX note_tags_tag ON note_tags (tag);
  CREATE VIRTUAL TABLE notes_fts_normal USING fts5(title, tags, body, tokenize = 'unicode61 remove_diacritics 2');
  CREATE VIRTUAL TABLE notes_fts_private USING fts5(title, tags, body, tokenize = 'unicode61 remove_diacritics 2');
  CREATE VIRTUAL TABLE notes_fts_secret USING fts5(title, tags, body, tokenize = 'unicode61 remove_diacritics 2');
`;

/**
 * One FTS table per sensitivity (an access class). bm25 ranks with statistics of the whole table it
 * searches (document count, term frequencies), so rows a caller may not see must never share a table with
 * rows it may see: otherwise hidden notes shift visible scores and order (a side channel). Every reader
 * of an FTS table is cleared for all its rows. Folders are not an access class: FOLDER_POLICY governs
 * agent writes only and hides no folder from reads.
 */
function ftsTable(sensitivity: Sensitivity): string {
  return `notes_fts_${sensitivity}`;
}

interface NoteRow {
  path: string;
  managed: number;
  id: string | null;
  type: string | null;
  title: string;
  status: string | null;
  tier: string | null;
  sensitivity: string;
  tags_json: string;
  subject: string | null;
  attribute: string | null;
  created_by: string | null;
  updated: string | null;
  hash: string;
  content_hash: string;
  mtime_ms: number;
  size: number;
}

type HitRow = NoteRow & { rid: number; rank: number };

function toNote(r: NoteRow): IndexedNote {
  const note = {
    path: r.path,
    managed: r.managed === 1,
    id: r.id,
    type: r.type,
    title: r.title,
    status: r.status,
    tier: r.tier,
    sensitivity: r.sensitivity,
    tags: JSON.parse(r.tags_json) as string[],
    createdBy: r.created_by,
    updated: r.updated,
    hash: r.hash,
    contentHash: r.content_hash,
    mtimeMs: r.mtime_ms,
    size: r.size,
  } as IndexedNote;
  // Optional fields are left out rather than set to undefined, so a round trip compares equal.
  if (r.subject !== null) note.subject = r.subject;
  if (r.attribute !== null) note.attribute = r.attribute;
  return note;
}

/**
 * The word tokens of user text, as search sees them: runs of Unicode letters, combining marks, digits and
 * underscores that contain a letter or digit (a lone underscore or mark would be an empty phrase after
 * tokenisation), at most MAX_QUERY_TOKENS of them. Case and diacritics are not folded here.
 */
export function searchTokens(text: string): string[] {
  // \p{M} keeps combining marks inside a word: FTS5's unicode61 keeps Latin diacritics in the token, and
  // splitting at them turns NFD 'résumé' into 're' + 'sume' and Indic words into single letters.
  return (text.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []).filter((t) => /[\p{L}\p{N}]/u.test(t)).slice(0, MAX_QUERY_TOKENS);
}

/**
 * Turns user text into an FTS5 MATCH expression, or undefined when there is nothing to search for.
 * The text is never passed to FTS5 as syntax: only Unicode word tokens survive, each is quoted
 * (so AND, NEAR, column filters and `-` are plain words). `all` (the default) requires every word and
 * makes the last one a prefix match; `any` matches a note with at least one of the words (no prefix),
 * for finding similar notes, best match first.
 */
export function buildMatchExpression(text: string, mode: 'all' | 'any' = 'all'): string | undefined {
  const tokens = searchTokens(text);
  if (tokens.length === 0) return undefined;
  const quoted = tokens.map((t) => `"${t.replaceAll('"', '""')}"`);
  if (mode === 'any') return quoted.join(' OR ');
  return `${quoted.join(' AND ')}*`;
}

/** Invisible format characters (zero-width space, soft hyphen, BOM, bidi marks, ZWJ, ZWNJ...). */
const INVISIBLE = /\p{Cf}/u;

/**
 * The key a note's `subject` or `attribute` is looked up under: Unicode compatibility form (full-width letters
 * become ASCII), lower-cased, invisible format characters (zero-width space, soft hyphen, BOM, bidi marks...)
 * removed except ZWJ and ZWNJ (scripts need them), every run of whitespace one space, trimmed. `undefined` when
 * nothing is left. Case is folded with `toLowerCase` only: `ß` does not match `SS`.
 * Linear in the text (one pass, no pattern with a nested quantifier).
 */
export function metaKey(value: string): string | undefined {
  let out = '';
  let pendingSpace = false;
  for (const ch of value.normalize('NFKC').toLowerCase()) {
    if (ch !== '\u200c' && ch !== '\u200d' && INVISIBLE.test(ch)) continue; // invisible: `Ali<ZWSP>ce` is `Alice`
    if (ch.trim() === '') {
      pendingSpace = out !== '';
      continue;
    }
    if (pendingSpace) out += ' ';
    pendingSpace = false;
    out += ch;
  }
  return out === '' ? undefined : out;
}

/** Case and diacritics folded the way the index tokeniser does (unicode61, remove_diacritics 2), near enough. */
function foldWord(w: string): string {
  if (!/[^\x00-\x7f]/.test(w)) return w.toLowerCase();
  return w.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * A snippet of at most SNIPPET_TOKENS words around the first match, matched words in [brackets], `…` where
 * the text continues. The columns are tried in the order title, tags, body and the first one with a match is
 * used; when none matches (a tokeniser difference), the first words of the first non-empty column. Linear in
 * the text and it stops reading once the window is full; query text is never interpreted as syntax.
 */
function makeSnippet(columns: readonly string[], queryTokens: readonly string[]): string {
  const wanted = queryTokens.map(foldWord);
  const isMatch = (word: string): boolean => {
    const w = foldWord(word);
    return wanted.some((t, i) => (i === wanted.length - 1 ? w.startsWith(t) : w === t));
  };
  const wordRe = /[\p{L}\p{M}\p{N}_]+/gu;
  let fallback: string | undefined;
  for (const text of columns) {
    if (text.trim() === '') continue;
    fallback ??= text;
    const spans: Array<{ start: number; end: number }> = [];
    let first = -1;
    for (const m of text.matchAll(wordRe)) {
      spans.push({ start: m.index, end: m.index + m[0].length });
      if (first === -1 && isMatch(m[0])) first = spans.length - 1;
      if (first !== -1 && spans.length >= first + SNIPPET_TOKENS) break;
    }
    if (first === -1) continue;
    const from = Math.max(0, first - SNIPPET_LEAD_TOKENS);
    const to = Math.min(spans.length, from + SNIPPET_TOKENS);
    let out = '';
    let at = spans[from]!.start;
    for (let i = from; i < to; i++) {
      const sp = spans[i]!;
      out += text.slice(at, sp.start);
      const w = text.slice(sp.start, sp.end);
      out += isMatch(w) ? `[${w}]` : w;
      at = sp.end;
    }
    const lead = text.slice(0, spans[from]!.start).trim() !== '';
    const tail = text.slice(spans[to - 1]!.end, spans[to - 1]!.end + 64).trim() !== '';
    return `${lead ? '…' : ''}${out}${tail ? '…' : ''}`.replace(/\s+/g, ' ').trim();
  }
  if (fallback === undefined) return '';
  return Array.from(fallback.slice(0, 400).matchAll(wordRe), (m) => m[0]).slice(0, SNIPPET_TOKENS).join(' ');
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

/** `col IN (?, ?, ...)` with bound values; an empty list is false so it matches nothing. */
function inClause(column: string, values: readonly string[], params: SQLInputValue[]): string {
  if (values.length === 0) return '0';
  params.push(...values);
  return `${column} IN (${values.map(() => '?').join(', ')})`;
}

/** Shared WHERE fragments for search and list; every value is bound, never interpolated. */
function filterClauses(
  f: SearchFilters | undefined,
  allowedSensitivities: readonly string[],
  params: SQLInputValue[],
): string[] {
  const clauses = [inClause('n.sensitivity', allowedSensitivities, params)];
  if (f?.types) clauses.push(inClause('n.type', f.types, params));
  if (f?.statuses) clauses.push(inClause('n.status', f.statuses, params));
  if (f?.createdBy) clauses.push(inClause('n.created_by', f.createdBy, params));
  for (const tag of f?.tags ?? []) {
    clauses.push('EXISTS (SELECT 1 FROM note_tags t WHERE t.rid = n.rid AND t.tag = ?)');
    params.push(tag);
  }
  const prefix = normalisePathPrefix(f?.pathPrefix);
  if (prefix) {
    // Equality on a substring instead of LIKE: `%` and `_` in a folder name stay literal, and the
    // added '/' keeps `03-Knowledge` from matching `03-Knowledgebase/...`. `fold` (registered in
    // openValidated) lower-cases both sides because NTFS is case-insensitive but the index keeps the
    // on-disk case.
    clauses.push("(fold(n.path) = fold(?) OR substr(fold(n.path), 1, length(fold(?)) + 1) = fold(?) || '/')");
    params.push(prefix, prefix, prefix);
  }
  return clauses;
}

/** Backslashes become '/', leading and trailing slashes go; undefined means no path filter. */
function normalisePathPrefix(prefix: string | undefined): string | undefined {
  const p = prefix === undefined ? undefined : trimEndChars(prefix.replaceAll('\\', '/').replace(/^\/+/, ''), '/');
  return p ? p : undefined;
}

/**
 * The index is derived data that holds note text, so a bad one is deleted, never kept. Also removes the
 * `.corrupt-*` copies that earlier versions set aside.
 */
function sweepAside(dbPath: string): void {
  const dir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.corrupt-`;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(prefix)) fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch {
    // no folder yet, or a file is held open: the next open tries again
  }
}

function discard(dbPath: string): void {
  for (const ext of ['', '-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });
}

/** The file or its schema is bad: the index can be thrown away and rebuilt from the vault. */
class IndexCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexCorruptError';
  }
}

// Primary SQLite result codes (the extended code is `errcode & 0xff`).
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * Only these mean "this file is damaged". BUSY, LOCKED, IOERR, CANTOPEN, FULL and friends say nothing
 * about the file, and moving a healthy index aside because another process held a lock would lose it.
 */
function isCorruption(err: unknown): boolean {
  if (err instanceof IndexCorruptError) return true;
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && ((code & 0xff) === SQLITE_CORRUPT || (code & 0xff) === SQLITE_NOTADB);
}

/** A failed statement may already have rolled the transaction back; that must not hide the real error. */
function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // No transaction is active any more.
  }
}

/** Opens and validates the file; throws if it is not a healthy index of the current version. */
function openValidated(dbPath: string, busyTimeoutMs: number): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    // SQLite's lower() only folds ASCII; path comparisons need Unicode case folding.
    db.function('fold', { deterministic: true }, (v) => (typeof v === 'string' ? v.toLowerCase() : v));
    // On a file that is not a database this is where SQLite first complains.
    db.exec('PRAGMA journal_mode = WAL');
    // One writer creates the schema while a second opener waits on the lock, then sees version 1.
    db.exec('BEGIN IMMEDIATE');
    try {
      const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      const tables = (db.prepare('SELECT count(*) AS c FROM sqlite_master').get() as { c: number }).c;
      if (version === 0 && tables === 0) {
        db.exec(SCHEMA_SQL);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      } else if (version !== SCHEMA_VERSION) {
        throw new IndexCorruptError(`index schema version ${version}, expected ${SCHEMA_VERSION}`);
      }
      db.exec('COMMIT');
    } catch (err) {
      rollbackQuietly(db);
      throw err;
    }
    // quick_check also runs the FTS5 integrity check of the notes_fts_* tables on this SQLite, so no separate
    // 'integrity-check' command is needed (a damaged FTS index is covered by a test).
    const check = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
    if (check.length !== 1 || check[0]!.quick_check !== 'ok') throw new IndexCorruptError('index failed quick_check');
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Already unusable; the original error is the one that matters.
    }
    throw err;
  }
}

function openOrRebuild(dbPath: string, busyTimeoutMs: number): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  sweepAside(dbPath);
  if (!fs.existsSync(dbPath)) {
    // Side files of a database that is gone must not be replayed into the fresh file.
    for (const ext of ['-wal', '-shm']) {
      try {
        fs.rmSync(dbPath + ext, { force: true });
      } catch {
        // Held open by a live process: it is not an orphan, leave it.
      }
    }
  }
  try {
    return openValidated(dbPath, busyTimeoutMs);
  } catch (err) {
    if (!isCorruption(err)) {
      throw new StorageError('WRITE_FAILED', `could not open the search index at ${dbPath}`, { cause: err });
    }
    // Damaged or from another schema version: it is derived data, so rebuild from the vault later.
    try {
      discard(dbPath);
      return openValidated(dbPath, busyTimeoutMs);
    } catch (rebuildErr) {
      throw new StorageError('WRITE_FAILED', `could not rebuild the search index at ${dbPath}`, {
        cause: rebuildErr,
      });
    }
  }
}

/**
 * SQLite FTS5 search provider. The index is derived data in a single file; every method is async
 * because the interface is shared with future providers, although `node:sqlite` is synchronous.
 */
export async function createFtsProvider(
  dbPath: string,
  opts: { busyTimeoutMs?: number } = {},
): Promise<SearchProvider> {
  const db = openOrRebuild(dbPath, opts.busyTimeoutMs ?? BUSY_TIMEOUT_MS);

  function run<T>(what: string, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      throw new StorageError('READ_FAILED', `search index ${what} failed`, { cause: err });
    }
  }

  function inTransaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      rollbackQuietly(db);
      throw err;
    }
  }

  function deleteByRid(rid: number): void {
    for (const sens of SENSITIVITIES) db.prepare(`DELETE FROM ${ftsTable(sens)} WHERE rowid = ?`).run(rid);
    db.prepare('DELETE FROM note_tags WHERE rid = ?').run(rid);
    db.prepare('DELETE FROM notes WHERE rid = ?').run(rid);
  }

  function deleteByPath(p: string): void {
    const row = db.prepare('SELECT rid FROM notes WHERE path = ?').get(p) as { rid: number } | undefined;
    if (row) deleteByRid(row.rid);
  }

  return {
    async search(q: SearchQuery): Promise<SearchHit[]> {
      const match = buildMatchExpression(q.text, q.matchMode);
      if (match === undefined) return [];
      const limit = clampLimit(q.limit);
      const offset = clampOffset(q.offset);
      // Each allowed partition is searched on its own (its bm25 statistics hold only rows of that
      // sensitivity), then merged. Every merged row is visible to the caller, so ordering by bm25 across
      // partitions reveals nothing hidden. Offset/limit apply after the merge.
      const partitions = SENSITIVITIES.filter((s) => q.allowedSensitivities.includes(s));
      return run('search', () => {
        const rows: HitRow[] = [];
        for (const sens of partitions) {
          const fts = ftsTable(sens);
          const params: SQLInputValue[] = [match];
          const where = filterClauses(q.filters, [sens], params);
          // bm25 is lower-is-better and negative; weights follow the column order title, tags, body.
          const sql = `
            SELECT n.*, bm25(${fts}, 5.0, 3.0, 1.0) AS rank
            FROM ${fts} JOIN notes n ON n.rid = ${fts}.rowid
            WHERE ${fts} MATCH ? AND ${where.join(' AND ')}
            ORDER BY rank, n.path
            LIMIT ?`;
          params.push(offset + limit);
          rows.push(...(db.prepare(sql).all(...params) as unknown as HitRow[]));
        }
        rows.sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        // Snippets are cut in code, only for the rows handed out: FTS5's snippet() is quadratic in the number
        // of matches in a column (a 200 000 character note full of the searched word took 2 s, 1 MB 47 s),
        // and a note of 5 MB would freeze the process for minutes on a common word.
        const tokens = searchTokens(q.text);
        return rows.slice(offset, offset + limit).map((r) => {
          const cols = db
            .prepare(`SELECT title, tags, body FROM ${ftsTable(r.sensitivity as Sensitivity)} WHERE rowid = ?`)
            .get(r.rid) as { title: string; tags: string; body: string } | undefined;
          return {
            note: toNote(r),
            snippet: cols ? makeSnippet([cols.title, cols.tags, cols.body], tokens) : '',
            score: -r.rank,
          };
        });
      });
    },

    async list(f): Promise<IndexedNote[]> {
      const params: SQLInputValue[] = [];
      const where = filterClauses(f, f.allowedSensitivities, params);
      // subject and attribute are compared by their folded keys (metaKey); a value with no key matches nothing.
      for (const [column, value] of [
        ['subject_key', f.subject],
        ['attribute_key', f.attribute],
      ] as const) {
        if (value === undefined) continue;
        const key = metaKey(value);
        if (key === undefined) {
          where.push('0');
        } else {
          where.push(`n.${column} = ?`);
          params.push(key);
        }
      }
      params.push(clampLimit(f.limit));
      const sql = `SELECT n.* FROM notes n WHERE ${where.join(' AND ')} ORDER BY n.updated DESC, n.path LIMIT ?`;
      return run('list', () => (db.prepare(sql).all(...params) as unknown as NoteRow[]).map(toNote));
    },

    async findById(id, opts) {
      return run('lookup', () => {
        const params: SQLInputValue[] = [id];
        const visible = opts?.allowedSensitivities ? ` AND ${inClause('sensitivity', opts.allowedSensitivities, params)}` : '';
        const r = db.prepare(`SELECT * FROM notes WHERE id = ?${visible} ORDER BY path LIMIT 1`).get(...params) as
          | NoteRow
          | undefined;
        return r ? toNote(r) : undefined;
      });
    },

    async findByPath(p) {
      return run('lookup', () => {
        const r = db.prepare('SELECT * FROM notes WHERE path = ?').get(p) as NoteRow | undefined;
        return r ? toNote(r) : undefined;
      });
    },

    async findByContentHash(contentHash, opts) {
      return run('lookup', () => {
        const params: SQLInputValue[] = [contentHash];
        let where = 'content_hash = ?';
        if (opts?.excludePath !== undefined) {
          where += ' AND path <> ?';
          params.push(opts.excludePath);
        }
        if (opts?.allowedSensitivities !== undefined) where += ` AND ${inClause('sensitivity', opts.allowedSensitivities, params)}`;
        const rows = db.prepare(`SELECT * FROM notes WHERE ${where} ORDER BY path`).all(...params);
        return (rows as unknown as NoteRow[]).map(toNote);
      });
    },

    async upsert(note, body) {
      try {
        inTransaction(() => {
          // Delete then insert inside one transaction, so a reader never sees the note half-replaced.
          deleteByPath(note.path);
          const { lastInsertRowid } = db
            .prepare(
              `INSERT INTO notes (path, managed, id, type, title, status, tier, sensitivity, tags_json, subject,
                 attribute, subject_key, attribute_key, created_by, updated, hash, content_hash, mtime_ms, size)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              note.path,
              note.managed ? 1 : 0,
              note.id,
              note.type,
              note.title,
              note.status,
              note.tier,
              note.sensitivity,
              JSON.stringify(note.tags),
              note.subject ?? null,
              note.attribute ?? null,
              note.subject === undefined ? null : (metaKey(note.subject) ?? null),
              note.attribute === undefined ? null : (metaKey(note.attribute) ?? null),
              note.createdBy,
              note.updated,
              note.hash,
              note.contentHash,
              note.mtimeMs,
              note.size,
            );
          const rid = Number(lastInsertRowid);
          const addTag = db.prepare('INSERT OR IGNORE INTO note_tags (rid, tag) VALUES (?, ?)');
          for (const tag of note.tags) addTag.run(rid, tag);
          if (!SENSITIVITIES.includes(note.sensitivity)) throw new Error(`unknown sensitivity for ${note.path}`);
          db.prepare(`INSERT INTO ${ftsTable(note.sensitivity)} (rowid, title, tags, body) VALUES (?, ?, ?, ?)`).run(
            rid,
            note.title,
            note.tags.join(' '),
            body,
          );
        });
      } catch (err) {
        throw new StorageError('WRITE_FAILED', `search index upsert failed for ${note.path}`, { cause: err });
      }
    },

    async remove(p) {
      try {
        inTransaction(() => deleteByPath(p));
      } catch (err) {
        throw new StorageError('WRITE_FAILED', `search index remove failed for ${p}`, { cause: err });
      }
    },

    async manifest() {
      return run('manifest', () =>
        (
          db.prepare('SELECT path, mtime_ms, size, hash FROM notes ORDER BY path').all() as unknown as Array<{
            path: string;
            mtime_ms: number;
            size: number;
            hash: string;
          }>
        ).map((r) => ({ path: r.path, mtimeMs: r.mtime_ms, size: r.size, hash: r.hash })),
      );
    },

    async clear() {
      try {
        inTransaction(() => {
          for (const sens of SENSITIVITIES) db.exec(`DELETE FROM ${ftsTable(sens)};`);
          db.exec('DELETE FROM note_tags; DELETE FROM notes;');
        });
      } catch (err) {
        throw new StorageError('WRITE_FAILED', 'search index clear failed', { cause: err });
      }
    },

    async close() {
      if (db.isOpen) db.close();
    },
  };
}
