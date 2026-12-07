import fs from 'node:fs';
import path from 'node:path';
import { cleanLine } from '../security/clean-text.js';
import { PathSecurityError } from '../security/vault-path.js';
import { StorageError } from '../storage/errors.js';
import { runVaultGit } from './git.js';

/**
 * One commit that touched a note. Free text fields are cleaned (no control characters) and capped; none of it
 * is trusted: a commit message is data written by whoever committed.
 */
export interface CommitRecord {
  sha: string;
  author: string;
  /** Author date, strict ISO 8601. */
  date: string;
  subject: string;
  /** From the `Agent:` trailer (first one), when present. */
  agent?: string;
  /** From the `Operation:` trailer (first one), when present. */
  operation?: string;
}

export const MAX_LOG_LIMIT = 100;
const MAX_PATH_CHARS = 1000;
const LOG_TIMEOUT_MS = 15_000;
/** 100 commits with generous fields fit easily; a repository with absurd messages fails instead of stalling. */
const LOG_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_SUBJECT = 300;
const MAX_NAME = 100;

/** Separates records; a commit message cannot contain NUL, so `\x1e` + hash + NUL only starts a real record. */
const RECORD_START = /\u001e(?=[0-9a-f]{40,64}\u0000)/;
const FORMAT =
  '--format=%x1e%H%x00%an%x00%aI%x00%s%x00%(trailers:key=Agent,valueonly,unfold)%x00%(trailers:key=Operation,valueonly,unfold)%x00';

const RESERVED_SEGMENTS = new Set(['.git', '.obsidian', '_gateway-state']);

function refused(code: 'ABSOLUTE' | 'TRAVERSAL' | 'RESERVED' | 'INVALID_CHARS'): PathSecurityError {
  // Never echoes the path: it is caller input.
  return new PathSecurityError(code, 'not a clean vault-relative note path');
}

/**
 * A vault-relative, forward-slash note path as the vault stores it. Refused before git runs: empty, NUL or
 * other control characters, backslashes, absolute and drive paths, `.`/`..`/empty segments,
 * segments with a trailing dot or space (Windows reads them as another name), characters Windows refuses
 * in names (`: < > " | ? *`, which also covers pathspec magic and globs), the vault's reserved folders.
 * A leading `-` is fine: the path follows `--`, so git never reads it as an option.
 */
