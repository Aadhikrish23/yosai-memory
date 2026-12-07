/**
 * Runtime input schemas for every memory operation (the service boundary). Strict objects: an unknown
 * key is an error, never silently dropped. Later operations add their schemas here.
 */
import { z } from 'zod';
import { ActorIdSchema } from '../agents.js';
import { NoteStatusSchema, NoteTypeSchema, NOTE_STATUSES, NOTE_TYPES, SensitivitySchema, TierSchema } from '../schema/note.js';
import {
  MAX_BODY_CHARS,
  MAX_CONTEXT_CHARS,
  MAX_CONTEXT_FIELD_CHARS,
  MAX_HISTORY,
  MAX_PENDING_LIST,
  MAX_REASON_CHARS,
  MIN_CONTEXT_CHARS,
  MAX_DAILY_ENTRY_CHARS,
  MAX_FOLDER_CHARS,
  MAX_META_FIELD_CHARS,
  MAX_PATH_PREFIX_CHARS,
  MAX_PROJECT_CHARS,
  MAX_SOURCE_CHARS,
  MAX_TITLE_CHARS,
  MAX_QUERY_CHARS,
  MAX_REF_CHARS,
  MAX_RESULTS,
  MAX_SEARCH_OFFSET,
  MAX_TAG_CHARS,
  MAX_TAGS,
} from './limits.js';
import { LINE_BREAK_LOOKALIKES } from './text-util.js';

/** The id format notes carry (`mem-<uuid>`, lower-case hex, as the store generates). */
export const NOTE_ID_PATTERN = /^mem-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const RefSchema = z
  .string()
  .min(1)
  .max(MAX_REF_CHARS)
  .refine((s) => !s.includes('\u0000'), 'must not contain NUL');

export const SearchFiltersSchema = z.strictObject({
  types: z.array(NoteTypeSchema).max(NOTE_TYPES.length * 2).optional(),
  statuses: z.array(NoteStatusSchema).max(NOTE_STATUSES.length * 2).optional(),
  tags: z.array(z.string().min(1).max(MAX_TAG_CHARS)).max(MAX_TAGS).optional(),
  pathPrefix: z.string().max(MAX_PATH_PREFIX_CHARS).optional(),
  createdBy: z.array(ActorIdSchema).max(20).optional(),
});

export const ReadInputSchema = z.strictObject({
  actor: ActorIdSchema,
  ref: RefSchema,
});

export const SearchInputSchema = z.strictObject({
  actor: ActorIdSchema,
  /**
   * Trimmed; 1..500 characters after trimming. Only word tokens are searched (no FTS syntax), all of them
   * required, the last as a prefix; only the first 32 tokens are used (MAX_QUERY_TOKENS in search/fts.ts),
   * later words are ignored. A query without word tokens (e.g. `!!!`) returns no hits.
   */
  query: z.string().trim().min(1).max(MAX_QUERY_CHARS),
  filters: SearchFiltersSchema.optional(),
  limit: z.number().int().min(1).max(MAX_RESULTS).optional(),
  offset: z.number().int().min(0).max(MAX_SEARCH_OFFSET).optional(),
});

export const ReindexInputSchema = z.strictObject({
  actor: ActorIdSchema,
});

/**
 * Characters refused in single-line values: C0 controls, DEL and the C1 controls (U+0080-U+009F, NEL among
 * them), the line and paragraph separators (U+2028, U+2029), which some readers treat as line breaks, the
 * bidi embedding/override/isolate controls (U+202A-U+202E, U+2066-U+2069), which can make a value display
 * differently from what it is, and the BOM (U+FEFF) inside a value.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
const noControlChars = (s: string): boolean => !CONTROL_CHARS.test(s);
/**
 * The word `sensitivity` anywhere in a title, source, tag, subject or attribute is refused for every actor: the
 * fail-closed secret classification (src/note/classify.ts, `inspectKey` in the tier-1 line check) treats a front-matter
 * line that may spell a `sensitivity` key in an unusual way (e.g. `, sensitivity:` inside a quoted flow value)
 * as secret, so the new note would silently vanish from search.
 */
const noSensitivityWord = (s: string): boolean => !/sensitivity/i.test(s);
/**
 * A backslash in a title, source, tag, subject or attribute is refused as well: the same tier-1 line check reads
 * a backslash inside a quoted flow value (e.g. `title: 'a, "b\": c'`) as a possible escaped `sensitivity` key
 * and classifies the note as secret, so it would silently vanish from search and read. Capture cannot refuse
 * its derived title and tag, so it replaces backslashes with `/` (write-ops.ts).
 */
const noBackslash = (s: string): boolean => !s.includes('\\');
const notBlank = (s: string): boolean => s.trim() !== '';

