/**
 * What `approve`, `reject` and `pending` share (Sprint 4): the owner-only gate, loading a proposal fresh from disk
 * with every check an approval depends on, the target folders and file names.
 *
 * Rules:
 * - `approve` and `reject` are owner-only. A call from any other actor (every agent and the gateway) gets the same
 *   POLICY_DENIED and the same audit line for every `ref`, BEFORE the ref (or any other input) is looked at; the
 *   schema used for such a call only checks that `actor` is a known actor.
 * - Everything is decided from the file as it is on disk now (an agent may still `update` a proposal's title, body,
 *   tags, sensitivity, source, subject and attribute until it is approved): managed note, `type: proposal`,
 *   `status: proposed`, a `target_type` from the fixed list, the caller's `baseHash` equal to the file's hash.
 * - Every refusal to treat a note as a pending proposal is the same INVALID_INPUT (audit detail tells which, never
 *   text); no path, id, title or note text is put in an error.
 */
import type { z } from 'zod';
import type { ActorId } from '../agents.js';
import type { NoteMeta } from '../schema/note.js';
import { ConflictError } from '../storage/conflict.js';
import type { StoredNote } from '../storage/vault-store.js';
import { PROPOSALS_FOLDER } from './access.js';
import { OpError } from './errors.js';
import type { NoteStatus, NoteType } from '../schema/note.js';
import { slugifyTitle, uniquePath } from './naming.js';
import { existsIn, randomSuffix } from './new-note.js';
import { findVisibleNote } from './read-search.js';
import { auditAs, runOp, type AuditFields } from './run-op.js';
import { OwnerOnlyDeniedSchema, PROPOSE_TARGET_TYPES, PromotableMetaSchema } from './schemas.js';
import { asciiLower } from './text-util.js';
import { canonical, indexWritten, invalidFolder, type WriteOpContext } from './write-common.js';

export type ProposeTargetType = (typeof PROPOSE_TARGET_TYPES)[number];

/** Where an approved proposal of each target type goes (`resolveCanonical` decides the real folder). */
export const TARGET_FOLDERS: Readonly<Record<ProposeTargetType, string>> = Object.freeze({
  identity: '01-Identity',
  preference: '01-Identity',
  memory: '04-Memory',
  decision: '07-Decisions',
  knowledge: '03-Knowledge',
  project: '02-Projects',
});

export const REJECTED_FOLDER = '09-Archive/Rejected';
export const SUPERSEDED_FOLDER = '09-Archive/Superseded';

/** Approvals and rejections run one at a time per service: they are rare, owner-only and touch several notes. */
export const LIFECYCLE_KEY = 'lifecycle';

/** The file name and folder facts of a proposal, for the operations below. */
export interface Proposal {
  /** The note as read fresh from disk; its `hash` equals the caller's `baseHash`. */
  note: StoredNote & { meta: NoteMeta };
  targetType: ProposeTargetType;
  /** The canonical target folder (checked: it really is the expected top-level folder, not a link elsewhere). */
  targetFolder: string;
  /** True when the note already sits in its target folder (a promotion that stopped after the move). */
  inTargetFolder: boolean;
}

/** An extra (non-schema) front-matter key of a note, as an untrusted value. */
export function extraKey(meta: NoteMeta, key: string): unknown {
  return (meta as Record<string, unknown>)[key];
}

function refuse(detail: string): OpError {
  return auditAs(new OpError('INVALID_INPUT', 'that note is not a pending proposal that can be handled'), 'denied', detail);
}

/**
 * Runs an owner-only operation. For any actor other than `owner` the body is never reached: the call is audited
 * `denied` / `owner-only` (no path, no id) and fails with the same error whatever the input says.
 */
export function ownerOp<S extends z.ZodType<{ actor: ActorId }>, R>(
  ctx: WriteOpContext,
  operation: string,
  schema: S,
  rawInput: unknown,
  body: (input: z.output<S>) => Promise<{ value: R; audit: AuditFields }>,
): Promise<R> {
  const snapshot: unknown =
    typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput) ? { ...(rawInput as Record<string, unknown>) } : rawInput;
  const actor = typeof snapshot === 'object' && snapshot !== null ? (snapshot as { actor?: unknown }).actor : undefined;
  if (typeof actor === 'string' && actor !== 'owner') {
    return runOp(ctx, operation, OwnerOnlyDeniedSchema, snapshot, (): Promise<{ value: R; audit: AuditFields }> => {
      throw auditAs(new OpError('POLICY_DENIED', 'only the owner can approve or reject'), 'denied', 'owner-only');
    });
  }
  return runOp(ctx, operation, schema, snapshot, body);
}