function checkLogPath(rel: unknown): string {
  if (typeof rel !== 'string' || rel === '' || rel.length > MAX_PATH_CHARS) throw refused('INVALID_CHARS');
  if (/[\u0000-\u001f\u007f\\:<>"|?*]/.test(rel)) throw refused('INVALID_CHARS');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) throw refused('ABSOLUTE');
  for (const segment of rel.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw refused('TRAVERSAL');
    if (/[. ]$/.test(segment)) throw refused('TRAVERSAL');
    if (RESERVED_SEGMENTS.has(segment.toLowerCase())) throw refused('RESERVED');
  }
  return rel;
}

function unavailable(): StorageError {
  // No cause and no git text: git's messages hold absolute paths.
  return new StorageError('READ_FAILED', 'the git history is unavailable');
}

async function hasGitEntry(vaultPath: string): Promise<boolean> {
  try {
    await fs.promises.lstat(path.join(vaultPath, '.git'));
    return true;
  } catch {
    return false;
  }
}

function firstLine(field: string, max: number): string {
  return cleanLine(field.trim().split('\n', 1)[0] ?? '', max);
}

/**
 * The gateway writes its subjects as `<operation>: <path>` (the path as it was at that commit). After a
 * rename that is an old name, which the history of the current path must not hand out: it is replaced by the
 * current path. Any other subject (a commit made by hand) is kept as it is.
 */
const GATEWAY_SUBJECT = /^([A-Za-z][\w:-]*): .+\.md$/;
function currentPathSubject(subject: string, currentPath: string): string {
  const m = GATEWAY_SUBJECT.exec(subject);
  return m ? cleanLine(`${m[1]}: ${currentPath}`, MAX_SUBJECT) : subject;
}

function parseRecords(stdout: string, currentPath: string): CommitRecord[] {
  const records: CommitRecord[] = [];
  for (const chunk of stdout.split(RECORD_START)) {
    if (chunk === '') continue;
    const fields = chunk.split('\u0000');
    // Six fields end in NUL each, so the split leaves one empty (line break only) field after the last NUL.
    if (fields.length !== 7) continue;
    const [sha, author, date, subject, agent, operation] = fields as [string, string, string, string, string, string, string];
    if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
    const record: CommitRecord = {
      sha,
      author: cleanLine(author, MAX_NAME),
      date: cleanLine(date, 40),
      subject: currentPathSubject(cleanLine(subject, MAX_SUBJECT), currentPath),
    };
    const agentValue = firstLine(agent, MAX_NAME);
    if (agentValue !== '') record.agent = agentValue;
    const operationValue = firstLine(operation, MAX_NAME);
    if (operationValue !== '') record.operation = operationValue;
    records.push(record);
  }
  return records;
}

/**
 * The commits that touched exactly `relPath`, newest first (at most `limit`, 1..100). `relPath` is a canonical
 * vault-relative path (see `checkLogPath`; refused with a PathSecurityError). A folder without its own `.git`,
 * a repository without commits (or one git cannot read) and an untracked path give `[]`; the history of a
 * parent repository is never used. Any other git failure, a timeout or oversized output is
 * `StorageError('READ_FAILED')` with a generic message and no cause, so git's text (which holds absolute
 * paths) never reaches a caller.
 *
 * The history does NOT cross renames or copies, on purpose: it runs `git log --no-renames` on the exact path.
 * `--follow` turns on copy detection against every file in the tree, so the length and content of the history
 * of a visible note would tell whether its text resembles a hidden note (private, secret, unmanaged), which is
 * an oracle for guessing hidden content. A renamed note's history therefore starts at the rename (the commit
 * that created the new name); the commits under the old name are not reachable through this function.
 *
 * Runs through `runVaultGit` (hooks off, location variables scrubbed, timeout and output cap), anchored to
 * the vault's own `.git` and work tree, with literal pathspecs and `--` before the path.
 *
 * A subject of the form `<operation>: <path>.md` (what the gateway writes) is reported with the current path;
 * any other subject (a commit made by hand) is returned verbatim apart from cleaning and the length cap. A
 * commit that touched several files (e.g. an Obsidian git plugin's "vault backup") has one subject for all of
 * them and may name files the caller cannot see.
 */
export async function gitLogForPath(vaultPath: string, relPath: string, limit: number): Promise<CommitRecord[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOG_LIMIT) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_LOG_LIMIT}`);
  }
  const rel = checkLogPath(relPath);
  if (!(await hasGitEntry(vaultPath))) return [];

  const anchor = ['--literal-pathspecs', `--git-dir=${path.join(vaultPath, '.git')}`, `--work-tree=${vaultPath}`];
  const run = (args: string[]): Promise<string> =>
    runVaultGit(vaultPath, [...anchor, ...args], { timeoutMs: LOG_TIMEOUT_MS, maxBuffer: LOG_MAX_BUFFER });

  try {
    await run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  } catch (err) {
    if ((err as { killed?: unknown } | undefined)?.killed === true) throw unavailable();
    return []; // no commits yet, or a .git that is not a usable repository
  }

  let stdout: string;
  try {
    stdout = await run([
      '-c',
      'i18n.logOutputEncoding=UTF-8',
      'log',
      // No rename or copy detection of any kind (see the doc comment of gitLogForPath).
      '--no-renames',
      '--no-color',
      '--no-show-signature',
      '--no-ext-diff',
      '--no-decorate',
      `--max-count=${limit}`,
      FORMAT,
      '--',
      rel,
    ]);
  } catch {
    throw unavailable();
  }
  return parseRecords(stdout, rel).slice(0, limit);
}
