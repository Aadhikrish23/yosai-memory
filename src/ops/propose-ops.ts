/**
 * `propose`: an actor asks for permanent memory. A proposal is an ordinary note in `06-Inbox/proposals/` with
 * `type: proposal`, `status: proposed`, `tier: auto`; the owner approves or rejects it later. The wrapper is
 * run-op.ts; every byte goes through VaultStore (via `writeNewNote`).
 *
 * Rules:
 * - There is no input for status, tier, type, id or created_by (strict schema); `checkPropose` (access.ts) pins
 *   folder, type, status, tier and "never secret" for every actor. The target type is a plain front-matter key
 *   (`target_type`), checked against a fixed list by the schema, never taken from a path or free text.
 * - Policy first (a refused actor learns nothing about duplicates), then the supersede reference, then findings.
 * - `supersedes` is resolved fresh through `findVisibleNote`: only a note the actor can see, with a live status
 *   (approved/draft/proposed) and a type of identity, preference, decision, memory, knowledge or project, qualifies;
 *   its hash is stored as `proposes_supersedes_hash`. Hidden, missing, archived, unmanaged and malformed references all give
 *   the same INVALID_INPUT and the same audit line.
 * - `supersedes` naming the actor's OWN pending proposal (visible, `created_by` the actor, in the proposals folder)
 *   REPLACES it: the same note and id get the new title, body and fields (omitted ones are cleared), under the
 *   lifecycle lock and the note lock that approve and reject use. It keeps any `proposes_supersedes` it had, never
 *   becomes less private and uses no new slot. The old text stays in git and the backups; an approval made with the
 *   old hash is a conflict. Another actor's proposal gets the same refusal as every other bad reference.
 * - Findings (duplicates, similar, contradictions) come from `computeFindings` over notes the actor may see.
 *   An exact duplicate returns `proposed: false` unless `force`. The note stores only the ids of the findings.
 * - At most MAX_PENDING_PROPOSALS pending proposals per agent: the agent's OWN `status: proposed` notes of every
 *   non-secret sensitivity, including `private` ones it cannot see (owner ruling: the count only reveals how many
 *   notes the agent itself wrote, nothing about anyone else's, so it is not a hidden-data channel). Count and write
 *   run inside a per-actor in-process mutex, so parallel proposals
 *   at the cap cannot all pass. Two gateway processes on one vault can still overshoot the cap by a few.
 * - Audit entries carry path and id only, never title, body or findings.
 */
import type { ActorId } from '../agents.js';
import type { NoteMeta, Sensitivity } from '../schema/note.js';
import type { NewNoteInput, StoredNote, VaultStore, WriteResult } from '../storage/vault-store.js';
import { checkPropose, PROPOSALS_FOLDER, type FolderPolicyMap } from './access.js';
import { OpError } from './errors.js';
import { computeFindings, type Findings } from './findings.js';
import { LIFECYCLE_KEY, SUPERSEDABLE_STATUSES, SUPERSEDABLE_TYPES } from './lifecycle-common.js';
import { MAX_PENDING_PROPOSALS } from './limits.js';
import { slugifyTitle } from './naming.js';
import { isAgentActor, writeNewNote } from './new-note.js';
import { createPathMutex, storeMutex, type PathMutex } from './path-mutex.js';
import { findVisibleNote } from './read-search.js';
import { auditAs, runOp, type AuditFields } from './run-op.js';
import { ProposeInputSchema } from './schemas.js';
import { asciiLower } from './text-util.js';
import { eolOf } from './update-ops.js';
import { canonical, indexWritten, publicWrite, writeAudit, type WriteOpContext } from './write-common.js';

export type ProposeResult =
  | { proposed: true; id: string; path: string; hash: string; findings: Findings; write: WriteResult; replaced?: true }
  | { proposed: false; duplicateOf: { id: string | null; path: string }; findings: Findings };

/** One mutex per store (= per service), keyed by actor. */
const mutexes = new WeakMap<VaultStore, PathMutex>();

function mutexFor(ctx: WriteOpContext): PathMutex {
  let m = mutexes.get(ctx.store);
  if (!m) {
    m = createPathMutex();
    mutexes.set(ctx.store, m);
  }
  return m;
}

