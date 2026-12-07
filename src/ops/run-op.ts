/**
 * The wrapper every memory operation runs in: input snapshot and validation, the closed check, and exactly
 * one audit entry per call (reads included), and the error boundary: what leaves an operation never carries
 * a local file-system path, a storage message or a cause (see `sanitise`).
 */
import type { z } from 'zod';
import { ActorIdSchema, type ActorId } from '../agents.js';
import type { AuditLog } from '../storage/audit.js';
import { ConflictError } from '../storage/conflict.js';
import { StorageError, type StorageErrorCode } from '../storage/errors.js';
import { auditOp } from './audit-op.js';
import { OpError } from './errors.js';

export type AuditFields = { path?: string; noteId?: string; detail?: string };

/** How a thrown error is audited when it is not the default (`error` with its code). */
const auditOverrides = new WeakMap<object, { result: 'denied' | 'error'; detail: string }>();

/** Marks `err` to be audited with `result` and a content-free `detail`; returns it for `throw`. */
export function auditAs<E extends object>(err: E, result: 'denied' | 'error', detail: string): E {
  auditOverrides.set(err, { result, detail });
  return err;
}

/** Errors whose message was written for the caller and is known to be free of paths and note text. */
const callerSafe = new WeakSet<object>();

/** Marks a StorageError the operation built itself (generic message, no cause) to leave as it is. */
export function callerSafeError<E extends StorageError>(err: E): E {
  callerSafe.add(err);
  return err;
}

/** Generic messages per storage code: they say what to do, never where (store messages hold absolute paths). */
const STORAGE_MESSAGES: Partial<Record<StorageErrorCode, string>> = {
  AUDIT_FAILED: 'the note was written but the audit log could not be updated; do not retry the write',
  LOCK_TIMEOUT: 'the note is busy; try again',
};
const GENERIC_STORAGE_MESSAGE = 'storage operation failed';

function isAgent(actor: ActorId): boolean {
  return actor !== 'owner' && actor !== 'gateway';
}

/** A ConflictError for an agent: no version of the note, only path, hashes, reason and the copy outcome. */
function forActor(actor: ActorId, err: ConflictError): ConflictError {
  if (!isAgent(actor)) return err;
  const safe = new ConflictError({
    path: err.path,
    baseHash: err.baseHash,
    currentHash: err.currentHash,
    current: { path: err.path, body: '', raw: '', hash: err.currentHash, meta: null, metaError: 'withheld' },
    proposed: '',
    reason: err.reason,
  });
  if (err.conflictCopyPath !== undefined) safe.conflictCopyPath = err.conflictCopyPath;
  if (err.conflictCopySkipped !== undefined) safe.conflictCopySkipped = err.conflictCopySkipped;
  if (err.conflictCopyError !== undefined) safe.conflictCopyError = 'conflict copy failed';
  return safe;
}

/**
 * What a caller may see of an error that escaped an operation:
 * - OpError: as is (messages never hold titles or note text, by contract).
 * - ConflictError: as is for the owner and the gateway (both versions, vault-relative path). For an agent
 *   (any other actor), in every operation, only the path, hashes, reason and what happened to the conflict
 *   copy: the note may have changed in a way the agent may no longer see (made private, say), and a
 *   conflict can carry the full note text (`current.raw`) and the proposed text. The agent re-reads through
 *   `read`, which checks visibility again.
 * - Other StorageError: a new StorageError with the same code and a generic message, no cause (store and
 *   index messages contain absolute vault and state paths, and causes may hold anything).
 * - Anything else: a generic internal error without message details.
 * The audit entry keeps only the code (see `errorDetail`).
 */
function sanitise(err: unknown, actor: ActorId): unknown {
  if (err instanceof ConflictError) return forActor(actor, err);
  if (err instanceof OpError) return err;
  if (typeof err === 'object' && err !== null && callerSafe.has(err)) return err;
  if (err instanceof StorageError) return new StorageError(err.code, STORAGE_MESSAGES[err.code] ?? GENERIC_STORAGE_MESSAGE);
  return new Error('internal error');
}

function invalidInput(issues: z.core.$ZodIssue[]): OpError {
  const fields = [
    ...new Set(issues.map((i) => (i.code === 'unrecognized_keys' ? 'unknown keys' : i.path.join('.') || 'input'))),
  ];
  return new OpError('INVALID_INPUT', `invalid input: ${fields.join(', ').slice(0, 200)}`);
}

/** A short, content-free description of an unexpected error for the audit log. */
function errorDetail(err: unknown): string {
  if (err instanceof StorageError || err instanceof OpError) return err.code;
  if (err instanceof Error) return err.name;
  return 'error';
}

/**
 * Takes one snapshot of the input's own properties (a getter is read exactly once), checks the actor first
 * (an invalid actor is refused without an audit entry: there is no one to audit as), validates the rest,
 * runs `body` with the parsed data and audits the outcome once, as the parsed actor. A hidden or missing
 * note (NOT_FOUND) is audited as `error` / `not-found` with no path or id.
 */
export async function runOp<S extends z.ZodType<{ actor: ActorId }>, R>(
  ctx: { audit: AuditLog; isClosed(): boolean },
  operation: string,
  schema: S,
  raw: unknown,
  body: (input: z.output<S>) => Promise<{ value: R; audit: AuditFields }>,
): Promise<R> {
  const snapshot: unknown =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : raw;
  const actorCheck = ActorIdSchema.safeParse(
    typeof snapshot === 'object' && snapshot !== null ? (snapshot as { actor?: unknown }).actor : undefined,
  );
  if (!actorCheck.success) throw new OpError('INVALID_INPUT', 'invalid input: actor');
  if (ctx.isClosed()) throw new Error('the memory service is closed');

  const parsed = schema.safeParse(snapshot);
  if (!parsed.success) {
    await auditOp(ctx.audit, { actor: actorCheck.data, operation }, 'error', { detail: 'invalid-input' });
    throw invalidInput(parsed.error.issues);
  }
  const audit = { actor: parsed.data.actor, operation };
  try {
    const { value, audit: fields } = await body(parsed.data);
    await auditOp(ctx.audit, audit, 'ok', fields);
    return value;
  } catch (err) {
    const override = typeof err === 'object' && err !== null ? auditOverrides.get(err) : undefined;
    if (override) await auditOp(ctx.audit, audit, override.result, { detail: override.detail });
    else if (err instanceof OpError && err.code === 'NOT_FOUND') await auditOp(ctx.audit, audit, 'error', { detail: 'not-found' });
    else await auditOp(ctx.audit, audit, 'error', { detail: errorDetail(err) });
    throw sanitise(err, parsed.data.actor);
  }
}
