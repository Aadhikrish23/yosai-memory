/**
 * `dailyLog`: appends `- HH:MM [actor] entry` to today's `08-Daily/YYYY-MM-DD.md` (local date), creating the
 * note when it is missing. This is the one path by which an agent writes into `08-Daily` (folder policy
 * `append-only`); the bypass of the agent create policy applies to exactly this canonical path.
 *
 * - The daily note is created by the store with the actor's attribution (`created_by` = actor; audit and git
 *   trailers say the actor and `memory_daily_log`). A lost create race falls back to append.
 * - An existing note is appended to only when the actor could update it: managed, `type: daily`, visible to
 *   the actor both by its parsed metadata and by the indexer's own fail-closed classification of the raw text
 *   (`classifyNoteText`: an odd `SENSITIVITY: secret`, a flow `{sensitivity: secret}` or front matter too big
 *   to parse make the index treat the note as secret or unmanaged, so the agent cannot see it), and, for agents, not approved/superseded/archived/rejected and not `canonical`. Anything else
 *   (unmanaged, private or secret for this actor, another type, canonical) gets ONE uniform
 *   OpError('POLICY_DENIED', 'daily log unavailable') with no id, hash or shape difference. What this reveals is
 *   only "today's daily note exists and is not appendable"; accepted, because the path is predictable.
 * - The note is never read back to the caller; the result has one shape for create and append.
 * - Entry lines after the first are indented by two spaces, so no entry line can start a front-matter fence
 *   or a new list item; the note's line ending (LF or CRLF) is kept.
 */
import type { ActorId } from '../agents.js';
import { NOTE_STATUSES, type NoteStatus } from '../schema/note.js';
import { classifyNoteText } from '../note/classify.js';
import { PathSecurityError } from '../security/vault-path.js';
import { StorageError } from '../storage/errors.js';
import type { NewNoteInput, StoredNote, WriteContext, WriteResult } from '../storage/vault-store.js';
import { canSee, type ClearanceProvider } from './access.js';
import { OpError } from './errors.js';
import { auditAs, runOp } from './run-op.js';
import { DailyLogInputSchema } from './schemas.js';
import { asciiLower } from './text-util.js';
import {
  canonical,
  CONTROL_EXCEPT_NEWLINES,
  indexWritten,
  invalidFolder,
  publicGitNote,
  retryPathRace,
  writeAudit,
  type WriteOpContext,
} from './write-common.js';

/** The same keys for a create and an append. */
export interface DailyLogResult {
  created: boolean;
  path: string;
  noteId: string | null;
  changed: boolean;
  hashAfter: string;
  commit: string | null;
  gitNote: string | null;
}

const DAILY_FOLDER = '08-Daily';
/** Statuses an agent may not change (as access.ts `checkUpdate`). */
const AGENT_FROZEN_STATUSES: readonly NoteStatus[] = NOTE_STATUSES.filter((s) => s !== 'draft' && s !== 'proposed');

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** The one refusal for a daily note that may not be appended to (see the module header). */
function unavailable(): OpError {
  return auditAs(
    new OpError('POLICY_DENIED', 'daily log unavailable', { hint: 'ask the owner to check 08-Daily in Obsidian' }),
    'denied',
    'policy-denied',
  );
}

function isAgent(actor: ActorId): boolean {
  return actor !== 'owner' && actor !== 'gateway';
}

/** What `checkUpdate` would allow this actor to append to, restricted to daily notes the index agrees on. */
function appendable(actor: ActorId, note: StoredNote, clearance: ClearanceProvider): boolean {
  const meta = note.meta;
  if (meta === null || meta.type !== 'daily') return false;
  if (!canSee(actor, meta.sensitivity, clearance)) return false;
  if (!canSee(actor, classifyNoteText(note.raw), clearance)) return false;
  if (isAgent(actor) && (AGENT_FROZEN_STATUSES.includes(meta.status) || meta.tier === 'canonical')) return false;
  return true;
}

/**
 * `- HH:MM [actor] first line`, later lines indented by two spaces (blank lines stay blank). Control
 * characters other than line breaks become spaces; leading and trailing blank lines are dropped.
 */
function formatEntry(time: string, actor: ActorId, entry: string): string[] {
  const lines = entry
    .replace(CONTROL_EXCEPT_NEWLINES, ' ')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trimEnd());
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l, i) => (i === 0 ? `- ${time} [${actor}] ${l.trimStart()}` : l === '' ? '' : `  ${l}`));
}

function readIfExists(ctx: WriteOpContext, rel: string): Promise<StoredNote | null> {
  return retryPathRace(async () => {
    try {
      return await ctx.store.readNote(rel);
    } catch (err) {
      if (err instanceof StorageError && err.code === 'NOT_FOUND') return null;
      throw err;
    }
  });
}

function toResult(write: WriteResult, created: boolean): DailyLogResult {
  return {
    created,
    path: write.path,
    noteId: write.noteId ?? null,
    changed: write.changed,
    hashAfter: write.hashAfter,
    commit: write.commit ?? null,
    gitNote: publicGitNote(write) ?? null,
  };
}

export function dailyLogOp(ctx: WriteOpContext, rawInput: unknown): Promise<DailyLogResult> {
  return runOp(ctx, 'memory_daily_log', DailyLogInputSchema, rawInput, async ({ actor, entry }) => {
    const now = ctx.now();
    const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
    const lines = formatEntry(`${pad2(now.getHours())}:${pad2(now.getMinutes())}`, actor, entry);

    // Checked canonically (a junction 08-Daily -> 01-Identity must not turn this into a write elsewhere).
    // Only the folder is resolved: resolving the note itself races with a parallel call renaming it in.
    const folder = await canonical(ctx, DAILY_FOLDER);
    if (folder.includes('/') || asciiLower(folder) !== asciiLower(DAILY_FOLDER)) throw unavailable();
    // A policy file may make 08-Daily stricter than append-only (then agents cannot log at all).
    if (isAgent(actor) && (await ctx.policy.current())[DAILY_FOLDER] !== 'append-only') throw unavailable();
    const rel = `${folder}/${date}.md`;
    const wctx: WriteContext = { agent: actor, operation: 'memory_daily_log' };

    let existing = await readIfExists(ctx, rel);
    if (!existing) {
      const meta: NewNoteInput = {
        type: 'daily',
        title: date,
        status: 'draft',
        tier: 'auto',
        sensitivity: 'normal',
        source: `daily-log:${actor}`,
        tags: [],
        links: [],
      };
      try {
        const write = await ctx.store.createNote(rel, meta, `# ${date}\n\n${lines.join('\n')}\n`, wctx);
        return { value: toResult(write, true), audit: writeAudit(write, await indexWritten(ctx, write.path)) };
      } catch (err) {
        // ALREADY_EXISTS, or the store's path check caught the other writer mid-rename: append instead.
        const lostRace = (err instanceof StorageError && err.code === 'ALREADY_EXISTS') || err instanceof PathSecurityError;
        if (!lostRace) throw err;
        existing = await readIfExists(ctx, rel);
        if (!existing) throw err instanceof PathSecurityError ? invalidFolder() : err;
      }
    }

    if (!appendable(actor, existing, ctx.clearance)) throw unavailable();
    const eol = /^﻿?---\r\n/.test(existing.raw) ? '\r\n' : '\n';
    const write = await retryPathRace(() => ctx.store.appendToNote(rel, lines.join(eol) + eol, wctx));
    return { value: toResult(write, false), audit: writeAudit(write, await indexWritten(ctx, write.path)) };
  });
}
