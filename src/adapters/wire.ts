/**
 * What may leave the gateway through a transport (MCP, CLI): `toWireError` turns anything thrown into
 * `{ code, message, hint?, conflict? }` and nothing else. No stack, no cause, no absolute path, no git or
 * backup text, no note text. The operations already sanitise their errors (run-op.ts); this is the
 * second, independent barrier at the wire, and it fails closed: a message that looks like it holds a
 * path is replaced by a generic one.
 */
import { ConflictError } from '../storage/conflict.js';
import { StorageError } from '../storage/errors.js';
import { OpError } from '../ops/errors.js';

/** The conflict fields a client may see (docs/storage.md). Never `current` or `proposed`: both can hold note text. */
export interface WireConflict {
  path: string;
  reason: string;
  baseHash: string;
  currentHash: string;
  conflictCopyPath?: string;
  conflictCopyError?: string;
  conflictCopySkipped?: boolean;
}

export interface WireError {
  code: string;
  message: string;
  hint?: string;
  conflict?: WireConflict;
}

/** The longest request line a transport reads (1 MiB). */
export const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 500;
const MAX_HINT_CHARS = 300;

/** Bytes of `s` as UTF-8 (what a transport counts against the request cap). */
export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** True when a request of `bytes` bytes is within the transport cap. */
export function withinRequestCap(bytes: number): boolean {
  return Number.isInteger(bytes) && bytes >= 0 && bytes <= MAX_REQUEST_BYTES;
}

/**
 * Code points that leave a wire message only as `\uXXXX`: DEL, C1 controls (U+0085 and U+009B are line break and CSI), line and
 * paragraph separators, Arabic letter mark, directional marks and embeddings/isolates, tag characters. (C0 controls are already
 * escaped by `JSON.stringify`.) Numeric ranges on purpose: no invisible character may sit in this source file.
 */
const WIRE_ESCAPE_RANGES: Array<[number, number]> = [
  [0x7f, 0x9f],
  [0x61c, 0x61c],
  [0x200e, 0x200f],
  [0x2028, 0x202e],
  [0x2066, 0x2069],
  [0xe0000, 0xe007f],
];
const needsWireEscape = (cp: number): boolean => WIRE_ESCAPE_RANGES.some(([a, b]) => cp >= a && cp <= b);
const BACKSLASH = String.fromCharCode(92);
const unit = (u: number): string => `${BACKSLASH}u${u.toString(16).padStart(4, '0')}`;

/**
 * `JSON.stringify` for a transport that may be read by a person or a line-framed reader. The output has no raw LF or CR (JSON
 * escapes them), but `JSON.stringify` leaves U+2028, U+2029 and U+0085 raw inside strings (valid JSON), and a reader that
 * splits on Unicode line breaks would cut a message there; C1 controls (CSI), DEL, bidi controls and tag characters are
 * invisible or active on a terminal. They are all written as `\uXXXX` (an astral code point as its surrogate pair), so a message
 * is always one physical line of plain characters and parses back to the same value. Lone surrogates are already escaped
 * by `JSON.stringify` (well-formed since ES2019).
 */
export function stringifyWire(value: unknown): string {
  const text = JSON.stringify(value) ?? 'null';
  let first = -1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x7f) {
      first = i;
      break;
    }
  }
  if (first === -1) return text;
  let out = text.slice(0, first);
  for (let i = first; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    if (needsWireEscape(cp)) {
      if (cp > 0xffff) {
        const v = cp - 0x10000;
        out += unit(0xd800 + (v >> 10)) + unit(0xdc00 + (v & 0x3ff));
      } else {
        out += unit(cp);
      }
    } else {
      out += text.slice(i, i + width);
    }
    i += width;
  }
  return out;
}

// Extra strings an adapter registers at start (vault and state folders): a message holding one is replaced.
const extraScrub = new Set<string>();

