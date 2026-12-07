/**
 * Helpers shared by the write operations (`write-ops.ts`, `daily-ops.ts`): the operation context with a clock,
 * canonical path resolution with a non-echoing error, re-indexing after a write, and the write audit fields.
 */
import type { WriteResult } from '../storage/vault-store.js';
import { PathSecurityError } from '../security/vault-path.js';
import type { FolderPolicyMap } from './access.js';
import { OpError } from './errors.js';
import { resolveCanonical, type OpContext } from './read-search.js';
import { auditAs, type AuditFields } from './run-op.js';

export interface WriteOpContext extends OpContext {
  /** Local time for daily notes (the service's `now` option). */
  now(): Date;
  /** The effective folder policy (code defaults tightened by 00-System/policy.yaml); never rejects. */
  policy: { current(): Promise<FolderPolicyMap> };
}

/** Control characters other than line breaks (and tab handling is up to the caller). */
export const CONTROL_EXCEPT_NEWLINES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Tries of a store call whose path check failed because a parallel writer was renaming the file. */
const PATH_RACE_RETRIES = 3;

/** The one error for a folder or path that is refused: INVALID_INPUT, never echoing what was asked. */
export function invalidFolder(): OpError {
  const err = new OpError('INVALID_INPUT', 'folder must be a clean vault-relative folder inside the vault', {
    hint: 'use a folder like 03-Knowledge/topic',
  });
  return auditAs(err, 'denied', 'invalid-path');
}

/** Canonical form of a vault-relative path; a refused path is INVALID_INPUT without echoing it. */
export async function canonical(ctx: WriteOpContext, rel: string): Promise<string> {
  try {
    return await resolveCanonical(ctx.vaultPath, rel);
  } catch (err) {
    if (err instanceof PathSecurityError) throw invalidFolder();
    throw err;
  }
}

/**
 * Runs a store call, retrying a path check that failed while another writer renamed the file into place
 * (`realpath` fails mid-rename on Windows). Still failing after PATH_RACE_RETRIES: INVALID_INPUT.
 */
export async function retryPathRace<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof PathSecurityError)) throw err;
      if (attempt >= PATH_RACE_RETRIES) throw invalidFolder();
    }
  }
}

/**
 * What re-indexing a written note led to: `indexed`; `stale` when the index call failed (the write stands, the
 * next sync repairs the row); `not-indexed` when the indexer looked at the file and decided it must not be in
 * the index (classified secret, e.g. `sensitivity: secret` or the word `sensitivity` in a metadata value). The
 * write stands in every case; the audit records which.
 */
export type IndexOutcome = 'indexed' | 'stale' | 'not-indexed';

export async function indexWritten(ctx: WriteOpContext, rel: string): Promise<IndexOutcome> {
  try {
    const outcome = await ctx.index.run(() => ctx.index.indexer().indexPath(rel), { sync: false });
    return outcome === 'indexed' ? 'indexed' : 'not-indexed';
  } catch {
    return 'stale';
  }
}

/**
 * The git outcome as a caller may see it, for every actor: a fixed phrase, never git's own text (which holds
 * absolute paths, e.g. a `.git/index.lock` message). The full reason stays in the store's `<op>:git` audit
 * entry, which is the owner's log.
 */
export function publicGitNote(write: WriteResult): string | undefined {
  if (write.gitNote === undefined) return undefined;
  if (write.commit !== undefined) return 'committed; the git outcome was not audited';
  if (write.gitNote.startsWith('git: nothing to commit')) return 'nothing to commit';
  return 'not committed';
}

/** A WriteResult safe to hand to any caller: generic git note, no backup path (it is under the state folder). */
export function publicWrite(write: WriteResult): WriteResult {
  const out: WriteResult = { ...write };
  delete out.backupPath;
  const note = publicGitNote(write);
  if (note === undefined) delete out.gitNote;
  else out.gitNote = note;
  return out;
}

export function writeAudit(write: WriteResult, indexed: IndexOutcome): AuditFields {
  const fields: AuditFields = { path: write.path };
  if (write.noteId !== undefined) fields.noteId = write.noteId;
  if (indexed === 'stale') fields.detail = 'index-stale';
  else if (indexed === 'not-indexed') fields.detail = 'not-indexed';
  return fields;
}
