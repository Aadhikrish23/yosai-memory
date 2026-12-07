import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { NOTE_TYPES } from '../schema/note.js';
import { resolveVaultPath } from '../security/vault-path.js';
import { VAULT_FOLDERS } from './layout.js';
import { folderReadme, metadataGuide, noteSchemaJson, noteTemplate } from './templates.js';

export interface InitReport {
  dryRun: boolean;
  /** Vault-relative paths (forward slashes). Folders end with `/`. In a dry run: what would be created. */
  created: string[];
  /** Files that already exist and were left alone. */
  skipped: string[];
  backupPath?: string;
}

/**
 * Thrown by `initVault` when something fails while it is writing (after the planning step). It says
 * what was already done, so the caller can report it: re-running is safe because only missing
 * things are created. The original error is `cause`.
 */
export class InitVaultError extends Error {
  /** Vault-relative paths created before the failure. Folders end with `/`. */
  readonly created: string[];
  /** Backup taken before the failure, if one was needed. */
  readonly backupPath?: string;

  constructor(message: string, opts: { cause: unknown; created: string[]; backupPath?: string }) {
    super(message, { cause: opts.cause });
    this.name = 'InitVaultError';
    this.created = opts.created;
    if (opts.backupPath !== undefined) this.backupPath = opts.backupPath;
  }
}

interface PlanEntry {
  /** Vault-relative path, forward slashes, no trailing slash. */
  rel: string;
  kind: 'dir' | 'file';
  content?: string;
}

const META_SUBFOLDERS = ['99-Meta/templates', '99-Meta/schemas'];

function buildPlan(): PlanEntry[] {
  const dirs = [...VAULT_FOLDERS, ...META_SUBFOLDERS].map((rel): PlanEntry => ({ rel, kind: 'dir' }));
  const files: PlanEntry[] = [
    ...VAULT_FOLDERS.map((f) => ({ rel: `${f}/README.md`, content: folderReadme(f) })),
    ...NOTE_TYPES.map((t) => ({ rel: `99-Meta/templates/${t}.md`, content: noteTemplate(t) })),
    { rel: '99-Meta/schemas/note-metadata.md', content: metadataGuide() },
    { rel: '99-Meta/schemas/note.schema.json', content: noteSchemaJson() },
  ].map((f): PlanEntry => ({ ...f, kind: 'file' }));
  return [...dirs, ...files];
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

async function statOrUndefined(abs: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(abs);
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}

async function vaultHasFiles(vaultPath: string): Promise<boolean> {
  const entries = await fs.promises.readdir(vaultPath, { recursive: true, withFileTypes: true });
  return entries.some((e) => e.isFile());
}

function backupStamp(now: Date): string {
  return now.toISOString().slice(0, 19).replace(/[-:]/g, '');
}

async function backupVault(cfg: Pick<Config, 'vaultPath' | 'statePath'>, now: Date): Promise<string> {
  const backups = path.join(cfg.statePath, 'backups');
  const dest = path.join(backups, `pre-init-${backupStamp(now)}`);
  await fs.promises.mkdir(backups, { recursive: true });
  try {
    // `cp` creates `dest` itself and, with errorOnExist, fails if it is already there.
    await fs.promises.cp(cfg.vaultPath, dest, { recursive: true, errorOnExist: true, force: false });
  } catch (err) {
    // Node's `cp` reports an existing destination as ERR_FS_CP_EEXIST; plain EEXIST is accepted too.
    const code = errCode(err);
    if (code === 'ERR_FS_CP_EEXIST' || code === 'EEXIST') throw new Error(`Backup folder already exists, refusing to overwrite: ${dest}`);
    throw err;
  }
  return dest;
}

/**
 * Create the standard folders, templates, schemas and READMEs in the vault. Only missing things
 * are created; existing files are never overwritten. With `apply: false` nothing is written.
 */
export async function initVault(
  cfg: Pick<Config, 'vaultPath' | 'statePath'>,
  opts: { apply: boolean; now?: () => Date },
): Promise<InitReport> {
  const toCreate: PlanEntry[] = [];
  const skipped: string[] = [];
  for (const entry of buildPlan()) {
    const existing = await statOrUndefined(await resolveVaultPath(cfg.vaultPath, entry.rel));
    if (entry.kind === 'dir') {
      if (!existing) toCreate.push(entry);
      else if (!existing.isDirectory()) throw new Error(`Expected a folder but found a file: ${entry.rel}`);
    } else if (existing) {
      skipped.push(entry.rel);
    } else {
      toCreate.push(entry);
    }
  }

  if (!opts.apply) {
    return {
      dryRun: true,
      created: toCreate.map((e) => (e.kind === 'dir' ? `${e.rel}/` : e.rel)),
      skipped,
    };
  }

  let backupPath: string | undefined;
  if (toCreate.length > 0 && (await vaultHasFiles(cfg.vaultPath))) {
    backupPath = await backupVault(cfg, (opts.now ?? (() => new Date()))());
  }

  const created: string[] = [];
  try {
    for (const entry of toCreate) {
      const abs = await resolveVaultPath(cfg.vaultPath, entry.rel);
      if (entry.kind === 'dir') {
        try {
          await fs.promises.mkdir(abs);
          created.push(`${entry.rel}/`);
        } catch (err) {
          if (errCode(err) !== 'EEXIST') throw err;
        }
      } else {
        try {
          await fs.promises.writeFile(abs, entry.content ?? '', { flag: 'wx' });
          created.push(entry.rel);
        } catch (err) {
          if (errCode(err) !== 'EEXIST') throw err;
          skipped.push(entry.rel);
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new InitVaultError(message, {
      cause: err,
      created,
      ...(backupPath !== undefined ? { backupPath } : {}),
    });
  }

  const report: InitReport = { dryRun: false, created, skipped };
  if (backupPath) report.backupPath = backupPath;
  return report;
}
