/** Size limits for memory operations (spec section 11). One place, so every operation agrees. */

export const MAX_BODY_CHARS = 200_000;
export const MAX_TITLE_CHARS = 200;
export const MAX_TAGS = 20;
export const MAX_TAG_CHARS = 50;
export const MAX_QUERY_CHARS = 500;
export const DEFAULT_RESULTS = 10;
export const MAX_RESULTS = 50;
export const DEFAULT_CONTEXT_CHARS = 6_000;
export const MAX_CONTEXT_CHARS = 20_000;
export const MIN_CONTEXT_CHARS = 200;
/** `project` and `topic` given to context. */
export const MAX_CONTEXT_FIELD_CHARS = 200;
/** History: commits and audit entries per call. */
export const DEFAULT_HISTORY = 20;
export const MAX_HISTORY = 100;
export const MAX_DAILY_ENTRY_CHARS = 2_000;

/** A note reference: an id (`mem-<uuid>`) or a vault-relative path. */
export const MAX_REF_CHARS = 300;
export const MAX_PATH_PREFIX_CHARS = 200;
/** Deepest search page: bounds the work a single search can ask for. */
export const MAX_SEARCH_OFFSET = 1_000;
/** A `folder` given to create. */
export const MAX_FOLDER_CHARS = 200;
/** `source`, `subject` and `attribute` given to create. */
export const MAX_SOURCE_CHARS = 500;
export const MAX_META_FIELD_CHARS = 200;
/** Capture titles are the first line of the text, cut to this many characters. */
export const MAX_CAPTURE_TITLE_CHARS = 60;
/** A capture `project` becomes the tag `project:<project>`, which must fit MAX_TAG_CHARS. */
export const MAX_PROJECT_CHARS = MAX_TAG_CHARS - 'project:'.length;

/** Findings (duplicates, similar notes, contradictions): most notes read fresh from disk per check. */
export const MAX_SIMILARITY_CANDIDATES = 10;
/** Words per shingle when comparing two texts. */
export const SHINGLE_SIZE = 3;
/** Jaccard similarity of shingles from which a note counts as a near duplicate. */
export const DUPLICATE_SIMILARITY = 0.6;
/** Similarity from which a difference in numbers or negations (or a same-subject note) is a contradiction. */
export const CONTRADICTION_SIMILARITY = 0.5;
/** Only this many characters of each body are compared (the rest is ignored by findings). */
export const MAX_COMPARE_CHARS = 20_000;

/** `pending`: default and largest page. */
export const DEFAULT_PENDING_LIST = 20;
export const MAX_PENDING_LIST = 50;

/** A rejection reason (one line). */
export const MAX_REASON_CHARS = 500;

/** Pending proposals (`status: proposed`, visible, created by the agent) one agent may have at a time. */
export const MAX_PENDING_PROPOSALS = 50;
