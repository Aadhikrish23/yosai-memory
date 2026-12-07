/**
 * The write path for new notes: `create` and `capture` (the daily log is in daily-ops.ts). The input/audit
 * wrapper is in run-op.ts; every byte goes through VaultStore (locks, atomic write, backup, audit, git).
 *
 * Rules:
 * - Policy is applied to the CANONICAL folder (`resolveCanonical`: on-disk case, junctions collapsed), never to
 *   the caller's spelling, so `03-knowledge`, `01-IDENTITY` or a junction cannot bypass or mis-route it.
 *   The file name comes from `slugifyTitle`, which cannot contain a separator, a dot or `:`, so a title never
 *   leaves its folder. Folders are at most MAX_FOLDER_DEPTH levels below their area.
 * - Agents create only `draft`/`auto` notes of the creatable types; there is no input for status, tier, id or
 *   created_by. `checkCreate` (access.ts) decides folder, type and sensitivity.
 * - Agent file names always end in a random suffix, `Title (a1b2c3).md`, and are never counted up, so a hidden
 *   file with the same name is indistinguishable from none. The owner and the gateway get clean names with
 *   `(2)`, `(3)` counters (`uniquePath`).
 * - Exact duplicates (same `contentHash`, non-empty body) are looked for only among notes the actor can see,
 *   confirmed against the file read fresh from disk; a hidden twin is ignored (no existence oracle) and its
 *   path is never returned or audited.
 * - After a write the note is re-indexed at once. An index failure never fails the write: the call succeeds
 *   and is audited with detail `index-stale`; the next sync repairs the row.
 * - Errors carry no titles or note text and do not echo the folder (run-op.ts sanitises storage errors);
 *   audit entries carry paths, ids and content-free details only. The path does contain the file name
 *   derived from the title (as every write audit entry of the store does).
 */
import type { ActorId } from '../agents.js';
import type { NoteType, Sensitivity } from '../schema/note.js';
import { contentHashOf, isEmptyBody } from '../search/indexer.js';
import type { NewNoteInput, StoredNote, WriteResult } from '../storage/vault-store.js';
import { canSee, checkCreate, type FolderPolicyMap } from './access.js';
import { OpError } from './errors.js';
import { MAX_CAPTURE_TITLE_CHARS } from './limits.js';
import { slugifyTitle } from './naming.js';
import { writeNewNote } from './new-note.js';
import { auditAs, runOp, type AuditFields } from './run-op.js';
import { CaptureInputSchema, CreateInputSchema, type CREATABLE_TYPES } from './schemas.js';
import { asciiLower, replaceLineBreakLookalikes } from './text-util.js';
import {
  canonical,
  CONTROL_EXCEPT_NEWLINES,
  invalidFolder,
  publicWrite,
  writeAudit,
  type WriteOpContext,
} from './write-common.js';

export type { WriteOpContext } from './write-common.js';
export { dailyLogOp, type DailyLogResult } from './daily-ops.js';

export type CreateResult =
  | { created: true; id: string; path: string; hash: string; write: WriteResult }
  | { created: false; duplicateOf: { id: string | null; path: string } };

type CreatableType = (typeof CREATABLE_TYPES)[number];

const TYPE_FOLDERS: Record<Exclude<CreatableType, 'agent'>, string> = {
  knowledge: '03-Knowledge',
  project: '02-Projects',
  inbox: '06-Inbox',
};
const AGENTS_FOLDER = '05-Agents';
const INBOX_FOLDER = '06-Inbox';
/** Visible duplicate candidates confirmed against disk, at most (bounds the work for many equal notes). */
const MAX_DUPLICATE_CHECKS = 20;
/** Levels a folder may go below its area root (`03-Knowledge`, or `05-Agents/<actor>`). */
const MAX_FOLDER_DEPTH = 5;

/** `checkCreate` on a canonical path, with its refusals audited as `denied`. */
function requireCreatable(
  ctx: WriteOpContext,
  actor: ActorId,
  rel: string,
  target: { type: NoteType; sensitivity: Sensitivity },
  policy: FolderPolicyMap,
): void {
  try {
    checkCreate(actor, { path: rel, type: target.type, tier: 'auto', status: 'draft', sensitivity: target.sensitivity }, ctx.clearance, policy);
  } catch (err) {
    if (err instanceof OpError) {
      throw auditAs(err, 'denied', err.code === 'POLICY_DENIED' ? 'policy-denied' : 'invalid-path');
    }
    throw err;
  }
}

/**
 * The first note with the same non-empty text that the actor may see, confirmed against the file on disk
 * (the row may be stale: the note may have been made private or edited since). Hidden rows are skipped
 * without touching the disk, so they cost (almost) nothing and are never reported.
 */
async function findVisibleDuplicate(
  ctx: WriteOpContext,
  actor: ActorId,
  body: string,
): Promise<{ id: string | null; path: string } | null> {
  if (isEmptyBody(body)) return null;
  const hash = contentHashOf(body);
  const rows = await ctx.index.run(() => ctx.index.provider().findByContentHash(hash), { sync: true });
  const visible = rows.filter((r) => canSee(actor, r.sensitivity, ctx.clearance)).slice(0, MAX_DUPLICATE_CHECKS);
  for (const row of visible) {
    let note: StoredNote;
    try {
      note = await ctx.store.readNote(row.path);
    } catch {
      continue; // gone or unreadable since it was indexed: not a duplicate
    }
    if (!canSee(actor, note.meta ? note.meta.sensitivity : 'private', ctx.clearance)) continue;
    if (isEmptyBody(note.body) || contentHashOf(note.body) !== hash) continue;
    return { id: note.meta?.id ?? null, path: note.path };
  }
  return null;
}

