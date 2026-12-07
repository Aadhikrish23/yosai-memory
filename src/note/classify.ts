/**
 * Classifying a note's text: what the search index (and the conflict-copy label) would make of it, without I/O.
 * `classifyText` reads the front matter and decides `secret` or not; `classifyNoteText` gives the sensitivity.
 * Pure functions of the text; the indexer builds its rows on top of them.
 *
 * Front matter that is big (over 32 KB or 500 lines) or uses explicit `? ` keys is not handed to `parseNote`:
 * the `yaml` library has super-linear inputs (a few hundred `? ` take tens of seconds) and `sync()` runs before
 * every search. Such a note is indexed as unmanaged (`private`). This is a mitigation, not a guarantee: other
 * pathological inputs below those sizes may still be slow in `parseNote` (shared Sprint 2 code). The guaranteed
 * bound, parsing in a worker thread with a timeout, is deferred to Sprint 7.
 *
 * Secret notes are found without the YAML parser, in two tiers.
 * Tier 1, a note whose metadata `parseNote` accepted: `meta.sensitivity` is trusted (`secret` is never indexed)
 * and a precise line check of its (small) front matter is kept as defence in depth. That check over-matches
 * a `sensitivity` key whose value is not a plain `normal`/`private` on the same line, a `, sensitivity:` inside
 * a quoted value, block-scalar lines, and any line over 2 000 characters that mentions the word.
 * Tier 2, everything else (no or invalid metadata, front matter too big or with explicit keys to parse): the
 * note is indexed, as unmanaged and private, ONLY if its front-matter region passes a grammar-free test: after
 * lower-casing and removing all whitespace and quotes it must not contain `sensitivity`, and it must contain no
 * backslash. So an unmanaged note whose front matter merely mentions the word, or has a backslash (a Windows
 * path, say), is not indexed (it stays on disk untouched); that only costs searchability of non-Yosai notes and
 * is the price of never reading hostile YAML. Text after the closing fence is never looked at. The region ends
 * at the LATEST reading of the closing fence (parseNote's exact rule for the note's own line ending, a
 * line-by-line `---` or `...` with trailing blanks or CR), or after 500 lines when the fence never closes.
 */
import { parseNote, rewriteNote } from './frontmatter.js';
import type { NoteMeta, Sensitivity } from '../schema/note.js';

export const BOM = '﻿';
/** Title scan and line checks: only the start of each line. */
export const MAX_LINE_CHARS = 2000;
/** An unterminated front-matter fence is scanned for a secret marker this far (a terminated one entirely). */
const MAX_UNTERMINATED_FRONT_MATTER_LINES = 500;
/** Front matter above either limit, or with explicit `? ` keys, is not given to the YAML parser. */
const MAX_PARSED_FRONT_MATTER_CHARS = 32 * 1024;
const MAX_PARSED_FRONT_MATTER_LINES = 500;

/** Front matter that does not parse as Yosai metadata is still front matter, not note text. */
function bodyWithoutFrontMatter(text: string): string {
  try {
    // With an empty body and no `set`, rewriteNote returns exactly the front-matter block (any YAML).
    return text.slice(rewriteNote(text, { body: '' }).length);
  } catch {
    return text.startsWith(BOM) ? text.slice(BOM.length) : text;
  }
}

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';
const SAFE_LEVELS = new Set(['normal', 'private']);
/** Per key position: at most this many characters of anchors/tags are skipped; more is treated as unsafe. */
const MAX_PROPERTY_CHARS = 64;
/** Per line: at most this many key positions are inspected; more is treated as unsafe. */
const MAX_KEY_POSITIONS_PER_LINE = 256;

/**
 * Skips YAML anchors and tags (`&a`, `!!str`, `!t`) that may precede a key, and the blanks after them, looking
 * at no more than 64 characters. Returns -1 when that is not enough (the caller treats it as unsafe).
 */
function skipProperties(line: string, from: number): number {
  const limit = from + MAX_PROPERTY_CHARS;
  let i = from;
  while (i < limit && isBlank(line[i])) i++;
  while (i < limit && (line[i] === '&' || line[i] === '!')) {
    while (i < limit && i < line.length && !isBlank(line[i])) i++;
    while (i < limit && isBlank(line[i])) i++;
  }
  return i >= limit && i < line.length ? -1 : i;
}

/**
 * Looks at one place where a mapping key may start (`from` is just after a line start, `- `, `? `, `{` or `,`)
 * in a lower-cased line and decides whether a `sensitivity` key there is allowed in the index: only a plain
 * (optionally quoted) literal `normal` or `private` on the same line is. Everything else that is a
 * `sensitivity` key (secret, alias, tag, empty, value on the next line, list, odd spacing) is unsafe.
 * Places that are not that key at all (other keys, prose) return 'none'.
 */
