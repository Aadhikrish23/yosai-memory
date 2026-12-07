/**
 * `yosai wire desktop|code|restore`: owner only, dry run unless `--apply`. Output names files and shows our own
 * entry; no other value from a config file is ever printed. `--json` output keeps absolute paths on purpose
 * (they are the point of the command, and only the owner can run it).
 */
import { OpError } from '../ops/errors.js';
import { assertActorAllowed, loadRegistry } from '../registry/registry.js';
import { readBackup, readConfigBytes, sameContent, writeBackup, type BackupMeta } from '../wire/backup.js';
import { addArgs, codeState, codeTarget, findClaude, putBackEntry, removeArgs, runClaude, type ClaudeExe, type CodeTarget } from '../wire/code.js';
import { applyDesktop, planDesktop, removeIfUnchanged, replaceIfUnchanged } from '../wire/desktop.js';
import { serverEntry, SERVER_NAME, type ServerEntry } from '../wire/entry.js';
import { oneLine } from './format.js';
import { CliError, UsageError, type CliContext } from './types.js';

const DRY = 'Dry run: nothing was changed. Re-run with --apply.';
const NOT_FOUND = 'claude was not found on PATH: pass --claude <path to claude.exe>';

function report(ctx: CliContext, value: Record<string, unknown>, lines: string[]): number {
  ctx.io.stdout.write(ctx.json ? `${JSON.stringify(value)}\n` : `${lines.map(oneLine).join('\n')}\n`);
  return 0;
}

const entryLines = (entry: ServerEntry): string[] => [`Entry "${SERVER_NAME}":`, ...JSON.stringify(entry, null, 2).split('\n').map((l) => `  ${l}`)];

function wantedEntry(ctx: CliContext): ServerEntry {
  const agent = ctx.flags.values.get('agent')!;
  return serverEntry(ctx.cfg, assertActorAllowed(loadRegistry(ctx.cfg.statePath), agent), ctx.io.serverScript);
}

/** Each form takes its own options; anything else is a mistake worth stopping for. */
function checkOptions(ctx: CliContext, form: string, required: string[], optional: string[], positionals: number): void {
  if (ctx.args.length !== positionals) throw new UsageError(`wire ${form}: wrong number of arguments`);
  for (const name of required) if (!ctx.flags.values.has(name)) throw new UsageError(`wire ${form}: missing --${name}`);
  const allowed = new Set([...required, ...optional, 'apply']);
  for (const name of [...ctx.flags.values.keys(), ...ctx.flags.bools]) if (!allowed.has(name)) throw new UsageError(`wire ${form} does not take --${name}`);
}

async function desktop(ctx: CliContext): Promise<number> {
  checkOptions(ctx, 'desktop', ['config-file', 'agent'], [], 1);
  const entry = wantedEntry(ctx);
  const plan = planDesktop(ctx.flags.values.get('config-file')!, entry);
  const value = { target: plan.file, action: plan.action, entry };
  if (plan.action === 'none') {
    return report(ctx, { ...value, applied: false }, [`Target: ${plan.file}`, 'The entry is already set up; nothing to do.']);
  }
  const head = [`Target: ${plan.file}`, `Action: ${{ create: 'create the file with', add: 'add', replace: 'replace the existing' }[plan.action]} entry "${SERVER_NAME}"`, ...entryLines(entry)];
  if (!ctx.flags.bools.has('apply')) {
    const backup = plan.original === null ? 'Backup: the file does not exist; restore would remove it again' : 'Backup: the current file would be copied into the state folder (config-backups) first';
    return report(ctx, { ...value, applied: false }, [...head, backup, DRY]);
  }
  const backup = await applyDesktop(plan, ctx.cfg.statePath);
  return report(ctx, { ...value, applied: true, backup }, [...head, `Backup: ${backup}`, 'Done. Quit Claude Desktop completely and start it again.', `Undo: yosai wire restore "${backup}" --apply`]);
}

/** Runs the official CLI; any failure names the backup. */
async function changeCode(ctx: CliContext, exe: ClaudeExe, target: CodeTarget, steps: string[][], expect: 'present' | 'absent', backup: string): Promise<void> {
  try {
    for (const args of steps) await runClaude(exe, args, target, ctx.io.env, ctx.cfg.statePath);
    const after = codeState(target).entry === 'absent' ? 'absent' : 'present';
    if (after !== expect) throw new CliError('WIRE', `claude reported success but ${target.file} does not show the change`);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    throw new CliError(err.code, `${err.message}. The config from before is saved at ${backup}`);
  }
}

const commandLine = (target: CodeTarget, args: string[]): string =>
  `${target.configDir === 'default' ? '(CLAUDE_CONFIG_DIR unset)' : `CLAUDE_CONFIG_DIR=${target.configDir}`} claude ${args.join(' ')}`;