/** Registers locations (vault, state, repo) that must never appear in a wire message, in any slash style, any case. */
export function registerWireScrubPaths(...paths: string[]): void {
  for (const p of paths) {
    if (p.length < 3) continue;
    extraScrub.add(p.toLowerCase());
    extraScrub.add(p.replace(/\\/g, '/').toLowerCase());
    extraScrub.add(p.replace(/\//g, '\\').toLowerCase());
  }
}

// All of these are linear: no nested quantifiers, no unbounded `.*`.
const DRIVE_PATH = /[A-Za-z]:[\\/]/;
const UNC_PATH = /\\\\[^\\\s]/;
const POSIX_ABS = /(?:^|[\s"'(=:])\/(?:[\w.~@-]+\/)+/;
const FILE_URL = /file:/i;
const STACK_LINE = /\n\s*at\s/;
const INTERNAL_WORDS = /\.git(?![A-Za-z0-9])|_gateway-state|backups|node_modules/i;

/** True when `text` looks like it holds a local path, a stack frame or a protected location. */
export function looksLeaky(text: string): boolean {
  if (DRIVE_PATH.test(text) || UNC_PATH.test(text) || POSIX_ABS.test(text) || FILE_URL.test(text)) return true;
  if (STACK_LINE.test(text) || INTERNAL_WORDS.test(text)) return true;
  const lower = text.toLowerCase();
  let cwd = '';
  try {
    cwd = process.cwd().toLowerCase();
  } catch {
    cwd = '';
  }
  if (cwd.length >= 3 && (lower.includes(cwd) || lower.includes(cwd.replace(/\\/g, '/')))) return true;
  for (const p of extraScrub) if (lower.includes(p)) return true;
  return false;
}

const GENERIC_BY_CODE: Record<string, string> = {
  INVALID_INPUT: 'invalid input',
  ACCESS_DENIED: 'access denied',
  POLICY_DENIED: 'not allowed',
  NOT_FOUND: 'note not found',
  CONFLICT: 'the note changed since it was read; nothing was written',
  LOCK_TIMEOUT: 'the note is busy; try again',
  AUDIT_FAILED: 'the note was written but the audit log could not be updated; do not retry the write',
};
const GENERIC_STORAGE = 'storage operation failed';

export const INTERNAL_ERROR: WireError = { code: 'INTERNAL', message: 'internal error' };

const HEX64 = /^[0-9a-f]{64}$/;

function safeText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string' || v === '' || v.length > max || looksLeaky(v)) return undefined;
  return v;
}

function wireConflict(err: ConflictError): WireConflict | undefined {
  const path = safeText(err.path, 400);
  const reason = err.reason === 'stale-base' || err.reason === 'changed-during-write' ? err.reason : undefined;
  if (path === undefined || reason === undefined || !HEX64.test(err.baseHash) || !HEX64.test(err.currentHash)) return undefined;
  const out: WireConflict = { path, reason, baseHash: err.baseHash, currentHash: err.currentHash };
  const copy = safeText(err.conflictCopyPath, 400);
  if (copy !== undefined) out.conflictCopyPath = copy;
  // The reason a copy failed can carry a local path: only a fixed word leaves.
  if (err.conflictCopyError !== undefined) out.conflictCopyError = 'conflict copy failed';
  if (err.conflictCopySkipped === true) out.conflictCopySkipped = true;
  return out;
}

function checked(code: string, message: unknown, hint: unknown): WireError {
  const fallback = GENERIC_BY_CODE[code] ?? GENERIC_STORAGE;
  const out: WireError = { code, message: safeText(message, MAX_MESSAGE_CHARS) ?? fallback };
  const h = safeText(hint, MAX_HINT_CHARS);
  if (h !== undefined) out.hint = h;
  return out;
}

/**
 * The only way an error reaches a client. Known errors (OpError, StorageError, ConflictError) keep their
 * code and a message that passes the path scrub; everything else, including thrown strings, `null` and
 * objects with `stack`, `cause` or `path` properties, becomes `{ code: 'INTERNAL', message: 'internal error' }`.
 * Only fixed fields are ever copied, never the error object itself.
 */
export function toWireError(err: unknown): WireError {
  try {
    if (err instanceof ConflictError) {
      const wire: WireError = {
        code: 'CONFLICT',
        message:
          err.reason === 'changed-during-write'
            ? 'the note changed while it was being written; nothing was written'
            : GENERIC_BY_CODE.CONFLICT!,
      };
      const conflict = wireConflict(err);
      if (conflict) wire.conflict = conflict;
      return wire;
    }
    if (err instanceof OpError) return checked(err.code, err.message, err.hint);
    if (err instanceof StorageError) return checked(err.code, err.message, undefined);
  } catch {
    // a hostile getter on a subclass: fall through to the generic answer
  }
  return { ...INTERNAL_ERROR };
}
