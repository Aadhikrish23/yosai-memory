/**
 * Credential labels in text: `label: value`, `label = value`, `label is value`, the value on the line after a
 * bare label, and tables (a label cell beside its value, or a label as a column header). Works on lines whose
 * white space was squeezed to single spaces; each label looks at a bounded window, so the cost is linear.
 */
import { isSecretValue, type LabelClass } from './secret-values.js';

const LABEL =
  /(passphrase|password|passwd|pwd|pw|pass|client[ _-]?secret|secret[ _-]?access[ _-]?key|secret[ _-]?key|api[ _-]?key|access[ _-]?key|account[ _-]?key|private[ _-]?key|connection[ _-]?string|webhook|credential|secret|token|cookie)/gi;

const MAX_SUFFIX = 40;
const MAX_BETWEEN = 40;
/** Emphasis, code marks, quotes and closing brackets around a label. */
const AROUND = '*_`~"\')] ';
const MAX_CELLS = 40;
const MAX_CELL_LABEL_CHARS = 60;

interface Label {
  cls: LabelClass;
  start: number;
  /** After the word, its suffix (`_FILE`, `s`) and surrounding marks. */
  end: number;
  weak: boolean;
  token: boolean;
}

function classOf(word: string): LabelClass {
  const w = word.toLowerCase();
  if (w === 'pw' || w === 'pwd' || w.startsWith('pass')) return 'password';
  return w.endsWith('key') || (w.endsWith('secret') && w !== 'secret') ? 'key' : 'vague';
}

const isLower = (c: string | undefined): boolean => c !== undefined && c >= 'a' && c <= 'z';
const isLetter = (c: string | undefined): boolean => c !== undefined && /[A-Za-z]/.test(c);

/** The label that `match` found, or undefined when it is only part of another word (`tokenizer`, `compass`). */
function labelAt(line: string, match: RegExpMatchArray): Label | undefined {
  const word = match[0];
  const start = match.index!;
  const lower = word.toLowerCase();
  const before = line[start - 1];
  const short = lower === 'pw' || lower === 'pwd' || lower === 'pass';
  const camel = isLower(before) && word[0] === 'P';
  if (short && isLetter(before) && !camel) return undefined;

  let i = start + word.length;
  if ((line[i] === 's' || line[i] === 'S') && !isLower(line[i + 1])) i++;
  if (isLower(line[i])) return undefined;
  if (short && line[i] === '-' && isLower(line[i + 1])) return undefined; // pass-through
  if (line[i] !== undefined && /[A-Z0-9_-]/.test(line[i]!)) {
    const limit = i + MAX_SUFFIX;
    while (i < limit && line[i] !== undefined && /[A-Za-z0-9_-]/.test(line[i]!)) i++;
  }
  const limit = i + 20;
  while (i < limit && line[i] !== undefined) {
    if (AROUND.includes(line[i]!)) i++;
    else {
      // a short closing tag (`</b>`); the search is bounded to keep the scan linear
      const close = line[i] === '<' && line[i + 1] === '/' ? line.slice(i, i + 9).indexOf('>') : -1;
      if (close === -1) break;
      i += close + 1;
    }
  }
  const lead = line.slice(Math.max(0, start - 20), start);
  const startsLine = start <= 20 && !/[A-Za-z]/.test(lead);
  const weak = lower === 'pass' && !startsLine && !camel && !(before !== undefined && '_-."'.includes(before));
  return { cls: classOf(word), start, end: i, weak, token: lower === 'token' };
}

function* labels(line: string): Generator<Label> {
  for (const match of line.matchAll(LABEL)) {
    const label = labelAt(line, match);
    if (label !== undefined) yield label;
  }
}

/** The length of the separator at `i` (`:`, `=`, `:=`, `=>`, `==` or the word `is`), or 0. */
function separatorAt(line: string, i: number): number {
  const two = line.slice(i, i + 2);
  if (two === ':=' || two === '=>' || two === '==') return 2;
  if (line[i] === ':' || line[i] === '=') return 1;
  return two.toLowerCase() === 'is' && !isLetter(line[i + 2]) ? 2 : 0;
}

