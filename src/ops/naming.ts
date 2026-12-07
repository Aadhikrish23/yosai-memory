/**
 * File names for new notes. A slug only ever contains Unicode letters (with their combining marks), digits,
 * single spaces, `-`, `_`, `(` and `)`: no dots, so no `..`, no extension tricks (`con.txt`), no hidden or
 * reserved names (`.git`, `.obsidian`), no trailing dot; no `~`, so no 8.3 short-name lookalikes; no `:`, so
 * no NTFS alternate data streams; no separators, so a title can never leave its folder.
 */

import { trimEndChars } from '../security/trim.js';

const MAX_SLUG_CHARS = 80;
const UNIQUE_PATH_TRIES = 1000;
/** Windows device names, compared without case (`COM¹` too: Windows reserves the superscript digits). */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;
/** Everything that is not kept becomes a space (forbidden characters, control characters, emoji, punctuation). */
const NOT_KEPT = /[^\p{L}\p{M}\p{N}\u200c\u200d _\-()]/gu;
/**
 * Invisible code points (zero-width space and joiners, BOM, the Hangul fillers U+3164/U+FFA0, which are
 * letters by category): a name made of them looks empty, so they become spaces first.
 */
const INVISIBLE = /(?![\u200c\u200d])\p{Default_Ignorable_Code_Point}/gu;
/**
 * ZWNJ and ZWJ are part of Indic conjuncts and chillus, Persian half spaces and emoji, so they stay after a
 * letter or mark; anywhere else (first, after a space) they are invisible and go, and runs shrink to one.
 */
const STRAY_JOINERS = /(?<![\p{L}\p{M}])[\u200c\u200d]+|(?<=[\u200c\u200d])[\u200c\u200d]+/gu;
/** Combining marks with no letter or digit to attach to (at the start, or after a space or punctuation). */
const LONE_MARKS = /(^|[ _\-()])\p{M}+/gu;

/** A safe, readable file name (without `.md`) for a note title; never empty (`untitled`). */
export function slugifyTitle(title: string): string {
  let slug = title
    .normalize('NFC')
    .replace(INVISIBLE, ' ')
    .replace(STRAY_JOINERS, '')
    .replace(NOT_KEPT, ' ')
    .replace(LONE_MARKS, '$1')
    .replace(/ +/g, ' ')
    .trim();
  const chars = Array.from(slug);
  if (chars.length > MAX_SLUG_CHARS) slug = chars.slice(0, MAX_SLUG_CHARS).join('').trimEnd();
  // Only punctuation like `-_()` left (or nothing): not a readable name.
  if (!/[\p{L}\p{N}]/u.test(slug)) return 'untitled';
  if (DEVICE_NAME.test(slug)) return `${slug} note`;
  return slug;
}

/**
 * The first free path `<folder>/<slug>.md`, `<folder>/<slug> (2).md`, `<folder>/<slug> (3).md`, ...
 * `exists` is asked for each candidate (vault-relative, forward slashes). A check, not a reservation: the
 * caller must still create the file exclusively and ask again if it lost a race.
 */
export async function uniquePath(
  exists: (relPath: string) => Promise<boolean>,
  folder: string,
  slug: string,
): Promise<string> {
  const dir = trimEndChars(folder, '/');
  for (let n = 1; n <= UNIQUE_PATH_TRIES; n++) {
    const candidate = `${dir}/${n === 1 ? slug : `${slug} (${n})`}.md`;
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error('could not find a free file name in this folder');
}
