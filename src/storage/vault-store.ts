import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { z } from 'zod';
import type { Config } from '../config.js';
import { parseNote, renderNewNote, rewriteNote } from '../note/frontmatter.js';
import type { NoteMetaSchema } from '../schema/note.js';
import { PathSecurityError, resolveVaultPath } from '../security/vault-path.js';
import { trimEndChars } from '../security/trim.js';
import { commitVaultPaths } from '../vault/git-commit.js';
import { atomicWriteFile, type AtomicWriteOptions } from './atomic.js';
import { createAuditLog, type AuditEntry } from './audit.js';
import { backupFile } from './backup.js';
import { buildConflictCopy, ConflictError, conflictCopySensitivity } from './conflict.js';
import { StorageError } from './errors.js';
import { sha256Hex } from './hash.js';
import { withFileLock, type LockOptions } from './lock.js';
import { createMover, type MoveResult } from './move.js';
import {
  auditDetail,
  errCode,
  errorText,
  exists,
  notFound,
  readCurrent,
  toStoredNote,
  validateContext,
  type Current,
} from './store-support.js';
import type { StoredNote, WriteContext } from './types.js';

export type { StoredNote, WriteContext } from './types.js';
export type { MoveResult } from './move.js';

/** `T` without its index signature: `Omit` over a loose object type would otherwise drop every named key. */
type KnownKeys<T> = { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] };

/** Metadata a caller supplies for a new note; extra keys are allowed (the schema is loose). */
export type NewNoteInput = Omit<
  KnownKeys<z.input<typeof NoteMetaSchema>>,
  'id' | 'created' | 'updated' | 'created_by' | 'updated_by'
> &
  Record<string, unknown>;

export interface WriteResult {
  path: string;
  /** The note's id (the new id for createNote). */
  noteId?: string;
  changed: boolean;
  hashBefore?: string;
  hashAfter: string;
  backupPath?: string;
  commit?: string;
  /** Set when the change is on disk but was not committed to git, and why. */
  gitNote?: string;
}

export interface VaultStore {
  readNote(relPath: string): Promise<StoredNote>;
  createNote(relPath: string, input: NewNoteInput, body: string, ctx: WriteContext): Promise<WriteResult>;
  updateNote(
    relPath: string,
    change: { set?: Record<string, unknown>; body?: string },
    baseHash: string,
    ctx: WriteContext,
  ): Promise<WriteResult>;
  appendToNote(relPath: string, text: string, ctx: WriteContext): Promise<WriteResult>;
  /**
   * Writes `raw` (a backed-up version) back byte for byte. `expectedHash` is the file the caller looked at, or
   * `null` when it was missing; anything else on disk now refuses the restore.
   */
  restoreNote(relPath: string, raw: string, expectedHash: string | null, ctx: WriteContext): Promise<WriteResult>;
  /**
   * Moves a note to a new, free path without changing a byte (see `docs/storage.md`, "Moving a note").
   * `baseHash` is the hash the caller read; `path` of the result is the new canonical path, `fromPath` the old one.
   */
  moveNote(fromRelPath: string, toRelPath: string, baseHash: string, ctx: WriteContext): Promise<MoveResult>;
}

export interface VaultStoreOptions {
  now?: () => Date;
  /** Generates note ids (`mem-<uuid>`). */
  newId?: () => string;
  lock?: LockOptions;
  /** Passed to every `atomicWriteFile` call; the test seam for crash simulation. */
  atomic?: AtomicWriteOptions;
}


/** What a write operation decided to do with the current file. */
type Plan = { kind: 'write'; raw: string; noteId?: string } | { kind: 'noop'; noteId?: string };

type OpKind = 'create' | 'update' | 'append' | 'restore';

/** Folders the store never writes into, on top of those `resolveVaultPath` already refuses. */
const EXTRA_RESERVED = new Set(['.trash']);
/** Front-matter keys an update may not change. */
const PROTECTED_KEYS = ['id', 'created', 'created_by'] as const;
const CONFLICT_COPY_ATTEMPTS = 5;


const realpathNative = promisify(fs.realpath.native);


function isReserved(segment: string): boolean {
  return EXTRA_RESERVED.has(trimEndChars(segment, '. ').toLowerCase());
}

