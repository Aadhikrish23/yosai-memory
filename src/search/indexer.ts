/**
 * Vault indexer: keeps the derived search index in line with the Markdown files on disk.
 *
 * Staleness is decided by (mtimeMs, size) only. A tool that rewrites a note and preserves both would leave a
 * stale row until `reindex()`, which re-reads every file and is the documented way to heal the index.
 *
 * `contentHash` of an EMPTY body (see `isEmptyBody`) is the same for every note, so a duplicate check must
 * not treat two empty bodies as duplicates.
 *
 * Text is never matched with a regular expression that can backtrack on long runs of the same character:
 * note titles and secret markers are found by linear scans over a bounded number of lines and characters,
 * and the indexer never parses YAML itself.
 *
 * Which notes are secret, and how front matter is read, is decided by `classifyText` (src/note/classify.ts):
 * front matter that is big or uses explicit `? ` keys is never handed to the YAML parser, and secret notes are
 * found by a fail-closed scan of the front matter in two tiers. The indexer only builds rows from its verdict.
 */
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { classifyText, MAX_LINE_CHARS } from '../note/classify.js';
import { trimEndChars } from '../security/trim.js';
import { PathSecurityError, resolveVaultPath } from '../security/vault-path.js';
import { StorageError } from '../storage/errors.js';
import { sha256Hex } from '../storage/hash.js';
import type { IndexedNote, SearchProvider } from './types.js';

const realpathNative = promisify(fs.realpath.native);

/** Bigger files are not read at all (a 5 MB note is almost certainly not a note). */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const READ_CONCURRENCY = 8;
/** Never indexed, at any depth; compared without case and without Windows' ignored trailing dots/spaces. */
const EXCLUDED_NAMES = new Set(['.git', '.obsidian', '.trash', '_gateway-state']);
/** Title scan: only the first lines, only the start of each line, and a capped result. */
const MAX_HEADING_LINES = 200;
const MAX_TITLE_CHARS = 200;

/**
 * What one pass did. `scanned` is the number of `.md` files the walk found (including ones it then skipped).
 * `skipped` counts files that were looked at but are not in the index afterwards (too big, not UTF-8 text,
 * unreadable, secret) plus symbolic links and junctions, which are never followed; it is counted even when
 * the file had a row that `removed` then deleted. Excluded folders and files that are not `.md` are not counted.
 */
export interface IndexReport {
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  skipped: number;
}

export interface Indexer {
  /** Re-reads every note and drops rows for files that are gone; the result equals a rebuild from scratch. */
  reindex(): Promise<IndexReport>;
  /** Re-reads only new or changed (mtime or size) files and drops rows for files that vanished. */
  sync(): Promise<IndexReport>;
  /**
   * Re-indexes one vault-relative path. 'removed' means a row was deleted because the file is gone, secret
   * or no longer indexable; 'skipped' means nothing was indexed and nothing was removed (also for paths
   * that are reserved, outside the vault, not `.md` or excluded).
   */
  indexPath(relPath: string): Promise<'indexed' | 'removed' | 'skipped'>;
}

/**
 * SHA-256 hex of the body after trim, whitespace collapse and lower-casing: equal for the same text.
 * All empty bodies hash alike; check `isEmptyBody` before treating equal hashes as duplicates.
 */
export function contentHashOf(body: string): string {
  return sha256Hex(body.trim().replace(/\s+/g, ' ').toLowerCase());
}

/** True when the body has no text (only whitespace); such notes must not count as duplicates of each other. */
export function isEmptyBody(body: string): boolean {
  return body.trim() === '';
}

