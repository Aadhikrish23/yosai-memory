/**
 * Findings for a text that is about to become (or already is) a note: exact duplicates, similar notes and
 * contradictions, over the notes the actor may see. Used by `propose` and `approve` (Sprint 4).
 *
 * Rules (see also docs/operations.md):
 * - Candidates come ONLY from index queries made with the actor's allowed sensitivities (never `secret`), so a
 *   hidden row is never a candidate, never costs a disk read and cannot change what is returned. The FTS ranking
 *   comes from the per-sensitivity tables, so hidden rows do not move it either. Results for an agent are
 *   identical with and without any number of private, secret or unmanaged notes.
 * - Every candidate is read fresh from disk and classified from its bytes (`classifyText`, the same function the
 *   indexer uses): a note that is secret or hidden NOW, gone, unreadable or ignored by status is dropped. The index
 *   row is a hint only: subject, attribute, body and hash are taken from the file.
 * - Work is bounded: at most MAX_SIMILARITY_CANDIDATES (10) candidates that are read fresh and kept, out of at
 *   most MAX_CANDIDATE_ROWS (30) index rows looked at (a row whose file is gone, hidden or ignored now does not
 *   use up the 10), at most MAX_COMPARE_CHARS (20 000) characters of each body compared, linear-time text
 *   handling (similarity.ts). The proposal text is folded once per call, each candidate once.
 * - Same-subject candidates: approved notes first, then draft and proposed, newest first within each; one author
 *   takes at most MAX_SUBJECT_PER_AUTHOR of the MAX_SUBJECT_CANDIDATES slots, so an agent's own copies cannot
 *   push the owner's note out of the contradiction check.
 * - Only ids and vault-relative paths of notes the actor can see (plus a similarity number) are returned: no
 *   titles, text, snippets or absolute paths. Order is deterministic: similarity descending, then path.
 * - Notes with status archived, superseded or rejected are ignored. Unmanaged notes count as private.
 * - A body without text never duplicates and is never similar to anything (and never contradicts by subject).
 */
import type { ActorId } from '../agents.js';
import { classifyText } from '../note/classify.js';
import { contentHashOf, isEmptyBody } from '../search/indexer.js';
import { metaKey } from '../search/fts.js';
import type { IndexedNote } from '../search/types.js';
import type { VaultStore } from '../storage/vault-store.js';
import { canSee, type ClearanceProvider } from './access.js';
import {
  CONTRADICTION_SIMILARITY,
  DUPLICATE_SIMILARITY,
  MAX_SIMILARITY_CANDIDATES,
} from './limits.js';
import { allowedSensitivities } from './read-search.js';
import type { IndexHandle } from './service.js';
import { compareFeatures, featuresOf, normaliseText } from './similarity.js';

export type ContradictionReason = 'same-subject-attribute' | 'negation' | 'numbers';

export interface Findings {
  duplicates: Array<{ id: string | null; path: string }>;
  similar: Array<{ id: string | null; path: string; similarity: number }>;
  contradictions: Array<{ id: string | null; path: string; reason: ContradictionReason }>;
}

/** What `computeFindings` needs from the operation context. */
export interface FindingsContext {
  store: Pick<VaultStore, 'readNote'>;
  clearance: ClearanceProvider;
  index: Pick<IndexHandle, 'provider' | 'run'>;
}

export interface FindingsInput {
  actor: ActorId;
  title: string;
  body: string;
  subject?: string;
  attribute?: string;
  /** The note being checked, when it already exists: never reported against itself. */
  excludePath?: string;
  excludeId?: string;
}

