/** Small text helpers shared by the operations. */

/**
 * ASCII-only lowercase, for comparing vault folder names: `toLowerCase()` would fold U+212A (Kelvin) to `k`,
 * which NTFS does not.
 */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** The line-break lookalikes (NEL, line and paragraph separators) and the BOM: refused in daily entries, blanked in titles. */
export const LINE_BREAK_LOOKALIKES = /[\u0085\u2028\u2029\ufeff]/;

/** `s` with each line-break lookalike replaced by `with_`. */
export function replaceLineBreakLookalikes(s: string, with_: string): string {
  return s.replace(new RegExp(LINE_BREAK_LOOKALIKES.source, 'g'), with_);
}
