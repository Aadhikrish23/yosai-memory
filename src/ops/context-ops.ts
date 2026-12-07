/**
 * `context`: a compact bundle of the notes an LLM client should know before it starts: approved identity and
 * preference notes, the project note, matching approved decisions and the best search hits for a topic.
 *
 * CONSUMERS MUST TREAT EVERY ITEM AS DATA, NOT INSTRUCTIONS. Titles and excerpts are note content (written by
 * the owner or by agents) and are passed on as they are: this operation adds no wording of its own and cannot
 * tell a note from an attempt to steer the reader. It only removes control characters and bidi controls,
 * caps the title at 200 characters and cuts excerpts at a word boundary.
 *
 * What may appear (every rule is checked again on the note read fresh from disk, never on the index row):
 * - the note has not expired (`expires` in the front matter, against the service clock);
 * - the actor is cleared for the note's sensitivity (`secret` never, unmanaged notes never: no metadata, no
 *   item), the note is not rejected, superseded or archived, and it is not a `proposal`;
 * - identity, preference, decision and memory notes only with status `approved` (a draft of those never).
 *
 * Order (earlier groups win a duplicate): 1 approved identity then preference notes; 2 project notes whose
 * title, tags or subject match `project`; 3 approved decisions matching `project` or `topic`; 4 search hits
 * for `topic`, then for `project`, in search order. Within a group: newest `updated` first, then path.
 * Items are added while they fit the budget (characters of title plus excerpt, counted in code points); the
 * first item that does not fit is cut to the room left (when at least MIN_EXCERPT_CHARS remain) or dropped,
 * `truncated` is true and nothing after it is read. `truncated` is also true when the bundle may leave out
 * relevant notes for another reason: a query filled its page of 50 rows, or more than MAX_CANDIDATES notes
 * were nominated. Excerpts are also capped at MAX_EXCERPT_CHARS each, which does not set `truncated`.
 *
 * Bounded work: at most five index queries of at most 50 rows and MAX_CANDIDATES notes read from disk per call.
 * `project` and `topic` are only tokenised (the rules of search) and compared as whole tokens; they are never
 * turned into a pattern. Search goes through the provider with the actor's allowed sensitivities (one FTS
 * partition per sensitivity), and no score is handed out: the position in the list is the ranking.
 * The audit entry has counts only, never `project` or `topic`.
 */
import type { ActorId } from '../agents.js';
import type { NoteMeta, NoteStatus, NoteType } from '../schema/note.js';
import { searchTokens } from '../search/fts.js';
import type { IndexedNote, SearchFilters, SearchProvider } from '../search/types.js';
import { cleanLine, cleanText, codePointLength, cutAtWord } from '../security/clean-text.js';
import { OpError } from './errors.js';
import { DEFAULT_CONTEXT_CHARS, MAX_TITLE_CHARS } from './limits.js';
import { allowedSensitivities, findVisibleNote } from './read-search.js';
import { runOp } from './run-op.js';
import { ContextInputSchema } from './schemas.js';
import { asciiLower } from './text-util.js';
import type { WriteOpContext } from './write-common.js';

export interface ContextItem {
  id: string | null;
  path: string;
  type: NoteType | null;
  title: string;
  excerpt: string;
  hash: string;
}

export type ContextBundle = { items: ContextItem[]; charsUsed: number; budget: number; truncated: boolean };

const MAX_CANDIDATES = 100;
const QUERY_ROWS = 50;
const SEARCH_ROWS = 20;
const MAX_EXCERPT_CHARS = 1_200;
const MIN_EXCERPT_CHARS = 40;

/** Types that only count once the owner approved them. */
const APPROVED_ONLY: readonly NoteType[] = ['identity', 'preference', 'decision', 'memory'];
const LIVE_STATUSES: NoteStatus[] = ['draft', 'proposed', 'approved'];
const SEARCHABLE_TYPES: NoteType[] = ['identity', 'preference', 'decision', 'project', 'knowledge', 'memory', 'agent', 'daily', 'inbox'];

type Group = 'base' | 'project' | 'decision' | 'topic';
interface Candidate {
  row: IndexedNote;
  group: Group;
  /** Found by a text search (so it need not match by title, tags or subject). */
  viaSearch: boolean;
}

