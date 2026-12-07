/**
 * The lifecycle operations of Sprint 4: `approve` and `reject` (owner-only, see approve-ops.ts, reject-ops.ts and
 * lifecycle-common.ts) and `pending`, defined here.
 *
 * `pending` lists pending proposals (`type: proposal`, `status: proposed`) the actor may see, newest first (by
 * `updated`), at most `limit` (default 20, max 50). Index rows are only a hint: each row is read fresh from disk and
 * dropped unless the file still is that proposal (same hash, managed, `proposal`/`proposed`, visible to the actor).
 * Hidden notes are never read and never counted, so they cannot change what an actor sees. The owner sees private
 * proposals (clearance); an agent sees only the normal ones. Audit entries carry a count only.
 */
import type { ActorId } from '../agents.js';
import type { Sensitivity } from '../schema/note.js';
import { canSee } from './access.js';
import { resolveSuperseded, type SupersedeInfo } from './approve-ops.js';
import { OpError } from './errors.js';
import { extraKey } from './lifecycle-common.js';
import { DEFAULT_PENDING_LIST } from './limits.js';
import { NOTE_ID_PATTERN, PROPOSE_TARGET_TYPES, PendingInputSchema } from './schemas.js';
import { allowedSensitivities, findVisibleNote } from './read-search.js';
import { runOp } from './run-op.js';
import type { WriteOpContext } from './write-common.js';

export { approveOp, type ApproveResult, type SupersedeInfo } from './approve-ops.js';
export { rejectOp } from './reject-ops.js';

export interface PendingProposal {
  id: string | null;
  path: string;
  title: string;
  /** One of `identity`, `preference`, `decision`, `memory`, `knowledge`, `project`; empty when the file names none. */
  targetType: string;
  createdBy: string | null;
  /**
   * The note this proposal asks to supersede (approving it archives that note), or null when there is none or the
   * actor cannot see it. Shown as it is now; `approve` re-checks type, status and that it is unchanged.
   */
  supersedes: SupersedeInfo | null;
  /** True only when `approve` would supersede that note right now (visible, supersedable type, live, unchanged since the proposal). */
  willSupersede: boolean;
  /** What the proposal will be stored with (identity proposals are promoted at least `private`). */
  sensitivity: Sensitivity;
  /** The expiry and confidence the proposing agent set (both are dropped on approval), or null. */
  expires: string | null;
  confidence: number | null;
  updated: string | null;
  /** The `baseHash` to give `approve` or `reject`. */
  hash: string;
}

export type PendingResult = { proposals: PendingProposal[] };

export function pendingOp(ctx: WriteOpContext, rawInput: unknown): Promise<PendingResult> {
  return runOp(ctx, 'memory_pending', PendingInputSchema, rawInput, async (input) => {
    const actor: ActorId = input.actor;
    const limit = input.limit ?? DEFAULT_PENDING_LIST;
    const allowed = allowedSensitivities(ctx.clearance, actor);
    const rows = await ctx.index.run(
      () => ctx.index.provider().list({ types: ['proposal'], statuses: ['proposed'], allowedSensitivities: allowed, limit }),
      { sync: true },
    );
    const proposals: PendingProposal[] = [];
    for (const row of rows) {
      let note;
      try {
        note = await ctx.store.readNote(row.path);
      } catch {
        continue; // gone or unreadable since the index row was written
      }
      const meta = note.meta;
      if (note.hash !== row.hash || meta === null || meta.type !== 'proposal' || meta.status !== 'proposed') continue;
      if (!canSee(actor, meta.sensitivity, ctx.clearance)) continue;
      const target = extraKey(meta, 'target_type');
      const sup = extraKey(meta, 'proposes_supersedes');
      let supersedes: SupersedeInfo | null = null;
      if (typeof sup === 'string' && NOTE_ID_PATTERN.test(sup)) {
        try {
          const t = (await findVisibleNote(ctx, actor, sup)).note;
          if (t.meta !== null && t.meta.id === sup) {
            supersedes = { id: sup, path: t.path, title: t.meta.title, type: t.meta.type, status: t.meta.status };
          }
        } catch (err) {
          if (!(err instanceof OpError)) throw err; // missing, hidden or malformed: no target to show
        }
      }
      // The same check `approve` makes, as the owner sees the target (anything an actor can see, the owner can see).
      const willSupersede = supersedes !== null && (await resolveSuperseded(ctx, { note: { meta } })).target !== undefined;
      proposals.push({
        id: meta.id,
        path: note.path,
        title: meta.title,
        targetType: PROPOSE_TARGET_TYPES.find((t) => t === target) ?? '',
        createdBy: meta.created_by,
        supersedes,
        willSupersede,
        sensitivity: meta.sensitivity,
        expires: meta.expires ?? null,
        confidence: meta.confidence ?? null,
        updated: meta.updated,
        hash: note.hash,
      });
    }
    return { value: { proposals }, audit: { detail: `count=${proposals.length}` } };
  });
}
