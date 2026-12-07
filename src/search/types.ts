import type { ActorId } from '../agents.js';
import type { NoteStatus, NoteType, Sensitivity, Tier } from '../schema/note.js';

/**
 * One row of the search index. Derived data: everything here can be rebuilt from the vault, so the
 * index is never a source of truth. A note without valid Yosai metadata is `managed: false`; its
 * metadata fields are null and its sensitivity is decided by the caller (the indexer uses `private`).
 *
 * A row may be `private`, `secret` or unmanaged: its title, tags and createdBy are as sensitive as its
 * body. Never expose an IndexedNote to an agent without checking `sensitivity` against its clearance.
 */
export interface IndexedNote {
  /** Vault-relative, forward-slash path. The primary key. */
  path: string;
  managed: boolean;
  id: string | null;
  type: NoteType | null;
  title: string;
  status: NoteStatus | null;
  tier: Tier | null;
  sensitivity: Sensitivity;
  tags: string[];
  subject?: string;
  attribute?: string;
  createdBy: ActorId | null;
  updated: string | null;
  /** SHA-256 of the file bytes, as VaultStore computes it (the optimistic-concurrency token). */
  hash: string;
  /** SHA-256 of the whitespace-normalised, lower-cased body; equal for notes with the same text. */
  contentHash: string;
  mtimeMs: number;
  size: number;
}

/**
 * Leave a filter out to not apply it. An empty `types`, `statuses` or `createdBy` matches nothing;
 * an empty `tags` requires no tag (all of nothing) and an empty `pathPrefix` applies no path filter.
 */
export interface SearchFilters {
  types?: NoteType[];
  statuses?: NoteStatus[];
  /** Every listed tag must be present, exact match. */
  tags?: string[];
  /**
   * Whole path segments, ignoring case (NTFS) and with `\` read as `/`: `03-Knowledge` matches
   * `03-Knowledge/x.md` but not `03-Knowledgebase/x.md`. `%` and `_` are literal.
   */
  pathPrefix?: string;
  createdBy?: ActorId[];
}

export interface SearchQuery {
  text: string;
  filters?: SearchFilters;
  /**
   * `all` (default): every word must appear, the last is a prefix. `any`: at least one word, best match first
   * (for finding similar notes). Either way the text is never FTS syntax.
   */
  matchMode?: 'all' | 'any';
  /** Required, never defaulted: a note with any other sensitivity is not returned. Empty means no results. */
  allowedSensitivities: Sensitivity[];
  /** Clamped to 1..50, default 10. */
  limit?: number;
  offset?: number;
}

export interface SearchHit {
  note: IndexedNote;
  /** Plain text around the match with `[` `]` around matched words and `…` where text was cut. */
  snippet: string;
  /**
   * Higher is better. Raw bm25 of the hit's sensitivity partition: internal only (the service exposes
   * positions), because even partitioned statistics are a detail callers should not depend on.
   */
  score: number;
}

/**
 * Only `search`, `list` (and `findById` / `findByContentHash` when given `allowedSensitivities`) filter by sensitivity. `findById`, `findByPath`, `findByContentHash` and
 * `manifest` are internal lookups for the service and indexer: they return every row, including
 * `private`, `secret` and unmanaged ones with their title, tags and createdBy, and `findByContentHash`
 * tells the caller whether a text exists anywhere in the vault (a duplicate-existence oracle).
 * Callers MUST check `sensitivity` before returning anything from them to an agent, and must not
 * reveal even whether a row exists when the agent is not cleared for it.
 */
export interface SearchProvider {
  search(q: SearchQuery): Promise<SearchHit[]>;
  list(f: {
    types?: NoteType[];
    statuses?: NoteStatus[];
    pathPrefix?: string;
    /** Notes whose `subject` / `attribute` equal this, folded (case, outer and inner spaces, full-width forms). */
    subject?: string;
    attribute?: string;
    /** Only notes created by one of these actors (an empty list matches nothing). */
    createdBy?: ActorId[];
    allowedSensitivities: Sensitivity[];
    limit: number;
  }): Promise<IndexedNote[]>;
  /**
   * The first row with this id by path. With `allowedSensitivities`, only rows of those sensitivities
   * count, so a hidden twin with the same id never shadows a note the caller may see.
   */
  findById(id: string, opts?: { allowedSensitivities?: Sensitivity[] }): Promise<IndexedNote | undefined>;
  findByPath(path: string): Promise<IndexedNote | undefined>;
  /** With `allowedSensitivities`, only rows of those sensitivities (the actor's clearance) are returned. */
  findByContentHash(
    contentHash: string,
    opts?: { excludePath?: string; allowedSensitivities?: Sensitivity[] },
  ): Promise<IndexedNote[]>;
  /** Replaces any existing row for `note.path` atomically. */
  upsert(note: IndexedNote, body: string): Promise<void>;
  remove(path: string): Promise<void>;
  manifest(): Promise<Array<{ path: string; mtimeMs: number; size: number; hash: string }>>;
  clear(): Promise<void>;
  close(): Promise<void>;
}
