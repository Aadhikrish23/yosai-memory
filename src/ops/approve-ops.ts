/**
 * `approve`: the only way a proposal becomes permanent, approved memory. Owner-only (see lifecycle-common.ts).
 *
 * Steps, all under the service-wide lifecycle lock and the proposal's note lock, from the file as it is on disk:
 * 1. Load and validate the proposal (managed, `type: proposal`, `status: proposed`, known `target_type`, the caller's
 *    `baseHash` equal to the file's hash: a stale hash is a ConflictError and nothing has moved) and re-apply the
 *    create-time text guards to title, source, subject, attribute and tags (an agent may have edited them: nothing
 *    that would make the approved note fail classification may be promoted).
 * 2. `proposes_supersedes` is checked again: a managed, visible note other than the proposal, of a supersedable type
 *    (identity, preference, decision, memory, knowledge, project) and status (approved, draft, proposed), whose hash is
 *    still `proposes_supersedes_hash` (what the agent saw). Otherwise it is NOT superseded and the result carries the
 *    warning `supersede-skipped` (wrong note) or `supersede-changed` (edited since the proposal).
 * 3. Findings are recomputed with the owner's clearance. Duplicates or contradictions (other than the note about to be
 *    superseded), or a live supersede target, give `{ approved: false, reason: 'findings', findings, supersedes? }`
 *    (`supersedes` names the target) and change nothing, unless `acknowledge` is true.
 * 4. MOVE first (`moveNote` into the target folder, a free name: `(2)` counters for the owner's proposals, a random
 *    6-hex suffix for an agent's, see `freePath`), then the metadata rewrite (`type` = target type, `status: approved`,
 *    `tier`, `supersedes`, `sensitivity` at least `private` for identity; `target_type`, `proposes_supersedes(_hash)`,
 *    `finding_*`, and the agent-controlled `expires` and `confidence` are removed). A crash between the two leaves a
 *    `proposed` note in the target folder, which is never approved; calling `approve` again finishes it (no second move).
 * 5. The superseded note gets `status: superseded` + `superseded_by` and moves to `09-Archive/Superseded/` (update
 *    first, so a crash leaves a `superseded` note, never an archived `approved` one). A failure here does not undo the
 *    approval; the result carries `supersede-failed` and, if the failure came after the status update, the old note is
 *    left `superseded` in its original folder (hidden from context and search, to be moved by hand).
 * 6. Every touched path is re-indexed (failure: `index-stale`, the writes stand).
 *
 * Audit entries carry the new path and id, and fixed words as detail, never a title, body or reason.
 */
import type { NoteMeta, NoteStatus, NoteType, Tier } from '../schema/note.js';
import { StorageError } from '../storage/errors.js';
import type { MoveResult, WriteContext, WriteResult } from '../storage/vault-store.js';
import { OpError } from './errors.js';
import { computeFindings, type Findings } from './findings.js';
import {
  extraKey,
  freePath,
  LIFECYCLE_KEY,
  loadProposal,
  ownerOp,
  proposedByAgent,
  reindex,
  requirePromotable,
  SUPERSEDABLE_STATUSES,
  SUPERSEDABLE_TYPES,
  SUPERSEDED_FOLDER,
} from './lifecycle-common.js';
import { storeMutex } from './path-mutex.js';
import { findVisibleNote } from './read-search.js';
import type { AuditFields } from './run-op.js';
import { ApproveInputSchema, NOTE_ID_PATTERN } from './schemas.js';
import { publicWrite, type WriteOpContext } from './write-common.js';

/** The note an approval would supersede, as the owner is shown it. */
export interface SupersedeInfo {
  id: string;
  path: string;
  title: string;
  type: NoteType;
  status: NoteStatus;
}

export type ApproveResult =
  | { approved: true; id: string; path: string; hash: string; supersededId?: string; warnings: string[]; write: WriteResult }
  | { approved: false; reason: 'findings'; findings: Findings; supersedes?: SupersedeInfo };

const OPERATION = 'memory_approve';
const WCTX: WriteContext = { agent: 'owner', operation: OPERATION };
/** Target types stored as canonical (`identity`, `preference` and `decision` must be; `memory` is by decision). */
const CANONICAL_TARGETS = ['identity', 'preference', 'decision', 'memory'];
/** Attempts to find a free name when another writer takes the chosen one. */
const MOVE_ATTEMPTS = 5;
/** Front-matter keys that exist only while a note is a proposal (or rejected/superseded): gone once approved. */
const PROPOSAL_ONLY_KEYS = [
  'target_type',
  'proposes_supersedes',
  'finding_duplicates',
  'finding_similar',
  'finding_contradicts',
  'superseded_by',
  'rejected_reason',
  'rejected_by',
  'proposes_supersedes_hash',
  // set by the proposing agent, never by the owner: an old `expires` would hide the approved note from context
  'expires',
  'confidence',
] as const;