/** A tag: 1..50 characters, no whitespace, no control characters (Obsidian tags have no spaces). */
export const TagSchema = z
  .string()
  .min(1)
  .max(MAX_TAG_CHARS)
  .refine((s) => !/[\s\u0000-\u001f\u007f\u0085]/u.test(s) && noControlChars(s), 'must not contain whitespace or control characters')
  .refine(noSensitivityWord, 'must not contain the word sensitivity')
  .refine(noBackslash, 'must not contain a backslash');

/**
 * A folder for create: a vault-relative path, resolved later with `resolveVaultPath` (traversal, reserved
 * names and links are refused there). No segment may look like a note (`x.md`): a folder is never a note.
 */
export const FolderSchema = z
  .string()
  .min(1)
  .max(MAX_FOLDER_CHARS)
  .refine(noControlChars, 'must not contain control characters')
  .refine((s) => !s.split(/[\\/]+/).some((seg) => /\.md[. ]*$/i.test(seg)), 'must be a folder, not a note')
  .refine((s) => s.split(/[\\/]+/).filter((seg) => seg !== '').every(isReadableFolderName), 'invalid folder name');

/**
 * A folder name follows the slug rules (naming.ts): at least one letter or digit, no leading or trailing
 * space or dot, and no invisible code points (zero-width space, joiners, Hangul filler), so two folders
 * never look alike while being different.
 */
/** ZWNJ/ZWJ right after a letter or mark are real text (Indic, Persian), not an invisible name part. */
const JOINER_AFTER_LETTER = /(?<=[\p{L}\p{M}])[\u200c\u200d]/gu;
function isReadableFolderName(seg: string): boolean {
  return /[\p{L}\p{N}]/u.test(seg) && !/^[ .]|[ .]$/.test(seg) && !/\p{Default_Ignorable_Code_Point}/u.test(seg.replace(JOINER_AFTER_LETTER, ''));
}

/** Agents may create only these types (access.ts AGENT_CREATABLE_TYPES); canonical types go through propose. */
export const CREATABLE_TYPES = ['knowledge', 'project', 'inbox', 'agent'] as const;

/**
 * There is no `status`, `tier`, `id` or `created_by` field: create always writes `draft`/`auto` and the store
 * stamps the rest, so asking for anything else is an unknown key (INVALID_INPUT). `sensitivity: secret` is
 * accepted here and refused by the policy for agents (POLICY_DENIED).
 */
export const CreateInputSchema = z.strictObject({
  actor: ActorIdSchema,
  /** Trimmed; 1..200 characters, one line. The file name is derived from it (`slugifyTitle`). */
  title: z
    .string()
    .trim()
    .min(1)
    .max(MAX_TITLE_CHARS)
    .refine(noControlChars, 'must be a single line')
    .refine(noSensitivityWord, 'must not contain the word sensitivity')
    .refine(noBackslash, 'must not contain a backslash'),
  type: z.enum(CREATABLE_TYPES),
  body: z.string().max(MAX_BODY_CHARS),
  folder: FolderSchema.optional(),
  tags: z.array(TagSchema).max(MAX_TAGS).optional(),
  subject: z.string().trim().min(1).max(MAX_META_FIELD_CHARS).refine(noControlChars).refine(noSensitivityWord).refine(noBackslash, 'must not contain a backslash').optional(),
  attribute: z.string().trim().min(1).max(MAX_META_FIELD_CHARS).refine(noControlChars).refine(noSensitivityWord).refine(noBackslash, 'must not contain a backslash').optional(),
  sensitivity: SensitivitySchema.optional(),
  source: z
    .string()
    .trim()
    .min(1)
    .max(MAX_SOURCE_CHARS)
    .refine(noControlChars, 'must be a single line')
    .refine(noSensitivityWord, 'must not contain the word sensitivity')
    .refine(noBackslash, 'must not contain a backslash')
    .optional(),
  force: z.boolean().optional(),
});

export const CaptureInputSchema = z.strictObject({
  actor: ActorIdSchema,
  /** The note body; its first non-empty line becomes the title. */
  text: z.string().max(MAX_BODY_CHARS).refine(notBlank, 'must not be empty'),
  /**
   * Becomes the tag `project:<project>`: starts with a letter or digit, then letters, digits, `_`, `.` and `-`
   * (no spaces: an Obsidian tag cannot hold one); no `..`; at most MAX_PROJECT_CHARS so the tag fits
   * MAX_TAG_CHARS. The word `sensitivity` is neutralised in the tag by capture (see write-ops.ts).
   */
  project: z
    .string()
    .max(MAX_PROJECT_CHARS)
    .regex(/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u, 'starts with a letter or digit; letters, digits, _, . and - only')
    .refine((s) => !s.includes('..'), 'must not contain ..')
    .optional(),
  force: z.boolean().optional(),
});

