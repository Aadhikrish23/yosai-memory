/**
 * The folder policy override: `00-System/policy.yaml` can make a folder STRICTER for agents than the code
 * default (`FOLDER_POLICY`, access.ts), never looser, and never looser than the hard floor.
 *
 * - `parsePolicy(text)`: pure. Gates first (size <= 8 KB, <= 100 lines, text only), then a conservative
 *   prescreen (no flow collections, anchors, aliases, tags, block scalars, explicit keys, directives), then
 *   the `yaml` library (aliases off, unique keys, any error or warning refuses), then a check of the parsed
 *   document for tags and anchors, then a strict Zod schema `{version: 1, folders: {<VaultFolder>: <kind>}}`.
 *   Anything wrong gives the code defaults and a fixed reason code; the file's text is never echoed.
 * - `createPolicyProvider(vaultPath, opts)`: reads the file through the vault path guard (a directory, a
 *   junction, a symlink or a 00-System that points elsewhere gives the defaults), reads at most 8 KB + 1 byte,
 *   looks at the file's size and times at most once per `intervalMs` (default 1 s) and parses again only when
 *   they changed. A broken file is audited once (`policy-invalid`, no text); a missing file is the normal
 *   case and is not audited. The `yaml` parser has no time limit, hence the gates above (see classify.ts).
 * - An edit that makes the file invalid (typo, half-saved line, too large, not UTF-8...) or unreadable for a moment
 *   keeps the LAST GOOD policy in force (never looser than before) and is audited once. Only a file that is
 *   missing, or an invalid one when no good policy was ever loaded (start-up), gives the code defaults. A read
 *   error at start-up, when there is nothing to keep, is retried on the next call instead of waiting a full
 *   interval.
 * - An override file is only ever read, never written, by the gateway. Agents cannot edit it: `00-System` is
 *   read-only for them and every note path ends in `.md`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isAlias, isNode, parseDocument, visit } from 'yaml';
import { z } from 'zod';
import { bounded } from '../note/bounded.js';
import { PathSecurityError, resolveVaultPath } from '../security/vault-path.js';
import type { AuditLog } from '../storage/audit.js';
import { VAULT_FOLDERS, type VaultFolder } from '../vault/layout.js';
import { FOLDER_POLICY, HARD_FLOOR, type FolderPolicyKind, type FolderPolicyMap } from './access.js';

export { HARD_FLOOR } from './access.js';

export const POLICY_FILE = '00-System/policy.yaml';
export const MAX_POLICY_BYTES = 8 * 1024;
export const MAX_POLICY_LINES = 100;
export const DEFAULT_POLICY_CHECK_MS = 1_000;

/** From the loosest to the strictest. */
export const POLICY_KIND_ORDER = ['auto', 'own-folder', 'append-only', 'approval', 'read-only', 'gateway-only'] as const satisfies readonly FolderPolicyKind[];

export type PolicyInvalidReason =
  | 'too-large'
  | 'too-many-lines'
  | 'not-text'
  | 'unsupported-syntax'
  | 'invalid-yaml'
  | 'invalid-schema'
  | 'unsafe-path'
  | 'not-a-file'
  | 'unreadable';

export interface ParsedPolicy {
  /** Every vault folder, effective kind. The code defaults when the text was refused. */
  policy: FolderPolicyMap;
  /** Fixed sentences (folder names and kinds only, never file text). */
  warnings: string[];
  /** Why the whole file was refused, or null. */
  invalid: PolicyInvalidReason | null;
}

const rank = (k: FolderPolicyKind): number => POLICY_KIND_ORDER.indexOf(k);

function strictest(...kinds: FolderPolicyKind[]): FolderPolicyKind {
  return kinds.reduce((a, b) => (rank(b) > rank(a) ? b : a));
}

const DEFAULTS: FolderPolicyMap = Object.freeze(
  Object.fromEntries(VAULT_FOLDERS.map((f) => [f, strictest(FOLDER_POLICY[f], HARD_FLOOR[f])])) as Record<VaultFolder, FolderPolicyKind>,
);

const KindSchema = z.enum(POLICY_KIND_ORDER);
const FoldersSchema = z.strictObject(
  Object.fromEntries(VAULT_FOLDERS.map((f) => [f, KindSchema.optional()])) as Record<VaultFolder, z.ZodOptional<typeof KindSchema>>,
);
const PolicyFileSchema = z.strictObject({ version: z.literal(1), folders: FoldersSchema });

function refused(reason: PolicyInvalidReason): ParsedPolicy {
  return { policy: DEFAULTS, warnings: [`policy file ignored (${reason}); the built-in rules apply`], invalid: reason };
}