export function approveOp(ctx: WriteOpContext, rawInput: unknown): Promise<ApproveResult> {
  return ownerOp(ctx, OPERATION, ApproveInputSchema, rawInput, async (input) => {
    const mutex = storeMutex(ctx.store);
    return mutex(LIFECYCLE_KEY, async () => {
      const first = await findVisibleNote(ctx, 'owner', input.ref);
      return mutex(first.note.path, () => approveLocked(ctx, input));
    });
  });
}

interface SupersedeTarget extends SupersedeInfo {
  hash: string;
}

/**
 * The note to supersede, if `proposes_supersedes` still names a live, managed note of a supersedable type other
 * than the proposal, unchanged since the proposal. Otherwise a warning word and no target.
 */
export async function resolveSuperseded(ctx: WriteOpContext, p: { note: { meta: NoteMeta } }): Promise<{ target?: SupersedeTarget; warning?: string }> {
  const value = extraKey(p.note.meta, 'proposes_supersedes');
  if (value === undefined) return {};
  const skipped = { warning: 'supersede-skipped' };
  if (typeof value !== 'string' || !NOTE_ID_PATTERN.test(value) || value === p.note.meta.id) return skipped;
  try {
    const { note } = await findVisibleNote(ctx, 'owner', value);
    const m = note.meta;
    if (m === null || m.id !== value || !SUPERSEDABLE_STATUSES.includes(m.status) || !SUPERSEDABLE_TYPES.includes(m.type)) return skipped;
    // A proposal without the hash (or with another one) cannot be confirmed: the note is not what the agent saw.
    if (extraKey(p.note.meta, 'proposes_supersedes_hash') !== note.hash) return { warning: 'supersede-changed' };
    return { target: { id: value, path: note.path, title: m.title, type: m.type, status: m.status, hash: note.hash } };
  } catch (err) {
    if (err instanceof OpError) return skipped; // missing, hidden or malformed
    throw err;
  }
}

/** Findings that block an approval: duplicates and contradictions, except the note this one replaces. */
function blocking(findings: Findings, supersededId: string | undefined): Findings {
  const keep = <T extends { id: string | null }>(items: T[]): T[] => items.filter((i) => supersededId === undefined || i.id !== supersededId);
  return { duplicates: keep(findings.duplicates), similar: keep(findings.similar), contradictions: keep(findings.contradictions) };
}

/** `moveNote` into `folder` under a free name; another writer taking the name in between gives a new try. */
async function moveToFree(
  ctx: WriteOpContext,
  from: string,
  hash: string,
  folder: string,
  title: string,
  agent: boolean,
): Promise<MoveResult> {
  for (let attempt = 1; ; attempt++) {
    const to = await freePath(ctx, folder, title, agent);
    try {
      return await ctx.store.moveNote(from, to, hash, WCTX);
    } catch (err) {
      if (err instanceof StorageError && err.code === 'ALREADY_EXISTS' && attempt < MOVE_ATTEMPTS) continue;
      throw err;
    }
  }
}

/** Marks the old note superseded and archives it. Throws on any problem; the caller turns that into a warning. */
async function archiveSuperseded(
  ctx: WriteOpContext,
  target: SupersedeTarget,
  newId: string,
  agent: boolean,
  details: string[],
): Promise<void> {
  const oldId = target.id;
  const first = await findVisibleNote(ctx, 'owner', oldId);
  await storeMutex(ctx.store)(first.note.path, async () => {
    const { note } = await findVisibleNote(ctx, 'owner', oldId);
    if (note.meta === null || note.meta.id !== oldId || !SUPERSEDABLE_STATUSES.includes(note.meta.status) || note.hash !== target.hash) {
      throw new OpError('NOT_FOUND', 'note not found');
    }
    const updated = await ctx.store.updateNote(note.path, { set: { status: 'superseded', superseded_by: newId } }, note.hash, WCTX);
    if ((await reindex(ctx, [updated.path])) === 'stale') details.push('index-stale');
    const moved = await moveToFree(ctx, updated.path, updated.hashAfter, SUPERSEDED_FOLDER, note.meta.title, agent);
    if ((await reindex(ctx, [moved.fromPath, moved.path])) === 'stale') details.push('index-stale');
  });
}