/** Creates `file` exclusively (never replaces anything), writes `data`, fsyncs and closes it. */
async function writeExclusive(file: string, data: string): Promise<void> {
  const handle = await fs.promises.open(file, 'wx'); // EEXIST propagates
  let failure: { error: unknown } | undefined;
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } catch (error) {
    failure = { error };
  }
  try {
    await handle.close();
  } catch (error) {
    failure ??= { error };
  }
  if (failure) {
    await fs.promises.rm(file, { force: true }).catch(() => undefined); // ours: created just now
    throw failure.error;
  }
}



/**
 * The vault's single write path. Every write: check the path, take the note's file lock, read the
 * current bytes and hash, decide, validate the new text, back up the old file, write atomically, audit,
 * commit to git while still holding the lock, then release it (a git failure never undoes the write; it
 * is reported in `gitNote` and in a second `<operation>:git` audit entry).
 *
 * Locks are files under `<statePath>/locks`, so several stores (or processes) over one vault are safe.
 */
export function createVaultStore(
  cfg: Pick<Config, 'vaultPath' | 'statePath'>,
  opts: VaultStoreOptions = {},
): VaultStore {
  const { vaultPath, statePath } = cfg;
  const nowFn = opts.now ?? (() => new Date());
  const newId = opts.newId ?? (() => `mem-${randomUUID()}`);
  const atomic = opts.atomic ?? {};
  const lockDir = path.join(statePath, 'locks');
  const audit = createAuditLog(statePath, { now: nowFn });

  /** Audits without letting an audit failure replace the error being reported. */
  async function auditQuietly(entry: Omit<AuditEntry, 'ts'>): Promise<void> {
    await audit.append(entry).catch(() => undefined);
  }

  /**
   * Validates `relPath` and returns its absolute path and its canonical vault-relative form (forward
   * slashes). Order: `.md` suffix, `resolveVaultPath`, then the store's extra reserved folders.
   *
   * The canonical form comes from the resolved real path, not from the caller's spelling: existing parts
   * carry their on-disk case, 8.3 short names are expanded and junction aliases collapse onto their
   * target. So `notes/foo.md` and `Notes/Foo.md` share one lock key, one backup folder, one audit path and
   * the right git pathspec. A part that does not exist yet (a new note) keeps the caller's spelling.
   */
  async function checkPath(relPath: string): Promise<{ absPath: string; rel: string }> {
    if (typeof relPath !== 'string' || !/\.md$/i.test(relPath)) {
      throw new StorageError('NOT_A_NOTE_PATH', `Only .md notes can be stored: ${JSON.stringify(relPath)}`);
    }
    const absPath = await resolveVaultPath(vaultPath, relPath);
    const segments = relPath.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
    const onDisk = path.relative(await realpathNative(vaultPath), absPath).split(path.sep);
    if (segments.some(isReserved) || onDisk.some(isReserved)) {
      throw new PathSecurityError('RESERVED', 'path touches a reserved name');
    }
    return { absPath, rel: onDisk.join('/') };
  }

  /** Path check for writes: a refused path is audited as `denied` and the error rethrown unchanged. */
  async function checkWritePath(relPath: string, ctx: WriteContext): Promise<{ absPath: string; rel: string }> {
    try {
      return await checkPath(relPath);
    } catch (err) {
      if (err instanceof PathSecurityError || (err instanceof StorageError && err.code === 'NOT_A_NOTE_PATH')) {
        const detail = err instanceof PathSecurityError ? `PathSecurityError: ${err.code}` : err.code;
        await auditQuietly({ agent: ctx.agent, operation: ctx.operation, result: 'denied', path: String(relPath), detail });
      }
      throw err;
    }
  }

  /**
   * Atomic-write options whose `beforeRename` first runs the caller's hook (the test seam), then re-reads
   * the target and abandons the write if it no longer is what was decided on under the lock: another
   * program (Obsidian) may write the file at any time, since only our own writers take the lock.
   * - decided on "no file" (create) and a file is there now: ALREADY_EXISTS (theirs wins);
   * - decided on bytes that are gone now: NOT_FOUND;
   * - decided on bytes that changed: ConflictError built from what is on disk now, with the hash decided on
   *   as the base. For append (no caller base hash) this is the only way to get a conflict.
   * atomicWriteFile runs this before EVERY rename attempt, including the retries after Windows refused the
   * rename (up to ~1.2 s while Obsidian or antivirus holds the file), so an edit made during the retries
   * is caught too. The throw happens inside atomicWriteFile before the rename, so the temp file is removed
   * and the target is untouched. Remaining window: the gap between the last re-read and the rename call
   * itself, normally very short; no OS primitive offers a compare-and-swap rename, so it cannot be closed.
   */
  function recheckBeforeRename(absPath: string, rel: string, decided: Current, proposed: string): AtomicWriteOptions {
    return {
      ...atomic,
      hooks: {
        beforeRename: async () => {
          await atomic.hooks?.beforeRename?.();
          if (!decided) {
            if (await exists(absPath)) throw new StorageError('ALREADY_EXISTS', `Note "${rel}" already exists`);
            return;
          }
          const now = await readCurrent(absPath, rel, 'WRITE_FAILED');
          if (!now) throw notFound(rel);
          if (now.hash !== decided.hash) {
            throw new ConflictError({
              path: rel,
              baseHash: decided.hash,
              currentHash: now.hash,
              current: toStoredNote(rel, now.raw, now.hash),
              proposed,
              reason: 'changed-during-write',
            });
          }
        },
      },
    };
  }

  /** Saves the losing version under 06-Inbox/conflicts/ (best effort; the outcome is recorded on `err`). */
  async function saveConflictCopy(err: ConflictError, ctx: WriteContext, now: Date): Promise<void> {
    try {
      // The copy holds the note's text: never readable by a weaker clearance than either side; none for secret.
      const sensitivity = conflictCopySensitivity(err.current.raw, err.proposed);
      if (sensitivity === 'secret') {
        err.conflictCopySkipped = true;
        return;
      }
      for (let attempt = 0; attempt < CONFLICT_COPY_ATTEMPTS; attempt++) {
        const copy = buildConflictCopy({ relPath: err.path, proposedRaw: err.proposed, ctx, now, newId: newId(), sensitivity });
        parseNote(copy.raw); // never write an invalid note, not even a copy
        const target = await resolveVaultPath(vaultPath, copy.relPath);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        try {
          await writeExclusive(target, copy.raw);
          err.conflictCopyPath = copy.relPath;
          return;
        } catch (writeErr) {
          if (errCode(writeErr) !== 'EEXIST') throw writeErr; // name taken: try again with a new id
        }
      }
      throw new Error(`no free conflict-copy name after ${CONFLICT_COPY_ATTEMPTS} attempts`);
    } catch (copyErr) {
      err.conflictCopyError = errorText(copyErr);
    }
  }

  /** Commits the written note and records the outcome in a second audit entry. Never throws. */
  async function commitToGit(
    rel: string,
    kind: OpKind | 'move',
    ctx: WriteContext,
    noteId: string | undefined,
    /** Several paths in one commit (a move: the removed and the added path); default: just `rel`. */
    commitPaths: string[] = [rel],
    subject = `${kind}: ${rel}`,
  ): Promise<{ commit?: string; gitNote?: string }> {
    const base = { agent: ctx.agent, operation: `${ctx.operation}:git`, path: rel, noteId };
    let out: { commit?: string; gitNote?: string };
    let entry: Omit<AuditEntry, 'ts'>;
    try {
      const res = await commitVaultPaths(vaultPath, lockDir, commitPaths, {
        subject,
        agent: ctx.agent,
        operation: ctx.operation,
        noteId,
      });
      if (res.committed) {
        out = { commit: res.sha };
        entry = { ...base, result: 'ok', commit: res.sha };
      } else if (res.reason === 'no-changes') {
        out = { gitNote: 'git: nothing to commit (the file matches HEAD)' };
        entry = { ...base, result: 'ok', detail: 'no-changes' };
      } else {
        out = { gitNote: 'not committed: the vault has no git repository' };
        entry = { ...base, result: 'error', detail: 'not committed: no-repo' };
      }
    } catch (err) {
      const message = errorText(err).split(/\r?\n/)[0]!.slice(0, 200);
      out = { gitNote: `not committed: ${message}` };
      entry = { ...base, result: 'error', detail: `not committed: ${auditDetail(err)}: ${message}` };
    }
    try {
      await audit.append(entry);
    } catch (auditErr) {
      // The write and its main audit entry are done; do not fail the call over the git audit line.
      out.gitNote = `${out.gitNote ? `${out.gitNote}; ` : ''}git outcome not audited: ${errorText(auditErr)}`;
    }
    return out;
  }

  /**
   * The one write sequence shared by create, update and append:
   * context check → path check → lock → now() → read current → decide → validate → backup →
   * atomic write (re-checked before every rename attempt) → audit → git → unlock.
   */
  async function commitWrite(
    relPath: string,
    kind: OpKind,
    ctx: WriteContext,
    decide: (current: Current, now: Date, rel: string) => Plan,
  ): Promise<WriteResult> {
    validateContext(ctx);
    const { absPath, rel } = await checkWritePath(relPath, ctx);
    const seen: { current: Current; noteId?: string; now?: Date } = { current: null };
    let audited = false;

    try {
      return await withFileLock(
        lockDir,
        rel,
        async (): Promise<WriteResult> => {
          // Taken after the lock wait, so `updated` is never earlier than the previous writer's.
          const now = nowFn();
          seen.now = now;
          const current = await readCurrent(absPath, rel, 'WRITE_FAILED');
          seen.current = current;
          // a restore replaces the whole file (after backing up its bytes), so a badly encoded one is fine
          if (current && !current.exactUtf8 && kind !== 'create' && kind !== 'restore') {
            throw new StorageError('INVALID_NOTE', `Note "${rel}" is not valid UTF-8; fix the encoding in an editor first`);
          }
          const plan = decide(current, now, rel);
          seen.noteId = plan.noteId;
          const hashBefore = current?.hash;

          if (plan.kind === 'noop') {
            audited = true;
            await audit.append({
              agent: ctx.agent,
              operation: ctx.operation,
              result: 'ok',
              path: rel,
              noteId: plan.noteId,
              hashBefore,
              hashAfter: hashBefore,
              detail: 'no-op',
            });
            return { path: rel, noteId: plan.noteId, changed: false, hashBefore, hashAfter: hashBefore ?? '' };
          }

          parseNote(plan.raw); // never write a note that fails validation
          let backupPath: string | undefined;
          if (current) {
            backupPath = (await backupFile(statePath, rel, absPath, { now: () => now })) ?? undefined;
          } else {
            await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
          }
          await atomicWriteFile(absPath, plan.raw, recheckBeforeRename(absPath, rel, current, plan.raw));
          const hashAfter = sha256Hex(Buffer.from(plan.raw, 'utf8'));

          audited = true;
          try {
            await audit.append({
              agent: ctx.agent,
              operation: ctx.operation,
              result: 'ok',
              path: rel,
              noteId: plan.noteId,
              hashBefore,
              hashAfter,
              backup: backupPath,
            });
          } catch (cause) {
            throw new StorageError(
              'AUDIT_FAILED',
              `Note "${rel}" was written (hash ${hashAfter}) but the audit log could not be updated, so the ` +
                `change was not committed to git. Do not retry the write: ${errorText(cause)}`,
              { cause },
            );
          }
          // Still under the note lock, so `git add` stages exactly these bytes and the commit carries this
          // writer's trailers. Lock order is always note lock -> `__git__`. commitToGit never throws.
          const git = await commitToGit(rel, kind, ctx, plan.noteId);
          return { path: rel, noteId: plan.noteId, changed: true, hashBefore, hashAfter, backupPath, ...git };
        },
        opts.lock,
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        await saveConflictCopy(err, ctx, seen.now ?? nowFn());
        await auditQuietly({
          agent: ctx.agent,
          operation: ctx.operation,
          result: 'conflict',
          path: rel,
          noteId: err.current.meta?.id,
          hashBefore: err.currentHash,
          detail: err.conflictCopyPath
            ? `base ${err.baseHash.slice(0, 8)}; conflict copy: ${err.conflictCopyPath}`
            : err.conflictCopySkipped
              ? `base ${err.baseHash.slice(0, 8)}; conflict-copy-skipped (secret)`
              : `base ${err.baseHash.slice(0, 8)}; conflict copy failed: ${err.conflictCopyError ?? 'unknown'}`,
        });
      } else if (!audited) {
        await auditQuietly({
          agent: ctx.agent,
          operation: ctx.operation,
          result: 'error',
          path: rel,
          noteId: seen.noteId,
          hashBefore: seen.current?.hash,
          detail: auditDetail(err),
        });
      }
      throw err;
    }
  }

  const moveNote = createMover({
    vaultPath,
    statePath,
    lockDir,
    lock: opts.lock,
    atomic,
    now: nowFn,
    audit,
    auditQuietly,
    checkWritePath,
    checkPath,
    commit: (paths, subject, ctx, noteId, auditPath) =>
      commitToGit(auditPath, 'move', ctx, noteId, paths, subject),
  });

  return {
    moveNote,

    async readNote(relPath) {
      const { absPath, rel } = await checkPath(relPath);
      const current = await readCurrent(absPath, rel, 'READ_FAILED');
      if (!current) throw notFound(rel);
      return toStoredNote(rel, current.raw, current.hash);
    },

    restoreNote(relPath, raw, expectedHash, ctx) {
      return commitWrite(relPath, 'restore', ctx, (current, _now, rel) => {
        if ((current?.hash ?? null) !== expectedHash) {
          throw new StorageError('WRITE_FAILED', `Note "${rel}" changed while you were looking; nothing was restored`);
        }
        const noteId = parseNote(raw).meta.id;
        return current?.hash === sha256Hex(Buffer.from(raw, 'utf8')) ? { kind: 'noop', noteId } : { kind: 'write', raw, noteId };
      });
    },

    createNote(relPath, input, body, ctx) {
      return commitWrite(relPath, 'create', ctx, (current, now, rel) => {
        if (current) throw new StorageError('ALREADY_EXISTS', `Note "${rel}" already exists`);
        const id = newId();
        const iso = now.toISOString();
        const meta = { ...input, id, created: iso, updated: iso, created_by: ctx.agent, updated_by: ctx.agent };
        return { kind: 'write', raw: renderNewNote(meta, body), noteId: id };
      });
    },

    updateNote(relPath, change, baseHash, ctx) {
      return commitWrite(relPath, 'update', ctx, (current, now, rel) => {
        if (!current) throw notFound(rel);
        const set = change.set ?? {};
        const stamped = { ...set, updated: now.toISOString(), updated_by: ctx.agent };
        if (current.hash !== baseHash) {
          let proposed: string;
          try {
            proposed = rewriteNote(current.raw, { set: stamped, body: change.body });
          } catch {
            proposed = JSON.stringify(change, null, 2); // the change cannot be applied to what is on disk now
          }
          const stored = toStoredNote(rel, current.raw, current.hash);
          throw new ConflictError({ path: stored.path, baseHash, currentHash: current.hash, current: stored, proposed });
        }
        const { meta } = parseNote(current.raw);
        for (const key of PROTECTED_KEYS) {
          if (Object.hasOwn(set, key) && !isDeepStrictEqual(set[key], meta[key])) {
            throw new StorageError('INVALID_NOTE', `"${key}" of a note cannot be changed`);
          }
        }
        // No-op check without the timestamps: only a real change gets updated/updated_by.
        if (rewriteNote(current.raw, { set, body: change.body }) === current.raw) {
          return { kind: 'noop', noteId: meta.id };
        }
        return { kind: 'write', raw: rewriteNote(current.raw, { set: stamped, body: change.body }), noteId: meta.id };
      });
    },

    appendToNote(relPath, text, ctx) {
      return commitWrite(relPath, 'append', ctx, (current, now, rel) => {
        if (!current) throw notFound(rel);
        const { meta, body, eol } = parseNote(current.raw);
        const separator = body === '' || body.endsWith('\n') ? '' : eol;
        const raw = rewriteNote(current.raw, {
          set: { updated: now.toISOString(), updated_by: ctx.agent },
          body: body + separator + text,
        });
        return { kind: 'write', raw, noteId: meta.id };
      });
    },
  };
}
