import fs from 'node:fs';
import path from 'node:path';
import { parseNote } from '../note/frontmatter.js';
import { runVaultGit } from '../vault/git.js';
import type { AtomicWriteOptions } from './atomic.js';
import type { AuditEntry, AuditLog } from './audit.js';
import { backupFile } from './backup.js';
import { ConflictError } from './conflict.js';
import { StorageError } from './errors.js';
import { withFileLock, type LockOptions } from './lock.js';
import {
  auditDetail,
  BUSY_CODES,
  errCode,
  errorText,
  exists,
  isDirectory,
  notFound,
  readCurrent,
  sleep,
  toStoredNote,
  validateContext,
  type Current,
} from './store-support.js';
import type { WriteContext } from './types.js';

/** What `VaultStore.moveNote` returns on top of the usual write result. */
export interface MoveExtras {
  /** The note's canonical path before the move (`path` is the new one). */
  fromPath: string;
}

/** What the move needs from the store that created it (the store's own path check, git commit and audit). */
export interface MoveEnv {
  vaultPath: string;
  statePath: string;
  lockDir: string;
  lock?: LockOptions;
  atomic: AtomicWriteOptions;
  now: () => Date;
  audit: AuditLog;
  auditQuietly(entry: Omit<AuditEntry, 'ts'>): Promise<void>;
  /** The store's path check for writes (audits a refused path as `denied`). */
  checkWritePath(relPath: string, ctx: WriteContext): Promise<{ absPath: string; rel: string }>;
  /** The same check without the audit; used to re-canonicalise under the locks. */
  checkPath(relPath: string): Promise<{ absPath: string; rel: string }>;
  /** Commits `paths` as one commit; never throws (see `commitToGit`). */
  commit(
    paths: string[],
    subject: string,
    ctx: WriteContext,
    noteId: string | undefined,
    auditPath: string,
  ): Promise<{ commit?: string; gitNote?: string }>;
}

export interface MoveResult extends MoveExtras {
  path: string;
  noteId?: string;
  changed: boolean;
  hashBefore?: string;
  hashAfter: string;
  backupPath?: string;
  commit?: string;
  gitNote?: string;
}

const fold = (rel: string): string => rel.toLowerCase();

function samePath(a: string, b: string): boolean {
  return fold(a) === fold(b);
}

/**
 * Throws unless nothing occupies the target: not a file, folder, link or hard link, and not a sibling whose
 * name differs only by case (NTFS would treat it as the same file; a case-sensitive disk would let both
 * exist, and the vault must not hold such a pair).
 */
async function ensureTargetFree(absTarget: string, rel: string): Promise<void> {
  if (await exists(absTarget)) {
    if (await isDirectory(absTarget)) throw new StorageError('NOT_A_NOTE_PATH', `"${rel}" is a folder, not a note`);
    throw new StorageError('ALREADY_EXISTS', `Note "${rel}" already exists`);
  }
  let siblings: string[];
  try {
    siblings = await fs.promises.readdir(path.dirname(absTarget));
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return; // no folder yet: nothing can be in the way
    throw new StorageError('WRITE_FAILED', `Could not check whether "${rel}" is free (${code ?? 'error'})`, { cause: err });
  }
  const wanted = fold(path.basename(absTarget));
  if (siblings.some((name) => fold(name) === wanted)) {
    throw new StorageError('ALREADY_EXISTS', `Note "${rel}" already exists (a file differing only by case)`);
  }
}

/** True when git tracks `rel`; any doubt (no repository, git failing) counts as tracked so git decides. */
async function isTracked(vaultPath: string, rel: string): Promise<boolean> {
  try {
    const out = await runVaultGit(vaultPath, [
      '--literal-pathspecs',
      `--git-dir=${path.join(vaultPath, '.git')}`,
      `--work-tree=${vaultPath}`,
      'ls-files',
      '--',
      rel,
    ]);
    return out.trim() !== '';
  } catch {
    return true;
  }
}

/**
 * `VaultStore.moveNote`: moves one note to a new, free path without changing a byte of it.
 *
 * Sequence: context check, both paths checked and canonicalised (a refused path is audited `denied`), both
 * note locks taken in a fixed order (lower-cased canonical path, so two opposite moves cannot deadlock;
 * `__git__` always comes last, as for every write), paths re-checked under the locks, source re-read and
 * compared with `baseHash`, target checked free, target folder created, source backed up, rename (re-checking
 * source and target before every attempt), audit, one git commit with the removal and the addition.
 *
 * `fs.rename` replaces an existing file silently on Windows, so what protects the target is the lock, the
 * free-check, and the same check repeated immediately before each rename attempt. What remains is the gap
 * between that last check and the rename call itself (no OS call renames without replacing).
 */
