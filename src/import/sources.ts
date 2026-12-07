/**
 * Turns memory folders, `.md` files and `CLAUDE.md` into import items. Reads only; nothing here writes.
 * A file that cannot or must not be imported becomes a `Skipped` entry with a fixed reason (never its text).
 * Front matter is read by a small line reader (name, description, type, metadata.type), never a YAML parser.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MAX_BODY_CHARS, MAX_SOURCE_CHARS, MAX_TAG_CHARS, MAX_TITLE_CHARS } from '../ops/limits.js';
import type { PROPOSE_TARGET_TYPES } from '../ops/schemas.js';
import { findSecret, isSecretName } from './secrets.js';

export type TargetType = (typeof PROPOSE_TARGET_TYPES)[number];

export interface ImportItem {
  kind: 'item';
  /** `<parent folder>/<file name>` (CLAUDE.md: plus `#<section>`), for display; never an absolute path. */
  label: string;
  title: string;
  targetType: TargetType;
  sensitivity: 'normal' | 'private';
  body: string;
  source: string;
  tags: string[];
}

export interface Skipped {
  kind: 'skipped';
  label: string;
  reason: string;
}

export type Entry = ImportItem | Skipped;

/** A UTF-8 character is at most 4 bytes: a larger file cannot be within MAX_BODY_CHARS. */
const MAX_FILE_BYTES = MAX_BODY_CHARS * 4 + 3;
const MAX_FILES_PER_FOLDER = 2000;

const TYPE_MAP: Record<string, TargetType> = { user: 'identity', feedback: 'preference', project: 'memory', reference: 'knowledge' };

const skipped = (label: string, reason: string): Skipped => ({ kind: 'skipped', label, reason });

/** Control characters, line and paragraph separators, bidi controls and the BOM (numeric on purpose). */
function isControl(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0xfeff;
}

/** Cuts to `max` UTF-16 units without splitting a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * One line that the metadata schemas accept: controls become spaces, the word `sensitivity` and backslashes are
 * neutralised as `capture` does (else the note would be classified as secret and vanish), cut to `max`.
 */
function metaLine(value: string, max: number): string {
  let out = '';
  for (const ch of value) out += isControl(ch.codePointAt(0)!) ? ' ' : ch;
  out = out.replaceAll('\\', '/').replace(/sensitivity/gi, (w) => `${w.slice(0, 4)}-${w.slice(4)}`);
  return cut(out.trim(), max).trim();
}

const tag = (value: string): string => cut(metaLine(value, MAX_BODY_CHARS).replace(/\s/gu, '-'), MAX_TAG_CHARS);

interface FrontMatter {
  name?: string;
  description?: string;
  type?: string;
  metadataType?: string;
}

function scalar(raw: string): string | undefined {
  let v = raw.trim();
  const q = v[0];
  if (v.length >= 2 && (q === '"' || q === "'") && v.endsWith(q)) {
    v = v.slice(1, -1);
    v = q === '"' ? v.replaceAll('\\"', '"') : v.replaceAll("''", "'");
  } else if (q === '|' || q === '>' || q === '&' || q === '*') {
    return undefined; // block scalars, anchors and aliases are not read
  }
  v = v.trim();
  return v === '' ? undefined : v;
}

