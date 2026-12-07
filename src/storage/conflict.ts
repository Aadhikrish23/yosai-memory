import path from 'node:path';
import { renderNewNote } from '../note/frontmatter.js';
import type { Sensitivity } from '../schema/note.js';
import { classifyNoteText } from '../note/classify.js';
import { StorageError } from './errors.js';
import type { StoredNote, WriteContext } from './types.js';

/** Folder (vault-relative) that receives a copy of every write that lost a conflict. */
export const CONFLICT_FOLDER = '06-Inbox/conflicts';
/** Longest part of the original note name kept in a conflict-copy file name. */
const MAX_BASE_CHARS = 100;

/**
 * Why a conflict happened:
 * - `stale-base`: the caller's `baseHash` (from its last read) no longer matches the note;
 * - `changed-during-write`: the note changed while the gateway was writing it (found by the re-check just
 *   before the rename; for append, which takes no base hash, this is the only kind).
 */
export type ConflictReason = 'stale-base' | 'changed-during-write';

/**
 * A write was refused because the note on disk is not the version the change was based on. The note on
 * disk was not touched. `current` is what is on disk now; `proposed` is the writer's version.
 * `conflictCopySkipped` is true when no copy was written on purpose (either side is secret).
 * `conflictCopyPath` is set when a copy of `proposed` was saved in the Inbox, `conflictCopyError` when
 * saving it failed (the conflict is reported either way).
 */
export class ConflictError extends StorageError {
  declare readonly code: 'CONFLICT';
  readonly path: string;
  readonly baseHash: string;
  readonly currentHash: string;
  readonly current: StoredNote;
  readonly proposed: string;
  readonly reason: ConflictReason;
  conflictCopyPath?: string;
  conflictCopyError?: string;
  conflictCopySkipped?: boolean;

  constructor(args: {
    path: string;
    baseHash: string;
    currentHash: string;
    current: StoredNote;
    proposed: string;
    reason?: ConflictReason;
  }) {
    const reason = args.reason ?? 'stale-base';
    const what =
      reason === 'stale-base'
        ? `changed since it was read (expected hash ${args.baseHash.slice(0, 8)}`
        : `changed while the gateway was writing it (was ${args.baseHash.slice(0, 8)}`;
    super('CONFLICT', `Note "${args.path}" ${what}, found ${args.currentHash.slice(0, 8)}); nothing was written.`);
    this.name = 'ConflictError';
    this.path = args.path;
    this.baseHash = args.baseHash;
    this.currentHash = args.currentHash;
    this.current = args.current;
    this.proposed = args.proposed;
    this.reason = reason;
  }
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** `yyyymmddTHHMMSS` in UTC. */
function stamp(d: Date): string {
  return (
    `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

/** A code fence longer than any run of backticks in `text` (at least three), so `text` cannot close it. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Builds the Inbox note that keeps a writer's losing version: an `inbox` note with a fresh id whose body
 * holds the proposed note verbatim in a fenced block. File name:
 * `06-Inbox/conflicts/<basename>.conflict-<yyyymmddTHHMMSS>-<agent>-<id8>.md` (`<basename>` without `.md`, cut to
 * 100 characters), where `<id8>` is the first
 * 8 hex characters of the new note's id, so copies made in the same second get distinct names.
 */
export function buildConflictCopy(args: {
  relPath: string;
  proposedRaw: string;
  ctx: WriteContext;
  now: Date;
  newId: string;
  /** The copy's sensitivity; see `conflictCopySensitivity`. Never `secret` (no copy is written then). */
  sensitivity: Exclude<Sensitivity, 'secret'>;
}): { relPath: string; raw: string } {
  const { relPath, proposedRaw, ctx, now, newId, sensitivity } = args;
  // At most 100 characters (code points) of the note name, so a long name cannot exceed file-name limits.
  const base = Array.from(path.posix.basename(relPath).replace(/\.md$/i, '')).slice(0, MAX_BASE_CHARS).join('');
  // The agent is validated by the store; sanitising it again keeps the file name safe whatever the caller.
  const agent = ctx.agent.replace(/[^A-Za-z0-9-]/g, '_');
  const id8 = newId.replace(/^mem-/, '').replace(/[^0-9a-f]/gi, '').slice(0, 8);
  const iso = now.toISOString();
  const fence = fenceFor(proposedRaw);
  const inner = proposedRaw.endsWith('\n') ? proposedRaw : `${proposedRaw}\n`;
  const body =
    `# Conflict copy of ${relPath}\n\n` +
    `${ctx.agent} tried to change \`${relPath}\` (operation \`${ctx.operation}\`) at ${iso}, but the note ` +
    `had been changed since it was read. The note was left as it is; this is the version that was proposed:\n\n` +
    `${fence}markdown\n${inner}${fence}\n`;
  const raw = renderNewNote(
    {
      id: newId,
      type: 'inbox',
      title: `Conflict copy of ${relPath}`,
      status: 'draft',
      tier: 'auto',
      created: iso,
      updated: iso,
      created_by: ctx.agent,
      updated_by: ctx.agent,
      source: `conflict:${relPath}`,
      sensitivity,
    },
    body,
  );
  return { relPath: `${CONFLICT_FOLDER}/${base}.conflict-${stamp(now)}-${agent}-${id8}.md`, raw };
}

const RANK: Record<Sensitivity, number> = { normal: 0, private: 1, secret: 2 };

/**
 * The sensitivity of the side that is not a note: the store's JSON fallback (`JSON.stringify(change)`, used
 * when the change could not be applied to what is on disk). At least `private` (its source is unknown);
 * `secret` when it asks for secret, asks for an unknown level, or cannot be read back.
 */
function sensitivityOfFallback(text: string): Sensitivity {
  try {
    const change = JSON.parse(text) as { set?: Record<string, unknown> } | null;
    const set = change !== null && typeof change === 'object' ? change.set : undefined;
    if (set === undefined || set === null || typeof set !== 'object' || !Object.hasOwn(set, 'sensitivity')) return 'private';
    const s = set['sensitivity'];
    return s === 'normal' || s === 'private' ? 'private' : 'secret';
  } catch {
    return /sensitivity/i.test(text) ? 'secret' : 'private';
  }
}

/**
 * The sensitivity a conflict copy must carry: the most restrictive of the note on disk (`currentRaw`) and the
 * proposed version, each judged the way the index judges notes (`classifyNoteText`: unmanaged or invalid
 * metadata counts as `private`, a secret marker anywhere in the front matter as `secret`, fail-closed).
 * `secret` means: write no copy at all.
 */
export function conflictCopySensitivity(currentRaw: string, proposedRaw: string): Sensitivity {
  const current = classifyNoteText(currentRaw);
  const proposed = /^\uFEFF?---\r?\n/.test(proposedRaw) ? classifyNoteText(proposedRaw) : sensitivityOfFallback(proposedRaw);
  return RANK[current] >= RANK[proposed] ? current : proposed;
}
