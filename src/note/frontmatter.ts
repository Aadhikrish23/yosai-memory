import { isDeepStrictEqual } from 'node:util';
import { Document, Scalar, isMap, isNode, isScalar, parseDocument, stringify, visit, type Pair } from 'yaml';
import { StorageError } from '../storage/errors.js';
import { MetadataError, parseNoteMeta, type NoteMeta } from '../schema/note.js';
import { bounded } from './bounded.js';

type Eol = '\n' | '\r\n';

export interface ParsedNote {
  meta: NoteMeta;
  body: string;
  eol: Eol;
  bom: boolean;
}

const BOM = '﻿';
const FENCE = '---';
const CANONICAL_KEYS = [
  'id',
  'type',
  'title',
  'status',
  'tier',
  'sensitivity',
  'created',
  'updated',
  'created_by',
  'updated_by',
  'source',
] as const;

interface NoteParts {
  bom: string;
  openFence: string;
  yamlText: string;
  closeFence: string;
  body: string;
  eol: Eol;
}

function invalid(message: string, cause?: unknown): StorageError {
  return new StorageError('INVALID_NOTE', message, cause === undefined ? undefined : { cause });
}

/** Runs a yaml-library call so that only StorageError or MetadataError can escape. */
function guarded<T>(what: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof StorageError || err instanceof MetadataError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw invalid(`${what}: ${reason}`, err);
  }
}

/** Splits a raw note into [BOM][opening fence][YAML][closing fence][body]; the pieces concatenate back to `raw`. */
function splitNote(raw: string): NoteParts {
  const bom = raw.startsWith(BOM) ? BOM : '';
  const rest = raw.slice(bom.length);
  let eol: Eol;
  if (rest.startsWith(`${FENCE}\r\n`)) eol = '\r\n';
  else if (rest.startsWith(`${FENCE}\n`)) eol = '\n';
  else throw invalid('Note has no leading front-matter fence');

  const openFence = FENCE + eol;
  const yamlStart = bom.length + openFence.length;
  let pos = yamlStart;
  while (pos <= raw.length) {
    const lineEnd = raw.indexOf(eol, pos);
    const end = lineEnd === -1 ? raw.length : lineEnd;
    if (raw.slice(pos, end) === FENCE) {
      const closeEnd = lineEnd === -1 ? raw.length : lineEnd + eol.length;
      return {
        bom,
        openFence,
        yamlText: raw.slice(yamlStart, pos),
        closeFence: raw.slice(pos, closeEnd),
        body: raw.slice(closeEnd),
        eol,
      };
    }
    if (lineEnd === -1) break;
    pos = lineEnd + eol.length;
  }
  throw invalid('Note front-matter fence is not terminated');
}

function parseYamlDocument(yamlText: string): Document.Parsed {
  const doc = guarded('Note front matter is not valid YAML', () => bounded(() => parseDocument(yamlText)));
  const firstError = doc.errors[0];
  if (firstError) throw invalid(`Note front matter is not valid YAML: ${firstError.message}`, firstError);
  return doc;
}

function docToJs(doc: Document): unknown {
  return guarded('Note front matter cannot be read', () => bounded(() => doc.toJS() as unknown));
}

function withEol(text: string, eol: Eol): string {
  return eol === '\n' ? text : text.replace(/\n/g, eol);
}

export function parseNote(raw: string): ParsedNote {
  const parts = splitNote(raw);
  const doc = parseYamlDocument(parts.yamlText);
  const meta = parseNoteMeta(docToJs(doc) ?? {});
  return { meta, body: parts.body, eol: parts.eol, bom: parts.bom === BOM };
}

export function renderNewNote(meta: Record<string, unknown>, body: string, fmt?: { eol?: Eol }): string {
  const eol = fmt?.eol ?? '\n';
  const ordered: Record<string, unknown> = {};
  for (const key of CANONICAL_KEYS) {
    if (meta[key] !== undefined) ordered[key] = meta[key];
  }
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined && !(key in ordered)) ordered[key] = value;
  }
  const yamlText =
    Object.keys(ordered).length === 0
      ? ''
      : withEol(
          guarded('Note metadata cannot be serialised', () => stringify(ordered, { lineWidth: 0 })),
          eol,
        );
  return `${FENCE}${eol}${yamlText}${FENCE}${eol}${body}`;
}