function isExcludedName(name: string): boolean {
  return EXCLUDED_NAMES.has(trimEndChars(name, '. ').toLowerCase());
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function foldCase(p: string): string {
  return p.toLowerCase();
}

/**
 * The first Markdown heading outside code fences, without its `#` marks and closing `#`s, at most
 * 200 characters. Linear: looks at the first 200 lines and the first 2 000 characters of each, with no
 * backtracking pattern on note text.
 */
function firstHeading(body: string): string | undefined {
  let fence: string | undefined;
  let pos = 0;
  for (let n = 0; n < MAX_HEADING_LINES && pos <= body.length; n++) {
    let end = body.indexOf('\n', pos);
    if (end === -1) end = body.length;
    const line = body.slice(pos, Math.min(end, pos + MAX_LINE_CHARS));
    pos = end + 1;

    let i = 0;
    while (i < 3 && line[i] === ' ') i++;
    if (line.startsWith('```', i) || line.startsWith('~~~', i)) {
      const marker = line.slice(i, i + 3);
      if (fence === undefined) fence = marker;
      else if (fence === marker) fence = undefined;
      continue;
    }
    if (fence !== undefined || line[i] !== '#') continue;

    let level = 0;
    while (line[i + level] === '#') level++;
    const next = line[i + level];
    if (level > 6 || (next !== ' ' && next !== '\t')) continue;

    let title = line.slice(i + level).trim();
    // A closing run of `#` counts only after a space (or when it is all there is).
    let j = title.length;
    while (j > 0 && title[j - 1] === '#') j--;
    if (j < title.length && (j === 0 || title[j - 1] === ' ' || title[j - 1] === '\t')) title = title.slice(0, j).trimEnd();
    if (title !== '') return title.slice(0, MAX_TITLE_CHARS);
  }
  return undefined;
}

function fileTitle(rel: string): string {
  return path.posix.basename(rel).replace(/\.md$/i, '');
}

type Built = { kind: 'secret' } | { kind: 'note'; note: IndexedNote; body: string };

function buildNote(rel: string, text: string, file: { hash: string; mtimeMs: number; size: number }): Built {
  const classified = classifyText(text);
  if (classified.secret) return { kind: 'secret' };
  const { meta, body } = classified;

  if (meta) {
    const note: IndexedNote = {
      path: rel,
      managed: true,
      id: meta.id,
      type: meta.type,
      title: meta.title.trim() || fileTitle(rel),
      status: meta.status,
      tier: meta.tier,
      sensitivity: meta.sensitivity,
      tags: meta.tags,
      createdBy: meta.created_by,
      updated: meta.updated,
      hash: file.hash,
      contentHash: contentHashOf(body),
      mtimeMs: file.mtimeMs,
      size: file.size,
    };
    if (meta.subject !== undefined) note.subject = meta.subject;
    if (meta.attribute !== undefined) note.attribute = meta.attribute;
    return { kind: 'note', note, body };
  }

  return {
    kind: 'note',
    body,
    note: {
      path: rel,
      managed: false,
      id: null,
      type: null,
      title: firstHeading(body) ?? fileTitle(rel),
      status: null,
      tier: null,
      sensitivity: 'private',
      tags: [],
      createdBy: null,
      updated: null,
      hash: file.hash,
      contentHash: contentHashOf(body),
      mtimeMs: file.mtimeMs,
      size: file.size,
    },
  };
}

/**
 * What reading one file came to. Everything but 'indexable' means the file must not be in the index.
 * 'skip' is a verdict about the content (too big, not UTF-8 text, excluded); 'unreadable' is a read error
 * that may pass (busy, no permission), so it is never remembered.
 */
type Outcome =
  | { kind: 'indexable'; note: IndexedNote; body: string }
  | { kind: 'secret' | 'skip' | 'unreadable' | 'gone' };

interface FileStat {
  mtimeMs: number;
  size: number;
}

async function readOutcome(abs: string, rel: string, st: FileStat): Promise<Outcome> {
  if (st.size > MAX_FILE_BYTES) return { kind: 'skip' };
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(abs);
  } catch (err) {
    const code = errCode(err);
    // Busy (Obsidian, antivirus), no permission, a folder: this file is skipped, the run goes on.
    return { kind: code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unreadable' };
  }
  if (bytes.length > MAX_FILE_BYTES) return { kind: 'skip' };
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || text.includes('\u0000')) return { kind: 'skip' };
  const built = buildNote(rel, text, { hash: sha256Hex(bytes), mtimeMs: st.mtimeMs, size: st.size });
  return built.kind === 'secret' ? { kind: 'secret' } : { kind: 'indexable', note: built.note, body: built.body };
}

