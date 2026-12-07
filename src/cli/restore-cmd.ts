/** `yosai restore` and `yosai cleanup`: owner only, and neither changes anything without `--apply`. */
import fs from 'node:fs';
import path from 'node:path';
import { toWireError } from '../adapters/wire.js';
import { parseNote } from '../note/frontmatter.js';
import { OpError } from '../ops/errors.js';
import { createMemoryService } from '../ops/service.js';
import { listBackups } from '../storage/backup.js';
import { deadTempFiles, oldBackups } from '../storage/cleanup.js';
import { StorageError } from '../storage/errors.js';
import { sha256Hex } from '../storage/hash.js';
import { createVaultStore } from '../storage/vault-store.js';
import { jsonLine, oneLine, safe } from './format.js';
import { CliError, type CliContext } from './types.js';

const DIFF_LINES = 60;
const DEFAULT_KEEP = 20;

function ownerOnly(ctx: CliContext): void {
  if (ctx.actor !== 'owner') throw new OpError('POLICY_DENIED', 'not allowed');
}

function print(ctx: CliContext, value: unknown, lines: string[]): number {
  ctx.io.stdout.write(ctx.json ? jsonLine(value) : `${lines.join('\n')}\n`);
  return 0;
}

/** The changed middle of two texts: what restoring removes (`-`) and brings back (`+`). */
function changes(current: string, backup: string): string[] {
  const a = current.split(/\r?\n/);
  const b = backup.split(/\r?\n/);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const side = (lines: string[], mark: string): string[] => {
    const part = lines.slice(head, lines.length - tail);
    const shown = part.slice(0, DIFF_LINES).map((l) => `${mark} ${oneLine(safe(l))}`);
    return part.length > DIFF_LINES ? [...shown, `${mark} ... ${part.length - DIFF_LINES} more lines`] : shown;
  };
  return [`From line ${head + 1}:`, ...side(a, '-'), ...side(b, '+')];
}

/** Where the note with this id is now, or `undefined`. */
async function pathOfId(ctx: CliContext, id: string): Promise<string | undefined> {
  const svc = await createMemoryService(ctx.cfg);
  try {
    return (await svc.read({ actor: 'owner', ref: id })).note.path;
  } catch (err) {
    if (toWireError(err).code === 'NOT_FOUND') return undefined;
    throw err;
  } finally {
    await svc.close().catch(() => undefined);
  }
}

async function notePath(ctx: CliContext, ref: string): Promise<string> {
  if (!ref.startsWith('mem-')) return ref.replace(/\\/g, '/');
  const found = await pathOfId(ctx, ref);
  if (found === undefined) throw new CliError('NOT_FOUND', 'no note has that id; give its path instead');
  return found;
}

const idOf = (raw: string): string | undefined => {
  try {
    return parseNote(raw).meta.id;
  } catch {
    return undefined; // damaged: nothing to compare
  }
};

/** A restore brings back text of the same note, never a second copy of it and never over another note. */
async function refuseOtherNote(ctx: CliContext, rel: string, current: string | null, backup: string): Promise<void> {
  const id = idOf(backup);
  const now = current === null ? undefined : idOf(current);
  if (id === undefined || now === id) return;
  if (now !== undefined) throw new CliError('CONFLICT', 'a different note is at that path now; move it away first');
  const elsewhere = await pathOfId(ctx, id);
  if (elsewhere !== undefined && elsewhere.toLowerCase() !== rel.toLowerCase()) {
    throw new CliError('CONFLICT', `that note now lives at ${oneLine(elsewhere)}; restore does not make a second copy`);
  }
}

export async function restoreCommand(ctx: CliContext): Promise<number> {
  ownerOnly(ctx);
  const asked = await notePath(ctx, ctx.args[0]!);
  const versions = await listBackups(ctx.cfg.statePath, asked);
  if (versions.length === 0) throw new CliError('NOT_FOUND', 'there are no backups of that note');
  // the backup folder keeps the note's own spelling, which matters when the note itself is gone
  const filesRoot = fs.realpathSync.native(path.join(ctx.cfg.statePath, 'backups', 'files'));
  const rel = path.relative(filesRoot, fs.realpathSync.native(path.dirname(versions[0]!.path))).split(path.sep).join('/');

  const wanted = ctx.flags.values.get('version');
  if (wanted === undefined) {
    const rows = versions.map((v) => ({ version: v.hash8, takenAt: v.takenAt }));
    return print(ctx, { path: rel, versions: rows }, [
      `Backups of ${oneLine(rel)}, newest first:`,
      ...rows.map((r) => `${r.version}  ${r.takenAt}`),
      'To look at one: yosai restore <path> --version <version>',
    ]);
  }

  const version = versions.find((v) => v.hash8 === wanted.toLowerCase() || v.takenAt === wanted);
  if (version === undefined) throw new CliError('NOT_FOUND', 'no backup with that version');
  const bytes = await fs.promises.readFile(version.path);
  const raw = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  if (!sha256Hex(bytes).startsWith(version.hash8) || !Buffer.from(raw, 'utf8').equals(bytes)) {
    throw new CliError('INVALID_NOTE', 'that backup is damaged; pick another version');
  }

  const store = createVaultStore(ctx.cfg);
  let current: { raw: string; hash: string } | null = null;
  try {
    current = await store.readNote(rel);
  } catch (err) {
    if (!(err instanceof StorageError && err.code === 'NOT_FOUND')) throw err;
  }

  await refuseOtherNote(ctx, rel, current?.raw ?? null, raw);
  const apply = ctx.flags.bools.has('apply');
  const same = current?.hash === sha256Hex(bytes);
  const lines = same ? ['The note already matches that version.'] : changes(current?.raw ?? '', raw);
  if (apply && !same) {
    await store.restoreNote(rel, raw, current?.hash ?? null, { agent: 'owner', operation: 'restore' });
    lines.push(`Restored ${oneLine(rel)} to the version of ${version.takenAt}. The replaced text was backed up first.`);
  } else if (!same) {
    lines.push('Dry run: nothing was changed. Re-run with --apply.');
  }
  return print(ctx, { path: rel, version: version.hash8, applied: apply && !same, changes: lines }, lines);
}

export async function cleanupCommand(ctx: CliContext): Promise<number> {
  ownerOnly(ctx);
  const keep = Number(ctx.flags.values.get('keep') ?? DEFAULT_KEEP);
  if (keep < 1) throw new CliError('INVALID_INPUT', '--keep must be at least 1');
  const backups = await oldBackups(ctx.cfg.statePath, keep);
  const temps = await deadTempFiles(ctx.cfg.vaultPath);
  const apply = ctx.flags.bools.has('apply');
  if (apply) for (const file of [...backups, ...temps]) await fs.promises.rm(file, { force: true });
  return print(ctx, { applied: apply, keep, oldBackups: backups.length, tempFiles: temps.length }, [
    `Backups beyond the newest ${keep} of each note: ${backups.length}`,
    `Temp files left by a stopped writer: ${temps.length}`,
    apply ? 'Removed.' : 'Dry run: nothing was removed. Re-run with --apply.',
  ]);
}