// ---------------------------------------------------------------------------
// rewriteNote: surgical edits of the YAML text
// ---------------------------------------------------------------------------

interface Edit {
  start: number;
  end: number;
  text: string;
}

const RENDER_OPTIONS = { lineWidth: 0, flowCollectionPadding: false } as const;

function stripFinalNewline(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/** Renders one value on a single line using the yaml library (quoting is the library's decision). */
function renderValue(value: unknown): string {
  return guarded('Value cannot be serialised as YAML', () => {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const scalar = new Scalar(value);
      // A string with line breaks stays on one line as a double-quoted scalar with escapes.
      if (typeof value === 'string' && /[\r\n]/.test(value)) scalar.type = 'QUOTE_DOUBLE';
      return stripFinalNewline(stringify(scalar, { ...RENDER_OPTIONS, schema: 'yaml-1.1' }));
    }
    const doc = new Document(value, { schema: 'yaml-1.1' });
    visit(doc, {
      Seq: (_key, node) => {
        node.flow = true;
      },
      Map: (_key, node) => {
        node.flow = true;
      },
      Scalar: (_key, node) => {
        // A line break inside a string would otherwise make the flow collection span several lines.
        if (typeof node.value === 'string' && /[\r\n]/.test(node.value)) node.type = 'QUOTE_DOUBLE';
      },
    });
    return stripFinalNewline(doc.toString(RENDER_OPTIONS));
  });
}

/** Renders a value that must fit on the key's own line; refuses anything the library spread over several. */
function renderSingleLine(value: unknown): string {
  const rendered = renderValue(value);
  if (/[\r\n]/.test(rendered)) throw invalid('Value cannot be written on a single front-matter line');
  return rendered;
}

