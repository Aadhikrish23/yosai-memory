/**
 * The read path: `read`, `search` and `reindex` (reindex: owner and gateway only). The input/audit wrapper
 * is in run-op.ts.
 *
 * Leakage rules (see also service.ts):
 * - A hidden note and a missing note are indistinguishable: the same OpError('NOT_FOUND', 'note not found')
 *   with no hint and no cause, and the same audit entry (`error`, `not-found`, no path or id).
 * - Index rows are a hint, not the truth. `read` checks the row's sensitivity, reads the note fresh, and when
 *   the bytes differ from the row it re-indexes that one file (which drops secret notes, including broken
 *   front matter that still says secret) and checks again; the fresh metadata is then checked too.
 * - An id lookup only considers rows the actor may see, so a hidden twin with the same id never hides a
 *   visible note.
 * - `search` asks the provider only for the sensitivities the actor is cleared for, never `secret`. The
 *   provider keeps one FTS table per sensitivity, so hidden rows never enter the ranking statistics; the
 *   score handed out is the hit's position (1, 1/2, 1/3, ...), never raw bm25.
 * - Lookups take the same steps for a hidden and a missing note: a path read is one `findByPath` on the
 *   canonical path (no case-insensitive manifest scan), after a path resolution that makes the same
 *   file-system calls whether or not the file is on disk (`resolveVaultPath` with `equalise`: realpath and
 *   lstat of the target, realpath of its folder). Accepted residual timing: a failing call costs slightly
 *   more than a succeeding one, and `resolveVaultPath` costs more for a path whose folders do not exist
 *   (one more realpath per missing level), which reveals folders, not notes (docs/operations.md). A
 *   case-only rename (A.md -> a.md) is found again after the next sync.
 * - Audit entries carry paths, ids and counts only: never query text, snippets, titles or note text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ActorId } from '../agents.js';
import { SENSITIVITIES, type NoteStatus, type NoteType, type Sensitivity } from '../schema/note.js';
import type { IndexReport } from '../search/indexer.js';
import type { SearchFilters, SearchHit, SearchProvider } from '../search/types.js';
import { PathSecurityError, resolveVaultPath } from '../security/vault-path.js';
import type { AuditLog } from '../storage/audit.js';
import { StorageError } from '../storage/errors.js';
import type { StoredNote, VaultStore } from '../storage/vault-store.js';
import { canSee, type ClearanceProvider } from './access.js';
import { notFound, OpError } from './errors.js';
import { DEFAULT_RESULTS, MAX_RESULTS } from './limits.js';
import { auditAs, runOp, type AuditFields } from './run-op.js';
import { NOTE_ID_PATTERN, ReadInputSchema, ReindexInputSchema, SearchInputSchema } from './schemas.js';
import type { IndexHandle } from './service.js';

const realpathNative = promisify(fs.realpath.native);

export interface OpContext {
  vaultPath: string;
  store: VaultStore;
  audit: AuditLog;
  /** The gateway's state folder (the daily audit files are read from `<statePath>/audit`). */
  statePath: string;
  clearance: ClearanceProvider;
  index: IndexHandle;
  isClosed(): boolean;
}

/**
 * `indexed` is true when the index row already matched the bytes on disk; false when the read found the
 * row stale and re-indexed the note on the way (a note that is not in the index at all is NOT_FOUND).
 */
export type ReadResult = { note: StoredNote; indexed: boolean };

export interface SearchHitView {
  id: string | null;
  path: string;
  title: string;
  type: NoteType | null;
  status: NoteStatus | null;
  snippet: string;
  score: number;
}

export type SearchResult = { hits: SearchHitView[]; limit: number; offset: number };

const HIDDEN_BY_DEFAULT: readonly NoteStatus[] = ['archived', 'rejected', 'superseded'];
/** Page size and page cap for the default-status scan (see `searchDefaultStatuses`). */
const SCAN_PAGE = MAX_RESULTS;
const MAX_SCAN_PAGES = 40;
/** How often `read` re-indexes a note whose bytes keep changing under it before giving up. */
const MAX_REREADS = 2;

function invalidRef(): OpError {
  const err = new OpError('INVALID_INPUT', 'ref must be a note id (mem-<uuid>) or a clean vault-relative .md path', {
    hint: 'use a path like 03-Knowledge/note.md',
  });
  return auditAs(err, 'denied', 'invalid-path');
}

