import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ActorIdSchema, type ActorId } from '../agents.js';
import { StorageError } from './errors.js';

/**
 * One audit record. Strict on purpose: the log may hold paths, ids and hashes but never
 * note content, so unknown fields are rejected rather than silently written.
 */
export const AuditEntrySchema = z.strictObject({
  ts: z.string().min(1),
  agent: ActorIdSchema,
  operation: z.string().min(1),
  result: z.enum(['ok', 'conflict', 'denied', 'error']),
  path: z.string().optional(),
  noteId: z.string().optional(),
  hashBefore: z.string().optional(),
  hashAfter: z.string().optional(),
  backup: z.string().optional(),
  commit: z.string().optional(),
  detail: z.string().optional(),
});

export type AuditEntry = {
  ts: string;
  agent: ActorId;
  operation: string;
  result: 'ok' | 'conflict' | 'denied' | 'error';
  path?: string;
  noteId?: string;
  hashBefore?: string;
  hashAfter?: string;
  backup?: string;
  commit?: string;
  detail?: string;
};

export interface AuditLog {
  append(entry: Omit<AuditEntry, 'ts'>): Promise<void>;
  /**
   * Entries of one UTC day (YYYY-MM-DD, default today), oldest first. A day with no file gives [].
   * Throws AUDIT_FAILED on any malformed line.
   */
  read(opts?: { date?: string }): Promise<AuditEntry[]>;
  /**
   * Like `read`, but skips lines that are not valid entries (a torn last line, a garbled or foreign line)
   * and reports their 1-based line numbers in `skipped`. A leading BOM and blank lines are ignored.
   */
  readTolerant(opts?: { date?: string }): Promise<{ entries: AuditEntry[]; skipped: number[] }>;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Append-only audit log: one JSON object per line in `<statePath>/audit/YYYY-MM-DD.jsonl`
 * (UTC date). Appends are serialised within this process so lines never interleave.
 */
export function createAuditLog(statePath: string, opts: { now?: () => Date } = {}): AuditLog {
  const now = opts.now ?? (() => new Date());
  const auditDir = path.join(statePath, 'audit');
  const fileFor = (date: string): string => path.join(auditDir, `${date}.jsonl`);

  // Tail of the append chain. Always resolves, so one failed append never blocks later ones.
  let tail: Promise<void> = Promise.resolve();

  async function writeLine(entry: Omit<AuditEntry, 'ts'>): Promise<void> {
    const at = now();
    const parsed = AuditEntrySchema.safeParse({ ...entry, ts: at.toISOString() });
    if (!parsed.success) {
      throw new StorageError('AUDIT_FAILED', `Invalid audit entry: ${parsed.error.message}`, {
        cause: parsed.error,
      });
    }
    try {
      await fs.promises.mkdir(auditDir, { recursive: true });
      await fs.promises.appendFile(fileFor(at.toISOString().slice(0, 10)), `${JSON.stringify(parsed.data)}\n`, 'utf8');
    } catch (cause) {
      throw new StorageError('AUDIT_FAILED', `Could not write the audit log in "${auditDir}": ${errorText(cause)}`, {
        cause,
      });
    }
  }

  return {
    append(entry) {
      const run = tail.then(() => writeLine(entry));
      tail = run.catch(() => undefined);
      return run;
    },

    async read(readOpts = {}) {
      const { file, lines } = await readLines(readOpts.date);
      return lines.map((line, i) => {
        try {
          return AuditEntrySchema.parse(JSON.parse(line));
        } catch (cause) {
          throw new StorageError('AUDIT_FAILED', `Malformed audit entry at ${file} line ${i + 1}: ${errorText(cause)}`, {
            cause,
          });
        }
      });
    },

    async readTolerant(readOpts = {}) {
      const { lines } = await readLines(readOpts.date);
      const entries: AuditEntry[] = [];
      const skipped: number[] = [];
      lines.forEach((line, i) => {
        const text = i === 0 && line.startsWith('﻿') ? line.slice(1) : line;
        if (text.trim() === '') return;
        try {
          entries.push(AuditEntrySchema.parse(JSON.parse(text)));
        } catch {
          skipped.push(i + 1);
        }
      });
      return { entries, skipped };
    },
  };

  /** The lines of one day's file (without the final empty line); no file gives []. */
  async function readLines(date = now().toISOString().slice(0, 10)): Promise<{ file: string; lines: string[] }> {
    if (!DATE_RE.test(date)) {
      throw new StorageError('AUDIT_FAILED', `Invalid audit date "${date}": expected YYYY-MM-DD.`);
    }
    const file = fileFor(date);
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return { file, lines: [] };
      throw new StorageError('AUDIT_FAILED', `Could not read the audit log "${file}": ${errorText(cause)}`, {
        cause,
      });
    }
    const lines = raw.split('\n');
    if (lines.at(-1) === '') lines.pop(); // the file ends with a newline
    return { file, lines };
  }
}
