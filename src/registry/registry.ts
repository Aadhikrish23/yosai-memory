/**
 * Agent registry: which of the five agents are enabled and what each may see.
 *
 * The file is `<statePath>/registry.json` (the STATE folder, outside the vault). It is read ONCE, when
 * `loadRegistry` is called: an edit made while a process runs changes nothing until that process restarts.
 *
 * Fail closed: a missing file means the defaults (all five agents enabled, clearance `normal`); a file that
 * exists but is not exactly valid throws `RegistryError` and is NEVER replaced by defaults or partly used.
 * Error messages name the file (`registry.json`) and never an absolute path or any value from the file.
 * The registry never applies to `owner` / `gateway`, and `secret` can never be granted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { AGENT_IDS, type ActorId, type AgentId } from '../agents.js';
import { OpError } from '../ops/errors.js';
import type { ClearanceProvider } from '../ops/access.js';
import type { Sensitivity } from '../schema/note.js';

export const REGISTRY_FILE = 'registry.json';
export const REGISTRY_MAX_BYTES = 16 * 1024;

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface RegistryAgent {
  id: AgentId;
  enabled: boolean;
  clearance: Sensitivity[];
}

export interface Registry {
  isEnabled(agent: string): boolean;
  clearance: ClearanceProvider;
  agents(): RegistryAgent[];
}

type Grantable = 'normal' | 'private';
const GRANTABLE: readonly Grantable[] = ['normal', 'private'];

const ClearanceSchema = z
  .array(z.enum(GRANTABLE))
  .max(GRANTABLE.length)
  .refine((list) => new Set(list).size === list.length, { message: 'duplicate' });

const AgentEntrySchema = z.strictObject({
  enabled: z.boolean().optional(),
  clearance: ClearanceSchema.optional(),
});

const AgentsShape = Object.fromEntries(AGENT_IDS.map((id) => [id, AgentEntrySchema.optional()]));

const RegistryFileSchema = z.strictObject({
  version: z.literal(1),
  agents: z.strictObject(AgentsShape).optional(),
});

type Entry = { enabled?: boolean | undefined; clearance?: Grantable[] | undefined };

function build(entries: ReadonlyMap<AgentId, Entry>): Registry {
  const table = new Map<string, { enabled: boolean; clearance: Sensitivity[] }>();
  for (const id of AGENT_IDS) {
    const e = entries.get(id) ?? {};
    const granted = new Set<Grantable>(e.clearance ?? []);
    granted.add('normal'); // `normal` is always included
    table.set(id, {
      enabled: e.enabled ?? true,
      clearance: GRANTABLE.filter((s) => granted.has(s)),
    });
  }
  const clearance: ClearanceProvider = (actor: ActorId) => {
    // Same as `defaultClearance` (ops/access.ts): the owner sees private notes, the internal gateway actor does not.
    if (actor === 'owner') return ['normal', 'private'];
    if (actor === 'gateway') return ['normal'];
    const row = typeof actor === 'string' ? table.get(actor) : undefined;
    return row !== undefined && row.enabled ? [...row.clearance] : [];
  };
  return Object.freeze({
    isEnabled: (agent: string) => typeof agent === 'string' && table.get(agent)?.enabled === true,
    clearance,
    agents: () => AGENT_IDS.map((id) => ({ id, enabled: table.get(id)!.enabled, clearance: [...table.get(id)!.clearance] })),
  });
}

const KNOWN_PATH_WORDS = new Set<string>(['version', 'agents', 'enabled', 'clearance', ...AGENT_IDS]);

/** Fixed-text description of the first schema problem: only known field names, never values from the file. */
function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return 'invalid content';
  const where = issue.path.filter((p): p is string => typeof p === 'string' && KNOWN_PATH_WORDS.has(p)).join('.');
  const reason =
    issue.code === 'unrecognized_keys'
      ? 'unknown key'
      : issue.code === 'invalid_type'
        ? 'wrong type'
        : issue.code === 'invalid_value'
          ? 'value not allowed'
          : 'invalid value';
  return where === '' ? reason : `${reason} at ${where}`;
}