function isPrimitive(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function lineStartOf(text: string, pos: number): number {
  return pos <= 0 ? 0 : text.lastIndexOf('\n', pos - 1) + 1;
}

function lineEndAfter(text: string, pos: number): number {
  if (pos > 0 && text[pos - 1] === '\n') return pos;
  const idx = text.indexOf('\n', pos);
  return idx === -1 ? text.length : idx + 1;
}

/** The source lines [start, end) occupied by a pair, without trailing blank lines. */
function pairLines(text: string, pair: Pair): { start: number; end: number; keyStart: number; keyEnd: number } {
  const keyRange = isScalar(pair.key) ? pair.key.range : null;
  if (!keyRange) throw invalid('Front-matter key has no source position');
  const valueEnd = isNode(pair.value) ? pair.value.range : null;
  const start = lineStartOf(text, keyRange[0]);
  let end = lineEndAfter(text, Math.max(keyRange[1], valueEnd ? valueEnd[1] : 0));
  while (end > start) {
    const prev = lineStartOf(text, end - 1);
    if (prev > start && text.slice(prev, end).trim() === '') end = prev;
    else break;
  }
  return { start, end, keyStart: keyRange[0], keyEnd: keyRange[1] };
}

function applyEdits(text: string, edits: Edit[]): string {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function toRecord(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw invalid('Note front matter must be a mapping');
}

function editYaml(parts: NoteParts, set: Record<string, unknown>): string {
  const text = parts.yamlText;
  const entries = Object.entries(set);
  if (entries.length === 0) return text;

  const doc = parseYamlDocument(text);
  const root = doc.contents;
  if (root !== null && !(isMap(root) && !root.flow)) {
    throw invalid('Note front matter must be a block mapping to be edited');
  }
  const oldValues = toRecord(docToJs(doc));
  const pairs = new Map<string, Pair>();
  if (root !== null) {
    for (const pair of root.items) {
      if (isScalar(pair.key)) pairs.set(String(pair.key.value), pair as Pair);
    }
  }

  const edits: Edit[] = [];
  let appended = '';
  for (const [key, value] of entries) {
    const pair = pairs.get(key);
    if (value === undefined) {
      if (!pair) continue;
      const lines = pairLines(text, pair);
      edits.push({ start: lines.start, end: lines.end, text: '' });
      continue;
    }
    if (!pair) {
      appended += `${renderSingleLine(key)}: ${renderSingleLine(value)}${parts.eol}`;
      continue;
    }
    if (isDeepStrictEqual(oldValues[key], value)) continue;
    const rendered = renderSingleLine(value);
    const lines = pairLines(text, pair);
    const old = pair.value;
    const token = isScalar(old) ? old.range : null;
    if (
      isScalar(old) &&
      token &&
      token[0] < token[1] &&
      (old.type === 'PLAIN' || old.type === 'QUOTE_DOUBLE' || old.type === 'QUOTE_SINGLE') &&
      !old.anchor &&
      !old.tag &&
      isPrimitive(value) &&
      !text.slice(lines.keyEnd, token[1]).includes('\n')
    ) {
      edits.push({ start: token[0], end: token[1], text: rendered });
      continue;
    }
    const indent = text.slice(lines.start, lines.keyStart);
    if (indent.trim() !== '') throw invalid('Note front matter contains an unsupported key layout');
    const keyText = text.slice(lines.keyStart, lines.keyEnd);
    edits.push({ start: lines.start, end: lines.end, text: `${indent}${keyText}: ${rendered}${parts.eol}` });
  }
  if (appended !== '') {
    const needsEol = text !== '' && !text.endsWith('\n');
    edits.push({ start: text.length, end: text.length, text: (needsEol ? parts.eol : '') + appended });
  }

  const result = applyEdits(text, edits);
  if (result !== text) verifyEdit(oldValues, set, result);
  return result;
}

/** Safety net: untouched keys must keep their parsed value and touched keys must have the requested one. */
function verifyEdit(oldValues: Record<string, unknown>, set: Record<string, unknown>, result: string): void {
  const expected: Record<string, unknown> = { ...oldValues };
  for (const [key, value] of Object.entries(set)) {
    if (value === undefined) delete expected[key];
    else expected[key] = value;
  }
  const actual = toRecord(docToJs(parseYamlDocument(result)));
  if (!isDeepStrictEqual(actual, expected)) {
    throw invalid('Editing the note front matter would change other values; refusing to rewrite');
  }
}

/**
 * Applies a minimal change to a note: only the requested pairs are touched, every other byte of the
 * front matter, the fences and the body is kept as is.
 *
 * - `set` values that are `undefined` delete the key; a missing key is appended before the closing fence.
 * - A single-line scalar replaced by a scalar changes only its value token; any other replacement
 *   rewrites that pair's own lines. Every written value is on the key's own line: collections become flow
 *   collections, and strings with line breaks (also inside collections) are double-quoted with escapes.
 *   A value that would still need several lines throws `StorageError('INVALID_NOTE')`.
 * - Front matter must be a block mapping (or empty); anything else throws `StorageError('INVALID_NOTE')`.
 * - The result is NOT validated against the note schema; callers re-parse it with `parseNote`.
 * - Mixed line endings are not supported: untouched lines keep their bytes, new lines use the EOL of the
 *   opening fence.
 * - A non-empty `body` on a note whose closing fence ends the file (no line ending after it) gets the
 *   note's line ending inserted after the fence, so the body starts on its own line.
 */
export function rewriteNote(raw: string, change: { set?: Record<string, unknown>; body?: string }): string {
  const parts = splitNote(raw);
  const yamlText = editYaml(parts, change.set ?? {});
  const body = change.body ?? parts.body;
  const closeFence =
    change.body !== undefined && change.body !== '' && !parts.closeFence.endsWith(parts.eol)
      ? parts.closeFence + parts.eol
      : parts.closeFence;
  return parts.bom + parts.openFence + yamlText + closeFence + body;
}