/** Where `:` or `=` ends a few words after the label, or -1. */
function separatorAfterWords(line: string, from: number): number {
  for (let i = from; i < from + MAX_BETWEEN && i < line.length; i++) {
    const c = line[i]!;
    if (c === ':' || c === '=') return i;
    if (!/[A-Za-z0-9 ()'/.&*_`-]/.test(c)) return -1;
  }
  return -1;
}

const wordsBefore = (line: string, end: number): number =>
  end > 80 ? Number.MAX_SAFE_INTEGER : line.slice(0, end).split(' ').filter((w) => /[A-Za-z]/.test(w)).length;

/** The value line after a bare label: the next line with text, past a code fence, without list or quote marks. */
function nextValue(lines: string[], from: number): string {
  let seen = 0;
  for (let i = from + 1; i < lines.length && seen < 4; i++, seen++) {
    const line = lines[i]!;
    if (line === '' || line.startsWith('```') || line.startsWith('~~~')) continue;
    if (line.startsWith('#') || line.startsWith('|')) return '';
    return line.replace(/^(?:[-+>] |\* |[0-9]{1,3}[.)] )/, '');
  }
  return '';
}

function inlineSecret(lines: string[], index: number): boolean {
  const line = lines[index]!;
  for (const label of labels(line)) {
    const how = { weak: label.weak, token: label.token };
    const sep = separatorAt(line, label.end);
    let valueAt = label.end + sep;
    let between = false;
    if (sep === 0 && label.end < line.length) {
      const later = label.cls === 'vague' ? -1 : separatorAfterWords(line, label.end);
      if (later === -1) continue;
      valueAt = later + 1;
      between = true;
    }
    const rest = line.slice(valueAt, valueAt + 320).trim();
    if (rest !== '' && !/^[*_`~"']{1,3}$/.test(rest)) {
      if (isSecretValue(rest, label.cls, { ...how, between })) return true;
      continue;
    }
    // A bare label: the value may be on the next line. Without `:` it must stand there alone.
    if (line.includes('|') || wordsBefore(line, label.start) > (sep === 0 ? 1 : 3)) continue;
    const next = nextValue(lines, index);
    if (next === '' || (sep === 0 && next.includes(' '))) continue;
    if (isSecretValue(next, label.cls, how)) return true;
  }
  return false;
}

function cells(line: string): string[] {
  const parts = line.split('|', MAX_CELLS + 2);
  if (parts[0]!.trim() === '') parts.shift();
  return parts.slice(0, MAX_CELLS).map((c) => c.trim());
}

const isRule = (line: string): boolean => line.includes('-') && line.includes('|') && [...line].every((c) => '|-: '.includes(c));

/** The label a table cell names (`Password`, `DB password`, `**API key**`), if it is a short cell. */
function cellLabel(cell: string): Label | undefined {
  if (cell.length > MAX_CELL_LABEL_CHARS || cell.split(' ').length > 4) return undefined;
  for (const label of labels(cell)) if (label.end >= cell.length || !/[:=]/.test(cell.slice(label.end))) return label;
  return undefined;
}

function tableSecret(lines: string[]): boolean {
  let columns: Array<[number, Label]> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes('|')) {
      columns = [];
      continue;
    }
    if (isRule(line)) continue;
    const row = cells(line);
    if (isRule(lines[i + 1] ?? '')) {
      columns = row.flatMap((c, n): Array<[number, Label]> => {
        const label = cellLabel(c);
        return label === undefined ? [] : [[n, label]];
      });
      continue;
    }
    for (const [n, label] of columns) if (isSecretValue(row[n] ?? '', label.cls, { token: label.token })) return true;
    for (let n = 0; n + 1 < row.length; n++) {
      const label = cellLabel(row[n]!);
      if (label !== undefined && isSecretValue(row[n + 1]!, label.cls, { token: label.token })) return true;
    }
  }
  return false;
}

export function labelledSecret(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) if (inlineSecret(lines, i)) return true;
  return tableSecret(lines);
}
