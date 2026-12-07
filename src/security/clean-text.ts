/**
 * Cleaning and cutting of text that comes out of notes or git history and is handed to a caller (an LLM client
 * reads it): control characters are removed, lengths are capped, and cuts never fall inside a character.
 *
 * "Character" here means a code point for counting (so a surrogate pair is one) and a grapheme cluster or
 * word for cutting (so a cut never separates a base character from its combining marks, the parts of an emoji
 * sequence, or the halves of a surrogate pair). Zero-width joiners and non-joiners (U+200D, U+200C) are
 * kept, and so are variation selectors and combining marks: Indic conjuncts and chillus, Persian half spaces
 * and emoji sequences need them.
 *
 * What is removed: C0 and C1 controls (other than tab, line feed and carriage return, which the helpers turn
 * into spaces or line breaks as documented), the line and paragraph separators U+2028/U+2029, the bidi
 * embedding/override/isolate controls (U+202A-U+202E, U+2066-U+2069) that can make text display differently
 * from what it is, the invisible characters that carry hidden text or hide differences (soft hyphen, U+180E,
 * zero-width space U+200B and the direction marks U+200E/U+200F (not the joiners U+200C/U+200D), the word joiner and invisible operators
 * U+2060-U+2064, the BOM) and the Unicode tag characters U+E0000-U+E007F (invisible, used to smuggle text).
 */

import { stripSpacesBeforeLineFeeds } from './trim.js';

const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u180e\u200b\u200e-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const ELLIPSIS = '\u2026';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });

/** The number of code points in `s` (a surrogate pair counts once), stopping after `stopAfter` when given. */
function countCodePoints(s: string, stopAfter = Number.POSITIVE_INFINITY): number {
  let n = 0;
  for (let i = 0; i < s.length && n <= stopAfter; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** The number of code points in `s` (a surrogate pair counts once). */
export function codePointLength(s: string): number {
  return countCodePoints(s);
}

/** True when `s` has more than `max` code points; stops counting early, so a huge string is cheap. */
function longerThan(s: string, max: number): boolean {
  return s.length > max && countCodePoints(s, max) > max;
}

/**
 * The longest prefix of `s` that ends at a segment boundary of `segmenter` and has at most `max` code
 * points. Only a bounded window of `s` is segmented, so the cost does not depend on the length of `s`.
 */
function prefixAtBoundary(s: string, max: number, segmenter: Intl.Segmenter): string {
  if (max <= 0) return '';
  const window = s.slice(0, max * 2 + 32);
  let used = 0;
  let end = 0;
  for (const seg of segmenter.segment(window)) {
    const cp = codePointLength(seg.segment);
    if (used + cp > max) break;
    used += cp;
    end = seg.index + seg.segment.length;
  }
  return s.slice(0, end);
}

/** `s` cut to at most `max` code points, at a grapheme boundary, without any marker. */
export function cutAtGrapheme(s: string, max: number): string {
  return longerThan(s, max) ? prefixAtBoundary(s, max, graphemes) : s;
}

/**
 * One line of at most `max` code points: tabs and line breaks become spaces, other control characters are
 * removed, runs of spaces collapse, the ends are trimmed. Used for titles and git fields.
 */
export function cleanLine(s: string, max: number): string {
  const line = s.replace(/[\t\r\n]/g, ' ').replace(CONTROLS, '').replace(/ {2,}/g, ' ').trim();
  return cutAtGrapheme(line, max).trim();
}

/**
 * Multi-line text: line endings become `\n`, tabs become spaces, other control characters are removed,
 * three or more line breaks collapse to two, trailing spaces on a line go, the ends are trimmed.
 */
export function cleanText(s: string): string {
  // Spaces before a line feed go with a loop: the regex /[ ]+\n/g is quadratic on a long run of spaces.
  return stripSpacesBeforeLineFeeds(s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROLS, ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * `text` cut to at most `max` code points (the marker included), at a word boundary (a whole word is never
 * split; text without a usable word boundary falls back to a grapheme boundary), with an ellipsis appended when
 * something was cut. Text that already fits is returned as it is.
 */
export function cutAtWord(text: string, max: number): { text: string; cut: boolean } {
  if (!longerThan(text, max)) return { text, cut: false };
  if (max <= 1) return { text: max === 1 ? ELLIPSIS : '', cut: true };
  const room = max - ELLIPSIS.length;
  let head = prefixAtBoundary(text, room, words).trimEnd();
  if (head === '') head = prefixAtBoundary(text, room, graphemes).trimEnd();
  return { text: head === '' ? ELLIPSIS : `${head}${ELLIPSIS}`, cut: true };
}