export const DailyLogInputSchema = z.strictObject({
  actor: ActorIdSchema,
  /** 1..2 000 characters, not only whitespace; may span several lines. */
  entry: z
    .string()
    .max(MAX_DAILY_ENTRY_CHARS)
    .refine(notBlank, 'must not be empty')
    .refine((s) => !LINE_BREAK_LOOKALIKES.test(s), 'must not contain U+0085, U+2028, U+2029 or U+FEFF'),
});

const NoteIdSchema = z.string().regex(NOTE_ID_PATTERN);
const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(noControlChars, 'must be a single line')
    .refine(noSensitivityWord, 'must not contain the word sensitivity')
    .refine(noBackslash, 'must not contain a backslash');

/**
 * The front-matter keys `update` may set. Strict: any other key (a lookalike such as `Status`, `links`,
 * `updated`, `updated_by`, `created`, `__proto__`) is INVALID_INPUT for everyone. `links` is written only by
 * `link`; `updated`/`updated_by` are stamped by the store. `status`, `tier`, `type`, `id`, `created_by` and
 * `supersedes` are accepted here so that the access policy can refuse them for agents (POLICY_DENIED); the
 * store refuses any change of `id` or `created_by` for everyone. `null` deletes an optional key.
 */
export const UpdateSetSchema = z.strictObject({
  title: oneLine(MAX_TITLE_CHARS).optional(),
  tags: z.array(TagSchema).max(MAX_TAGS).optional(),
  sensitivity: SensitivitySchema.optional(),
  source: oneLine(MAX_SOURCE_CHARS).optional(),
  subject: oneLine(MAX_META_FIELD_CHARS).nullable().optional(),
  attribute: oneLine(MAX_META_FIELD_CHARS).nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  expires: z.iso.datetime({ offset: true }).nullable().optional(),
  status: NoteStatusSchema.nullable().optional(),
  tier: TierSchema.nullable().optional(),
  type: NoteTypeSchema.nullable().optional(),
  id: NoteIdSchema.nullable().optional(),
  created_by: ActorIdSchema.nullable().optional(),
  supersedes: NoteIdSchema.nullable().optional(),
});

/** The update fields before the "something must change" refinement (Zod cannot `omit` on a refined object: the adapters need this). */
export const UpdateInputBaseSchema = z.strictObject({
  actor: ActorIdSchema,
  ref: RefSchema,
  /** The `hash` from the caller's last read (SHA-256 hex of the file bytes). */
  baseHash: z.string().regex(/^[0-9a-f]{64}$/),
  set: UpdateSetSchema.optional(),
  /** Replaces the whole body; line breaks are converted to the note's own line ending. */
  body: z.string().max(MAX_BODY_CHARS).optional(),
});

/** An update must change something: a body or at least one `set` key. */
export const hasUpdateChange = (i: { body?: string | undefined; set?: object | undefined }): boolean =>
  i.body !== undefined || (i.set !== undefined && Object.keys(i.set).length > 0);
export const UPDATE_NOTHING_ISSUE = { message: 'nothing to update', path: ['set'] };

export const UpdateInputSchema = UpdateInputBaseSchema.refine(hasUpdateChange, UPDATE_NOTHING_ISSUE);

/** A link relation: lower-case ASCII word, 1..32 characters (`related`, `depends-on`, `see_also`). */
export const RELATION_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

export const LinkInputSchema = z.strictObject({
  actor: ActorIdSchema,
  from: RefSchema,
  to: RefSchema,
  relation: z.string().regex(RELATION_PATTERN),
});

export const HistoryInputSchema = z.strictObject({
  actor: ActorIdSchema,
  ref: RefSchema,
  /** Commits and audit entries to return, newest first (default 20, at most 100). */
  limit: z.number().int().min(1).max(MAX_HISTORY).optional(),
});

/** What a proposal asks to become: the canonical types plus knowledge and project (never `proposal`, `inbox`...). */
export const PROPOSE_TARGET_TYPES = ['identity', 'preference', 'decision', 'memory', 'knowledge', 'project'] as const;

/**
 * There is no `status`, `tier`, `type`, `id`, `created_by` or `target_type` field: a proposal is always
 * `type: proposal`, `status: proposed`, `tier: auto` and the gateway stamps the rest, so asking for anything
 * else is an unknown key (INVALID_INPUT). `sensitivity` can only be `normal` or `private` (never `secret`).
 * `supersedes` is a note id or path, resolved by the operation (only visible, live notes qualify, or the actor's own pending proposal, which is then replaced).
 */
