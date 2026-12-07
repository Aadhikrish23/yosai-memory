/**
 * Writes a new note under a unique file name, for `create`, `capture` and `propose`.
 *
 * - Agent file names always end in a random suffix, `Title (a1b2c3).md`, and are never counted up, so a hidden
 *   file with the same name is indistinguishable from none (a taken name only shows up as ALREADY_EXISTS from the
 *   store and is retried with a new suffix). The owner and the gateway get clean names with `(2)`, `(3)` counters.
 * - The caller's `check` (policy) runs on every candidate path before the store is called.
 * - After the write the note is re-indexed at once; an index failure never fails the write (see `indexWritten`).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ActorId } from '../agents.js';
import { PathSecurityError } from '../security/vault-path.js';
import { StorageError } from '../storage/errors.js';
import type { NewNoteInput, WriteContext, WriteResult } from '../storage/vault-store.js';
import { auditAs, callerSafeError } from './run-op.js';
import { uniquePath } from './naming.js';
import { OpError } from './errors.js';
import { indexWritten, invalidFolder, type IndexOutcome, type WriteOpContext } from './write-common.js';

/** createNote attempts when other writers keep taking the chosen name (ALREADY_EXISTS). */
const MAX_CREATE_ATTEMPTS = 5;

export function isAgentActor(actor: ActorId): boolean {
  return actor !== 'owner' && actor !== 'gateway';
}

/** A short random file-name suffix for agent notes (6 hex characters). */
export function randomSuffix(): string {
  return randomBytes(3).toString('hex');
}

/**
 * Whether a vault-relative path is taken. Only "no such file" counts as free; a parent that is a file
 * (ENOTDIR) means the folder is not a folder. Any other error counts as taken (try the next name).
 */
export function existsIn(ctx: WriteOpContext): (rel: string) => Promise<boolean> {
  return async (rel) => {
    try {
      await fs.promises.lstat(path.join(ctx.vaultPath, ...rel.split('/')));
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return false;
      if (code === 'ENOTDIR') throw invalidFolder();
      return true;
    }
  };
}

export interface NewNoteWrite {
  /** The canonical folder (already resolved). */
  folder: string;
  /** From `slugifyTitle`. */
  slug: string;
  meta: NewNoteInput;
  body: string;
  operation: string;
  /** Policy check on each candidate vault-relative path; throws to refuse. */
  check(rel: string): void;
}

export async function writeNewNote(
  ctx: WriteOpContext,
  actor: ActorId,
  spec: NewNoteWrite,
): Promise<{ write: WriteResult; indexed: IndexOutcome }> {
  const wctx: WriteContext = { agent: actor, operation: spec.operation };
  const exists = existsIn(ctx);
  const agent = isAgentActor(actor);
  let pathRefused = false;
  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
    let rel: string;
    if (agent) {
      // No existence check at all: a taken name only shows up as ALREADY_EXISTS, retried with a new suffix.
      rel = `${spec.folder}/${spec.slug} (${randomSuffix()}).md`;
    } else {
      try {
        rel = await uniquePath(exists, spec.folder, spec.slug);
      } catch (err) {
        if (err instanceof OpError) throw err;
        break; // no free name at all
      }
    }
    spec.check(rel);
    let write: WriteResult;
    try {
      write = await ctx.store.createNote(rel, spec.meta, spec.body, wctx);
    } catch (err) {
      // Lost a race: next name. The store's own path check can also fail transiently while another writer
      // is renaming the file into place (the folder itself was resolved above), so that is retried too.
      if (err instanceof StorageError && err.code === 'ALREADY_EXISTS') continue;
      if (err instanceof PathSecurityError) {
        pathRefused = true;
        continue;
      }
      throw err;
    }
    return { write, indexed: await indexWritten(ctx, write.path) };
  }
  if (pathRefused) throw invalidFolder();
  throw auditAs(
    callerSafeError(new StorageError('ALREADY_EXISTS', 'could not find a free file name for this note; try again')),
    'error',
    'ALREADY_EXISTS',
  );
}