/**
 * True when any JSON object in `text` repeats a key (compared after unescaping, so `"a"` and `"\u0061"` are
 * the same key). One pass over the characters: strings are skipped with their escapes, nesting is a stack of
 * key sets. It does not validate the JSON (that is `JSON.parse`'s job) and never throws or backtracks.
 */
export function hasDuplicateKeys(text: string): boolean {
  const stack: Array<Set<string> | null> = []; // a Set for an object, null for an array
  let expectKey = false; // inside an object, the next string is a key
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      let j = i + 1;
      while (j < n && text.charCodeAt(j) !== 0x22) j += text.charCodeAt(j) === 0x5c ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top && expectKey) {
        let key: string;
        try {
          key = JSON.parse(text.slice(i, j + 1)) as string;
        } catch {
          key = text.slice(i, j + 1); // not a valid string: JSON.parse of the whole text refuses it anyway
        }
        if (top.has(key)) return true;
        top.add(key);
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === 0x7b) {
      stack.push(new Set());
      expectKey = true;
    } else if (c === 0x5b) {
      stack.push(null);
      expectKey = false;
    } else if (c === 0x7d || c === 0x5d) {
      stack.pop();
      expectKey = false;
    } else if (c === 0x2c) {
      expectKey = stack.length > 0 && stack[stack.length - 1] !== null;
    }
    i++;
  }
  return false;
}

function fail(reason: string): never {
  throw new RegistryError(`${REGISTRY_FILE} is not usable: ${reason}`);
}

function readRegistryBytes(file: string): Buffer | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return fail('cannot be inspected');
  }
  if (st.isSymbolicLink()) return fail('must be a regular file, not a link');
  if (!st.isFile()) return fail('must be a regular file');
  if (st.size > REGISTRY_MAX_BYTES) return fail(`larger than ${REGISTRY_MAX_BYTES} bytes`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const open = fs.fstatSync(fd);
    if (!open.isFile() || open.size > REGISTRY_MAX_BYTES) return fail('must be a regular file within the size limit');
    const buf = Buffer.alloc(REGISTRY_MAX_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, total);
      if (n === 0) break;
      total += n;
    }
    if (total > REGISTRY_MAX_BYTES) return fail(`larger than ${REGISTRY_MAX_BYTES} bytes`);
    return buf.subarray(0, total);
  } catch (err) {
    if (err instanceof RegistryError) throw err;
    return fail('cannot be read');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Reads `<statePath>/registry.json` once. Missing file: defaults. Anything else wrong: `RegistryError`.
 * Later edits to the file have no effect on the returned registry.
 */
export function loadRegistry(statePath: string): Registry {
  const bytes = readRegistryBytes(path.join(statePath, REGISTRY_FILE));
  if (bytes === null) return build(new Map());
  let text: string;
  try {
    // ignoreBOM keeps a leading BOM in the text, so JSON.parse refuses it.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail('not valid UTF-8');
  }
  if (hasDuplicateKeys(text)) return fail('duplicate key');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return fail('not valid JSON');
  }
  const parsed = RegistryFileSchema.safeParse(json);
  if (!parsed.success) return fail(describeIssue(parsed.error));
  const entries = new Map<AgentId, Entry>();
  const agents = (parsed.data.agents ?? {}) as Record<string, Entry | undefined>;
  for (const id of AGENT_IDS) {
    const e = agents[id];
    if (e !== undefined) entries.set(id, e);
  }
  return build(entries);
}

/**
 * For MCP start and the CLI `--as`: returns the agent id, or throws one fixed error. The same error (same
 * message, no hint) covers disabled, unknown, `owner`, `gateway`, empty, wrong-case and padded ids.
 */
export function assertActorAllowed(registry: Registry, actor: string): AgentId {
  const id = AGENT_IDS.find((a) => a === actor);
  if (id === undefined || !registry.isEnabled(id)) throw new OpError('POLICY_DENIED', 'agent not available');
  return id;
}

/** Pretty JSON for the default registry (docs and `yosai agents --init`). */
export function defaultRegistryJson(): string {
  const agents = Object.fromEntries(AGENT_IDS.map((id) => [id, { enabled: true, clearance: ['normal'] }]));
  return `${JSON.stringify({ version: 1, agents }, null, 2)}\n`;
}