/** `checkPropose` with its refusals audited as `denied`. */
function requireProposable(actor: ActorId, rel: string, sensitivity: Sensitivity, policy: FolderPolicyMap): void {
  try {
    checkPropose(actor, { path: rel, type: 'proposal', tier: 'auto', status: 'proposed', sensitivity }, policy);
  } catch (err) {
    if (err instanceof OpError) {
      throw auditAs(err, 'denied', err.code === 'POLICY_DENIED' ? 'policy-denied' : 'invalid-path');
    }
    throw err;
  }
}

type Superseded =
  | { kind: 'note'; id: string; hash: string }
  /** The actor's own pending proposal: it is rewritten instead of getting a second one. */
  | { kind: 'own-proposal'; note: StoredNote & { meta: NoteMeta } };

const cannotSupersede = (): OpError => auditAs(new OpError('INVALID_INPUT', 'cannot supersede that note'), 'denied', 'cannot-supersede');

/** The note to supersede or the proposal to replace, or the one error for every kind of "no". */
async function resolveSupersedes(ctx: WriteOpContext, actor: ActorId, ref: string, folder: string): Promise<Superseded> {
  let note: StoredNote;
  try {
    note = (await findVisibleNote(ctx, actor, ref)).note;
  } catch (err) {
    if (err instanceof OpError) throw cannotSupersede(); // not found, hidden or a malformed path: indistinguishable
    throw err;
  }
  const meta = note.meta;
  if (!meta) throw cannotSupersede();
  if (meta.type === 'proposal') {
    const here = note.path.slice(0, note.path.lastIndexOf('/'));
    if (meta.status !== 'proposed' || meta.created_by !== actor || asciiLower(here) !== asciiLower(folder)) throw cannotSupersede();
    return { kind: 'own-proposal', note: { ...note, meta } };
  }
  if (!SUPERSEDABLE_STATUSES.includes(meta.status) || !SUPERSEDABLE_TYPES.includes(meta.type)) throw cannotSupersede();
  return { kind: 'note', id: meta.id, hash: note.hash };
}

/** Ids only (never paths or text), without duplicates. */
function idsOf(items: Array<{ id: string | null }>): string[] {
  return [...new Set(items.flatMap((i) => (i.id === null ? [] : [i.id])))];
}

async function requireFreeSlot(ctx: WriteOpContext, actor: ActorId): Promise<void> {
  // Every non-secret sensitivity, whatever the actor's clearance: created_by is stamped by the gateway, so only the
  // agent's own notes are counted (a private proposal of this agent uses a slot although the agent cannot read it).
  const rows = await ctx.index.run(
    () =>
      ctx.index.provider().list({
        statuses: ['proposed'],
        createdBy: [actor],
        allowedSensitivities: ['normal', 'private'],
        limit: MAX_PENDING_PROPOSALS,
      }),
    { sync: true },
  );
  if (rows.length >= MAX_PENDING_PROPOSALS) {
    throw auditAs(
      new OpError('POLICY_DENIED', 'too many pending proposals', { hint: 'wait until the owner approves or rejects some' }),
      'denied',
      'too-many-pending',
    );
  }
}

async function replaceOwn(
  ctx: WriteOpContext,
  actor: ActorId,
  rel: string,
  ref: string,
  folder: string,
  next: NewNoteInput,
  body: string,
  findings: Findings,
): Promise<{ value: ProposeResult; audit: AuditFields }> {
  const mutex = storeMutex(ctx.store);
  return mutex(LIFECYCLE_KEY, () =>
    mutex(rel, async () => {
      // Read again under the locks: the owner may have approved or rejected it in the meantime.
      const now = await resolveSupersedes(ctx, actor, ref, folder);
      if (now.kind !== 'own-proposal') throw cannotSupersede();
      const old = now.note;
      const sensitivity: Sensitivity = old.meta.sensitivity === 'private' ? 'private' : next.sensitivity!;
      requireProposable(actor, old.path, sensitivity, await ctx.policy.current());
      const set: Record<string, unknown> = {
        title: next.title,
        sensitivity,
        source: next.source,
        tags: next.tags,
        target_type: next['target_type'],
        // `undefined` deletes the key.
        subject: next['subject'],
        attribute: next['attribute'],
        finding_duplicates: next['finding_duplicates'],
        finding_similar: next['finding_similar'],
        finding_contradicts: next['finding_contradicts'],
      };
      const write = await ctx.store.updateNote(old.path, { set, body: body.replace(/\r\n|\r|\n/g, eolOf(old)) }, old.hash, {
        agent: actor,
        operation: 'memory_propose',
      });
      const indexed = await indexWritten(ctx, write.path);
      const value: ProposeResult = {
        proposed: true,
        replaced: true,
        id: old.meta.id,
        path: write.path,
        hash: write.hashAfter,
        findings,
        write: publicWrite(write),
      };
      return { value, audit: writeAudit(write, indexed) };
    }),
  );
}