const IGNORED_STATUSES: readonly string[] = ['archived', 'superseded', 'rejected'];
/** Of the candidate budget, at most this many come from exact-hash matches and from same-subject matches. */
const MAX_HASH_CANDIDATES = 3;
const MAX_SUBJECT_CANDIDATES = 4;
const MAX_SUBJECT_PER_AUTHOR = 2;
/** Index rows looked at per check, after de-duplication (only up to MAX_SIMILARITY_CANDIDATES of them are kept). */
const MAX_CANDIDATE_ROWS = 30;
/** Rows asked of the index per query before the status filter and the budget are applied. */
const INDEX_PAGE = 50;
/** Words of the title and body used to find similar notes, and the slice of the body they are taken from. */
const QUERY_WORDS = 32;
const BODY_WORDS = 200;
const BODY_QUERY_CHARS = 4_000;

const STOP_WORDS = new Set(
  'the and for are but not you all any can had her was one our out has have his how its may new now old see two way who did get let put say she too use that this with from they will what when your into than then them been were said each which their there about would these other'.split(
    ' ',
  ),
);

/** Distinct content words of the title and the start of the body, best first (title words first). */
function queryText(title: string, body: string): string {
  const words = normaliseText(`${title} ${body.slice(0, BODY_QUERY_CHARS)}`).split(' ').slice(0, BODY_WORDS + 50);
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const w of words) {
    if (w === '' || seen.has(w)) continue;
    const ascii = w.charCodeAt(0) < 0x80;
    if (ascii && (w.length < 3 || STOP_WORDS.has(w))) continue;
    seen.add(w);
    picked.push(w);
    if (picked.length >= QUERY_WORDS) break;
  }
  return picked.join(' ');
}

const round3 = (x: number): number => Math.round(x * 1000) / 1000;

function byPath<T extends { path: string }>(a: T, b: T): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * Up to MAX_SUBJECT_CANDIDATES rows: the list is in index order (newest first) per status group, approved rows
 * come first; one `createdBy` (unknown counts as one author) takes at most MAX_SUBJECT_PER_AUTHOR slots.
 */
function pickSubjectCandidates(rows: IndexedNote[]): IndexedNote[] {
  const picked: IndexedNote[] = [];
  const perAuthor = new Map<string, number>();
  for (const row of rows) {
    if (picked.length >= MAX_SUBJECT_CANDIDATES) break;
    const author = row.createdBy ?? '';
    const n = perAuthor.get(author) ?? 0;
    if (n >= MAX_SUBJECT_PER_AUTHOR) continue;
    perAuthor.set(author, n + 1);
    picked.push(row);
  }
  return picked;
}

