/**
 * The `yosai` commands. Each one calls the memory service directly as the CLI's actor (the owner unless
 * `--as <agent>` was given); the service decides what that actor may do, the CLI never special-cases
 * a refusal. Output is plain text, or one JSON document with `--json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createFtsProvider } from '../search/fts.js';
import { OpError } from '../ops/errors.js';
import type { ApproveResult, Findings, MemoryService, SupersedeInfo } from '../ops/service.js';
import { defaultRegistryJson, loadRegistry, REGISTRY_FILE } from '../registry/registry.js';
import {
  formatApproved,
  formatContext,
  formatFindings,
  formatHistory,
  formatPending,
  formatSearch,
  formatSupersede,
  HASH_PREFIX,
  jsonLine,
  oneLine,
  safe,
} from './format.js';
import { importCommand } from './import-cmd.js';
import { mirrorCommand } from './mirror-cmd.js';
import { cleanupCommand, restoreCommand } from './restore-cmd.js';
import { wireCommand } from './wire-cmd.js';
import { CliError, UsageError, type CliContext, type CommandDef } from './types.js';

export { CliError, UsageError, type CliContext, type CliIo, type CommandDef, type FlagSpec, type ParsedFlags } from './types.js';

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_CONFIRM = 3;
/** The service refuses a non-owner approve/reject before it looks at the hash; any well-formed value will do. */
const PLACEHOLDER_HASH = '0'.repeat(64);
const MAX_BODY_FILE_BYTES = 1024 * 1024;
const CONFIRM_NEEDED = 'confirmation needed: answer on a terminal, or re-run with --yes (optionally --hash PREFIX) to approve; nothing was changed\n';

function say(ctx: CliContext, lines: string[]): void {
  ctx.io.stdout.write(`${lines.join('\n')}\n`);
}

/** Prints the JSON document with `--json`, the lines otherwise. */
function emit(ctx: CliContext, value: unknown, lines: string[]): number {
  if (ctx.json) ctx.io.stdout.write(jsonLine(value));
  else say(ctx, lines);
  return EXIT_OK;
}

function service(ctx: CliContext): MemoryService {
  if (ctx.svc === undefined) throw new CliError('INTERNAL', 'internal error');
  return ctx.svc;
}

function text(ctx: CliContext): string {
  return ctx.args.join(' ');
}

function flag(ctx: CliContext, name: string): string | undefined {
  return ctx.flags.values.get(name);
}

function requiredFlag(ctx: CliContext, name: string): string {
  const v = flag(ctx, name);
  if (v === undefined) throw new UsageError(`missing --${name}`);
  return v;
}

export function isWholeNumber(v: string): boolean {
  return v.length > 0 && v.length <= 9 && [...v].every((c) => c >= '0' && c <= '9');
}

function intFlag(ctx: CliContext, name: string): number | undefined {
  const v = flag(ctx, name);
  if (v === undefined) return undefined;
  if (!isWholeNumber(v)) {
    throw new UsageError(`--${name} must be a whole number`);
  }
  return Number(v);
}

function has(ctx: CliContext, name: string): boolean {
  return ctx.flags.bools.has(name);
}

function listFlag(ctx: CliContext, name: string): string[] | undefined {
  return ctx.flags.lists.get(name);
}

/** Only the keys that were given, so strict service schemas never see an `undefined` key. */
function defined<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Linear on purpose: a regex such as "newlines then end" is quadratic on a body made of newlines. */
function trimTrailingNewlines(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '\n') end--;
  return s.slice(0, end);
}

function readStdinText(stdin: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stdin.on('data', (c: Buffer | string) => {
      const b = typeof c === 'string' ? Buffer.from(c) : c;
      size += b.length;
      if (size > MAX_BODY_FILE_BYTES) {
        stdin.destroy();
        reject(new CliError('INVALID_INPUT', 'the body is too large'));
        return;
      }
      chunks.push(b);
    });
    stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stdin.on('error', () => reject(new CliError('INVALID_INPUT', 'cannot read the body')));
  });
}

