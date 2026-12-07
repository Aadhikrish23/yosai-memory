/**
 * The edit path for existing notes: `update` and `link`. The input/audit wrapper is in run-op.ts; every byte
 * goes through `VaultStore.updateNote` (locks, base-hash check, atomic write, backup, audit, git).
 *
 * Rules:
 * - Visibility first. The ref (id or path) is resolved and the note read fresh with `findVisibleNote` (the
 *   same lookup as `read`); a note the actor may not see (clearance, unmanaged counts as private, secret
 *   never) is the same OpError('NOT_FOUND') as a missing one, with the same audit entry. Only after that
 *   can POLICY_DENIED be returned, so a refusal is never an existence oracle. Policy is `checkUpdate`
 *   (access.ts) on the CANONICAL path the store returned, never the caller's spelling.
 * - Per-note serialisation: resolve + read + `updateNote` run inside an in-process mutex keyed by the
 *   canonical path (path-mutex.ts), so gateway calls on one note never race each other into a conflict.
 * - `update`: the input schema is strict (UpdateSetSchema); the caller's `baseHash` goes to the store
 *   unchanged, so a stale hash is the store's ConflictError (the losing version saved under
 *   06-Inbox/conflicts, labelled no weaker than the note; none for secret). The body's line breaks are
 *   converted to the note's own line ending.
 * - A ConflictError reaches an AGENT without either version (run-op.ts `sanitise`, for every operation): only
 *   path, hashes, reason and the copy outcome. Owner and gateway get the store's error unchanged.
 * - `link`: both ends must be visible, else the generic NOT_FOUND (it never says which end, and neither the
 *   error nor the audit entry carries the target's path, id or title). Linking a note to itself is refused
 *   (INVALID_INPUT). One `updateNote` of the `from` note adds `[[<canonical target path without .md>]]` to
 *   `links` (no duplicates, compared ASCII-case-insensitively as NTFS would) and `- <relation>: [[...]]`
 *   inside the body's `## Links` section (see `addLinkLine`). The note's line ending is kept. A conflict
 *   (only possible with a writer outside this process, e.g. Obsidian) is retried once from a fresh read,
 *   then the ConflictError surfaces.
 * - After a write the note is re-indexed; an index failure never fails the write (audit detail
 *   `index-stale`). Audit entries carry the `from` path and id only, never text.
 */
import type { ActorId } from '../agents.js';
import { ConflictError } from '../storage/conflict.js';
import type { StoredNote, WriteContext, WriteResult } from '../storage/vault-store.js';
import { checkUpdate } from './access.js';
import { notFound, OpError } from './errors.js';
import { storeMutex, type PathMutex } from './path-mutex.js';
import { findVisibleNote } from './read-search.js';
import { auditAs, runOp, type AuditFields } from './run-op.js';
import { LinkInputSchema, UpdateInputSchema } from './schemas.js';
import { trimEndLineBreaks } from '../security/trim.js';
import { asciiLower } from './text-util.js';
import { indexWritten, publicWrite, writeAudit, type WriteOpContext } from './write-common.js';

/** Link attempts: the first plus one retry after a conflict with a writer outside this process. */
const LINK_ATTEMPTS = 2;
/**
 * ATX level-2 `Links`, any case and spacing, optional closing `#`s; a stray CR (mixed line endings) is allowed.
 * A setext heading (`Links` underlined with `---`) or `### Links` is not the section: a new one is created.
 */