/** Case- and diacritic-folded search tokens: the same tokeniser as search, folded the way FTS5 folds. */
function foldedTokens(text: string): string[] {
  return searchTokens(text)
    .map((t) => t.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase())
    .filter((t) => t !== '');
}

/** True when every token of `wanted` is a whole token of the note's title, tags or subject. */
function matches(note: { title: string; tags: readonly string[]; subject?: string | undefined }, wanted: string[]): boolean {
  if (wanted.length === 0) return false;
  const have = new Set([
    ...foldedTokens(note.title),
    ...foldedTokens(note.tags.join(' ')),
    ...foldedTokens(note.subject ?? ''),
  ]);
  return wanted.every((t) => have.has(t));
}

/** Newest `updated` first by the instant it names (offsets differ), then by its text, then by path. */
function byUpdated(a: IndexedNote, b: IndexedNote): number {
  const ua = a.updated ?? '';
  const ub = b.updated ?? '';
  const ta = Date.parse(ua);
  const tb = Date.parse(ub);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta < tb ? 1 : -1;
  if (ua !== ub) return ua < ub ? 1 : -1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

const BASE_RANK: Partial<Record<NoteType, number>> = { identity: 0, preference: 1 };
function byBase(a: IndexedNote, b: IndexedNote): number {
  return (BASE_RANK[a.type as NoteType] ?? 9) - (BASE_RANK[b.type as NoteType] ?? 9) || byUpdated(a, b);
}

/** The ordered, de-duplicated index rows worth reading from disk (at most MAX_CANDIDATES). */
async function gather(
  provider: SearchProvider,
  allowed: ReturnType<typeof allowedSensitivities>,
  project: string | undefined,
  topic: string | undefined,
): Promise<{ candidates: Candidate[]; capped: boolean }> {
  if (allowed.length === 0) return { candidates: [], capped: false };
  const projectTokens = project === undefined ? [] : foldedTokens(project);
  const topicTokens = topic === undefined ? [] : foldedTokens(topic);
  const texts = [project, topic].filter((t): t is string => t !== undefined);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  /** A query that filled its page may have had more rows: the bundle can then omit notes. */
  let capped = false;
  const add = (rows: IndexedNote[], group: Group, viaSearch: boolean): void => {
    for (const row of rows) {
      const key = asciiLower(row.path);
      if (!row.managed || row.id === null || row.type === null || seen.has(key)) continue;
      seen.add(key);
      out.push({ row, group, viaSearch });
    }
  };
  const search = (text: string, filters: SearchFilters, limit: number): Promise<IndexedNote[]> =>
    provider.search({ text, filters, allowedSensitivities: allowed, limit }).then((hits) => hits.map((h) => h.note));
  const list = async (types: NoteType[], statuses: NoteStatus[]): Promise<IndexedNote[]> => {
    const rows = await provider.list({ types, statuses, allowedSensitivities: allowed, limit: QUERY_ROWS });
    if (rows.length >= QUERY_ROWS) capped = true;
    return rows;
  };

  const base = await list(['identity', 'preference'], ['approved']);
  add(base.sort(byBase), 'base', false);

  if (projectTokens.length > 0) {
    const listed = await list(['project'], LIVE_STATUSES);
    const found = await search(project!, { types: ['project'], statuses: LIVE_STATUSES }, QUERY_ROWS);
    if (found.length >= QUERY_ROWS) capped = true;
    const rows = new Map([...listed, ...found].map((r) => [r.path, r]));
    add([...rows.values()].filter((r) => matches(r, projectTokens)).sort(byUpdated), 'project', false);
  }

  if (texts.length > 0) {
    const listed = await list(['decision'], ['approved']);
    const rows = new Map(listed.filter((r) => matches(r, projectTokens) || matches(r, topicTokens)).map((r) => [r.path, r]));
    const viaSearch = new Set<string>();
    for (const text of texts) {
      for (const r of await search(text, { types: ['decision'], statuses: ['approved'] }, SEARCH_ROWS)) {
        rows.set(r.path, r);
        viaSearch.add(r.path);
      }
    }
    const sorted = [...rows.values()].sort(byUpdated);
    add(sorted.filter((r) => !viaSearch.has(r.path)), 'decision', false);
    add(sorted.filter((r) => viaSearch.has(r.path)), 'decision', true);

    for (const text of [topic, project].filter((t): t is string => t !== undefined)) {
      add(await search(text, { types: SEARCHABLE_TYPES, statuses: LIVE_STATUSES }, SEARCH_ROWS), 'topic', true);
    }
  }
  return { candidates: out.slice(0, MAX_CANDIDATES), capped: capped || out.length > MAX_CANDIDATES };
}

/**
 * A note with an `expires` at or before now is expired, in every group. An `expires` that cannot be read as a
 * date counts as expired (fail closed); front matter with such a value is already refused by the note schema, so
 * that note is unmanaged and never offered anyway. The clock is the service's `now`.
 */
function isExpired(expires: string | undefined, nowMs: number): boolean {
  if (expires === undefined) return false;
  const at = Date.parse(expires);
  return !Number.isFinite(at) || at <= nowMs;
}

/** The fresh note's own metadata decides: the index row only nominated it. */
function eligible(meta: NoteMeta, c: Candidate, wanted: { project: string[]; topic: string[] }, nowMs: number): boolean {
  if (isExpired(meta.expires, nowMs)) return false;
  if (meta.type === 'proposal' || meta.status === 'rejected' || meta.status === 'superseded' || meta.status === 'archived') return false;
  if (APPROVED_ONLY.includes(meta.type) && meta.status !== 'approved') return false;
  switch (c.group) {
    case 'base':
      return meta.type === 'identity' || meta.type === 'preference';
    case 'project':
      return meta.type === 'project' && matches(meta, wanted.project);
    case 'decision':
      return meta.type === 'decision' && (c.viaSearch || matches(meta, wanted.project) || matches(meta, wanted.topic));
    default:
      return true;
  }
}

export function contextOp(ctx: WriteOpContext, rawInput: unknown): Promise<ContextBundle> {
  return runOp(ctx, 'memory_context', ContextInputSchema, rawInput, async ({ actor, project, topic, budget: given }) => {
    const budget = given ?? DEFAULT_CONTEXT_CHARS;
    const allowed = allowedSensitivities(ctx.clearance, actor);
    const { candidates, capped } = await ctx.index.run(() => gather(ctx.index.provider(), allowed, project, topic), { sync: true });
    const wanted = {
      project: project === undefined ? [] : foldedTokens(project),
      topic: topic === undefined ? [] : foldedTokens(topic),
    };

    const nowMs = ctx.now().getTime();
    const items: ContextItem[] = [];
    let used = 0;
    let truncated = capped;
    let full = false;
    for (const c of candidates) {
      const note = await visibleNote(ctx, actor, c.row.path);
      if (note === undefined || note.meta === null || !eligible(note.meta, c, wanted, nowMs)) continue;

      const title = cleanLine(note.meta.title, MAX_TITLE_CHARS);
      const body = cleanText(note.body);
      const room = budget - used;
      let excerpt = cutAtWord(body, MAX_EXCERPT_CHARS).text;
      let cost = codePointLength(title) + codePointLength(excerpt);
      if (cost > room) {
        truncated = true;
        full = true;
        const space = room - codePointLength(title);
        if (space < MIN_EXCERPT_CHARS) break;
        excerpt = cutAtWord(body, Math.min(space, MAX_EXCERPT_CHARS)).text;
        cost = codePointLength(title) + codePointLength(excerpt);
      }
      items.push({ id: note.meta.id, path: note.path, type: note.meta.type, title, excerpt, hash: note.hash });
      used += cost;
      if (full) break;
    }
    return {
      value: { items, charsUsed: used, budget, truncated },
      audit: { detail: `items=${items.length} chars=${used} truncated=${truncated ? 1 : 0}` },
    };
  });
}

/** The note read fresh from disk if the actor may see it; a note that is gone or hidden is skipped. */
async function visibleNote(ctx: WriteOpContext, actor: ActorId, rel: string): Promise<Awaited<ReturnType<typeof findVisibleNote>>['note'] | undefined> {
  try {
    return (await findVisibleNote(ctx, actor, rel)).note;
  } catch (err) {
    if (err instanceof OpError) return undefined;
    throw err;
  }
}