export function createMover(env: MoveEnv) {
  const { vaultPath, statePath, lockDir, atomic } = env;
  const retries = atomic.retries ?? 5;
  const baseDelay = atomic.retryDelayMs ?? 40;
  const rename = atomic.renameImpl ?? fs.promises.rename;

  async function renameChecked(
    absFrom: string,
    absTo: string,
    fromRel: string,
    toRel: string,
    decided: NonNullable<Current>,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      await atomic.hooks?.beforeRename?.(); // the test seam, then our own re-checks
      const now = await readCurrent(absFrom, fromRel, 'WRITE_FAILED');
      if (!now) throw notFound(fromRel);
      if (now.hash !== decided.hash) {
        throw new ConflictError({
          path: fromRel,
          baseHash: decided.hash,
          currentHash: now.hash,
          current: toStoredNote(fromRel, now.raw, now.hash),
          proposed: '', // a move proposes no content
          reason: 'changed-during-write',
        });
      }
      await ensureTargetFree(absTo, toRel);
      try {
        await rename(absFrom, absTo);
        return;
      } catch (cause) {
        const code = errCode(cause);
        const busy = code !== undefined && BUSY_CODES.has(code);
        if (!busy) {
          throw new StorageError('WRITE_FAILED', `Could not move "${fromRel}" to "${toRel}" (${code ?? 'error'})`, { cause });
        }
        if (attempt >= retries) {
          throw new StorageError(
            'WRITE_FAILED',
            `Could not move "${fromRel}" after ${attempt + 1} attempts: another program (for example Obsidian or antivirus software) may have the file open.`,
            { cause },
          );
        }
        await sleep(baseDelay * 2 ** attempt);
      }
    }
  }

  return async function moveNote(
    fromRelPath: string,
    toRelPath: string,
    baseHash: string,
    ctx: WriteContext,
  ): Promise<MoveResult> {
    validateContext(ctx);
    const from = await env.checkWritePath(fromRelPath, ctx);
    const to = await env.checkWritePath(toRelPath, ctx);
    const seen: { current: Current; noteId?: string } = { current: null };
    let audited = false;

    try {
      if (samePath(from.rel, to.rel)) {
        throw new StorageError('ALREADY_EXISTS', `Note "${from.rel}" cannot be moved onto itself`);
      }
      const [first, second] = fold(from.rel) < fold(to.rel) ? [from.rel, to.rel] : [to.rel, from.rel];

      return await withFileLock(
        lockDir,
        first,
        () =>
          withFileLock(
            lockDir,
            second,
            async (): Promise<MoveResult> => {
              // Re-resolve under the locks: a folder may have appeared (or a link changed) while we waited.
              // The locks are keyed by the lower-cased path, so only a change of case is acceptable.
              const src = await env.checkPath(from.rel);
              const dst = await env.checkPath(to.rel);
              if (!samePath(src.rel, from.rel) || !samePath(dst.rel, to.rel)) {
                throw new StorageError('WRITE_FAILED', `The path of "${from.rel}" or "${to.rel}" changed while waiting for the lock; try again`);
              }
              const now = env.now();

              const current = await readCurrent(src.absPath, src.rel, 'WRITE_FAILED');
              seen.current = current;
              if (!current) throw notFound(src.rel);
              if (!current.exactUtf8) {
                throw new StorageError('INVALID_NOTE', `Note "${src.rel}" is not valid UTF-8; fix the encoding in an editor first`);
              }
              if (current.hash !== baseHash) {
                throw new ConflictError({
                  path: src.rel,
                  baseHash,
                  currentHash: current.hash,
                  current: toStoredNote(src.rel, current.raw, current.hash),
                  proposed: '', // a move proposes no content, so there is nothing to keep as a conflict copy
                });
              }
              const { meta } = parseNote(current.raw);
              seen.noteId = meta.id;

              await ensureTargetFree(dst.absPath, dst.rel);
              try {
                await fs.promises.mkdir(path.dirname(dst.absPath), { recursive: true });
              } catch (cause) {
                throw new StorageError('WRITE_FAILED', `Could not create the folder for "${dst.rel}" (${errCode(cause) ?? 'error'})`, { cause });
              }
              // A link swapped in while we created the folders must not lead out of the vault.
              const again = await env.checkPath(dst.rel);
              if (!samePath(again.rel, dst.rel) || !samePath(again.absPath, dst.absPath)) {
                throw new StorageError('WRITE_FAILED', `The folder of "${dst.rel}" changed while it was being created; try again`);
              }

              const backupPath = (await backupFile(statePath, src.rel, src.absPath, { now: () => now })) ?? undefined;
              await renameChecked(src.absPath, dst.absPath, src.rel, dst.rel, current);

              audited = true;
              try {
                await env.audit.append({
                  agent: ctx.agent,
                  operation: ctx.operation,
                  result: 'ok',
                  path: dst.rel,
                  noteId: meta.id,
                  hashBefore: current.hash,
                  hashAfter: current.hash,
                  backup: backupPath,
                  detail: `moved from ${src.rel} to ${dst.rel}`,
                });
              } catch (cause) {
                throw new StorageError(
                  'AUDIT_FAILED',
                  `Note "${src.rel}" was moved to "${dst.rel}" but the audit log could not be updated, so the ` +
                    `change was not committed to git. Do not retry the move: ${errorText(cause)}`,
                  { cause },
                );
              }
              // Still under both locks. A source git never saw has no removal to commit.
              const paths = (await isTracked(vaultPath, src.rel)) ? [src.rel, dst.rel] : [dst.rel];
              const git = await env.commit(paths, `move: ${src.rel} -> ${dst.rel}`, ctx, meta.id, dst.rel);
              return {
                path: dst.rel,
                fromPath: src.rel,
                noteId: meta.id,
                changed: true,
                hashBefore: current.hash,
                hashAfter: current.hash,
                backupPath,
                ...git,
              };
            },
            env.lock,
          ),
        env.lock,
      );
    } catch (err) {
      if (!audited) {
        if (err instanceof ConflictError) {
          await env.auditQuietly({
            agent: ctx.agent,
            operation: ctx.operation,
            result: 'conflict',
            path: from.rel,
            noteId: err.current.meta?.id,
            hashBefore: err.currentHash,
            detail: `base ${err.baseHash.slice(0, 8)}; move refused, no conflict copy; to=${to.rel}`,
          });
        } else {
          await env.auditQuietly({
            agent: ctx.agent,
            operation: ctx.operation,
            result: 'error',
            path: from.rel,
            noteId: seen.noteId,
            hashBefore: seen.current?.hash,
            detail: `${auditDetail(err)}; to=${to.rel}`,
          });
        }
      }
      throw err;
    }
  };
}
