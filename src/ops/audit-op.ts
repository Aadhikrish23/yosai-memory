import type { ActorId } from '../agents.js';
import type { AuditLog } from '../storage/audit.js';

/**
 * Appends one audit entry for a memory operation. Never throws: a failed append must not fail a read or
 * a search (writes are audited by the store itself, which does fail on audit errors).
 *
 * Callers pass only paths, ids and content-free details (`results=3`, `not-found`); never query text,
 * snippets, titles or note text.
 */
export async function auditOp(
  log: AuditLog,
  ctx: { actor: ActorId; operation: string },
  result: 'ok' | 'denied' | 'error',
  fields: { path?: string; noteId?: string; detail?: string } = {},
): Promise<void> {
  try {
    const entry: Parameters<AuditLog['append']>[0] = { agent: ctx.actor, operation: ctx.operation, result };
    if (fields.path !== undefined) entry.path = fields.path;
    if (fields.noteId !== undefined) entry.noteId = fields.noteId;
    if (fields.detail !== undefined) entry.detail = fields.detail;
    await log.append(entry);
  } catch {
    // Deliberately ignored (see above).
  }
}