export const ProposeInputSchema = z.strictObject({
  actor: ActorIdSchema,
  title: oneLine(MAX_TITLE_CHARS),
  targetType: z.enum(PROPOSE_TARGET_TYPES),
  body: z.string().max(MAX_BODY_CHARS),
  subject: oneLine(MAX_META_FIELD_CHARS).optional(),
  attribute: oneLine(MAX_META_FIELD_CHARS).optional(),
  tags: z.array(TagSchema).max(MAX_TAGS).optional(),
  sensitivity: z.enum(['normal', 'private']).optional(),
  supersedes: RefSchema.optional(),
  source: oneLine(MAX_SOURCE_CHARS).optional(),
  force: z.boolean().optional(),
});

/** The `hash` a caller read (SHA-256 hex of the file bytes). */
const BaseHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * `approve` and `reject` are owner-only. Any other actor is refused BEFORE the rest of the input is looked at (see
 * lifecycle-ops.ts), so this loose shape (only a valid actor) is what a non-owner call is checked against.
 */
export const OwnerOnlyDeniedSchema = z.looseObject({ actor: ActorIdSchema });

export const ApproveInputSchema = z.strictObject({
  actor: ActorIdSchema,
  ref: RefSchema,
  /** The `hash` the owner saw (from `pending` or `read`); a stale one is a ConflictError and nothing moves. */
  baseHash: BaseHashSchema,
  /** Approve although findings report duplicates or contradictions. */
  acknowledge: z.boolean().optional(),
  /** Report what approving would do (findings, supersede target) and change nothing, whatever `acknowledge` says. */
  dryRun: z.boolean().optional(),
});

export const RejectInputSchema = z.strictObject({
  actor: ActorIdSchema,
  ref: RefSchema,
  baseHash: BaseHashSchema,
  /** One line, 1..500 characters with at least one letter or digit, not starting with `---` or `...` (YAML document marks); stored as `rejected_reason`. */
  reason: oneLine(MAX_REASON_CHARS).refine((s) => /[\p{L}\p{N}]/u.test(s), 'must contain a letter or a digit')
    // a leading YAML document marker cannot be written on one front-matter line
    .refine((s) => !/^(?:---|\.\.\.)/.test(s), 'must not start with --- or ...'),
});

export const PendingInputSchema = z.strictObject({
  actor: ActorIdSchema,
  /** Default 20, at most 50. */
  limit: z.number().int().min(1).max(MAX_PENDING_LIST).optional(),
});

/**
 * What a proposal's text must still satisfy when it is promoted: agents may edit title, tags, source, subject and
 * attribute of a proposal until it is approved, so the owner's approval re-applies the create-time guards (one line,
 * no `sensitivity` word, no backslash) to the file as it is on disk.
 */
export const PromotableMetaSchema = z.looseObject({
  title: oneLine(MAX_TITLE_CHARS),
  source: oneLine(MAX_SOURCE_CHARS),
  subject: oneLine(MAX_META_FIELD_CHARS).optional(),
  attribute: oneLine(MAX_META_FIELD_CHARS).optional(),
  tags: z.array(TagSchema).max(MAX_TAGS).optional(),
});

/** A `project` or `topic` for context: trimmed, 1..200 characters, one line. Only matched as word tokens. */
const contextField = z.string().trim().min(1).max(MAX_CONTEXT_FIELD_CHARS).refine(noControlChars, 'must be a single line');

export const ContextInputSchema = z.strictObject({
  actor: ActorIdSchema,
  project: contextField.optional(),
  topic: contextField.optional(),
  /** Characters for the whole bundle (titles and excerpts): 200..20 000, default 6 000. */
  budget: z.number().int().min(MIN_CONTEXT_CHARS).max(MAX_CONTEXT_CHARS).optional(),
});

export type CreateInput = z.input<typeof CreateInputSchema>;
export type CaptureInput = z.input<typeof CaptureInputSchema>;
export type ProposeInput = z.input<typeof ProposeInputSchema>;
export type ApproveInput = z.input<typeof ApproveInputSchema>;
export type RejectInput = z.input<typeof RejectInputSchema>;
export type PendingInput = z.input<typeof PendingInputSchema>;
export type DailyLogInput = z.input<typeof DailyLogInputSchema>;
export type ReadInput = z.infer<typeof ReadInputSchema>;
export type SearchInput = z.input<typeof SearchInputSchema>;
export type ReindexInput = z.infer<typeof ReindexInputSchema>;
export type UpdateInput = z.input<typeof UpdateInputSchema>;
export type LinkInput = z.input<typeof LinkInputSchema>;
export type HistoryInput = z.input<typeof HistoryInputSchema>;
export type ContextInput = z.input<typeof ContextInputSchema>;