// Control characters other than tab and line breaks, DEL, C1, line/paragraph separators, non-characters.
const BAD_TEXT = new RegExp('[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\ufffe\uffff]');
/** Characters that start flow collections, anchors, aliases, tags, block scalars, directives. Linear scan. */
const UNSUPPORTED = /[[\]{}&*!|>%@`]/;

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i++;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

/** Number of lines, counting `\r\n`, `\n` and a lone `\r` as one break each; a final break adds no line. */
function countLines(text: string): number {
  let breaks = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) breaks++;
    else if (c === 13) {
      breaks++;
      if (text.charCodeAt(i + 1) === 10) i++;
    }
  }
  const last = text.charCodeAt(text.length - 1);
  return text.length === 0 ? 0 : last === 10 || last === 13 ? breaks : breaks + 1;
}

/** The part of a line before a comment (a `#` at the start or after a blank). Conservative, see parsePolicy. */
function codePart(line: string): string {
  if (line.trimStart().startsWith('#')) return '';
  const m = /[ \t]#/.exec(line);
  return m ? line.slice(0, m.index) : line;
}

function prescreen(text: string): boolean {
  for (const line of text.split(/\r\n|\r|\n/)) {
    const code = codePart(line);
    if (UNSUPPORTED.test(code)) return false;
    const t = code.trimStart();
    if (t === '?' || t.startsWith('? ') || t.startsWith('?\t')) return false;
  }
  return true;
}

/**
 * Parses and checks a policy file's text. Never throws. A refused text gives the defaults, `invalid` set and one
 * fixed warning. Looser-than-allowed values are ignored with one warning each.
 */
export function parsePolicy(text: string): ParsedPolicy {
  if (typeof text !== 'string') return refused('not-text');
  if (text.length > MAX_POLICY_BYTES || Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) return refused('too-large');
  const body = text.startsWith('﻿') ? text.slice(1) : text;
  if (hasLoneSurrogate(body) || BAD_TEXT.test(body)) return refused('not-text');
  if (countLines(body) > MAX_POLICY_LINES) return refused('too-many-lines');
  if (!prescreen(body)) return refused('unsupported-syntax');

  let json: unknown;
  try {
    const doc = bounded(() => parseDocument(body, { uniqueKeys: true, strict: true, prettyErrors: false }));
    if (doc.errors.length > 0 || doc.warnings.length > 0) return refused('invalid-yaml');
    let hostile = false;
    visit(doc, (_key, node) => {
      if (isAlias(node) || (isNode(node) && (node.anchor !== undefined || node.tag !== undefined))) {
        hostile = true;
        return visit.BREAK;
      }
      return undefined;
    });
    if (hostile) return refused('unsupported-syntax');
    json = bounded(() => doc.toJS({ maxAliasCount: 0 }) as unknown);
  } catch {
    return refused('invalid-yaml'); // includes a stack overflow on absurd nesting
  }

  const parsed = PolicyFileSchema.safeParse(json);
  if (!parsed.success) return refused('invalid-schema');

  const effective: Record<string, FolderPolicyKind> = {};
  const warnings: string[] = [];
  for (const folder of VAULT_FOLDERS) {
    const floor = strictest(FOLDER_POLICY[folder], HARD_FLOOR[folder]);
    const wanted = parsed.data.folders[folder];
    if (wanted === undefined) {
      effective[folder] = floor;
    } else if (rank(wanted) < rank(floor)) {
      effective[folder] = floor;
      warnings.push(`${folder}: '${wanted}' is looser than the built-in '${floor}' and was ignored`);
    } else {
      effective[folder] = wanted;
    }
  }
  return { policy: Object.freeze(effective), warnings, invalid: null };
}

export interface PolicyProvider {
  /** The effective policy now (re-checked at most once per interval). Never rejects. */
  current(): Promise<FolderPolicyMap>;
  /** Warnings of the last load (ignored loosening attempts, or the reason a file was refused and what applies). */
  warnings(): readonly string[];
  /** Counters, for tests: file checks and parses done so far. */
  stats(): { checks: number; parses: number };
}

export interface PolicyProviderOptions {
  audit?: AuditLog;
  /** Minimum time between two looks at the file. Default 1000 ms; 0 = every call. */
  intervalMs?: number;
}

type Probe =
  | { kind: 'missing' }
  | { kind: 'invalid'; reason: PolicyInvalidReason; sig: string }
  | { kind: 'transient' }
  | { kind: 'unchanged' }
  | { kind: 'ok'; sig: string; parsed: ParsedPolicy };

const isMissing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** Reads at most MAX_POLICY_BYTES + 1 bytes from an open file. */
async function readBounded(fh: fs.promises.FileHandle): Promise<Buffer> {
  const buf = Buffer.alloc(MAX_POLICY_BYTES + 1);
  let total = 0;
  while (total < buf.length) {
    const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buf.subarray(0, total);
}

export function createPolicyProvider(vaultPath: string, opts: PolicyProviderOptions = {}): PolicyProvider {
  const intervalMs = opts.intervalMs ?? DEFAULT_POLICY_CHECK_MS;
  const stats = { checks: 0, parses: 0 };
  let policy: FolderPolicyMap = DEFAULTS;
  let warnings: readonly string[] = [];
  let hasGood = false; // `policy` comes from a file that parsed: an invalid or unreadable edit keeps it
  let lastSig: string | null = null; // signature of the last definitive outcome
  let lastCheckAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<void> | null = null;
  let auditedKey: string | null = null;

  async function audit(key: string): Promise<void> {
    if (auditedKey === key || !opts.audit) return;
    auditedKey = key;
    try {
      await opts.audit.append({ agent: 'gateway', operation: 'policy_load', result: 'error', path: POLICY_FILE, detail: 'policy-invalid' });
    } catch {
      // An audit failure must not break an operation.
    }
  }

  async function probe(): Promise<Probe> {
    let realRoot: string;
    let abs: string;
    try {
      realRoot = await fs.promises.realpath(vaultPath);
      abs = await resolveVaultPath(vaultPath, POLICY_FILE);
    } catch (err) {
      if (err instanceof PathSecurityError) return { kind: 'invalid', reason: 'unsafe-path', sig: 'unsafe-path' };
      return { kind: 'transient' };
    }
    // The file must be exactly 00-System/policy.yaml: no link inside the vault may redirect it either.
    const rel = path.relative(realRoot, abs).split(path.sep).join('/');
    if (rel.toLowerCase() !== POLICY_FILE.toLowerCase()) return { kind: 'invalid', reason: 'unsafe-path', sig: 'unsafe-path' };

    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(abs);
    } catch (err) {
      return isMissing(err) ? { kind: 'missing' } : { kind: 'transient' };
    }
    if (st.isSymbolicLink()) return { kind: 'invalid', reason: 'unsafe-path', sig: 'link' };
    if (!st.isFile()) return { kind: 'invalid', reason: 'not-a-file', sig: 'not-a-file' };
    const sig = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
    if (sig === lastSig) return { kind: 'unchanged' };
    if (st.size > MAX_POLICY_BYTES) return { kind: 'invalid', reason: 'too-large', sig };

    let fh: fs.promises.FileHandle | undefined;
    let bytes: Buffer;
    try {
      fh = await fs.promises.open(abs, 'r');
      const fst = await fh.stat();
      if (!fst.isFile() || fst.ino !== st.ino) return { kind: 'invalid', reason: 'unsafe-path', sig };
      bytes = await readBounded(fh);
    } catch (err) {
      return isMissing(err) ? { kind: 'missing' } : { kind: 'transient' };
    } finally {
      await fh?.close().catch(() => undefined);
    }
    if (bytes.length > MAX_POLICY_BYTES) return { kind: 'invalid', reason: 'too-large', sig };
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); // strips a UTF-8 BOM; UTF-16 fails
    } catch {
      return { kind: 'invalid', reason: 'not-text', sig };
    }
    stats.parses++;
    const parsed = parsePolicy(text);
    return parsed.invalid ? { kind: 'invalid', reason: parsed.invalid, sig } : { kind: 'ok', sig, parsed };
  }

  async function check(): Promise<void> {
    stats.checks++;
    let result: Probe;
    try {
      result = await probe();
    } catch {
      result = { kind: 'transient' };
    }
    switch (result.kind) {
      case 'missing':
        policy = DEFAULTS;
        warnings = [];
        hasGood = false;
        lastSig = null;
        auditedKey = null;
        return;
      case 'transient':
        // Cannot look right now (file busy, no rights): keep what we had (never looser than before) and retry.
        // With nothing good to keep yet (start-up) do not let the defaults stand for a whole interval: look again
        // on the next call.
        if (!hasGood) lastCheckAt = Number.NEGATIVE_INFINITY;
        await audit('transient');
        return;
      case 'invalid':
        // A broken edit must not undo stricter rules that were in force: keep the last good policy if there is one.
        if (hasGood) {
          warnings = [`policy file ignored (${result.reason}); the previous rules stay in force`];
        } else {
          policy = DEFAULTS;
          warnings = [`policy file ignored (${result.reason}); the built-in rules apply`];
        }
        lastSig = result.sig;
        await audit(`${result.reason}:${result.sig}`);
        return;
      case 'unchanged':
        return;
      case 'ok':
        policy = result.parsed.policy;
        warnings = result.parsed.warnings;
        hasGood = true;
        lastSig = result.sig;
        auditedKey = null;
    }
  }

  return {
    async current() {
      if (inflight) {
        await inflight;
        return policy;
      }
      const now = performance.now();
      if (now - lastCheckAt >= intervalMs) {
        lastCheckAt = now;
        const run = check().finally(() => {
          if (inflight === run) inflight = null;
        });
        inflight = run;
        await run;
      }
      return policy;
    },
    warnings: () => warnings,
    stats: () => ({ ...stats }),
  };
}
