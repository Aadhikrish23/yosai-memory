/**
 * Text similarity for findings (near duplicates and contradictions). Pure functions of text: no I/O.
 *
 * Every function here is linear in the length of its input and uses no pattern with a nested or unbounded
 * quantifier on text a caller controls (two such regexes froze the gateway for 30 s): text is walked once,
 * character by character, and the only regexes are single
 * character classes tested on one character or one word. `tests/similarity.test.ts` pins the timing.
 *
 * What it can and cannot do (honest limits, also in docs):
 * - Words are runs of letters and digits (any script) plus the marks and joiners inside them (ZWJ and ZWNJ are
 *   kept: Indic scripts, Persian and emoji need them). Han, Hiragana and Katakana have no spaces, so each of
 *   those characters is its own word. Thai, Lao, Khmer and Burmese are not split (their runs are single words).
 * - Numbers are ASCII digits after NFKC (full-width digits count; other digit scripts do not).
 * - Negation words are English only (`not, no, never, none, cannot, without` and `n't`).
 * The caller compares at most MAX_COMPARE_CHARS characters of a body (`compareTexts` enforces it).
 * - Runs of more than MAX_MARK_RUN combining marks are cut to MAX_MARK_RUN before Unicode normalisation: ICU's
 *   canonical reordering is quadratic in such a run (20 000 marks cost about 0.5 s per NFKC call). No real text
 *   has such a run. Every NFKC in this file goes through `foldText`, which does the cut first.
 */
import { MAX_COMPARE_CHARS, SHINGLE_SIZE } from './limits.js';

const CORE_CHAR = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;
/** Combining marks and the zero-width joiners: part of a word, never a word on their own. */
const MARK_OR_JOINER = /[\p{M}‌‍]/u;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const APOSTROPHES = new Set(["'", '’', 'ʼ']);

/** Longest run of combining marks kept; longer runs are cut to this many (review I1). */
export const MAX_MARK_RUN = 8;
const MARK = /\p{M}/u;

/**
 * Every run of combining marks (`\p{M}`) longer than MAX_MARK_RUN cut to MAX_MARK_RUN. One pass over the code
 * points, linear; surrogate pairs stay whole. No mark is below U+0300, so those are never tested.
 */
export function capMarkRuns(s: string): string {
  let run = 0;
  let cutAny = false;
  let out = '';
  let from = 0; // start of the part of `s` not yet copied to `out`
  let i = 0;
  for (const ch of s) {
    const n = ch.length;
    if (ch.charCodeAt(0) >= 0x300 && MARK.test(ch)) {
      run++;
      if (run > MAX_MARK_RUN) {
        cutAny = true;
        out += s.slice(from, i);
        from = i + n;
      }
    } else {
      run = 0;
    }
    i += n;
  }
  return cutAny ? out + s.slice(from) : s;
}

/** NFKC of a text after its long mark runs were cut: the only way text is normalised in this file. */
function foldText(s: string): string {
  return capMarkRuns(s).normalize('NFKC');
}

function isAsciiLetterOrDigit(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
}

/**
 * NFKC, lower-case, every run of characters that are not part of a word (punctuation, symbols, whitespace,
 * control and format characters) becomes one space, apostrophes inside words are dropped (`don't` is `dont`),
 * outer spaces are cut. Letters of every script, digits, emoji and the marks and joiners inside words stay.
 * Idempotent.
 */
export function normaliseText(s: string): string {
  return normaliseFolded(foldText(s));
}

/** `normaliseText` for a text that went through `foldText` already. */
function normaliseFolded(folded: string): string {
  const parts: string[] = [];
  let inWord = false;
  let pendingSpace = false;
  for (const ch of folded.toLowerCase()) {
    const code = ch.codePointAt(0)!;
    let keep: boolean;
    if (code < 0x80) {
      if (isAsciiLetterOrDigit(code)) keep = true;
      else if (ch === "'") {
        continue; // joins the word it is in; between words it is just punctuation
      } else keep = false;
    } else if (APOSTROPHES.has(ch)) {
      continue;
    } else if (CORE_CHAR.test(ch)) {
      keep = true;
    } else {
      keep = inWord && MARK_OR_JOINER.test(ch);
    }
    if (!keep) {
      if (inWord) pendingSpace = true;
      inWord = false;
      continue;
    }
    if (pendingSpace) parts.push(' ');
    pendingSpace = false;
    inWord = true;
    parts.push(ch);
  }
  return parts.join('');
}

/** The words of a text as shingling sees them: normalised words, each Han/Hiragana/Katakana character alone. */
function wordsOf(folded: string): string[] {
  const norm = normaliseFolded(folded);
  if (norm === '') return [];
  const words: string[] = [];
  for (const word of norm.split(' ')) {
    if (!CJK_CHAR.test(word)) {
      words.push(word);
      continue;
    }
    let run = '';
    for (const ch of word) {
      if (CJK_CHAR.test(ch)) {
        if (run !== '') words.push(run);
        run = '';
        words.push(ch);
      } else {
        run += ch;
      }
    }
    if (run !== '') words.push(run);
  }
  return words;
}