/** Runs `fn` over `items` with at most `limit` in flight; waits for all, then rethrows the first error. */
async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async (): Promise<void> => {
    while (failures.length === 0) {
      const item = items[next++];
      if (next > items.length) return;
      try {
        await fn(item as T);
      } catch (err) {
        failures.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
}

interface Candidate extends FileStat {
  rel: string;
  abs: string;
}

interface Walked {
  files: Candidate[];
  skipped: number;
  /** True for paths the walk could not look at (a folder that cannot be listed, a file that cannot be stat-ed). */
  keepRowsOf(rel: string): boolean;
}

export function createIndexer(args: { vaultPath: string; provider: SearchProvider }): Indexer {
  const { vaultPath, provider } = args;

  /** Finds every `.md` file under the vault; links and excluded folders are not entered. */
  async function walk(): Promise<Walked> {
    const found: Array<{ rel: string; abs: string }> = [];
    let skipped = 0;
    const unlistedDirs: string[] = [];
    const unstatable = new Set<string>();
    const pending = [''];
    while (pending.length > 0) {
      const relDir = pending.pop()!;
      const absDir = relDir === '' ? vaultPath : path.join(vaultPath, ...relDir.split('/'));
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(absDir, { withFileTypes: true });
      } catch (err) {
        if (relDir === '') {
          throw new StorageError('READ_FAILED', `could not read the vault folder ${vaultPath}`, { cause: err });
        }
        // Gone since the parent was listed: nothing there. Anything else (busy, no permission): we do not
        // know what is in it, so its rows must survive this pass.
        if (errCode(err) !== 'ENOENT' && errCode(err) !== 'ENOTDIR') {
          skipped++;
          unlistedDirs.push(relDir);
        }
        continue;
      }
      for (const entry of entries) {
        if (isExcludedName(entry.name)) continue;
        // A junction is reported as a symbolic link too; neither is followed.
        if (entry.isSymbolicLink()) {
          skipped++;
          continue;
        }
        const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
        if (entry.isDirectory()) pending.push(rel);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) found.push({ rel, abs: path.join(absDir, entry.name) });
      }
    }

    const files: Candidate[] = [];
    await forEachLimited(found, READ_CONCURRENCY, async (f) => {
      try {
        const st = await fs.promises.lstat(f.abs);
        if (st.isSymbolicLink()) skipped++;
        else if (st.isFile()) files.push({ ...f, mtimeMs: st.mtimeMs, size: st.size });
      } catch (err) {
        // Deleted since the directory was listed: gone. Not statable for another reason: keep its row.
        if (errCode(err) !== 'ENOENT' && errCode(err) !== 'ENOTDIR') {
          skipped++;
          unstatable.add(f.rel);
        }
      }
    });
    return { files, skipped, keepRowsOf: (p) => unstatable.has(p) || unlistedDirs.some((d) => p.startsWith(`${d}/`)) };
  }

  /** Files decided not indexable (secret, binary, too big) by their (mtime, size); sync() does not re-read them. */
  const notIndexable = new Map<string, FileStat>();

  function isRemembered(f: Candidate): boolean {
    const known = notIndexable.get(f.rel);
    return known !== undefined && known.mtimeMs === f.mtimeMs && known.size === f.size;
  }

  function remember(rel: string, outcome: Outcome, st: FileStat): void {
    if (outcome.kind === 'secret' || outcome.kind === 'skip') notIndexable.set(rel, { mtimeMs: st.mtimeMs, size: st.size });
    else notIndexable.delete(rel);
  }

  /** Brings the index row of one file in line with what is on disk; returns what happened to the row. */
  async function settle(rel: string, outcome: Outcome, hadRow: boolean, report: IndexReport): Promise<void> {
    if (outcome.kind === 'indexable') {
      await provider.upsert(outcome.note, outcome.body);
      if (hadRow) report.updated++;
      else report.added++;
      return;
    }
    if (outcome.kind !== 'gone') report.skipped++;
    if (hadRow) {
      await provider.remove(rel);
      report.removed++;
    }
  }

  /**
   * `force` re-reads every file; either way rows are replaced one by one and the index is never emptied
   * first, so a failure midway leaves the old rows, not an empty index. Rows of files that are gone,
   * secret, unreadable or otherwise not indexable are removed, so the result equals a rebuild from scratch.
   */
  async function pass(force: boolean): Promise<IndexReport> {
    const { files, skipped, keepRowsOf } = await walk();
    const manifest = new Map((await provider.manifest()).map((m) => [m.path, m]));
    const report: IndexReport = { scanned: files.length, added: 0, updated: 0, removed: 0, skipped };
    const seen = new Set<string>();

    await forEachLimited(files, READ_CONCURRENCY, async (f) => {
      seen.add(f.rel);
      const row = manifest.get(f.rel);
      if (!force && row && row.mtimeMs === f.mtimeMs && row.size === f.size) return;
      if (!force && !row && isRemembered(f)) {
        report.skipped++;
        return;
      }
      const outcome = await readOutcome(f.abs, f.rel, f);
      remember(f.rel, outcome, f);
      await settle(f.rel, outcome, row !== undefined, report);
    });

    for (const stalePath of manifest.keys()) {
      if (seen.has(stalePath) || keepRowsOf(stalePath)) continue;
      await provider.remove(stalePath);
      report.removed++;
    }
    for (const rememberedPath of notIndexable.keys()) {
      if (!seen.has(rememberedPath) && !keepRowsOf(rememberedPath)) notIndexable.delete(rememberedPath);
    }
    return report;
  }

  async function indexOne(relPath: string): Promise<'indexed' | 'removed' | 'skipped'> {
    let abs: string;
    let realRoot: string;
    try {
      abs = await resolveVaultPath(vaultPath, relPath);
      realRoot = await realpathNative(vaultPath);
    } catch (err) {
      if (err instanceof PathSecurityError) return 'skipped';
      throw new StorageError('READ_FAILED', `could not check ${vaultPath}`, { cause: err });
    }
    // resolveVaultPath returns the spelling on disk for everything that exists.
    const segments = path.relative(realRoot, abs).split(path.sep);
    if (segments[0] === '' || segments[0] === '..' || !/\.md$/i.test(abs)) return 'skipped';
    const rel = segments.join('/');
    const excluded = segments.some(isExcludedName);

    let outcome: Outcome;
    if (excluded) {
      outcome = { kind: 'skip' };
    } else {
      let st: fs.Stats | undefined;
      try {
        st = await fs.promises.lstat(abs);
      } catch (err) {
        // Not statable for a reason other than "gone": leave the index as it is.
        if (errCode(err) !== 'ENOENT' && errCode(err) !== 'ENOTDIR') return 'skipped';
      }
      outcome = st === undefined ? { kind: 'gone' } : st.isFile() ? await readOutcome(abs, rel, st) : { kind: 'skip' };
      if (st) remember(rel, outcome, st);
    }

    // On a case-insensitive file system a rename A.md -> a.md must leave one row, not two.
    const staleRows =
      process.platform === 'win32'
        ? (await provider.manifest()).filter((m) => m.path !== rel && foldCase(m.path) === foldCase(rel))
        : [];
    const hadRow = (await provider.findByPath(rel)) !== undefined;
    for (const stale of staleRows) await provider.remove(stale.path);

    const report: IndexReport = { scanned: 1, added: 0, updated: 0, removed: 0, skipped: 0 };
    await settle(rel, outcome, hadRow, report);
    if (report.added + report.updated > 0) return 'indexed';
    return report.removed > 0 || staleRows.length > 0 ? 'removed' : 'skipped';
  }

  // One operation at a time: two overlapping syncs would race on the same rows.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = queue.then(fn);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    reindex: () => serial(() => pass(true)),
    sync: () => serial(() => pass(false)),
    indexPath: (relPath) => serial(() => indexOne(relPath)),
  };
}