async function approveLocked(
  ctx: WriteOpContext,
  input: { ref: string; baseHash: string; acknowledge?: boolean | undefined; dryRun?: boolean | undefined },
): Promise<{ value: ApproveResult; audit: AuditFields }> {
  const p = await loadProposal(ctx, input.ref, input.baseHash);
  const meta = p.note.meta;
  requirePromotable(meta);
  const details: string[] = [];
  const warnings: string[] = [];
  const warn = (word: string): void => {
    warnings.push(word);
    details.push(word);
  };
  const agent = proposedByAgent(meta);

  const resolved = await resolveSuperseded(ctx, p);
  const superseded = resolved.target;
  if (resolved.warning !== undefined) warn(resolved.warning);

  const findingsInput: Parameters<typeof computeFindings>[1] = {
    actor: 'owner',
    title: meta.title,
    body: p.note.body,
    excludePath: p.note.path,
    excludeId: meta.id,
  };
  if (meta.subject !== undefined) findingsInput.subject = meta.subject;
  if (meta.attribute !== undefined) findingsInput.attribute = meta.attribute;
  const findings = blocking(await computeFindings(ctx, findingsInput), superseded?.id);
  const blocked = findings.duplicates.length > 0 || findings.contradictions.length > 0;
  const dryRun = input.dryRun === true;
  if (dryRun || ((blocked || superseded !== undefined) && input.acknowledge !== true)) {
    const value: ApproveResult = { approved: false, reason: 'findings', findings };
    if (superseded !== undefined) value.supersedes = { id: superseded.id, path: superseded.path, title: superseded.title, type: superseded.type, status: superseded.status };
    return { value, audit: { path: p.note.path, noteId: meta.id, detail: dryRun ? 'preview' : blocked ? 'findings' : 'supersede-unconfirmed' } };
  }

  // 1. Move first: a crash after this leaves a `proposed` note in the target folder, never an approved one.
  let path = p.note.path;
  let hash = p.note.hash;
  const touched: string[] = [];
  if (!p.inTargetFolder) {
    const moved = await moveToFree(ctx, p.note.path, p.note.hash, p.targetFolder, meta.title, agent);
    path = moved.path;
    hash = moved.hashAfter;
    touched.push(moved.fromPath, moved.path);
    if ((await reindex(ctx, touched)) === 'stale') details.push('index-stale');
  }

  // 2. Then the metadata. Under the lock of the note's new path too, so an agent's `update` cannot interleave.
  const tier: Tier = CANONICAL_TARGETS.includes(p.targetType) ? 'canonical' : 'auto';
  const set: Record<string, unknown> = { type: p.targetType, status: 'approved', tier, supersedes: superseded?.id };
  for (const key of PROPOSAL_ONLY_KEYS) set[key] = undefined;
  // An identity note is never below private, whatever sensitivity the agent proposed it with.
  if (p.targetType === 'identity' && meta.sensitivity === 'normal') set.sensitivity = 'private';
  const rewrite = (): Promise<WriteResult> => ctx.store.updateNote(path, { set }, hash, WCTX);
  // (a note already in its target folder is the one whose lock this call holds: the mutex is not re-entrant)
  const write = path === p.note.path ? await rewrite() : await storeMutex(ctx.store)(path, rewrite);
  if ((await reindex(ctx, [write.path])) === 'stale') details.push('index-stale');

  // 3. The note it replaces. The approval stands whatever happens here.
  let supersededId: string | undefined;
  if (superseded !== undefined) {
    try {
      await archiveSuperseded(ctx, superseded, meta.id, agent, details);
      supersededId = superseded.id;
      details.push('superseded');
    } catch {
      warn('supersede-failed');
    }
  }

  if (details.includes('index-stale')) warnings.push('index-stale');
  const value: ApproveResult = { approved: true, id: meta.id, path: write.path, hash: write.hashAfter, warnings: [...new Set(warnings)], write: publicWrite(write) };
  if (supersededId !== undefined) value.supersededId = supersededId;
  const audit: AuditFields = { path: write.path, noteId: meta.id };
  if (details.length > 0) audit.detail = [...new Set(details)].join(',');
  return { value, audit };
}