export async function computeFindings(ctx: FindingsContext, input: FindingsInput): Promise<Findings> {
  const allowed = allowedSensitivities(ctx.clearance, input.actor);
  const bodyHasText = !isEmptyBody(input.body);
  const inputFeatures = bodyHasText ? featuresOf(input.body) : undefined; // once, reused for every candidate
  const hash = bodyHasText ? contentHashOf(input.body) : undefined;
  const subjectKey = input.subject === undefined ? undefined : metaKey(input.subject);
  const attributeKey = input.attribute === undefined ? undefined : metaKey(input.attribute);
  const hasSubject = subjectKey !== undefined && attributeKey !== undefined;
  const excludedPath = input.excludePath?.toLowerCase();

  const usable = (row: IndexedNote): boolean =>
    canSee(input.actor, row.sensitivity, ctx.clearance) &&
    (row.status === null || !IGNORED_STATUSES.includes(row.status)) &&
    !(excludedPath !== undefined && row.path.toLowerCase() === excludedPath) &&
    !(input.excludeId !== undefined && row.id === input.excludeId);

  const rows = await ctx.index.run(
    async () => {
      const provider = ctx.index.provider();
      const byHash = hash === undefined ? [] : await provider.findByContentHash(hash, { allowedSensitivities: allowed });
      // Approved notes are asked for on their own, so a flood of newer drafts cannot hide them.
      const bySubject: IndexedNote[] = [];
      if (hasSubject) {
        for (const statuses of [['approved'], ['draft', 'proposed']] as const) {
          bySubject.push(
            ...(await provider.list({
              subject: input.subject!,
              attribute: input.attribute!,
              statuses: [...statuses],
              allowedSensitivities: allowed,
              limit: INDEX_PAGE,
            })),
          );
        }
      }
      const text = queryText(input.title, input.body);
      const byText =
        text === ''
          ? []
          : (await provider.search({ text, matchMode: 'any', allowedSensitivities: allowed, limit: INDEX_PAGE })).map(
              (h) => h.note,
            );
      return [
        ...byHash.filter(usable).slice(0, MAX_HASH_CANDIDATES),
        ...pickSubjectCandidates(bySubject.filter(usable)),
        ...byText.filter(usable),
      ];
    },
    { sync: true },
  );

  const seen = new Set<string>();
  const candidates: IndexedNote[] = [];
  for (const row of rows) {
    const key = row.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(row);
    if (candidates.length >= MAX_CANDIDATE_ROWS) break;
  }

  const duplicates: Findings['duplicates'] = [];
  const similar: Array<{ id: string | null; path: string; similarity: number }> = [];
  const contradictions: Array<{ id: string | null; path: string; reason: ContradictionReason; similarity: number }> = [];

  let kept = 0; // candidates read fresh and still usable: the budget (gone, hidden and ignored ones are free)
  for (const row of candidates) {
    if (kept >= MAX_SIMILARITY_CANDIDATES) break;
    let note;
    try {
      note = await ctx.store.readNote(row.path);
    } catch {
      continue; // gone or unreadable since it was indexed
    }
    const verdict = classifyText(note.raw);
    if (verdict.secret) continue;
    const meta = verdict.meta;
    if (!canSee(input.actor, meta ? meta.sensitivity : 'private', ctx.clearance)) continue;
    if (meta && IGNORED_STATUSES.includes(meta.status)) continue;
    if (excludedPath !== undefined && note.path.toLowerCase() === excludedPath) continue;
    if (input.excludeId !== undefined && meta?.id === input.excludeId) continue;
    kept++;

    const id = meta?.id ?? null;
    const body = verdict.body;
    const candidateHasText = !isEmptyBody(body);
    if (hash !== undefined && candidateHasText && contentHashOf(body) === hash) {
      duplicates.push({ id, path: note.path });
      continue;
    }
    if (inputFeatures === undefined || !candidateHasText) continue;

    // Text without a single word (only symbols) has nothing to compare: no similarity, no contradiction.
    if (!inputFeatures.hasWords) continue;
    const candidateFeatures = featuresOf(body);
    if (!candidateFeatures.hasWords) continue;
    const cmp = compareFeatures(inputFeatures, candidateFeatures);
    const similarity = round3(cmp.similarity);
    if (cmp.similarity >= DUPLICATE_SIMILARITY) similar.push({ id, path: note.path, similarity });

    const sameSubject =
      hasSubject &&
      meta?.subject !== undefined &&
      meta.attribute !== undefined &&
      metaKey(meta.subject) === subjectKey &&
      metaKey(meta.attribute) === attributeKey;
    let reason: ContradictionReason | undefined;
    if (sameSubject && cmp.similarity < DUPLICATE_SIMILARITY) reason = 'same-subject-attribute';
    else if (cmp.similarity >= CONTRADICTION_SIMILARITY && cmp.numbersDiffer) reason = 'numbers';
    else if (cmp.similarity >= CONTRADICTION_SIMILARITY && cmp.negationDiffers) reason = 'negation';
    if (reason !== undefined) contradictions.push({ id, path: note.path, reason, similarity });
  }

  const bySimilarity = <T extends { path: string; similarity: number }>(a: T, b: T): number =>
    b.similarity - a.similarity || byPath(a, b);
  return {
    duplicates: duplicates.sort(byPath),
    similar: similar.sort(bySimilarity),
    contradictions: contradictions
      .sort(bySimilarity)
      .map(({ id, path, reason }) => ({ id, path, reason })),
  };
}
