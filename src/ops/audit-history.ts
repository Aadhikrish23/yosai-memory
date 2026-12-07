/**
 * The audit side of `history`: the entries for one note, read from the daily audit files with a hard bound
 * on the work, handed out as a whitelist of fields.
 *
 * What a caller gets per entry: `ts`, `agent`, `operation`, `result`, and, when present and well formed,
 * `noteId`, `hashBefore`, `hashAfter` and a `detail` that is a short code (`not-found`, `results=3`). Never
 * the path of the entry (the caller already has the note's canonical path), the backup path (it is under the
 * state folder), the commit, free-text details (a git failure's `detail` holds absolute paths) or any field
 * this module does not know. An entry matches when its `path` equals the note's canonical path, ignoring
 * ASCII case (NTFS).
 *
 * Bounded work: only the newest MAX_FILES daily files are looked at, at most MAX_FILE_BYTES from the end of
 * each and MAX_TOTAL_BYTES overall; lines longer than MAX_LINE_CHARS and lines that are not valid entries
 * (a torn last line, garbage, a foreign format) are skipped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cleanLine } from '../security/clean-text.js';
import { AuditEntrySchema, type AuditEntry } from '../storage/audit.js';
import { StorageError } from '../storage/errors.js';
import { asciiLower } from './text-util.js';

export type HistoryAuditEntry = Pick<AuditEntry, 'ts' | 'agent' | 'operation' | 'result'> &
  Partial<Pick<AuditEntry, 'noteId' | 'hashBefore' | 'hashAfter' | 'detail'>>;

const MAX_FILES = 14;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_LINE_CHARS = 64 * 1024;
const MAX_FIELD_CHARS = 64;
const DAILY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const HASH = /^[0-9a-f]{64}$/;
const NOTE_ID = /^mem-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A content-free detail: a short code, or `key=number` pairs such as `results=3 index=1`. */
const DETAIL_CODE = /^(?:[a-z][a-z0-9-]{0,39}|(?:[a-z]+=\d{1,9})(?: [a-z]+=\d{1,9}){0,5})$/;

function unavailable(): StorageError {
  return new StorageError('READ_FAILED', 'the audit log is unavailable');
}

function toView(entry: AuditEntry): HistoryAuditEntry {
  // ts and operation are free strings in the log: cleaned (no control or invisible characters) and capped.
  const view: HistoryAuditEntry = {
    ts: cleanLine(entry.ts, MAX_FIELD_CHARS),
    agent: entry.agent,
    operation: cleanLine(entry.operation, MAX_FIELD_CHARS),
    result: entry.result,
  };
  if (entry.noteId !== undefined && NOTE_ID.test(entry.noteId)) view.noteId = entry.noteId;
  if (entry.hashBefore !== undefined && HASH.test(entry.hashBefore)) view.hashBefore = entry.hashBefore;
  if (entry.hashAfter !== undefined && HASH.test(entry.hashAfter)) view.hashAfter = entry.hashAfter;
  if (entry.detail !== undefined && DETAIL_CODE.test(entry.detail)) view.detail = entry.detail;
  return view;
}

/** The last `bytes` bytes of a regular file as lines (a first line cut in the middle is dropped), oldest first. */
async function tailLines(file: string, bytes: number): Promise<{ lines: string[]; read: number }> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { lines: [], read: 0 };
    const length = Math.min(st.size, bytes);
    const start = st.size - length;
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const lines = buffer.subarray(0, filled).toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return { lines, read: filled };
  } finally {
    await handle.close();
  }
}

/** The audit entries for the note at `notePath`, newest first, at most `limit`. */
export async function readAuditForPath(statePath: string, notePath: string, limit: number): Promise<HistoryAuditEntry[]> {
  const dir = path.join(statePath, 'audit');
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw unavailable();
  }
  const files = names.filter((n) => DAILY_FILE.test(n)).sort().reverse().slice(0, MAX_FILES);

  const wanted = asciiLower(notePath);
  const found: HistoryAuditEntry[] = [];
  let budget = MAX_TOTAL_BYTES;
  for (const name of files) {
    if (found.length >= limit || budget <= 0) break;
    let lines: string[];
    try {
      const result = await tailLines(path.join(dir, name), Math.min(MAX_FILE_BYTES, budget));
      lines = result.lines;
      budget -= result.read;
    } catch {
      throw unavailable();
    }
    for (let i = lines.length - 1; i >= 0 && found.length < limit; i--) {
      let line = lines[i]!;
      if (line.length > MAX_LINE_CHARS) continue;
      if (line.startsWith('\ufeff')) line = line.slice(1);
      if (line.trim() === '') continue;
      try {
        const parsed = AuditEntrySchema.safeParse(JSON.parse(line));
        if (parsed.success && parsed.data.path !== undefined && asciiLower(parsed.data.path) === wanted) {
          found.push(toView(parsed.data));
        }
      } catch {
        // Not JSON: skipped.
      }
    }
  }
  return found;
}
