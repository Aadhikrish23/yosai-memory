/**
 * Claude Code: we never write `.claude.json` ourselves (a running Claude Code rewrites it). The official
 * `claude mcp` command does, run with `execFile` (never a shell, so paths with spaces or `&` stay single
 * arguments) and `CLAUDE_CONFIG_DIR` naming the account's folder. We only read the file: to back it up and
 * to see whether our entry is there. The command's output is never shown: it may quote config values.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CliError } from '../cli/types.js';
import { readConfigBytes } from './backup.js';
import { parseConfig } from './desktop.js';
import { sameEntry, SERVER_NAME, type ServerEntry } from './entry.js';

export const DEFAULT_DIR = 'default';
const TIMEOUT_MS = 60_000;

export interface ClaudeExe {
  file: string;
  preArgs: string[];
}

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  env[Object.keys(env).find((k) => k.toUpperCase() === name) ?? name];

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * `--claude <path>`, else `claude` in an absolute PATH folder (never the current folder). A `.js` file is run with
 * Node; `.cmd`/`.bat`/`.ps1` shims need a shell and are refused. Undefined when nothing is on PATH.
 */
export function findClaude(given: string | undefined, env: NodeJS.ProcessEnv): ClaudeExe | undefined {
  if (given !== undefined) {
    const file = path.resolve(given);
    if (!isFile(file)) throw new CliError('WIRE', `${file} is not a file`);
    const ext = path.extname(file).toLowerCase();
    if (['.cmd', '.bat', '.ps1'].includes(ext)) throw new CliError('WIRE', 'a .cmd, .bat or .ps1 file needs a shell: pass --claude with the path of claude.exe or of its cli.js');
    return ['.js', '.mjs', '.cjs'].includes(ext) ? { file: process.execPath, preArgs: [file] } : { file, preArgs: [] };
  }
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  for (const raw of (envValue(env, 'PATH') ?? '').split(path.delimiter)) {
    const dir = raw.replaceAll('"', '');
    if (path.isAbsolute(dir) && isFile(path.join(dir, name))) return { file: path.join(dir, name), preArgs: [] };
  }
  return undefined;
}

export interface CodeTarget {
  /** The folder given as `--config-dir`, absolute, or `default`. */
  configDir: string;
  /** The `.claude.json` that the command will change. */
  file: string;
}

export function codeTarget(given: string, env: NodeJS.ProcessEnv): CodeTarget {
  // An unset shell variable must not mean "the current folder".
  if (given.trim() === '') throw new CliError('WIRE', '--config-dir is empty: give the folder, or default');
  if (given === DEFAULT_DIR) {
    const home = envValue(env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME');
    if (home === undefined || !path.isAbsolute(home)) throw new CliError('WIRE', 'cannot find the home folder for --config-dir default');
    return { configDir: DEFAULT_DIR, file: path.join(home, '.claude.json') };
  }
  const dir = path.resolve(given);
  let isDir = false;
  try {
    isDir = fs.statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new CliError('WIRE', `${dir} is not an existing folder`);
  return { configDir: dir, file: path.join(dir, '.claude.json') };
}

export interface CodeState {
  content: Buffer | null;
  /** The user-scope `yosai-memory` entry. */
  entry: 'absent' | 'same' | 'different';
}

export function codeState(target: CodeTarget, wanted?: ServerEntry): CodeState {
  const content = readConfigBytes(target.file);
  if (content === null) return { content, entry: 'absent' };
  const { servers } = parseConfig(target.file, content);
  if (!Object.hasOwn(servers, SERVER_NAME)) return { content, entry: 'absent' };
  return { content, entry: wanted !== undefined && sameEntry(servers[SERVER_NAME], wanted) ? 'same' : 'different' };
}

const addJsonArgs = (value: unknown): string[] => ['mcp', 'add-json', '--scope', 'user', SERVER_NAME, JSON.stringify(value)];
export const addArgs = (entry: ServerEntry): string[] => addJsonArgs({ type: 'stdio', ...entry });
export const removeArgs = (): string[] => ['mcp', 'remove', '--scope', 'user', SERVER_NAME];

/** Runs one `claude mcp` command. Rejects with the exit code only. */
export function runClaude(exe: ClaudeExe, args: string[], target: CodeTarget, env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const childEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== 'CLAUDE_CONFIG_DIR'));
  if (target.configDir !== DEFAULT_DIR) childEnv.CLAUDE_CONFIG_DIR = target.configDir;
  const what = `claude ${args.slice(0, 2).join(' ')}`;
  return new Promise((resolve, reject) => {
    const child = execFile(exe.file, [...exe.preArgs, ...args], { env: childEnv, cwd, timeout: TIMEOUT_MS, windowsHide: true, shell: false }, (err) => {
      if (err === null) resolve();
      else reject(new CliError('WIRE', `${what} failed (${err.killed ? 'timed out' : `exit ${String(err.code ?? 'unknown')}`})`));
    });
    child.stdin?.end(); // never wait for input
  });
}

/** The `yosai-memory` entry as it stands in a Claude config file, or undefined. Never print it: env may hold keys. */
function entryIn(file: string): unknown {
  const bytes = readConfigBytes(file);
  return bytes === null ? undefined : parseConfig(file, bytes).servers[SERVER_NAME];
}

/**
 * After a failed replacement: puts the entry saved in `backup` back with the official CLI. Returns the sentence
 * that tells the owner whether it is back and, if not, how to recover it.
 */
export async function putBackEntry(exe: ClaudeExe, target: CodeTarget, backup: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string> {
  try {
    const old = entryIn(backup);
    if (old === undefined) throw new Error('no old entry in the backup');
    const now = entryIn(target.file);
    if (!isDeepStrictEqual(now, old)) {
      if (now !== undefined) await runClaude(exe, removeArgs(), target, env, cwd);
      await runClaude(exe, addJsonArgs(old), target, env, cwd);
    }
    if (isDeepStrictEqual(entryIn(target.file), old)) return 'The old entry is back; nothing else needs doing.';
  } catch {
    // the sentence below covers every failure
  }
  const dir = target.configDir === DEFAULT_DIR ? 'CLAUDE_CONFIG_DIR unset' : `CLAUDE_CONFIG_DIR=${target.configDir}`;
  return (
    `The old entry is NOT back. To recover it, open ${backup}, copy the value of mcpServers."${SERVER_NAME}" and run ` +
    `claude mcp add-json --scope user ${SERVER_NAME} <that value> (${dir}). Or run the wire command again to add the new entry.`
  );
}