async function code(ctx: CliContext): Promise<number> {
  checkOptions(ctx, 'code', ['config-dir', 'agent'], ['claude', 'replace'], 1);
  const entry = wantedEntry(ctx);
  const target = codeTarget(ctx.flags.values.get('config-dir')!, ctx.io.env);
  const exe = findClaude(ctx.flags.values.get('claude'), ctx.io.env);
  const state = codeState(target, entry);
  const replace = ctx.flags.bools.has('replace');
  const value = { target: target.file, existing: state.entry, entry };
  if (state.entry !== 'absent' && !replace) {
    const what = state.entry === 'same' ? 'The entry is already set up' : `An entry "${SERVER_NAME}" already exists and differs (use --replace to overwrite it)`;
    return report(ctx, { ...value, applied: false }, [`Target: ${target.file}`, `${what}; nothing was changed.`]);
  }
  const steps = [...(state.entry === 'absent' ? [] : [removeArgs()]), addArgs(entry)];
  const head = [`Target: ${target.file}`, ...entryLines(entry), ...steps.map((s) => `Runs: ${commandLine(target, s)}`)];
  if (!ctx.flags.bools.has('apply')) {
    const backup = state.content === null ? 'Backup: there is no config file yet (that fact is recorded)' : 'Backup: the current .claude.json would be copied into the state folder (config-backups) first';
    return report(ctx, { ...value, applied: false }, [...head, backup, ...(exe === undefined ? [`Note: ${NOT_FOUND}`] : []), DRY]);
  }
  if (exe === undefined) throw new CliError('WIRE', NOT_FOUND);
  const backup = writeBackup(ctx.cfg.statePath, state.content, { kind: 'code', original: target.file, configDir: target.configDir });
  const replacing = state.entry !== 'absent';
  try {
    await changeCode(ctx, exe, target, steps, 'present', backup);
  } catch (err) {
    // The old entry may already be gone: put it back and say how that went.
    if (replacing) ctx.io.stderr.write(`${oneLine(await putBackEntry(exe, target, backup, ctx.io.env, ctx.cfg.statePath))}\n`);
    throw err;
  }
  const undo = `Undo: yosai wire restore "${backup}" --apply${replacing ? ' (removes the new entry; it does not bring the previous entry back, which is in the backup file)' : ''}`;
  return report(ctx, { ...value, applied: true, backup }, [...head, `Backup: ${backup}`, 'Done. Start a new Claude Code session to use it.', undo]);
}

async function restoreDesktop(ctx: CliContext, file: string, meta: BackupMeta, content: Buffer): Promise<number> {
  const current = readConfigBytes(meta.original);
  const wanted = meta.existed ? content : null;
  const value = { target: meta.original, restoredFrom: file };
  if (sameContent(current, wanted)) return report(ctx, { ...value, applied: false }, [`Target: ${meta.original}`, 'It is already as it was; nothing to do.']);
  const action = meta.existed ? `put back the copy from ${file}` : 'remove the file (it did not exist before wiring)';
  const head = [`Target: ${meta.original}`, `Action: ${action}`];
  if (!ctx.flags.bools.has('apply')) {
    return report(ctx, { ...value, applied: false }, [...head, 'The current file would be backed up first. Changes made to it since the backup are undone.', DRY]);
  }
  const backup = writeBackup(ctx.cfg.statePath, current, { kind: 'desktop', original: meta.original });
  if (wanted !== null) await replaceIfUnchanged(meta.original, current, wanted);
  else removeIfUnchanged(meta.original, current);
  return report(ctx, { ...value, applied: true, backup }, [...head, `Backup of the replaced file: ${backup}`, 'Done.']);
}

/** Only our entry is removed: copying a whole old `.claude.json` back would roll back unrelated session state. */
async function restoreCode(ctx: CliContext, file: string, meta: BackupMeta): Promise<number> {
  if (meta.configDir === undefined) throw new CliError('WIRE', `${file} has no usable .meta.json file`);
  const target = codeTarget(meta.configDir, ctx.io.env);
  const state = codeState(target);
  const value = { target: target.file, restoredFrom: file };
  const manual = `The full earlier file, for manual use only: ${file}`;
  if (state.entry === 'absent') return report(ctx, { ...value, applied: false }, [`Target: ${target.file}`, `No "${SERVER_NAME}" entry: nothing to remove.`, manual]);
  const head = [`Target: ${target.file}`, `Runs: ${commandLine(target, removeArgs())}`, manual];
  const exe = findClaude(ctx.flags.values.get('claude'), ctx.io.env);
  if (!ctx.flags.bools.has('apply')) return report(ctx, { ...value, applied: false }, [...head, ...(exe === undefined ? [`Note: ${NOT_FOUND}`] : []), DRY]);
  if (exe === undefined) throw new CliError('WIRE', NOT_FOUND);
  const backup = writeBackup(ctx.cfg.statePath, state.content, { kind: 'code', original: target.file, configDir: target.configDir });
  await changeCode(ctx, exe, target, [removeArgs()], 'absent', backup);
  return report(ctx, { ...value, applied: true, backup }, [...head, `Backup from just before removing: ${backup}`, 'Done.']);
}

async function restore(ctx: CliContext): Promise<number> {
  checkOptions(ctx, 'restore', [], ['claude'], 2);
  const { file, meta, content } = readBackup(ctx.cfg.statePath, ctx.args[1]!);
  return meta.kind === 'desktop' ? restoreDesktop(ctx, file, meta, content) : restoreCode(ctx, file, meta);
}

export async function wireCommand(ctx: CliContext): Promise<number> {
  if (ctx.actor !== 'owner') throw new OpError('POLICY_DENIED', 'not allowed');
  const form = ctx.args[0];
  if (form === 'desktop') return desktop(ctx);
  if (form === 'code') return code(ctx);
  if (form === 'restore') return restore(ctx);
  throw new UsageError('wire needs desktop, code or restore');
}