const LINKS_HEADING = /^ {0,3}##[ \t]+links[ \t]*(?:#+[ \t]*)?\r?$/i;
const SECTION_END = /^ {0,3}#{1,2}(?:[ \t]|\r?$)/;
/** A fence line: 3+ backticks (CommonMark: no backtick later in the line, so ```a``` is inline code) or 3+ tildes. */
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
/** Characters that would break or change the meaning of a `[[wikilink]]`. */
const WIKILINK_BREAKERS = /[[\]|#^]/;

type Eol = '\n' | '\r\n';
type Patch = { set?: Record<string, unknown>; body?: string };

export function eolOf(note: StoredNote): Eol {
  return /^﻿?---\r\n/.test(note.raw) ? '\r\n' : '\n';
}

/** One mutex per store (= per service, shared with approve/reject), so separate services do not share queues. */
function mutexFor(ctx: WriteOpContext): PathMutex {
  return storeMutex(ctx.store);
}

/**
 * `checkUpdate` on a note already known to be visible. Its refusals are audited as `denied`; an
 * ACCESS_DENIED (only possible if the clearance changed in between) becomes the generic NOT_FOUND.
 */
async function requireUpdatable(ctx: WriteOpContext, actor: ActorId, note: StoredNote, patch: Patch): Promise<void> {
  const policy = await ctx.policy.current();
  try {
    checkUpdate(actor, { path: note.path, meta: note.meta }, patch, ctx.clearance, policy);
  } catch (err) {
    if (!(err instanceof OpError)) throw err;
    if (err.code === 'ACCESS_DENIED') throw notFound();
    throw auditAs(err, 'denied', err.code === 'POLICY_DENIED' ? 'policy-denied' : 'invalid-input');
  }
}

/** `null` in the input means "delete this key" (the store deletes keys whose value is `undefined`). */
function toStoreSet(set: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(set)) out[key] = value === null ? undefined : value;
  return out;
}

export function updateOp(ctx: WriteOpContext, rawInput: unknown): Promise<WriteResult> {
  return runOp(ctx, 'memory_update', UpdateInputSchema, rawInput, async (input) => {
    const patch: Patch = {};
    if (input.set !== undefined) patch.set = input.set;
    if (input.body !== undefined) patch.body = input.body;
    // Resolve once to learn the canonical path (the mutex key), then again inside the mutex.
    const first = await findVisibleNote(ctx, input.actor, input.ref);
    await requireUpdatable(ctx, input.actor, first.note, patch);
    return mutexFor(ctx)(first.note.path, async () => {
      const { note } = await findVisibleNote(ctx, input.actor, input.ref);
      await requireUpdatable(ctx, input.actor, note, patch);
      const change: Patch = {};
      if (input.set !== undefined) change.set = toStoreSet(input.set);
      if (input.body !== undefined) change.body = input.body.replace(/\r\n|\r|\n/g, eolOf(note));
      const wctx: WriteContext = { agent: input.actor, operation: 'memory_update' };
      const write = await ctx.store.updateNote(note.path, change, input.baseHash, wctx);
      const indexed = await indexWritten(ctx, write.path);
      return { value: publicWrite(write), audit: writeAudit(write, indexed) };
    });
  });
}

/** The comparable form of a wikilink or path: no brackets, alias, `.md`; ASCII lower case. */
function linkKey(link: string): string {
  let s = link.trim();
  if (s.startsWith('[[') && s.endsWith(']]')) s = s.slice(2, -2);
  const bar = s.indexOf('|');
  if (bar !== -1) s = s.slice(0, bar);
  return asciiLower(s.trim().replace(/\.md$/i, ''));
}

/** Tracks fenced code blocks line by line (CommonMark: an unclosed fence runs to the end of the text). */
class FenceTracker {
  private open: string | null = null;

  /** Feeds one line; returns 'fence' for a fence line, 'code' inside a block, 'text' otherwise. */
  feed(text: string): 'fence' | 'code' | 'text' {
    const f = FENCE.exec(text);
    if (this.open === null) {
      if (!f) return 'text';
      this.open = f[1]!;
      return 'fence';
    }
    if (f && f[1]![0] === this.open[0] && f[1]!.length >= this.open.length && text.trim() === f[1]) {
      this.open = null;
      return 'fence';
    }
    return 'code';
  }

  /** The marker of a block still open, or null. */
  get unclosed(): string | null {
    return this.open;
  }
}

/**
 * The body with `line` in its `## Links` section: appended after the section's last non-blank line outside
 * code, or a new section at the end. The section is the FIRST level-2 `Links` heading outside code (any case,
 * extra spaces, closing `#`s); it ends at the next level-1/2 heading. Headings inside fenced code do not count,
 * and a fence left open at the end of the text is closed before a new section, so the section is never inside
 * code. Returns the body unchanged when the section already has that line.
 */