interface NewNoteSpec {
  title: string;
  type: CreatableType;
  body: string;
  folder: string;
  tags: string[];
  sensitivity: Sensitivity;
  source: string;
  subject?: string;
  attribute?: string;
  force: boolean;
}

/** The shared create sequence for `create` and `capture`. */
async function createNew(
  ctx: WriteOpContext,
  actor: ActorId,
  spec: NewNoteSpec,
  operation: string,
): Promise<{ value: CreateResult; audit: AuditFields }> {
  // Only the folder is resolved: the file name is a slug (no separator, dot or colon), so `<folder>/<name>`
  // is canonical for policy (an existing file in another case is skipped by uniquePath). Resolving the file
  // itself would race with a concurrent writer creating it (realpath fails mid-rename on Windows).
  const folder = await canonical(ctx, spec.folder);
  const segments = folder.split('/');
  const areaDepth = asciiLower(segments[0]!) === asciiLower(AGENTS_FOLDER) ? 2 : 1;
  if (segments.length - areaDepth > MAX_FOLDER_DEPTH) throw invalidFolder();
  const slug = slugifyTitle(spec.title);
  const target = { type: spec.type, sensitivity: spec.sensitivity };
  // Policy first: a refused actor learns nothing about duplicates.
  const policy = await ctx.policy.current();
  requireCreatable(ctx, actor, `${folder}/${slug}.md`, target, policy);

  if (!spec.force) {
    const dup = await findVisibleDuplicate(ctx, actor, spec.body);
    if (dup) {
      const fields: AuditFields = { path: dup.path, detail: 'duplicate' };
      if (dup.id !== null) fields.noteId = dup.id;
      return { value: { created: false, duplicateOf: dup }, audit: fields };
    }
  }

  const meta: NewNoteInput = {
    type: spec.type,
    title: spec.title,
    status: 'draft',
    tier: 'auto',
    sensitivity: spec.sensitivity,
    source: spec.source,
    tags: [...new Set(spec.tags)],
    links: [],
  };
  if (spec.subject !== undefined) meta.subject = spec.subject;
  if (spec.attribute !== undefined) meta.attribute = spec.attribute;
  const { write, indexed } = await writeNewNote(ctx, actor, {
    folder,
    slug,
    meta,
    body: spec.body,
    operation,
    check: (rel) => requireCreatable(ctx, actor, rel, target, policy),
  });
  return {
    value: { created: true, id: write.noteId!, path: write.path, hash: write.hashAfter, write: publicWrite(write) },
    audit: writeAudit(write, indexed),
  };
}

export function createOp(ctx: WriteOpContext, rawInput: unknown): Promise<CreateResult> {
  return runOp(ctx, 'memory_create', CreateInputSchema, rawInput, async (input) => {
    const spec: NewNoteSpec = {
      title: input.title,
      type: input.type,
      body: input.body,
      folder: input.folder ?? (input.type === 'agent' ? `${AGENTS_FOLDER}/${input.actor}` : TYPE_FOLDERS[input.type]),
      tags: input.tags ?? [],
      sensitivity: input.sensitivity ?? 'normal',
      source: input.source ?? `agent:${input.actor}`,
      force: input.force ?? false,
    };
    if (input.subject !== undefined) spec.subject = input.subject;
    if (input.attribute !== undefined) spec.attribute = input.attribute;
    return createNew(ctx, input.actor, spec, 'memory_create');
  });
}

/**
 * Capture derives title and tag from free text, which may say `sensitivity`; such front matter would be
 * classified secret by the indexer's fail-closed check (see schemas.ts `noSensitivityWord`) and the capture
 * would vanish from search. The derived values get `sens-itivity` instead; the body keeps the text as is.
 */
function neutraliseSensitivity(s: string): string {
  return s.replace(/sensitivity/gi, (w) => `${w.slice(0, 4)}-${w.slice(4)}`);
}

/**
 * A backslash in a derived title or tag can also make the classifier treat the note as secret (see schemas.ts
 * `noBackslash`); capture cannot refuse, so every backslash becomes `/`. The body is never scanned and keeps it.
 */
function neutraliseBackslash(s: string): string {
  return s.replace(/\\/g, '/');
}

/** The first non-empty line without heading marks, cut to 60 characters; `Capture` when nothing is left. */
function captureTitle(text: string): string {
  const line = text.split(/\r\n|\r|\n/).find((l) => l.trim() !== '') ?? '';
  const clean = replaceLineBreakLookalikes(line.replace(CONTROL_EXCEPT_NEWLINES, ' '), ' ')
    .replace(/\t/g, ' ').trim().replace(/^#+\s*/, '').trim();
  const cut = Array.from(neutraliseBackslash(neutraliseSensitivity(clean))).slice(0, MAX_CAPTURE_TITLE_CHARS).join('').trimEnd();
  return cut === '' ? 'Capture' : cut;
}

export function captureOp(ctx: WriteOpContext, rawInput: unknown): Promise<CreateResult> {
  return runOp(ctx, 'memory_capture', CaptureInputSchema, rawInput, async (input) => {
    const tags = [`agent:${input.actor}`];
    if (input.project !== undefined) tags.push(`project:${neutraliseBackslash(neutraliseSensitivity(input.project))}`);
    return createNew(
      ctx,
      input.actor,
      {
        title: captureTitle(input.text),
        type: 'inbox',
        body: input.text,
        folder: INBOX_FOLDER,
        tags,
        sensitivity: 'normal',
        source: `capture:${input.actor}`,
        force: input.force ?? false,
      },
      'memory_capture',
    );
  });
}
