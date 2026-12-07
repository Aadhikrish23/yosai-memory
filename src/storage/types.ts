import type { ActorId } from '../agents.js';
import type { NoteMeta } from '../schema/note.js';

/** Who is writing and what they are doing; recorded in the audit log, the git trailers and `updated_by`. */
export interface WriteContext {
  agent: ActorId;
  operation: string;
}

interface StoredNoteBase {
  /** Vault-relative path with forward slashes, in its canonical on-disk spelling. */
  path: string;
  /** Everything after the closing front-matter fence; the whole text (without BOM) when there is none. */
  body: string;
  /** The file text decoded as UTF-8 (BOM kept). */
  raw: string;
  /** SHA-256 hex of the file's exact bytes. */
  hash: string;
}

/**
 * A note as it is on disk. `meta` is the validated Yosai metadata, or `null` when the file has no front
 * matter or its front matter is not valid Yosai metadata (for example a note a human wrote by hand);
 * `metaError` then says why.
 */
export type StoredNote =
  | (StoredNoteBase & { meta: NoteMeta; metaError?: undefined })
  | (StoredNoteBase & { meta: null; metaError: string });