export function proposeOp(ctx: WriteOpContext, rawInput: unknown): Promise<ProposeResult> {
  return runOp(ctx, 'memory_propose', ProposeInputSchema, rawInput, async (input): Promise<{ value: ProposeResult; audit: AuditFields }> => {
    const actor = input.actor;
    const sensitivity: Sensitivity = input.sensitivity ?? (input.targetType === 'identity' ? 'private' : 'normal');
    const folder = await canonical(ctx, PROPOSALS_FOLDER);
    const slug = slugifyTitle(input.title);
    // Policy first: a refused actor learns nothing about duplicates or supersede targets.
    const policy = await ctx.policy.current();
    requireProposable(actor, `${folder}/${slug}.md`, sensitivity, policy);

    const target = input.supersedes === undefined ? undefined : await resolveSupersedes(ctx, actor, input.supersedes, folder);
    const own = target?.kind === 'own-proposal' ? target.note : undefined;

    const findingsInput: Parameters<typeof computeFindings>[1] = { actor, title: input.title, body: input.body };
    if (input.subject !== undefined) findingsInput.subject = input.subject;
    if (input.attribute !== undefined) findingsInput.attribute = input.attribute;
    const found = await computeFindings(ctx, findingsInput);
    // The proposal being replaced is not a duplicate of its replacement.
    const other = (i: { id: string | null }): boolean => own === undefined || i.id !== own.meta.id;
    const findings: Findings = {
      duplicates: found.duplicates.filter(other),
      similar: found.similar.filter(other),
      contradictions: found.contradictions.filter(other),
    };

    const dup = findings.duplicates[0];
    if (dup && input.force !== true) {
      const fields: AuditFields = { path: dup.path, detail: 'duplicate' };
      if (dup.id !== null) fields.noteId = dup.id;
      return { value: { proposed: false, duplicateOf: dup, findings }, audit: fields };
    }

    const meta: NewNoteInput = {
      type: 'proposal',
      title: input.title,
      status: 'proposed',
      tier: 'auto',
      sensitivity,
      source: input.source ?? `agent:${actor}`,
      tags: [...new Set(input.tags ?? [])],
      links: [],
      target_type: input.targetType,
      finding_duplicates: idsOf(findings.duplicates),
      finding_similar: idsOf(findings.similar),
      finding_contradicts: idsOf(findings.contradictions),
    };
    if (target?.kind === 'note') {
      meta.proposes_supersedes = target.id;
      // What the agent saw: approving supersedes the note only while it still has this hash.
      meta.proposes_supersedes_hash = target.hash;
    }
    if (input.subject !== undefined) meta.subject = input.subject;
    if (input.attribute !== undefined) meta.attribute = input.attribute;

    if (own !== undefined) return replaceOwn(ctx, actor, own.path, input.supersedes!, folder, meta, input.body, findings);

    const write = async (): Promise<{ write: WriteResult; indexed: Awaited<ReturnType<typeof writeNewNote>>['indexed'] }> =>
      writeNewNote(ctx, actor, {
        folder,
        slug,
        meta,
        body: input.body,
        operation: 'memory_propose',
        check: (rel) => requireProposable(actor, rel, sensitivity, policy),
      });
    // Count and write in one critical section per agent, so parallel proposals at the cap cannot all pass.
    const done = isAgentActor(actor)
      ? await mutexFor(ctx)(`proposals:${actor}`, async () => {
          await requireFreeSlot(ctx, actor);
          return write();
        })
      : await write();
    return {
      value: {
        proposed: true,
        id: done.write.noteId!,
        path: done.write.path,
        hash: done.write.hashAfter,
        findings,
        write: publicWrite(done.write),
      },
      audit: writeAudit(done.write, done.indexed),
    };
  });
}
