/**
 * `reject`: the owner turns a pending proposal down. Owner-only (see lifecycle-common.ts).
 *
 * From the file as it is on disk, under the service-wide lifecycle lock and the proposal's note lock: the caller's
 * `baseHash` must be the file's hash (else ConflictError, nothing changed) and the note must be a managed
 * `type: proposal`, `status: proposed` note in the proposals folder (or already in its target folder). Then the
 * note gets `status: rejected`, `rejected_reason` and `rejected_by` and is moved to `09-Archive/Rejected/` (update
 * first: a crash between the two leaves a `rejected` note in the proposals folder, which `context`, `search` and
 * `pending` already hide). The reason is one line of at most 500 characters without the word `sensitivity` or a
 * backslash. The note becomes at least `private` (its reason is for the owner; agents cannot search or read it).
 * Nothing is deleted. Audit entries carry the new path and id, never the reason.
 */
import type { WriteContext, WriteResult } from '../storage/vault-store.js';
import { StorageError } from '../storage/errors.js';
import { freePath, LIFECYCLE_KEY, loadProposal, ownerOp, proposedByAgent, reindex, REJECTED_FOLDER } from './lifecycle-common.js';
import { storeMutex } from './path-mutex.js';
import { findVisibleNote } from './read-search.js';
import type { AuditFields } from './run-op.js';
import { RejectInputSchema } from './schemas.js';
import { publicWrite, type WriteOpContext } from './write-common.js';

const OPERATION = 'memory_reject';
const WCTX: WriteContext = { agent: 'owner', operation: OPERATION };
const MOVE_ATTEMPTS = 5;

export function rejectOp(ctx: WriteOpContext, rawInput: unknown): Promise<WriteResult> {
  return ownerOp(ctx, OPERATION, RejectInputSchema, rawInput, async (input) => {
    const mutex = storeMutex(ctx.store);
    return mutex(LIFECYCLE_KEY, async () => {
      const first = await findVisibleNote(ctx, 'owner', input.ref);
      return mutex(first.note.path, async (): Promise<{ value: WriteResult; audit: AuditFields }> => {
        const p = await loadProposal(ctx, input.ref, input.baseHash);
        const meta = p.note.meta;
        const details: string[] = [];
        // A rejected note is at least private: its reason is for the owner, and an agent must not read or search it.
        const set: Record<string, unknown> = { status: 'rejected', rejected_reason: input.reason, rejected_by: 'owner' };
        if (meta.sensitivity === 'normal') set.sensitivity = 'private';
        const updated = await ctx.store.updateNote(p.note.path, { set }, p.note.hash, WCTX);
        if ((await reindex(ctx, [updated.path])) === 'stale') details.push('index-stale');

        for (let attempt = 1; ; attempt++) {
          const to = await freePath(ctx, REJECTED_FOLDER, meta.title, proposedByAgent(meta));
          try {
            const moved = await ctx.store.moveNote(updated.path, to, updated.hashAfter, WCTX);
            if ((await reindex(ctx, [moved.fromPath, moved.path])) === 'stale') details.push('index-stale');
            const write: WriteResult = { ...updated, path: moved.path };
            if (moved.backupPath !== undefined) write.backupPath = moved.backupPath;
            delete write.commit;
            delete write.gitNote;
            if (moved.commit !== undefined) write.commit = moved.commit;
            if (moved.gitNote !== undefined) write.gitNote = moved.gitNote;
            const audit: AuditFields = { path: moved.path, noteId: meta.id };
            if (details.length > 0) audit.detail = [...new Set(details)].join(',');
            return { value: publicWrite(write), audit };
          } catch (err) {
            if (err instanceof StorageError && err.code === 'ALREADY_EXISTS' && attempt < MOVE_ATTEMPTS) continue;
            throw err;
          }
        }
      });
    });
  });
}
