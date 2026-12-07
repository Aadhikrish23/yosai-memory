import fs from 'node:fs';
import { ActorIdSchema } from '../agents.js';
import { parseNote, rewriteNote } from '../note/frontmatter.js';
import { MetadataError } from '../schema/note.js';
import { sha256Hex } from './hash.js';
import { StorageError } from './errors.js';
import type { StoredNote, WriteContext } from './types.js';

// Helpers shared by `vault-store.ts` and `move.ts`; moved here unchanged so both can use them without a cycle.

/**
 * What is on disk under the lock, or `null` when the file does not exist. `exactUtf8` is false when the
 * bytes are not valid UTF-8 (decoding replaced some of them, so rewriting `raw` would change them).
 */
export type Current = { raw: string; hash: string; exactUtf8: boolean } | null;

const BOM = '﻿';

const MAX_OPERATION_LENGTH = 100;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** Error codes Windows gives when another program has the file open. */
export const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const READ_RETRIES = 5;
const READ_RETRY_DELAY_MS = 20;

/**
 * Refuses a write context the audit log, the git trailers or `updated_by` could not record. Runs before
 * any disk access (and without auditing: an invalid context has no agent to audit as).
 */
export function validateContext(ctx: WriteContext): void {
  const agent = (ctx as Partial<WriteContext> | null)?.agent;
  const operation = (ctx as Partial<WriteContext> | null)?.operation;
  if (!ActorIdSchema.safeParse(agent).success) {
    throw new StorageError('INVALID_CONTEXT', `Unknown agent ${JSON.stringify(agent)}`);
  }
  if (
    typeof operation !== 'string' ||
    operation.length === 0 ||
    operation.length > MAX_OPERATION_LENGTH ||
    CONTROL_CHARS.test(operation)
  ) {
    throw new StorageError(
      'INVALID_CONTEXT',
      `Operation must be a non-empty single line of at most ${MAX_OPERATION_LENGTH} characters`,
    );
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** A short, content-free description of an error for the audit log. */
export function auditDetail(err: unknown): string {
  if (err instanceof StorageError) return err.code;
  if (err instanceof MetadataError) return `MetadataError: ${err.issues.map((i) => i.path || '(root)').join(', ')}`;
  if (err instanceof Error) return err.name;
  return 'error';
}

export async function exists(absPath: string): Promise<boolean> {
  try {
    await fs.promises.lstat(absPath);
    return true;
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

export async function isDirectory(absPath: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(absPath)).isDirectory();
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads a note's bytes. A missing file gives `null`; a folder gives NOT_A_NOTE_PATH. A file another
 * program holds open (EBUSY/EPERM/EACCES) is retried a few times with a short backoff; that and any other
 * read failure then becomes `StorageError(failCode)` with the errno error as `cause`.
 */
export async function readCurrent(absPath: string, rel: string, failCode: 'READ_FAILED' | 'WRITE_FAILED'): Promise<Current> {
  for (let attempt = 0; ; attempt++) {
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(absPath);
    } catch (err) {
      const code = errCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (code === 'EISDIR' || (await isDirectory(absPath))) {
        throw new StorageError('NOT_A_NOTE_PATH', `"${rel}" is a folder, not a note`);
      }
      const busy = code !== undefined && BUSY_CODES.has(code);
      if (busy && attempt < READ_RETRIES) {
        await sleep(READ_RETRY_DELAY_MS * 2 ** attempt);
        continue;
      }
      const hint = busy ? ' (another program, for example Obsidian or antivirus software, may have it open)' : '';
      throw new StorageError(failCode, `Could not read "${rel}"${hint}: ${errorText(err)}`, { cause: err });
    }
    const raw = bytes.toString('utf8');
    return { raw, hash: sha256Hex(bytes), exactUtf8: Buffer.from(raw, 'utf8').equals(bytes) };
  }
}

/**
 * Parses a note for reading. A note without (valid) Yosai front matter is still returned, with
 * `meta: null` and the reason in `metaError`; anything after a well-formed front-matter block is the body.
 */
export function toStoredNote(relPath: string, raw: string, hash: string): StoredNote {
  try {
    const parsed = parseNote(raw);
    return { path: relPath, meta: parsed.meta, body: parsed.body, raw, hash };
  } catch (err) {
    if (!(err instanceof StorageError || err instanceof MetadataError)) throw err;
    let body: string;
    try {
      // With an empty body and no `set`, rewriteNote returns exactly the front-matter block.
      body = raw.slice(rewriteNote(raw, { body: '' }).length);
    } catch {
      body = raw.startsWith(BOM) ? raw.slice(BOM.length) : raw;
    }
    return { path: relPath, meta: null, metaError: err.message, body, raw, hash };
  }
}

export function notFound(relPath: string): StorageError {
  return new StorageError('NOT_FOUND', `Note "${relPath}" does not exist`);
}