/** `--body <text>` or `--body-file <file>` (`-` reads standard input); never both. */
async function bodyOption(ctx: CliContext): Promise<string> {
  const inline = flag(ctx, 'body');
  const file = flag(ctx, 'body-file');
  if (inline !== undefined && file !== undefined) throw new UsageError('use either --body or --body-file, not both');
  if (inline !== undefined) return inline;
  if (file === undefined) throw new UsageError('missing --body or --body-file');
  if (file === '-') return readStdinText(ctx.io.stdin);
  try {
    if (fs.statSync(file).size > MAX_BODY_FILE_BYTES) throw new CliError('INVALID_INPUT', 'the body file is too large');
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError('INVALID_INPUT', 'cannot read the body file');
  }
}

// ---------------------------------------------------------------- commands

async function search(ctx: CliContext): Promise<number> {
  const type = flag(ctx, 'type');
  const status = flag(ctx, 'status');
  const filters = defined({
    types: type === undefined ? undefined : [type],
    statuses: status === undefined ? undefined : [status],
    tags: listFlag(ctx, 'tag'),
  });
  const r = await service(ctx).search(
    defined({
      actor: ctx.actor,
      query: text(ctx),
      filters: Object.keys(filters).length > 0 ? filters : undefined,
      limit: intFlag(ctx, 'limit'),
      offset: intFlag(ctx, 'offset'),
    }) as Parameters<MemoryService['search']>[0],
  );
  return emit(ctx, r, formatSearch(r));
}

async function read(ctx: CliContext): Promise<number> {
  const { note, indexed } = await service(ctx).read({ actor: ctx.actor, ref: text(ctx) });
  if (ctx.json) {
    ctx.io.stdout.write(jsonLine({ path: note.path, hash: note.hash, meta: note.meta, metaError: note.metaError, body: note.body, indexed }));
    return EXIT_OK;
  }
  if (has(ctx, 'raw')) {
    // Piped output is the exact file text; on a terminal control characters are neutralised.
    ctx.io.stdout.write(ctx.io.isTTY ? safe(note.raw) : note.raw);
    return EXIT_OK;
  }
  const m = note.meta;
  const lines = [m === null ? oneLine(note.path) : oneLine(m.title), `path: ${oneLine(note.path)}`, `hash: ${note.hash}`];
  if (m !== null) {
    lines.push(`id: ${m.id}`, `type: ${m.type}  status: ${m.status}  tier: ${m.tier}  sensitivity: ${m.sensitivity ?? 'normal'}`);
    lines.push(`created_by: ${m.created_by}  updated: ${m.updated}`);
    if (m.tags.length > 0) lines.push(`tags: ${m.tags.map(oneLine).join(', ')}`);
  } else {
    lines.push('(no valid Yosai metadata)');
  }
  lines.push('----', safe(trimTrailingNewlines(note.body)));
  say(ctx, lines);
  return EXIT_OK;
}

function createdLines(r: { created: true; id: string; path: string } | { created: false; duplicateOf: { id: string | null; path: string } }): string[] {
  if (r.created) return [`Created: ${oneLine(r.path)} (${r.id})`];
  const d = r.duplicateOf;
  return [`Not created: an identical note exists: ${oneLine(d.path)}${d.id === null ? '' : ` (${d.id})`}`, 'Use --force to create it anyway.'];
}

async function capture(ctx: CliContext): Promise<number> {
  const r = await service(ctx).capture(
    defined({ actor: ctx.actor, text: text(ctx), project: flag(ctx, 'project'), force: has(ctx, 'force') ? true : undefined }) as Parameters<MemoryService['capture']>[0],
  );
  return emit(ctx, r, createdLines(r));
}