/**
 * The set of `size`-word windows of the text (default SHINGLE_SIZE). A text with fewer words than `size` is
 * one shingle of all its words (so two equal short texts match); a text without words is the empty set.
 */
export function shingles(s: string, size: number = SHINGLE_SIZE): Set<string> {
  return shinglesOfFolded(foldText(s), size);
}

function shinglesOfFolded(folded: string, size: number): Set<string> {
  const n = Math.max(1, Math.trunc(size));
  const words = wordsOf(folded);
  const out = new Set<string>();
  if (words.length === 0) return out;
  if (words.length < n) {
    out.add(words.join(' '));
    return out;
  }
  for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(' '));
  return out;
}

/** |A ∩ B| / |A ∪ B|; 0 when either set is empty (a text without words is similar to nothing, itself included). */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const x of small) if (large.has(x)) shared++;
  return shared / (a.size + b.size - shared);
}

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9';
}

/** Digits with `,` or `.` between them, in one canonical spelling: thousands commas removed, leading zeros cut. */
function canonicalNumber(raw: string): string {
  let t = raw;
  if (t.includes(',')) {
    const segs = t.split(',');
    const dot = (x: string): number => {
      const i = x.indexOf('.');
      return i === -1 ? x.length : i;
    };
    const isThousands =
      segs[0]!.length <= 3 && !segs[0]!.includes('.') && segs.slice(1).every((x) => dot(x) === 3);
    t = isThousands ? segs.join('') : segs.join('.'); // `3,5` is a decimal comma
  }
  const intEnd = t.indexOf('.') === -1 ? t.length : t.indexOf('.');
  let z = 0;
  while (z < intEnd - 1 && t[z] === '0') z++;
  return z === 0 ? t : t.slice(z);
}

/**
 * The numbers in a text, in order, as strings: ASCII digits (after NFKC) optionally joined by `.` or `,`
 * between digits (`3.14`, `1,000`). A trailing `.` or `,` is punctuation. Signs are ignored.
 */
export function extractNumbers(s: string): string[] {
  return extractNumbersFolded(foldText(s));
}

function extractNumbersFolded(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isDigit(text[i])) {
      i++;
      continue;
    }
    const start = i;
    while (isDigit(text[i])) i++;
    while ((text[i] === '.' || text[i] === ',') && isDigit(text[i + 1])) {
      i++;
      while (isDigit(text[i])) i++;
    }
    out.push(canonicalNumber(text.slice(start, i)));
  }
  return out;
}

const NEGATION_WORDS = new Set(['not', 'no', 'never', 'none', 'cannot', 'without']);

/** How many English negations a text has: `not, no, never, none, cannot, without` and words ending in `n't`. */
export function negationCount(s: string): number {
  return negationCountFolded(foldText(s));
}

function negationCountFolded(folded: string): number {
  let count = 0;
  let word = '';
  const flush = (): void => {
    let end = word.length;
    while (end > 0 && word[end - 1] === "'") end--;
    const w = end === word.length ? word : word.slice(0, end);
    word = '';
    if (w !== '' && (NEGATION_WORDS.has(w) || w.endsWith("n't"))) count++;
  };
  for (const ch of folded.toLowerCase()) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80 ? (code >= 0x61 && code <= 0x7a) : /\p{L}/u.test(ch)) {
      word += ch;
    } else if (APOSTROPHES.has(ch)) {
      if (word !== '') word += "'";
    } else if (word !== '') {
      flush();
    }
  }
  if (word !== '') flush();
  return count;
}

export interface TextComparison {
  /** Jaccard similarity of the word triples of the two texts, 0 to 1. */
  similarity: number;
  /** Both texts have numbers and the sets of their numbers are not the same. */
  numbersDiffer: boolean;
  /** The texts have a different number of English negations. */
  negationDiffers: boolean;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** What a comparison needs from one text, computed once: reuse it against any number of other texts. */
export interface TextFeatures {
  shingles: Set<string>;
  numbers: Set<string>;
  negations: number;
  /** The text has at least one word (a text of only symbols has nothing to compare). */
  hasWords: boolean;
}

/** The features of the first MAX_COMPARE_CHARS characters of a text (one cut of mark runs and one NFKC). */
export function featuresOf(s: string): TextFeatures {
  const folded = foldText(s.length > MAX_COMPARE_CHARS ? s.slice(0, MAX_COMPARE_CHARS) : s);
  const sh = shinglesOfFolded(folded, SHINGLE_SIZE);
  return {
    shingles: sh,
    numbers: new Set(extractNumbersFolded(folded)),
    negations: negationCountFolded(folded),
    hasWords: sh.size > 0,
  };
}

export function compareFeatures(x: TextFeatures, y: TextFeatures): TextComparison {
  return {
    similarity: jaccard(x.shingles, y.shingles),
    numbersDiffer: x.numbers.size > 0 && y.numbers.size > 0 && !sameSet(x.numbers, y.numbers),
    negationDiffers: x.negations !== y.negations,
  };
}

/** Compares the first MAX_COMPARE_CHARS characters of two texts. */
export function compareTexts(a: string, b: string): TextComparison {
  return compareFeatures(featuresOf(a), featuresOf(b));
}