/** The target folder, resolved and checked: a link that leads anywhere else (even inside the vault) is refused. */
export async function resolveTargetFolder(ctx: WriteOpContext, type: ProposeTargetType): Promise<string> {
  const want = TARGET_FOLDERS[type];
  const got = await canonical(ctx, want);
  if (asciiLower(got) !== asciiLower(want)) throw invalidFolder();
  return got;
}

function folderOf(rel: string): string {
  const cut = rel.lastIndexOf('/');
  return cut === -1 ? '' : rel.slice(0, cut);
}

/**
 * Loads the proposal `ref` fresh from disk, as the owner, and checks that it can be handled: the caller's
 * `baseHash` is the file's hash (else ConflictError, nothing has been changed), it is a managed `proposal` with
 * `status: proposed` and a known `target_type`, and it sits in the proposals folder or already in its target folder.
 */
export async function loadProposal(ctx: WriteOpContext, ref: string, baseHash: string): Promise<Proposal> {
  const { note } = await findVisibleNote(ctx, 'owner', ref);
  if (note.hash !== baseHash) {
    throw new ConflictError({ path: note.path, baseHash, currentHash: note.hash, current: note, proposed: '' });
  }
  const meta = note.meta;
  if (meta === null || meta.type !== 'proposal' || meta.status !== 'proposed') throw refuse('not-a-proposal');
  const raw = extraKey(meta, 'target_type');
  const targetType = PROPOSE_TARGET_TYPES.find((t) => t === raw);
  if (targetType === undefined) throw refuse('bad-target-type');

  const targetFolder = await resolveTargetFolder(ctx, targetType);
  const here = asciiLower(folderOf(note.path));
  const inTargetFolder = here === asciiLower(targetFolder);
  if (!inTargetFolder && here !== asciiLower(await canonical(ctx, PROPOSALS_FOLDER))) throw refuse('wrong-folder');
  return { note: { ...note, meta }, targetType, targetFolder, inTargetFolder };
}

/** The create-time text guards again, on what is on disk now (an agent may have edited the proposal). */
export function requirePromotable(meta: NoteMeta): void {
  if (!PromotableMetaSchema.safeParse(meta).success) throw refuse('unsafe-metadata');
}

/** Types of note a proposal may supersede (never daily, agent, inbox or proposal notes). */
export const SUPERSEDABLE_TYPES: readonly NoteType[] = ['identity', 'preference', 'decision', 'memory', 'knowledge', 'project'];
/** Statuses a note may be superseded from. */
export const SUPERSEDABLE_STATUSES: readonly NoteStatus[] = ['approved', 'draft', 'proposed'];

/** True unless the proposal was written by the owner or the gateway (anything else is an agent, also an unknown name). */
export function proposedByAgent(meta: NoteMeta): boolean {
  return meta.created_by !== 'owner' && meta.created_by !== 'gateway';
}

/**
 * A free `<folder>/<slug of title>.md` for a note the gateway moves. For the owner's own proposals the first free
 * name with `(2)`, `(3)` counters. For an agent's proposal (`agent`) always `<slug> (a1b2c3).md` with a random
 * suffix and no existence check, exactly like agent creates: a counter would tell the agent that a
 * hidden note of that name exists. A taken name shows up as ALREADY_EXISTS from the store and is retried.
 */
export function freePath(ctx: WriteOpContext, folder: string, title: string, agent: boolean): Promise<string> {
  const slug = slugifyTitle(title);
  if (agent) return Promise.resolve(`${folder.replace(/\/+$/, '')}/${slug} (${randomSuffix()}).md`);
  return uniquePath(existsIn(ctx), folder, slug);
}

/** Re-indexes paths after a write; `stale` when any of them could not be indexed. */
export async function reindex(ctx: WriteOpContext, paths: string[]): Promise<'ok' | 'stale'> {
  let result: 'ok' | 'stale' = 'ok';
  for (const rel of paths) if ((await indexWritten(ctx, rel)) === 'stale') result = 'stale';
  return result;
}