async function create(ctx: CliContext): Promise<number> {
  const body = await bodyOption(ctx);
  const r = await service(ctx).create(
    defined({
      actor: ctx.actor,
      title: requiredFlag(ctx, 'title'),
      type: requiredFlag(ctx, 'type'),
      body,
      folder: flag(ctx, 'folder'),
      tags: listFlag(ctx, 'tag'),
      subject: flag(ctx, 'subject'),
      attribute: flag(ctx, 'attribute'),
      sensitivity: flag(ctx, 'sensitivity'),
      source: flag(ctx, 'source'),
      force: has(ctx, 'force') ? true : undefined,
    }) as Parameters<MemoryService['create']>[0],
  );
  return emit(ctx, r, createdLines(r));
}

async function propose(ctx: CliContext): Promise<number> {
  const body = await bodyOption(ctx);
  const r = await service(ctx).propose(
    defined({
      actor: ctx.actor,
      title: requiredFlag(ctx, 'title'),
      targetType: requiredFlag(ctx, 'target-type'),
      body,
      subject: flag(ctx, 'subject'),
      attribute: flag(ctx, 'attribute'),
      tags: listFlag(ctx, 'tag'),
      sensitivity: flag(ctx, 'sensitivity'),
      supersedes: flag(ctx, 'supersedes'),
      source: flag(ctx, 'source'),
      force: has(ctx, 'force') ? true : undefined,
    }) as Parameters<MemoryService['propose']>[0],
  );
  const lines = r.proposed
    ? [`Proposed: ${oneLine(r.path)} (${r.id})`]
    : [`Not proposed: an identical note exists: ${oneLine(r.duplicateOf.path)}`, 'Use --force to propose it anyway.'];
  lines.push(...formatFindings(r.findings));
  return emit(ctx, r, lines);
}

async function pending(ctx: CliContext): Promise<number> {
  const r = await service(ctx).pending(defined({ actor: ctx.actor, limit: intFlag(ctx, 'limit') }) as Parameters<MemoryService['pending']>[0]);
  return emit(ctx, r, formatPending(r.proposals));
}

/** The hash of the note as it is now. Only the owner can approve or reject; for anyone else the service refuses before it looks at the hash. */
async function currentHash(ctx: CliContext, ref: string): Promise<string> {
  if (ctx.actor !== 'owner') return PLACEHOLDER_HASH;
  return (await service(ctx).read({ actor: ctx.actor, ref })).note.hash;
}

/** One line from the injected stdin (at most about 256 characters), '' when it ends first. */
function readAnswer(stdin: Readable): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    const finish = (): void => {
      stdin.off('data', onData);
      stdin.off('end', finish);
      stdin.off('error', finish);
      stdin.off('close', finish);
      stdin.pause();
      const nl = buf.indexOf('\n');
      resolve((nl === -1 ? buf : buf.slice(0, nl)).trim());
    };
    const onData = (chunk: Buffer | string): void => {
      buf += chunk.toString();
      if (buf.includes('\n') || buf.length > 256) finish();
    };
    stdin.on('data', onData);
    stdin.on('end', finish);
    stdin.on('error', finish);
    stdin.on('close', finish);
    stdin.resume();
  });
}

const EXCERPT_CHARS = 1500;

/** The first characters of a body, sanitised, every line marked so that note text cannot pass for CLI output. */
function bodyExcerpt(body: string): string[] {
  const trimmed = trimTrailingNewlines(body);
  // sanitise a bounded slice first (a body can be 1 MiB), then cut by code points
  const chars = Array.from(safe(trimmed.slice(0, EXCERPT_CHARS * 2)));
  const shown = chars.slice(0, EXCERPT_CHARS).join('');
  const total = Array.from(trimmed).length;
  const head = total > EXCERPT_CHARS ? `Body (first ${EXCERPT_CHARS} of ${total} characters):` : `Body (${total} characters):`;
  const lines = shown === '' ? ['  (empty)'] : shown.split('\n').map((l) => `  | ${l}`);
  return [head, ...lines, ...(total > EXCERPT_CHARS ? [`  ... ${total - EXCERPT_CHARS} more characters (see: yosai read <ref>)`] : [])];
}