function inspectKey(line: string, from: number, flow: boolean, explicit: boolean): 'none' | 'safe' | 'unsafe' {
  let i = skipProperties(line, from);
  if (i === -1) return 'unsafe';
  const quote = line[i] === '"' || line[i] === "'" ? line[i] : undefined;
  if (quote) i++;
  if (!line.startsWith('sensitivity', i)) {
    // A double-quoted key with escapes could spell the word without containing it; fail closed.
    if (quote === '"') {
      const close = line.indexOf('"', i);
      const chunk = line.slice(i, close === -1 ? i + 200 : Math.min(close, i + 200));
      if (close !== -1 && chunk.includes('\\')) {
        let k = close + 1;
        while (isBlank(line[k])) k++;
        if (line[k] === ':') return 'unsafe';
      }
    }
    return 'none';
  }
  i += 'sensitivity'.length;
  if (quote) {
    if (line[i] !== quote) return 'none';
    i++;
  }
  while (isBlank(line[i])) i++;
  if (line[i] !== ':') return explicit && (i >= line.length || line[i] === '#') ? 'unsafe' : 'none';
  i++;
  if (i < line.length && !isBlank(line[i])) return 'unsafe';
  while (isBlank(line[i])) i++;

  let vq: string | undefined;
  if (line[i] === '"' || line[i] === "'") vq = line[i++];
  let end = i;
  while (end < line.length && /[a-z]/.test(line[end]!)) end++;
  if (!SAFE_LEVELS.has(line.slice(i, end))) return 'unsafe';
  if (vq) {
    if (line[end] !== vq) return 'unsafe';
    end++;
  }
  const afterValue = end;
  while (isBlank(line[end])) end++;
  if (end >= line.length) return 'safe';
  if (line[end] === '#') return end > afterValue ? 'safe' : 'unsafe';
  if (flow && (line[end] === ',' || line[end] === '}')) return 'safe';
  return 'unsafe';
}

/** Index of the first character after any `- ` / `? ` block markers, and whether one of them was an explicit key. */
function skipBlockMarkers(line: string): { at: number; explicit: boolean } {
  let i = 0;
  let explicit = false;
  for (;;) {
    while (isBlank(line[i])) i++;
    if (line[i] === '-' && (i + 1 >= line.length || isBlank(line[i + 1]))) i++;
    else if (line[i] === '?' && (i + 1 >= line.length || isBlank(line[i + 1]))) {
      explicit = true;
      i++;
    } else return { at: i, explicit };
  }
}

/** True when this (CR-free) front-matter line has a `sensitivity` key that is not plainly normal/private. */
function lineHasUnsafeSensitivity(rawLine: string): boolean {
  // The cap would hide a key beyond it: any mention of the word on a longer line is unsafe.
  if (rawLine.length > MAX_LINE_CHARS) return /sensitivity/i.test(rawLine);
  if (!/sensitivity|\\/i.test(rawLine)) return false;
  const line = rawLine.toLowerCase();
  const { at, explicit } = skipBlockMarkers(line);
  let positions = 1;
  if (inspectKey(line, at, false, explicit) === 'unsafe') return true;
  for (const opener of ['{', ',']) {
    for (let k = line.indexOf(opener); k !== -1; k = line.indexOf(opener, k + 1)) {
      if (++positions > MAX_KEY_POSITIONS_PER_LINE) return true;
      if (inspectKey(line, k + 1, true, false) === 'unsafe') return true;
    }
  }
  return false;
}

/**
 * Tier 1 defence in depth, for a note whose metadata `parseNote` accepted (so its front matter is small): a
 * line-by-line check that no `sensitivity` key is anything but a plain `normal` or `private` literal.
 */
function frontMatterLinesAreUnsafe(region: string): boolean {
  for (const raw of region.split('\n')) {
    if (lineHasUnsafeSensitivity(raw.endsWith('\r') ? raw.slice(0, -1) : raw)) return true;
  }
  return false;
}

/**
 * Tier 2, for every note that is not cleanly managed: no grammar at all. The region is normalised (lower
 * case, every whitespace character and quote removed) and the note is acceptable only if it then does not
 * contain `sensitivity` and the region has no backslash (an escape could spell the word). Whatever YAML
 * means, a key cannot be spelled without one of the two.
 */
