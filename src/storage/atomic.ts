import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StorageError } from './errors.js';

export interface AtomicWriteOptions {
  /** `beforeRename` runs before every rename attempt (the first and each retry); a throw aborts the write. */
  hooks?: { beforeRename?: () => Promise<void> | void };
  /** Retries after the first rename attempt when the target is held open. Default 5. */
  retries?: number;
  /** Delay before the first retry in ms; doubles on each further retry. Default 40. */
  retryDelayMs?: number;
  /** Test seam for simulating EBUSY/EPERM on the final rename. */
  renameImpl?: typeof fs.promises.rename;
}

/** Error codes Windows produces when another program has the file open. */
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function isRetryable(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && RETRYABLE_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Creates the temp file exclusively, writes `data`, fsyncs and closes it (always). */
async function writeTempFile(tmpPath: string, data: string | Uint8Array): Promise<void> {
  const handle = await fs.promises.open(tmpPath, 'wx');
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
  if (failure) throw failure.error;
}

/**
 * Writes `data` (a string as UTF-8, or bytes; byte-exact) to `absPath` atomically: temp file in the same
 * directory, fsync, then rename over the target. The parent directory must exist.
 * On any failure the temp file is removed and the target is left untouched.
 */
export async function atomicWriteFile(
  absPath: string,
  data: string | Uint8Array,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  const retries = opts.retries ?? 5;
  const baseDelay = opts.retryDelayMs ?? 40;
  const rename = opts.renameImpl ?? fs.promises.rename;
  const tmpPath = path.join(
    path.dirname(absPath),
    `.${path.basename(absPath)}.${process.pid}-${randomBytes(6).toString('hex')}.yosai-tmp`,
  );

  let tmpMayExist = true;
  try {
    try {
      await writeTempFile(tmpPath, data);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') tmpMayExist = false; // not ours
      throw new StorageError('WRITE_FAILED', `Could not write "${absPath}": ${errorText(cause)}`, { cause });
    }

    for (let attempt = 0; ; attempt++) {
      // Before EVERY attempt, retries included: the hook may re-check the target (and throw to abort).
      await opts.hooks?.beforeRename?.();
      try {
        await rename(tmpPath, absPath);
        return;
      } catch (cause) {
        if (!isRetryable(cause)) {
          throw new StorageError('WRITE_FAILED', `Could not write "${absPath}": ${errorText(cause)}`, {
            cause,
          });
        }
        if (attempt >= retries) {
          throw new StorageError(
            'WRITE_FAILED',
            `Could not replace "${absPath}" after ${attempt + 1} attempts: another program ` +
              `(for example Obsidian or antivirus software) may have the file open.`,
            { cause },
          );
        }
        await sleep(baseDelay * 2 ** attempt);
      }
    }
  } catch (error) {
    if (tmpMayExist) {
      // maxRetries covers a scanner briefly holding the temp file on Windows; a missing file is fine.
      await fs.promises.rm(tmpPath, { force: true, maxRetries: 5, retryDelay: 20 }).catch(() => undefined);
    }
    throw error;
  }
}