function findingLines(findings: Findings, supersedes: SupersedeInfo | undefined): string[] {
  return [...formatFindings(findings), ...(supersedes === undefined ? [] : formatSupersede(supersedes))];
}

function parseHashPin(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const v = raw.toLowerCase();
  if (v.length < 8 || v.length > 64 || ![...v].every((c) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
    throw new UsageError('--hash must be 8 to 64 hexadecimal characters (the start of the hash that `yosai pending` shows)');
  }
  return v;
}

async function approve(ctx: CliContext): Promise<number> {
  const svc = service(ctx);
  const ref = text(ctx);
  const pin = parseHashPin(flag(ctx, 'hash'));

  if (ctx.actor !== 'owner') {
    // The service refuses a non-owner before it reads anything: one uniform answer, nothing printed.
    await svc.approve({ actor: ctx.actor, ref, baseHash: PLACEHOLDER_HASH });
    throw new CliError('INTERNAL', 'internal error');
  }

  // The version the owner is about to see; both service calls below are bound to this hash.
  const { note } = await svc.read({ actor: ctx.actor, ref });
  const hash = note.hash;
  if (pin !== undefined && !hash.startsWith(pin)) {
    throw new CliError('CONFLICT', 'the proposal is not the version that was pinned with --hash (it changed, or the hash is wrong); nothing was changed');
  }
  const preview = async (): Promise<{ findings: Findings; supersedes: SupersedeInfo | undefined }> => {
    const r = await svc.approve({ actor: ctx.actor, ref, baseHash: hash, dryRun: true });
    if (r.approved) throw new CliError('INTERNAL', 'internal error');
    return { findings: r.findings, supersedes: r.supersedes };
  };
  const first = await preview();
  const shown = findingLines(first.findings, first.supersedes);
  const needsAck = first.findings.duplicates.length > 0 || first.findings.contradictions.length > 0 || first.supersedes !== undefined;

  const m = note.meta;
  const targetType = m === null ? undefined : (m as Record<string, unknown>).target_type;
  const header = [
    `Proposal: ${m === null ? '(no metadata)' : oneLine(m.title)} (${oneLine(note.path)})`,
    `Target type: ${typeof targetType === 'string' ? oneLine(targetType) : '?'}   Created by: ${m === null ? '?' : oneLine(m.created_by)}   Sensitivity: ${m === null ? '?' : m.sensitivity ?? 'normal'}`,
    `Hash: ${hash.slice(0, HASH_PREFIX)}`,
    ...bodyExcerpt(note.body),
    ...shown,
  ];
  const yes = has(ctx, 'yes');
  if (!ctx.json) say(ctx, header);

  if (!yes) {
    if (ctx.json) {
      ctx.io.stdout.write(jsonLine({ approved: false, reason: 'findings', hash, findings: first.findings, ...(first.supersedes === undefined ? {} : { supersedes: first.supersedes }) }));
      ctx.io.stderr.write(CONFIRM_NEEDED);
      return EXIT_CONFIRM;
    }
    if (!ctx.io.isTTY) {
      ctx.io.stderr.write(CONFIRM_NEEDED);
      return EXIT_CONFIRM;
    }
    ctx.io.stdout.write('Approve anyway? [y/N] ');
    const answer = (await readAnswer(ctx.io.stdin)).toLowerCase();
    ctx.io.stdout.write('\n');
    if (answer !== 'y' && answer !== 'yes') {
      ctx.io.stdout.write('Not approved. Nothing was changed.\n');
      return EXIT_FAILED;
    }
    // What the owner said yes to is what was printed. If a finding or the supersede target moved meanwhile, show it and stop.
    const again = await preview();
    const now = findingLines(again.findings, again.supersedes);
    if (now.join('\n') !== shown.join('\n')) {
      say(ctx, ['', 'These details changed while you were deciding:', ...now]);
      ctx.io.stderr.write('confirmation needed: the findings or the supersede target changed after they were shown; nothing was changed. Review them and run the command again.\n');
      return EXIT_CONFIRM;
    }
  }

  // Acknowledge only what was shown and needs it; with nothing to acknowledge a new finding makes this call stop instead.
  const second: ApproveResult = await svc.approve({ actor: ctx.actor, ref, baseHash: hash, ...(needsAck ? { acknowledge: true } : {}) });
  if (!second.approved) {
    if (!ctx.json) say(ctx, ['', 'These details changed while you were deciding:', ...findingLines(second.findings, second.supersedes)]);
    ctx.io.stderr.write('confirmation needed: new findings appeared; nothing was changed. Review them and run the command again.\n');
    return EXIT_CONFIRM;
  }
  if (ctx.json) {
    ctx.io.stdout.write(jsonLine({ ...second, acknowledged: { findings: first.findings, supersedes: first.supersedes ?? null } }));
    return EXIT_OK;
  }
  say(ctx, formatApproved(second));
  return EXIT_OK;
}

async function reject(ctx: CliContext): Promise<number> {
  const reason = requiredFlag(ctx, 'reason');
  const ref = text(ctx);
  const hash = await currentHash(ctx, ref);
  const w = await service(ctx).reject({ actor: ctx.actor, ref, baseHash: hash, reason });
  return emit(ctx, w, [`Rejected: archived as ${oneLine(w.path)}`]);
}

async function log(ctx: CliContext): Promise<number> {
  const r = await service(ctx).dailyLog({ actor: ctx.actor, entry: text(ctx) });
  return emit(ctx, r, [`${r.created ? 'Created and logged to' : 'Logged to'} ${oneLine(r.path)}`]);
}

async function history(ctx: CliContext): Promise<number> {
  const r = await service(ctx).history(defined({ actor: ctx.actor, ref: text(ctx), limit: intFlag(ctx, 'limit') }) as Parameters<MemoryService['history']>[0]);
  return emit(ctx, r, formatHistory(r));
}

async function context(ctx: CliContext): Promise<number> {
  const r = await service(ctx).context(
    defined({ actor: ctx.actor, project: flag(ctx, 'project'), topic: flag(ctx, 'topic'), budget: intFlag(ctx, 'budget') }) as Parameters<MemoryService['context']>[0],
  );
  return emit(ctx, r, formatContext(r));
}

async function reindex(ctx: CliContext): Promise<number> {
  const r = await service(ctx).reindex({ actor: ctx.actor });
  return emit(ctx, r, [`Reindexed: scanned ${r.scanned}, added ${r.added}, updated ${r.updated}, removed ${r.removed}, skipped ${r.skipped}`]);
}

async function agents(ctx: CliContext): Promise<number> {
  if (has(ctx, 'init')) {
    if (ctx.actor !== 'owner') throw new OpError('POLICY_DENIED', 'not allowed');
    try {
      fs.mkdirSync(ctx.cfg.statePath, { recursive: true });
      // `wx`: fails if anything (file, folder, link) is already there; an existing registry is never overwritten.
      fs.writeFileSync(path.join(ctx.cfg.statePath, REGISTRY_FILE), defaultRegistryJson(), { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new CliError('REGISTRY', `${REGISTRY_FILE} already exists; it was not overwritten`);
      }
      throw new CliError('REGISTRY', `could not write ${REGISTRY_FILE}`);
    }
    return emit(ctx, { initialized: true, file: REGISTRY_FILE }, [`Wrote the default ${REGISTRY_FILE} in the state folder. Edits apply the next time an adapter starts.`]);
  }
  const list = loadRegistry(ctx.cfg.statePath).agents(); // a RegistryError is printed by runCli as `error REGISTRY: ...`
  const lines = list.map((a) => `${a.id.padEnd(18)} ${a.enabled ? 'enabled ' : 'disabled'}  clearance: ${a.clearance.join(', ')}`);
  return emit(ctx, { agents: list }, lines);
}

const PENDING_CAP = 50;

async function status(ctx: CliContext): Promise<number> {
  const svc = service(ctx);
  // `pending` syncs the index first, so the counts below describe the vault as it is now.
  const pend = await svc.pending({ actor: ctx.actor, limit: PENDING_CAP });
  const pendingCount = pend.proposals.length;
  let notes: number | undefined;
  try {
    const provider = await createFtsProvider(path.join(ctx.cfg.statePath, 'index', 'search.sqlite'));
    try {
      notes = (await provider.manifest()).length;
    } finally {
      await provider.close();
    }
  } catch {
    notes = undefined;
  }
  let registryText: string;
  try {
    const n = loadRegistry(ctx.cfg.statePath).agents().filter((a) => a.enabled).length;
    registryText = fs.existsSync(path.join(ctx.cfg.statePath, REGISTRY_FILE))
      ? `${REGISTRY_FILE} (${n} agents enabled)`
      : `defaults (no ${REGISTRY_FILE}; ${n} agents enabled)`;
  } catch {
    registryText = `${REGISTRY_FILE} is not usable (run: yosai agents)`;
  }
  const value = {
    actor: ctx.actor,
    index: notes === undefined ? 'unavailable' : 'ok',
    notes: notes ?? null,
    pendingProposals: pendingCount,
    pendingCapped: pendingCount >= PENDING_CAP,
    registry: registryText,
  };
  // Paths are for the owner's terminal only: `--json` output never carries an absolute path.
  const lines = [
    `Actor:    ${ctx.actor}`,
    `Vault:    ${ctx.cfg.vaultPath}`,
    `State:    ${ctx.cfg.statePath}`,
    `Registry: ${registryText}`,
    `Index:    ${notes === undefined ? 'unavailable (run: yosai reindex)' : 'ok'}`,
    `Notes:    ${notes ?? '?'}`,
    `Pending proposals: ${pendingCount >= PENDING_CAP ? `${PENDING_CAP} or more` : pendingCount}`,
  ];
  return emit(ctx, value, lines);
}

// ---------------------------------------------------------------- table

export const COMMANDS: CommandDef[] = [
  { name: 'search', usage: 'search <query> [--type T] [--status S] [--tag TAG] [--limit N] [--offset N]', summary: 'full-text search', spec: { values: ['type', 'status', 'limit', 'offset'], repeat: ['tag'] }, numeric: ['limit', 'offset'], min: 1, max: Infinity, join: true, needsService: true, run: search },
  { name: 'read', usage: 'read <ref> [--raw]', summary: 'show one note (id or vault-relative path)', spec: { bools: ['raw'] }, min: 1, max: 1, needsService: true, run: read },
  { name: 'capture', usage: 'capture <text> [--project NAME] [--force]', summary: 'quick note into the inbox', spec: { values: ['project'], bools: ['force'] }, min: 1, max: Infinity, join: true, needsService: true, run: capture },
  { name: 'create', usage: 'create --title T --type TYPE (--body TEXT | --body-file FILE|-) [--folder F] [--tag T]... [--subject S] [--attribute A] [--sensitivity L] [--source S] [--force]', summary: 'create a draft note', spec: { values: ['title', 'type', 'body', 'body-file', 'folder', 'subject', 'attribute', 'sensitivity', 'source'], repeat: ['tag'], bools: ['force'] }, min: 0, max: 0, required: ['title', 'type'], oneOf: ['body', 'body-file'], needsService: true, run: create },
  { name: 'propose', usage: 'propose --title T --target-type TYPE (--body TEXT | --body-file FILE|-) [--subject S] [--attribute A] [--tag T]... [--sensitivity L] [--supersedes REF] [--source S] [--force]', summary: 'propose permanent memory', spec: { values: ['title', 'target-type', 'body', 'body-file', 'subject', 'attribute', 'sensitivity', 'supersedes', 'source'], repeat: ['tag'], bools: ['force'] }, min: 0, max: 0, required: ['title', 'target-type'], oneOf: ['body', 'body-file'], needsService: true, run: propose },
  { name: 'pending', usage: 'pending [--limit N]', summary: 'list proposals waiting for approval', spec: { values: ['limit'] }, numeric: ['limit'], min: 0, max: 0, needsService: true, run: pending },
  { name: 'approve', usage: 'approve <ref> [--hash PREFIX] [--yes]', summary: 'approve a pending proposal (owner only); shows what it approves and asks first', spec: { values: ['hash'], bools: ['yes'] }, min: 1, max: 1, needsService: true, run: approve },
  { name: 'reject', usage: 'reject <ref> --reason TEXT', summary: 'reject a pending proposal (owner only)', spec: { values: ['reason'] }, required: ['reason'], min: 1, max: 1, needsService: true, run: reject },
  { name: 'log', usage: 'log <entry>', summary: "append to today's daily note", spec: {}, min: 1, max: Infinity, join: true, needsService: true, run: log },
  { name: 'history', usage: 'history <ref> [--limit N]', summary: 'git commits and audit entries of a note', spec: { values: ['limit'] }, numeric: ['limit'], min: 1, max: 1, needsService: true, run: history },
  { name: 'context', usage: 'context [--project P] [--topic T] [--budget N]', summary: 'the context bundle an agent would get', spec: { values: ['project', 'topic', 'budget'] }, numeric: ['budget'], min: 0, max: 0, needsService: true, run: context },
  { name: 'reindex', usage: 'reindex', summary: 'rebuild the search index (owner only)', spec: {}, min: 0, max: 0, needsService: true, run: reindex },
  { name: 'import', usage: 'import <path>... [--apply] [--private] [--limit N]', summary: 'propose Claude memory files and CLAUDE.md rules (owner only; dry run unless --apply)', spec: { values: ['limit'], bools: ['apply', 'private'] }, numeric: ['limit'], min: 1, max: Infinity, needsService: false, run: importCommand },
  { name: 'mirror', usage: 'mirror [--list FILE] [--project NAME] [--apply]', summary: 'copy listed project documents into the vault (owner only; dry run unless --apply)', spec: { values: ['list', 'project'], bools: ['apply'] }, min: 0, max: 0, needsService: false, run: mirrorCommand },
  { name: 'restore', usage: 'restore <path|id> [--version V] [--apply]', summary: 'list or restore the backups of a note (owner only; dry run unless --apply)', spec: { values: ['version'], bools: ['apply'] }, min: 1, max: 1, needsService: false, run: restoreCommand },
  { name: 'cleanup', usage: 'cleanup [--keep N] [--apply]', summary: 'remove old backups and leftover temp files (owner only; dry run unless --apply)', spec: { values: ['keep'], bools: ['apply'] }, numeric: ['keep'], min: 0, max: 0, needsService: false, run: cleanupCommand },
  { name: 'wire', usage: 'wire desktop --config-file FILE --agent ID [--apply] | wire code --config-dir FOLDER|default --agent ID [--claude EXE] [--replace] [--apply] | wire restore BACKUP [--claude EXE] [--apply]', summary: 'register the MCP server with Claude Desktop or Claude Code (owner only; dry run unless --apply)', spec: { values: ['config-file', 'config-dir', 'agent', 'claude'], bools: ['apply', 'replace'] }, min: 1, max: 2, needsService: false, run: wireCommand },
  { name: 'agents', usage: 'agents [--init]', summary: 'show the agent registry; --init writes the default registry.json once', spec: { bools: ['init'] }, min: 0, max: 0, needsService: false, run: agents },
  { name: 'status', usage: 'status', summary: 'vault, state, index health and counts', spec: {}, min: 0, max: 0, needsService: true, run: status },
];
