/**
 * Claude Desktop: add or replace `mcpServers["yosai-memory"]` in `claude_desktop_config.json`, keeping every other
 * key, the BOM, the line endings and the indentation. The write is atomic and only happens if the file is still
 * what was read. Error messages never quote the file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CliError } from '../cli/types.js';
import { hasDuplicateKeys } from '../registry/registry.js';
import { atomicWriteFile } from '../storage/atomic.js';
import { readConfigBytes, sameContent, writeBackup } from './backup.js';
import { isPlainObject, sameEntry, SERVER_NAME, type ServerEntry } from './entry.js';

const BOM = String.fromCharCode(0xfeff);
export const DESKTOP_FILE = 'claude_desktop_config.json';

/** The only desktop file `wire` and `restore` act on (case-insensitive, as Windows file names are). */
export const isDesktopFile = (file: string): boolean => path.basename(file).toLowerCase() === DESKTOP_FILE;

/**
 * The setting (`a.b.0`) of the first number that a rewrite would change (`1.0`, `1e400`, very long integers),
 * or undefined. One pass over text that `JSON.parse` already accepted; the number itself is never returned.
 */
function lossyNumber(text: string): string | undefined {
  const stack: Array<{ array: boolean; key: string; index: number }> = [];
  let i = 0;
  let pending = '';
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      pending = text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const top = stack[stack.length - 1];
    if (c === '{' || c === '[') stack.push({ array: c === '[', key: '', index: 0 });
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ':' && top) top.key = JSON.parse(pending) as string;
    else if (c === ',' && top?.array) top.index++;
    else if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i + 1;
      while (j < text.length && '0123456789.eE+-'.includes(text[j]!)) j++;
      const token = text.slice(i, j);
      if (JSON.stringify(Number(token)) !== token) return stack.map((f) => (f.array ? String(f.index) : f.key)).join('.').slice(0, 200);
      i = j;
      continue;
    }
    i++;
  }
  return undefined;
}

export interface ParsedConfig {
  root: Record<string, unknown>;
  servers: Record<string, unknown>;
  bom: boolean;
  text: string;
}

/** Strict parse of a Claude config file; refuses anything that a rewrite could damage. */
export function parseConfig(file: string, bytes: Buffer): ParsedConfig {
  const refuse = (why: string): never => {
    throw new CliError('WIRE', `${file} ${why}; it was not changed`);
  };
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    refuse('is not valid UTF-8');
  }
  const bom = text.startsWith(BOM);
  if (bom) text = text.slice(1);
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    refuse('is not valid JSON');
  }
  if (!isPlainObject(root)) return refuse('does not contain a JSON object');
  const servers = Object.hasOwn(root, 'mcpServers') ? root.mcpServers : {};
  if (!isPlainObject(servers)) return refuse('has an "mcpServers" value that is not an object');
  return { root, servers, bom, text };
}

/** The indentation of the first indented line (linear). */
function indentOf(text: string): string {
  const start = text.indexOf('\n') + 1;
  let end = start;
  while (end < text.length && end - start < 10 && (text[end] === ' ' || text[end] === '\t')) end++;
  return start === 0 || end === start ? '  ' : text.slice(start, end);
}

function render(parsed: ParsedConfig | undefined, entry: ServerEntry): string {
  const root = parsed?.root ?? {};
  const servers = parsed?.servers ?? {};
  servers[SERVER_NAME] = entry;
  root.mcpServers = servers;
  const eol = parsed?.text.includes('\r\n') ? '\r\n' : '\n';
  // JSON.stringify escapes line breaks inside strings, so every '\n' here is layout.
  const json = JSON.stringify(root, null, parsed === undefined ? '  ' : indentOf(parsed.text)).replaceAll('\n', eol);
  const end = parsed === undefined || parsed.text.endsWith('\n') ? eol : '';
  return `${parsed?.bom ? BOM : ''}${json}${end}`;
}

export interface DesktopPlan {
  file: string;
  original: Buffer | null;
  action: 'create' | 'add' | 'replace' | 'none';
  next: string;
}

export function planDesktop(given: string, entry: ServerEntry): DesktopPlan {
  const file = path.resolve(given);
  if (given.trim() === '' || !isDesktopFile(file)) throw new CliError('WIRE', `--config-file must name a ${DESKTOP_FILE} file`);
  const original = readConfigBytes(file);
  if (original === null && !fs.existsSync(path.dirname(file))) throw new CliError('WIRE', `the folder of ${file} does not exist`);
  const parsed = original === null ? undefined : parseConfig(file, original);
  // A rewrite would silently drop all but one of two equal keys.
  if (parsed !== undefined && hasDuplicateKeys(parsed.text)) throw new CliError('WIRE', `${file} repeats a key; it was not changed`);
  let action: DesktopPlan['action'] = 'create';
  if (parsed !== undefined) {
    action = !Object.hasOwn(parsed.servers, SERVER_NAME) ? 'add' : sameEntry(parsed.servers[SERVER_NAME], entry) ? 'none' : 'replace';
  }
  const lossy = parsed === undefined || action === 'none' ? undefined : lossyNumber(parsed.text);
  if (lossy !== undefined) throw new CliError('WIRE', `${file} has a number in the setting "${lossy}" that a rewrite cannot keep exactly; it was not changed (add the entry by hand)`);
  return { file, original, action, next: action === 'none' ? '' : render(parsed, entry) };
}

/** Atomically writes `data`, aborting if the file no longer holds `expected`. */
export async function replaceIfUnchanged(file: string, expected: Buffer | null, data: string | Uint8Array): Promise<void> {
  try {
    await atomicWriteFile(file, data, {
      hooks: {
        beforeRename: () => {
          if (!sameContent(readConfigBytes(file), expected)) throw new CliError('WIRE', `${file} changed while it was being updated; it was not overwritten, try again`);
        },
      },
    });
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError('WIRE', `could not write ${file} (is Claude still running?); it was not changed`);
  }
}

/** Removes the file, unless it no longer holds `expected`. */
export function removeIfUnchanged(file: string, expected: Buffer | null): void {
  if (!sameContent(readConfigBytes(file), expected)) throw new CliError('WIRE', `${file} changed meanwhile; nothing was removed`);
  try {
    fs.rmSync(file);
  } catch {
    throw new CliError('WIRE', `could not remove ${file}`);
  }
}

/** Backs up, then writes. Returns the backup path. */
export async function applyDesktop(plan: DesktopPlan, statePath: string): Promise<string> {
  const backup = writeBackup(statePath, plan.original, { kind: 'desktop', original: plan.file });
  await replaceIfUnchanged(plan.file, plan.original, plan.next);
  return backup;
}