export function addLinkLine(body: string, line: string, eol: Eol): string {
  const lines = body.split(eol);
  const scan = new FenceTracker();
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (scan.feed(text) !== 'text') continue;
    if (start === -1) {
      if (LINKS_HEADING.test(text)) start = i;
    } else if (SECTION_END.test(text)) {
      end = i;
      break;
    }
  }
  if (start === -1) {
    let base = trimEndLineBreaks(body);
    if (scan.unclosed !== null) base += eol + scan.unclosed;
    return `${base === '' ? '' : base + eol + eol}## Links${eol}${eol}${line}${eol}`;
  }
  const wanted = asciiLower(line.trim());
  const section = new FenceTracker();
  let last = start;
  for (let i = start + 1; i < end; i++) {
    const text = lines[i]!;
    const kind = section.feed(text);
    if (kind === 'text' && asciiLower(text.trim()) === wanted) return body;
    // The closing line of a block counts (insert after the block); an opener or code line does not.
    if (kind === 'text' && text.trim() !== '') last = i;
    else if (kind === 'fence' && section.unclosed === null) last = i;
  }
  const insert = last === start ? ['', line] : [line];
  lines.splice(last + 1, 0, ...insert);
  return lines.join(eol);
}

/** Resolves both ends; either one hidden or missing gives the same NOT_FOUND, whichever end it is. */
async function resolveEnds(ctx: WriteOpContext, actor: ActorId, from: string, to: string): Promise<{ from: StoredNote; to: StoredNote }> {
  const settle = (ref: string) =>
    findVisibleNote(ctx, actor, ref).then(
      (r) => ({ note: r.note, err: undefined as unknown }),
      (err: unknown) => ({ note: undefined, err }),
    );
  const a = await settle(from);
  const b = await settle(to);
  for (const r of [a, b]) {
    if (r.err !== undefined && !(r.err instanceof OpError && r.err.code === 'NOT_FOUND')) throw r.err;
  }
  if (!a.note || !b.note) throw notFound();
  return { from: a.note, to: b.note };
}

type LinkInput = { actor: ActorId; from: string; to: string; relation: string };

export function linkOp(ctx: WriteOpContext, rawInput: unknown): Promise<WriteResult> {
  return runOp(ctx, 'memory_link', LinkInputSchema, rawInput, async (input) => {
    // Resolve once for the mutex key (the `from` note's canonical path), then again inside the mutex.
    const first = await resolveEnds(ctx, input.actor, input.from, input.to);
    return mutexFor(ctx)(first.from.path, () => linkLocked(ctx, input));
  });
}

async function linkLocked(ctx: WriteOpContext, input: LinkInput): Promise<{ value: WriteResult; audit: AuditFields }> {
  const wctx: WriteContext = { agent: input.actor, operation: 'memory_link' };
  for (let attempt = 1; ; attempt++) {
    const ends = await resolveEnds(ctx, input.actor, input.from, input.to);
    const from = ends.from;
    if (asciiLower(from.path) === asciiLower(ends.to.path)) {
      throw auditAs(new OpError('INVALID_INPUT', 'a note cannot link to itself'), 'denied', 'invalid-input');
    }
    const target = ends.to.path.replace(/\.md$/i, '');
    if (WIKILINK_BREAKERS.test(target)) {
      const err = new OpError('INVALID_INPUT', "the target note's path cannot be written as a wikilink", {
        hint: 'rename the target note without [ ] | # ^',
      });
      throw auditAs(err, 'denied', 'invalid-input');
    }
    const wikilink = `[[${target}]]`;
    const current = from.meta?.links ?? [];
    const set: Record<string, unknown> = {};
    if (!current.some((l) => linkKey(l) === linkKey(wikilink))) set['links'] = [...current, wikilink];
    await requireUpdatable(ctx, input.actor, from, { set });
    if (from.meta === null) {
      throw auditAs(new OpError('INVALID_INPUT', 'links can only be added to notes with Yosai metadata'), 'denied', 'invalid-input');
    }
    const body = addLinkLine(from.body, `- ${input.relation}: ${wikilink}`, eolOf(from));

    let write: WriteResult;
    try {
      write = await ctx.store.updateNote(from.path, { set, body }, from.hash, wctx);
    } catch (err) {
      if (err instanceof ConflictError && attempt < LINK_ATTEMPTS) continue;
      throw err;
    }
    const indexed = await indexWritten(ctx, write.path);
    return { value: publicWrite(write), audit: writeAudit(write, indexed) };
  }
}
