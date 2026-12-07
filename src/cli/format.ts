/**
 * Output helpers for the `yosai` command line: plain text for humans (no ANSI codes, ever), JSON for
 * machines. Anything that came from a note (title, snippet, body, reason) is untrusted text written by an
 * agent: it is stripped of control characters before it reaches a terminal, so a note cannot move the
 * cursor, recolour the screen or fake a prompt.
 */
import type { ApproveResult, ContextBundle, Findings, HistoryResult, PendingProposal, SearchResult, SupersedeInfo } from '../ops/service.js';
import { stringifyWire } from '../adapters/wire.js';

// Replaced by '?': C0 controls except TAB and LF, DEL, C1 controls, soft hyphen, combining grapheme joiner, Arabic letter mark,
// Mongolian vowel separator, zero-width and directional marks, line/paragraph separators, bidi embeddings and isolates,
// invisible operators, variation selectors 1-14 (U+FE0E and U+FE0F, the emoji selectors, are kept), BOM,
// interlinear annotation marks, tag characters. Numeric ranges on purpose: no invisible character may sit in a source file.
const UNSAFE_RANGES: Array<[number, number]> = [
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfe00, 0xfe0d],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];
const isUnsafe = (cp: number): boolean => UNSAFE_RANGES.some(([a, b]) => cp >= a && cp <= b);

/** Replaces terminal-unsafe characters in note-derived text (keeps tabs and newlines). */
export function safe(text: string): string {
  let out = '';
  for (const ch of text) out += isUnsafe(ch.codePointAt(0)!) ? '?' : ch;
  return out;
}

/** One-line variant: line breaks and tabs become spaces too. */
export function oneLine(text: string): string {
  return safe(text.replace(/[\r\n\t]+/g, ' '));
}

/** Keys that never leave through `--json`: backup locations (absolute paths) and the duplicated raw file text. */
const DROP_KEYS = new Set(['backupPath', 'raw']);

/** A deep copy without the keys above, safe to print as JSON. */
export function forJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(forJson);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!DROP_KEYS.has(k)) out[k] = forJson(v);
    }
    return out;
  }
  return value;
}

export function jsonLine(value: unknown): string {
  return `${stringifyWire(forJson(value))}\n`;
}

function target(id: string | null, path: string): string {
  return id === null ? path : `${path} (${id})`;
}

export function formatFindings(f: Findings): string[] {
  const lines: string[] = [];
  if (f.duplicates.length === 0 && f.similar.length === 0 && f.contradictions.length === 0) {
    lines.push('Findings: none');
    return lines;
  }
  lines.push('Findings:');
  for (const d of f.duplicates) lines.push(`  duplicate: ${oneLine(target(d.id, d.path))}`);
  for (const s of f.similar) lines.push(`  similar (${s.similarity.toFixed(2)}): ${oneLine(target(s.id, s.path))}`);
  for (const c of f.contradictions) lines.push(`  contradicts (${c.reason}): ${oneLine(target(c.id, c.path))}`);
  return lines;
}

export function formatSupersede(s: SupersedeInfo): string[] {
  return [
    'Supersedes (approving archives this note):',
    `  id:     ${oneLine(s.id)}`,
    `  path:   ${oneLine(s.path)}`,
    `  title:  ${oneLine(s.title)}`,
    `  type:   ${s.type}`,
    `  status: ${s.status}`,
  ];
}

export function formatSearch(r: SearchResult): string[] {
  if (r.hits.length === 0) return ['No matches.'];
  const lines: string[] = [];
  r.hits.forEach((h, i) => {
    lines.push(`${r.offset + i + 1}. ${oneLine(h.title)}  [${h.type ?? '?'}/${h.status ?? '?'}]`);
    lines.push(`   ${oneLine(target(h.id, h.path))}`);
    if (h.snippet !== '') lines.push(`   ${oneLine(h.snippet)}`);
  });
  return lines;
}

/** How much of a hash is shown to the owner (`approve --hash` accepts 8 or more). */
export const HASH_PREFIX = 12;

export function formatPending(rows: PendingProposal[]): string[] {
  if (rows.length === 0) return ['No pending proposals.'];
  const lines: string[] = [];
  for (const p of rows) {
    lines.push(`${p.hash.slice(0, HASH_PREFIX)}  ${oneLine(p.title)}  [${p.targetType || '?'}] by ${p.createdBy ?? '?'}  ${p.sensitivity}`);
    lines.push(`          ${oneLine(target(p.id, p.path))}`);
    if (p.supersedes !== null) {
      lines.push(`          supersedes ${oneLine(p.supersedes.id)} "${oneLine(p.supersedes.title)}" (${p.supersedes.type}/${p.supersedes.status})${p.willSupersede ? '' : ' [would not be superseded now]'}`);
    }
  }
  return lines;
}

export function formatHistory(r: HistoryResult): string[] {
  const lines: string[] = [`History of ${oneLine(r.path)}`];
  lines.push('Commits:');
  if (r.commits.length === 0) lines.push('  (none)');
  for (const c of r.commits) {
    lines.push(`  ${c.sha.slice(0, 8)}  ${oneLine(c.date)}  ${oneLine(c.agent ?? c.author)}  ${oneLine(c.subject)}`);
  }
  lines.push('Audit:');
  if (r.audit.length === 0) lines.push('  (none)');
  for (const a of r.audit) {
    lines.push(`  ${oneLine(a.ts)}  ${a.agent}  ${oneLine(a.operation)}  ${a.result}`);
  }
  return lines;
}

export function formatContext(b: ContextBundle): string[] {
  if (b.items.length === 0) return ['No context notes.'];
  const lines: string[] = [];
  for (const it of b.items) {
    lines.push(`## ${oneLine(it.title)}  [${it.type ?? '?'}]  ${oneLine(target(it.id, it.path))}`);
    lines.push(safe(it.excerpt));
    lines.push('');
  }
  lines.push(`(${b.charsUsed}/${b.budget} characters${b.truncated ? ', truncated' : ''})`);
  return lines;
}

export function formatApproved(r: Extract<ApproveResult, { approved: true }>): string[] {
  const lines = [`Approved: ${oneLine(target(r.id, r.path))}`];
  if (r.supersededId !== undefined) lines.push(`Superseded: ${oneLine(r.supersededId)}`);
  for (const w of r.warnings) lines.push(`Warning: ${oneLine(w)}`);
  return lines;
}
