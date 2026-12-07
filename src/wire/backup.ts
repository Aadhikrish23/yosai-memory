/**
 * Backups of Claude config files before `wire` changes them: `<statePath>/config-backups/<timestamp>-<kind>-<n>.json`
 * (exact bytes) plus `<same name>.meta.json`. A `.claude.json` holds account tokens, so backups live only in the
 * state folder and their content is never printed.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CliError } from '../cli/types.js';

export const BACKUP_DIR = 'config-backups';
const MAX_CONFIG_BYTES = 50 * 1024 * 1024;

const MetaSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(['desktop', 'code']),
  original: z.string().min(1),
  existed: z.boolean(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Claude Code only: the config folder, or `default`. */
  configDir: z.string().min(1).optional(),
});

export type BackupMeta = z.infer<typeof MetaSchema>;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** The bytes of a config file, or null when there is none. Links and other non-files are refused. */
export function readConfigBytes(file: string): Buffer | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new CliError('WIRE', `cannot inspect ${file}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new CliError('WIRE', `${file} is not a regular file (links are not followed)`);
  if (st.size > MAX_CONFIG_BYTES) throw new CliError('WIRE', `${file} is too large to be a config file`);
  try {
    return fs.readFileSync(file);
  } catch {
    throw new CliError('WIRE', `cannot read ${file}`);
  }
}

export function sameContent(a: Buffer | null, b: Buffer | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}

/** Writes the backup pair and returns the path of the `.json` copy. Never overwrites an older backup. */
export function writeBackup(statePath: string, content: Buffer | null, info: Omit<BackupMeta, 'version' | 'existed' | 'sha256'>): string {
  const dir = path.join(statePath, BACKUP_DIR);
  const data = content ?? Buffer.alloc(0);
  const meta: BackupMeta = { version: 1, ...info, existed: content !== null, sha256: sha256(data) };
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (let n = 1; n <= 100; n++) {
      const file = path.join(dir, `${stamp}-${info.kind}-${n}.json`);
      try {
        fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600, flush: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      fs.writeFileSync(metaPath(file), `${JSON.stringify(meta, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true });
      return file;
    }
  } catch {
    // one message for every failure, below
  }
  throw new CliError('WIRE', `could not write a backup in ${dir}; nothing was changed`);
}

const metaPath = (backup: string): string => `${backup.slice(0, -'.json'.length)}.meta.json`;

const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** Reads one of our backups: it must be in the backup folder, have valid metadata and be unaltered. */
export function readBackup(statePath: string, given: string): { file: string; meta: BackupMeta; content: Buffer } {
  const file = path.resolve(given);
  const refuse = (why: string): never => {
    throw new CliError('WIRE', `${file} ${why}`);
  };
  let inFolder = false;
  try {
    inFolder = fold(fs.realpathSync.native(path.dirname(file))) === fold(fs.realpathSync.native(path.join(statePath, BACKUP_DIR)));
  } catch {
    inFolder = false;
  }
  if (!inFolder || !file.endsWith('.json') || file.endsWith('.meta.json')) refuse(`is not a backup in ${path.join(statePath, BACKUP_DIR)}`);
  const content = readConfigBytes(file) ?? refuse('does not exist');
  let meta: BackupMeta | undefined;
  try {
    meta = MetaSchema.parse(JSON.parse(fs.readFileSync(metaPath(file), 'utf8')));
  } catch {
    meta = undefined;
  }
  if (meta === undefined || !path.isAbsolute(meta.original)) return refuse('has no usable .meta.json file');
  // A restore writes to (or deletes) this file: only the two files `wire` itself ever changes.
  const expected = meta.kind === 'desktop' ? 'claude_desktop_config.json' : '.claude.json';
  if (path.basename(meta.original).toLowerCase() !== expected) refuse(`has a .meta.json that does not name a ${expected} file`);
  if (sha256(content) !== meta.sha256) refuse('was altered after it was written (checksum mismatch)');
  return { file, meta, content };
}