/**
 * The canonical vault-relative path (forward slashes, on-disk spelling) for a caller's path. Same
 * derivation as VaultStore's private `checkPath` (not exported there, so repeated here): realpath of the
 * vault root, `resolveVaultPath`, `path.relative`. Refused paths are caller mistakes, not existence probes:
 * INVALID_INPUT with one generic message.
 */
async function canonicalPath(vaultPath: string, ref: string): Promise<string> {
  if (!/\.md$/i.test(ref)) throw invalidRef();
  try {
    // equalise: a hidden note that exists and a missing one make the same file-system calls (see below).
    return await resolveCanonical(vaultPath, ref, { equalise: true });
  } catch (err) {
    if (err instanceof PathSecurityError) throw invalidRef();
    throw err;
  }
}

/**
 * The canonical vault-relative path (forward slashes, on-disk spelling of every part that exists) for a
 * vault-relative path; throws PathSecurityError for a path that is refused or not inside the vault. Shared
 * by the write operations, which must apply policy to this form, never to the caller's spelling.
 */
export async function resolveCanonical(vaultPath: string, rel: string, options: { equalise?: boolean } = {}): Promise<string> {
  const abs = await resolveVaultPath(vaultPath, rel, options);
  const segments = path.relative(await realpathNative(vaultPath), abs).split(path.sep);
  if (segments.length === 0 || segments[0] === '' || segments[0] === '..' || path.isAbsolute(segments[0]!)) {
    throw new PathSecurityError('ESCAPES_VAULT', 'path is not inside the vault');
  }
  return segments.join('/');
}

/** The store's own NOT_FOUND, a path it now refuses, or a folder: all the same NOT_FOUND to the caller. */
async function readFresh(store: VaultStore, rel: string): Promise<StoredNote> {
  try {
    return await store.readNote(rel);
  } catch (err) {
    if (err instanceof PathSecurityError) throw notFound();
    if (err instanceof StorageError && (err.code === 'NOT_FOUND' || err.code === 'NOT_A_NOTE_PATH')) throw notFound();
    throw err;
  }
}

/** The sensitivities to search for this actor: its clearance, never `secret`, only known values. */
export function allowedSensitivities(clearance: ClearanceProvider, actor: ActorId): Sensitivity[] {
  const granted = clearance(actor);
  const list: readonly unknown[] = Array.isArray(granted) ? granted : [];
  return SENSITIVITIES.filter((s) => s !== 'secret' && list.includes(s));
}

/**
 * Resolves `ref` (id or path) to the note read fresh from disk, if and only if `actor` may see it. A hidden
 * and a missing note both throw the same OpError('NOT_FOUND'); a malformed path is INVALID_INPUT (audited
 * as `denied`/`invalid-path`) and never depends on what exists. Shared by `read` and the update operations,
 * which must answer hidden and missing notes identically before any policy check.
 */
export async function findVisibleNote(ctx: OpContext, actor: ActorId, ref: string): Promise<ReadResult> {
  const byId = NOTE_ID_PATTERN.test(ref);
  // Path problems are reported before the index is touched, and never depend on what exists.
  const rel = byId ? undefined : await canonicalPath(ctx.vaultPath, ref);
  const visible = (s: Sensitivity): boolean => canSee(actor, s, ctx.clearance);

  return ctx.index.run(
    async () => {
      const provider = ctx.index.provider();
      const allowed = allowedSensitivities(ctx.clearance, actor);
      let row = byId ? await provider.findById(ref, { allowedSensitivities: allowed }) : await provider.findByPath(rel!);
      if (!row || !visible(row.sensitivity)) throw notFound();

      let indexed = true;
      for (let attempt = 0; ; attempt++) {
        const note = await readFresh(ctx.store, row.path);
        if (note.hash === row.hash) {
          // An unmanaged note counts as private; secret is never visible (canSee).
          if (!visible(note.meta ? note.meta.sensitivity : 'private')) throw notFound();
          if (byId && note.meta?.id !== ref) throw notFound();
          return { note, indexed };
        }
        // The index is stale for this file: re-index it (secret detection included) and check again.
        if (attempt >= MAX_REREADS) throw notFound();
        indexed = false;
        await ctx.index.indexer().indexPath(note.path);
        row = await ctx.index.provider().findByPath(note.path);
        if (!row || !visible(row.sensitivity)) throw notFound();
      }
    },
    { sync: true },
  );
}