function regionLooksSecret(region: string): boolean {
  if (region.includes('\\')) return true;
  return region.toLowerCase().replace(/[\s'"]+/g, '').includes('sensitivity');
}

interface FrontMatter {
  /** Where the front matter starts (after the opening fence) and where parseNote reads it to, or -1. */
  start: number;
  strictEnd: number;
  /** The text a scan must cover: up to the LATER of every reading of the closing fence. */
  region: string;
  /** Size of the front matter as parseNote reads it (the whole rest when it never closes). */
  chars: number;
  lines: number;
  /** Some line starts with an explicit-key marker `?`. */
  explicitKey: boolean;
}

/**
 * Finds the front matter of a note that opens with a `---` line, or undefined. The closing fence is read
 * three ways and the region ends at the LATEST of them, so no reading can hide text from a scan:
 * strictly as `parseNote` does (a segment that is exactly `---` between the note's own line endings),
 * line by line with any trailing whitespace or CR, and `...`. A fence that never closes covers 500 lines.
 */
function findFrontMatter(text: string): FrontMatter | undefined {
  const start = text.startsWith(BOM) ? BOM.length : 0;
  const firstEnd = text.indexOf('\n', start);
  if (firstEnd === -1 || text.slice(start, firstEnd).trimEnd() !== '---') return undefined;
  const eol = text[firstEnd - 1] === '\r' ? '\r\n' : '\n';
  const regionStart = firstEnd + 1;

  // parseNote's reading.
  let strictEnd = -1;
  let strictLines = 0;
  let explicitKey = false;
  for (let pos = regionStart; pos <= text.length; ) {
    const lineEnd = text.indexOf(eol, pos);
    const end = lineEnd === -1 ? text.length : lineEnd;
    if (end - pos === 3 && text.startsWith('---', pos)) {
      strictEnd = pos;
      break;
    }
    strictLines++;
    let i = pos;
    while (i < end && isBlank(text[i])) i++;
    if (text[i] === '?' && i < end) explicitKey = true;
    else if (i < end && text[i] === '-') {
      // `- ? x`: an explicit key as a list entry.
      const markers = skipBlockMarkers(text.slice(i, Math.min(end, i + 64)));
      if (markers.explicit) explicitKey = true;
    }
    if (lineEnd === -1) break;
    pos = lineEnd + eol.length;
  }

  // Line by line, tolerant of CR, trailing blanks and `...`.
  let tolerantEnd = -1;
  let lineStarts = 0;
  let fiveHundredthEnd = text.length;
  for (let pos = regionStart; pos < text.length; ) {
    let end = text.indexOf('\n', pos);
    if (end === -1) end = text.length;
    if ((text.startsWith('---', pos) || text.startsWith('...', pos)) && text.slice(pos, end).trimEnd().length === 3) {
      tolerantEnd = pos;
      break;
    }
    if (++lineStarts === MAX_UNTERMINATED_FRONT_MATTER_LINES) fiveHundredthEnd = end;
    pos = end + 1;
  }

  const closed = Math.max(strictEnd, tolerantEnd);
  const regionEnd = closed === -1 ? fiveHundredthEnd : closed;
  return {
    start: regionStart,
    strictEnd,
    region: text.slice(regionStart, regionEnd),
    chars: (strictEnd === -1 ? text.length : strictEnd) - regionStart,
    lines: strictLines,
    explicitKey,
  };
}

/**
 * The verdict on a note's text: `secret` (it must not be indexed), or the parsed metadata (`undefined` for a
 * human's note, with or without front matter that is not Yosai's) and the body without front matter.
 */
export type Classified = { secret: true } | { secret: false; meta: NoteMeta | undefined; body: string };

export function classifyText(text: string): Classified {
  const fm = findFrontMatter(text);
  const tooRiskyToParse =
    fm !== undefined &&
    fm.strictEnd !== -1 &&
    (fm.chars > MAX_PARSED_FRONT_MATTER_CHARS || fm.lines > MAX_PARSED_FRONT_MATTER_LINES || fm.explicitKey);
  let meta: NoteMeta | undefined;
  let body: string;
  try {
    if (tooRiskyToParse) throw new Error('front matter is not parsed');
    const parsed = parseNote(text);
    meta = parsed.meta;
    body = parsed.body;
  } catch {
    // No front matter, broken or oversized YAML or metadata that is not Yosai's: a human's note.
    body = bodyWithoutFrontMatter(text);
  }

  if (meta) {
    // Tier 1: valid Yosai metadata. The parsed value is trusted, the line check is defence in depth.
    const lineCheckFailed =
      fm === undefined || fm.strictEnd === -1 || frontMatterLinesAreUnsafe(text.slice(fm.start, fm.strictEnd));
    if (meta.sensitivity === 'secret' || lineCheckFailed) return { secret: true };
  } else if (fm !== undefined && regionLooksSecret(fm.region)) {
    // Tier 2: everything else, judged without understanding its YAML.
    return { secret: true };
  }
  return { secret: false, meta, body };
}

/**
 * The sensitivity the index would give a note's text, without I/O: `secret` when it would not be indexed as
 * secret (tier 1 or tier 2 above, fail-closed), `private` for an unmanaged note, else its metadata value.
 * Used by the store to label conflict copies no weaker than their source.
 */
export function classifyNoteText(text: string): Sensitivity {
  const c = classifyText(text);
  if (c.secret) return 'secret';
  return c.meta ? c.meta.sensitivity : 'private';
}