/** Splits `---` front matter from the rest. Without a closing fence the whole text is the body. */
export function splitFrontMatter(text: string): { meta: FrontMatter; body: string } {
  const lines = text.split('\n');
  const fence = (l: string | undefined): boolean => l !== undefined && l.trimEnd() === '---';
  let close = -1;
  if (fence(lines[0])) {
    for (let i = 1; i < lines.length; i++) {
      if (fence(lines[i])) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return { meta: {}, body: text };
  const meta: FrontMatter = {};
  let inMetadata = false;
  for (let i = 1; i < close; i++) {
    const line = lines[i]!.trimEnd();
    const indented = line.startsWith(' ') || line.startsWith('\t');
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = scalar(line.slice(colon + 1));
    if (!indented) {
      inMetadata = key === 'metadata';
      if ((key === 'name' || key === 'description' || key === 'type') && value !== undefined) meta[key] ??= value;
    } else if (inMetadata && key === 'type' && value !== undefined) {
      meta.metadataType ??= value;
    }
  }
  return { meta, body: lines.slice(close + 1).join('\n') };
}

/** Without the blank lines at the start and the white space at the end. */
function trimBody(body: string): string {
  const lines = body.split('\n');
  let first = 0;
  while (first < lines.length && lines[first]!.trim() === '') first++;
  const rest = lines.slice(first).join('\n').trimEnd();
  return rest === '' ? '' : `${rest}\n`;
}

/** The text of an ATX heading line (`# x` to `###### x`), or undefined. */
function headingText(line: string): string | undefined {
  let n = 0;
  while (n < 7 && line[n] === '#') n++;
  if (n === 0 || n > 6 || (line[n] !== ' ' && line[n] !== '\t')) return undefined;
  const text = line.slice(n + 1).trim();
  return text === '' ? undefined : text;
}

function firstHeading(body: string): string | undefined {
  for (const line of body.split('\n')) {
    const text = headingText(line.trimEnd());
    if (text !== undefined) return text;
  }
  return undefined;
}

function pickTitle(...candidates: Array<string | undefined>): string {
  for (const c of candidates) {
    const t = c === undefined ? '' : metaLine(c, MAX_TITLE_CHARS);
    if (t !== '') return t;
  }
  return 'Imported note';
}

/** `projects/<name>/memory/<file>` gives `<name>`. */
function projectOf(abs: string): string | undefined {
  const parts = abs.split(path.sep);
  const n = parts.length;
  if (n >= 4 && parts[n - 2]!.toLowerCase() === 'memory' && parts[n - 4]!.toLowerCase() === 'projects') return parts[n - 3];
  return undefined;
}

interface Options {
  private: boolean;
}

function memoryItem(abs: string, label: string, text: string, opts: Options): Entry {
  const secret = findSecret(text);
  if (secret !== undefined) return skipped(label, `looks like it holds a secret (${secret})`);
  const { meta, body: rawBody } = splitFrontMatter(text);
  const body = trimBody(rawBody);
  if (body === '') return skipped(label, 'empty body');
  const targetType = TYPE_MAP[(meta.metadataType ?? meta.type ?? '').toLowerCase()] ?? 'memory';
  const project = projectOf(abs);
  return {
    kind: 'item',
    label,
    title: pickTitle(meta.description, meta.name, firstHeading(body), path.basename(abs).slice(0, -3)),
    targetType,
    sensitivity: targetType === 'identity' || opts.private ? 'private' : 'normal',
    body,
    source: metaLine(`import:${label}`, MAX_SOURCE_CHARS),
    tags: ['imported', 'claude-memory', ...(project === undefined ? [] : [tag(`project:${project}`)])],
  };
}

interface Section {
  /** The `## ` heading; undefined for the text before the first one. */
  heading: string | undefined;
  lines: string[];
}

/** Splits at `## ` lines, except inside fenced code blocks. */
function splitSections(body: string): Section[] {
  const sections: Section[] = [{ heading: undefined, lines: [] }];
  let fence = '';
  for (const line of body.split('\n')) {
    const start = line.trimStart().slice(0, 3);
    if (fence === '' && (start === '```' || start === '~~~')) fence = start;
    else if (fence !== '' && start === fence) fence = '';
    else if (fence === '' && line.startsWith('## ')) sections.push({ heading: line.slice(3).trim(), lines: [] });
    sections[sections.length - 1]!.lines.push(line);
  }
  return sections;
}

function ruleItems(label: string, text: string, opts: Options): Entry[] {
  const out: Entry[] = [];
  let number = 0;
  for (const section of splitSections(splitFrontMatter(text).body)) {
    const isPreamble = section.heading === undefined;
    if (!isPreamble) number++;
    const content = isPreamble ? section.lines : section.lines.slice(1);
    const hasText = content.some((l) => l.trim() !== '' && !(isPreamble && headingText(l.trimEnd()) !== undefined));
    if (isPreamble && !hasText) continue;
    const where = isPreamble ? `${label} (text before the first section)` : `${label} (section ${number})`;
    const body = trimBody(section.lines.join('\n'));
    // A skipped section is named by its number only: the heading itself may be what holds the secret.
    const secret = findSecret(body);
    if (secret !== undefined) {
      out.push(skipped(where, `looks like it holds a secret (${secret})`));
      continue;
    }
    if (!hasText) {
      out.push(skipped(where, 'empty body'));
      continue;
    }
    const title = pickTitle(section.heading, firstHeading(body), 'CLAUDE.md');
    const named = isPreamble ? label : `${label}#${title}`;
    out.push({
      kind: 'item',
      label: named,
      title,
      targetType: 'preference',
      sensitivity: opts.private ? 'private' : 'normal',
      body,
      source: metaLine(`import:${named}`, MAX_SOURCE_CHARS),
      tags: ['imported', 'claude-rules'],
    });
  }
  return out.length === 0 ? [skipped(label, 'empty body')] : out;
}

const shownName = (name: string): string => (isSecretName(name.replace(/\.md$/i, '')) ? '(hidden)' : name);

/** `<parent folder>/<file name>`; a name that looks like a secret is never shown. */
const labelOf = (abs: string): string => `${shownName(path.basename(path.dirname(abs)))}/${shownName(path.basename(abs))}`;

/** File, folder and project names reach the proposal's source and tags, so a secret in one leaves the file out. */
function hasSecretName(abs: string, label: string): boolean {
  const project = projectOf(abs);
  return label.includes('(hidden)') || (project !== undefined && isSecretName(project));
}

function readFileEntries(abs: string, opts: Options): Entry[] {
  const label = labelOf(abs);
  const name = path.basename(abs).toLowerCase();
  if (hasSecretName(abs, label)) return [skipped(label, 'the file or folder name looks like it holds a secret')];
  let text: string;
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return [skipped(label, 'link')];
    if (!st.isFile()) return [skipped(label, 'not a regular file')];
    if (!name.endsWith('.md')) return [skipped(label, 'not a .md file')];
    if (name === 'memory.md') return [skipped(label, 'memory index')];
    if (st.size > MAX_FILE_BYTES) return [skipped(label, 'too large')];
    const bytes = fs.readFileSync(abs);
    if (bytes.includes(0)) return [skipped(label, 'not valid UTF-8')];
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); // drops a BOM
    } catch {
      return [skipped(label, 'not valid UTF-8')];
    }
  } catch {
    return [skipped(label, name.endsWith('.md') ? 'unreadable' : 'not a .md file')];
  }
  if (text.length > MAX_BODY_CHARS) return [skipped(label, 'too large')];
  text = text.replaceAll('\r\n', '\n');
  return name === 'claude.md' ? ruleItems(label, text, opts) : [memoryItem(abs, label, text, opts)];
}

/** A folder gives its `*.md` files except `MEMORY.md` (not recursive); anything else is read as one file. */
export function collectEntries(paths: string[], opts: Options): Entry[] {
  const out: Entry[] = [];
  for (const given of paths) {
    const abs = path.resolve(given);
    let isFolder = false;
    try {
      isFolder = fs.statSync(abs).isDirectory();
    } catch {
      isFolder = false;
    }
    if (!isFolder) {
      out.push(...readFileEntries(abs, opts));
      continue;
    }
    let names: string[];
    try {
      names = fs.readdirSync(abs);
    } catch {
      out.push(skipped(labelOf(abs), 'unreadable'));
      continue;
    }
    const wanted = names.filter((n) => n.toLowerCase().endsWith('.md') && n.toLowerCase() !== 'memory.md').sort();
    for (const n of wanted.slice(0, MAX_FILES_PER_FOLDER)) out.push(...readFileEntries(path.join(abs, n), opts));
    if (wanted.length > MAX_FILES_PER_FOLDER) out.push(skipped(labelOf(abs), `only the first ${MAX_FILES_PER_FOLDER} files were read`));
  }
  return out;
}
