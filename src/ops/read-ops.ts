/**
 * `history`: the git commits and audit entries of one note the actor can see. (`context`, the other read-side
 * operation of this family, is in context-ops.ts and re-exported here.)
 *
 * Leakage rules, on top of those in read-search.ts:
 * - A hidden note and a missing note give the same NOT_FOUND as `read`, with the same audit entry: the note is
 *   resolved with `findVisibleNote` (fresh from disk, clearance checked on the fresh metadata, canonical path).
 * - The result holds commits (sha, author, date, subject, Agent/Operation trailers) and a whitelist of audit
 *   fields, never diffs or content, never an old path name from a rename, never the path of an audit entry.
 * - Git's own text never reaches the caller: a failure is StorageError('READ_FAILED') with a generic message.
 * - The audit entry of the call itself carries the path, the note id and counts only.
 */
import { PathSecurityError } from '../security/vault-path.js';
import { gitLogForPath, type CommitRecord } from '../vault/git-log.js';
import { readAuditForPath, type HistoryAuditEntry } from './audit-history.js';
import { OpError } from './errors.js';
import { DEFAULT_HISTORY } from './limits.js';
import { findVisibleNote, type OpContext } from './read-search.js';
import { auditAs, runOp, type AuditFields } from './run-op.js';
import { HistoryInputSchema } from './schemas.js';

export { contextOp, type ContextBundle, type ContextItem } from './context-ops.js';
export type { CommitRecord } from '../vault/git-log.js';
export type { HistoryAuditEntry } from './audit-history.js';

export type HistoryResult = { path: string; commits: CommitRecord[]; audit: HistoryAuditEntry[] };

export function historyOp(ctx: OpContext, rawInput: unknown): Promise<HistoryResult> {
  return runOp(ctx, 'memory_history', HistoryInputSchema, rawInput, async ({ actor, ref, limit }) => {
    const { note } = await findVisibleNote(ctx, actor, ref);
    const wanted = limit ?? DEFAULT_HISTORY;
    let commits: CommitRecord[];
    try {
      commits = await gitLogForPath(ctx.vaultPath, note.path, wanted);
    } catch (err) {
      // The canonical path of a note that exists is clean; this only happens for a name git cannot be asked about.
      if (err instanceof PathSecurityError) {
        throw auditAs(new OpError('INVALID_INPUT', 'this note path cannot be used for a history lookup'), 'denied', 'invalid-path');
      }
      throw err;
    }
    const audit = await readAuditForPath(ctx.statePath, note.path, wanted);
    const fields: AuditFields = { path: note.path, detail: `commits=${commits.length} audit=${audit.length}` };
    if (note.meta) fields.noteId = note.meta.id;
    return { value: { path: note.path, commits, audit }, audit: fields };
  });
}
