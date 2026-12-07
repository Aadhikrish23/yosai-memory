/**
 * What may be thrown away: backups beyond the newest `keep` of each note, and temp files left in the vault by a
 * writer that died. Only names this program makes are ever picked; links and folders are never followed or removed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listBackups } from './backup.js';

/** `.<name>.<pid>-<12 hex>.yosai-tmp`, as `atomicWriteFile` names them. */
const TEMP_RE = /^\..*\.(\d+)-[0-9a-f]{12}\.yosai-tmp$/;

async function walk(dir: string, onDir: (dir: string, files: string[]) => Promise<void>): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  await onDir(dir, entries.filter((e) => e.isFile()).map((e) => e.name));
  for (const e of entries) {
    if (e.isDirectory() && e.name !== '.git') await walk(path.join(dir, e.name), onDir);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Absolute paths of the backups older than the newest `keep` of their note. */
export async function oldBackups(statePath: string, keep: number): Promise<string[]> {
  const root = path.resolve(statePath, 'backups', 'files');
  const out: string[] = [];
  await walk(root, async (dir, files) => {
    if (dir === root || !files.some((f) => f.endsWith('.bak'))) return;
    const rel = path.relative(root, dir).split(path.sep).join('/');
    out.push(...(await listBackups(statePath, rel)).slice(keep).map((v) => v.path));
  });
  return out;
}

export async function deadTempFiles(vaultPath: string): Promise<string[]> {
  const out: string[] = [];
  await walk(path.resolve(vaultPath), async (dir, files) => {
    for (const f of files) {
      const pid = TEMP_RE.exec(f)?.[1];
      if (pid !== undefined && !isAlive(Number(pid))) out.push(path.join(dir, f));
    }
  });
  return out;
}