export function readOp(ctx: OpContext, rawInput: unknown): Promise<ReadResult> {
  return runOp(ctx, 'memory_read', ReadInputSchema, rawInput, async ({ actor, ref }) => {
    const result = await findVisibleNote(ctx, actor, ref);
    const fields: AuditFields = { path: result.note.path };
    if (result.note.meta) fields.noteId = result.note.meta.id;
    return { value: result, audit: fields };
  });
}

/**
 * Without a status filter, archived/rejected/superseded notes are left out but unmanaged notes (status
 * null) are kept. The provider cannot express "status not in (...) or null", so pages of the unfiltered
 * ranking are scanned and filtered here, at most MAX_SCAN_PAGES pages (2 000 rows); a page deeper than
 * that comes back short.
 */
async function searchDefaultStatuses(
  provider: SearchProvider,
  q: { text: string; filters: SearchFilters | undefined; allowedSensitivities: Sensitivity[] },
  limit: number,
  offset: number,
): Promise<SearchHit[]> {
  const kept: SearchHit[] = [];
  for (let page = 0; page < MAX_SCAN_PAGES && kept.length < offset + limit; page++) {
    const hits = await provider.search({ ...q, limit: SCAN_PAGE, offset: page * SCAN_PAGE });
    for (const h of hits) {
      if (h.note.status === null || !HIDDEN_BY_DEFAULT.includes(h.note.status)) kept.push(h);
    }
    if (hits.length < SCAN_PAGE) break;
  }
  return kept.slice(offset, offset + limit);
}

/**
 * True when every hit's file still has the (mtime, size) it was indexed with. A rewrite that keeps both
 * (rare; Obsidian always moves mtime) is not seen here and shows up at the next sync or reindex.
 */
async function hitsMatchDisk(vaultPath: string, hits: SearchHit[]): Promise<boolean> {
  const checks = await Promise.all(
    hits.map(async (h) => {
      try {
        const st = await fs.promises.lstat(path.join(vaultPath, ...h.note.path.split('/')));
        return st.isFile() && st.mtimeMs === h.note.mtimeMs && st.size === h.note.size;
      } catch {
        return false;
      }
    }),
  );
  return checks.every(Boolean);
}

export function searchOp(ctx: OpContext, rawInput: unknown): Promise<SearchResult> {
  return runOp(ctx, 'memory_search', SearchInputSchema, rawInput, async (input) => {
    const limit = input.limit ?? DEFAULT_RESULTS;
    const offset = input.offset ?? 0;
    const allowed = allowedSensitivities(ctx.clearance, input.actor);
    const filters: SearchFilters | undefined = input.filters;

    const query = (): Promise<SearchHit[]> => {
      const provider = ctx.index.provider();
      if (filters?.statuses !== undefined) {
        return provider.search({ text: input.query, filters, allowedSensitivities: allowed, limit, offset });
      }
      return searchDefaultStatuses(provider, { text: input.query, filters, allowedSensitivities: allowed }, limit, offset);
    };
    const hits = await ctx.index.run(
      async () => {
        const first = await query();
        if (await hitsMatchDisk(ctx.vaultPath, first)) return first;
        // A returned file changed since it was indexed (it may have become private or been deleted):
        // sync now and ask once more instead of serving a stale row until the stale interval passes.
        await ctx.index.sync({ force: true });
        return query();
      },
      { sync: true },
    );

    const view: SearchHitView[] = hits.map((h, i) => ({
      id: h.note.id,
      path: h.note.path,
      title: h.note.title,
      type: h.note.type,
      status: h.note.status,
      snippet: h.snippet,
      // The position, not bm25: a raw score is a detail of the index and not needed to rank.
      score: 1 / (offset + i + 1),
    }));
    return { value: { hits: view, limit, offset }, audit: { detail: `results=${view.length}` } };
  });
}

export function reindexOp(ctx: OpContext, rawInput: unknown): Promise<IndexReport> {
  return runOp(ctx, 'memory_reindex', ReindexInputSchema, rawInput, async ({ actor }) => {
    if (actor !== 'owner' && actor !== 'gateway') {
      throw auditAs(new OpError('POLICY_DENIED', 'only the owner or the gateway can rebuild the index'), 'denied', 'policy-denied');
    }
    const report = await ctx.index.reindex();
    return {
      value: report,
      audit: {
        detail: `scanned=${report.scanned} added=${report.added} updated=${report.updated} removed=${report.removed} skipped=${report.skipped}`,
      },
    };
  });
}
