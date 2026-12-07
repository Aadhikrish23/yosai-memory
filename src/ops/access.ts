/**
 * Pure access rules for memory operations: clearance and the minimal agent write policy.
 * No I/O and no vault access.
 *
 * PATH CONTRACT (important): the `path` given to `checkCreate` / `checkUpdate` MUST be the canonical
 * vault-relative path that the store will actually write: rebuilt from
 * `path.relative(realpath(vaultRoot), await resolveVaultPath(vaultRoot, requested))` with forward
 * slashes, never the caller's own spelling. This module only sees names, not the disk: a junction
 * `03-Knowledge/ref -> 01-Identity` would make the spelling `03-Knowledge/ref/x.md` look like an `auto`
 * folder while the store writes into `01-Identity`. Callers must resolve first, then check.
 * The segment validation here is a second line of defence against lookalike spellings, not a
 * replacement for resolving.
 *
 * EXISTENCE: these checks take no existence information, so they are not an oracle by themselves. The
 * calling service must answer a hidden note and a missing note identically (look the note up through
 * the index with the actor's allowed sensitivities and return NOT_FOUND for both).
 */
import { ActorIdSchema, type ActorId } from '../agents.js';
import {
  NOTE_STATUSES,
  NOTE_TYPES,
  SENSITIVITIES,
  TIERS,
  type NoteMeta,
  type NoteStatus,
  type NoteType,
  type Sensitivity,
  type Tier,
} from '../schema/note.js';
import type { VaultFolder } from '../vault/layout.js';
import { trimEndChars } from '../security/trim.js';
import { OpError } from './errors.js';
import { asciiLower } from './text-util.js';

export type ClearanceProvider = (actor: ActorId) => Sensitivity[];

/** Default clearance: agents and the gateway see `normal`, the owner also `private`. Nobody sees `secret`. */
export const defaultClearance: ClearanceProvider = (actor) =>
  actor === 'owner' ? ['normal', 'private'] : ['normal'];

/** `secret` is never visible, whatever the provider says. */
export function canSee(actor: ActorId, sensitivity: Sensitivity, clearance: ClearanceProvider): boolean {
  if (sensitivity === 'secret') return false;
  return clearance(actor).includes(sensitivity);
}

export type FolderPolicyKind = 'read-only' | 'approval' | 'auto' | 'own-folder' | 'append-only' | 'gateway-only';
export type FolderPolicyMap = Readonly<Record<string, FolderPolicyKind>>;

/** What an agent may do per top-level vault folder (spec section 6). Owner and gateway are not restricted by it. */
export const FOLDER_POLICY: Readonly<Record<VaultFolder, FolderPolicyKind>> = Object.freeze({
  '00-System': 'read-only',
  '01-Identity': 'approval',
  '02-Projects': 'auto',
  '03-Knowledge': 'auto',
  '04-Memory': 'approval',
  '05-Agents': 'own-folder',
  '06-Inbox': 'auto',
  '07-Decisions': 'approval',
  '08-Daily': 'append-only',
  '09-Archive': 'gateway-only',
  '99-Meta': 'read-only',
});

/**
 * The least strict kind an agent-facing policy may ever give each folder (a vault override can only make
 * a folder stricter than its default, and never looser than this). `auto` means "no floor": the default
 * and the override decide. Kept as its own literal so a mistake in `FOLDER_POLICY` cannot loosen it.
 */
export const HARD_FLOOR: Readonly<Record<VaultFolder, FolderPolicyKind>> = Object.freeze({
  '00-System': 'read-only',
  '01-Identity': 'approval',
  '02-Projects': 'auto',
  '03-Knowledge': 'auto',
  '04-Memory': 'approval',
  '05-Agents': 'auto',
  '06-Inbox': 'auto',
  '07-Decisions': 'approval',
  '08-Daily': 'auto',
  '09-Archive': 'gateway-only',
  '99-Meta': 'read-only',
});

const AGENT_CREATABLE_TYPES: readonly NoteType[] = ['project', 'knowledge', 'inbox', 'agent'];
const AGENT_PROTECTED_KEYS: readonly string[] = [
  'status',
  'tier',
  'type',
  'created_by',
  'updated_by',
  'id',
  'created',
  'updated',
  'supersedes',
];
const PROTOTYPE_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const NON_UPDATABLE_STATUSES: readonly NoteStatus[] = ['approved', 'superseded', 'archived', 'rejected'];
const MAX_PATCH_DEPTH = 32;

// Segment rules mirror src/security/vault-path.ts (not exported there, so duplicated here).
const RESERVED_NAMES = new Set(['.git', '.obsidian', '_gateway-state']);
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BAD_SEGMENT_CHARS = /[:<>"|?*\\]/;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

function isBadSegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return true;
  if (/[. ]$/.test(segment) || BAD_SEGMENT_CHARS.test(segment) || CONTROL_CHARS.test(segment)) return true;
  if (RESERVED_NAMES.has(segment.toLowerCase())) return true;
  const base = trimEndChars(segment.toLowerCase().split('.')[0]!, ' ');
  return DEVICE_NAME.test(base);
}

function invalid(message: string, hint?: string): OpError {
  return new OpError('INVALID_INPUT', message, hint === undefined ? {} : { hint });
}

function requireActor(actor: unknown): asserts actor is ActorId {
  if (!ActorIdSchema.safeParse(actor).success) throw invalid('unknown actor');
}

function isAgent(actor: ActorId): boolean {
  return actor !== 'owner' && actor !== 'gateway';
}

/** Validates a canonical vault-relative, forward-slash path and returns its segments. */
function splitPath(p: unknown): string[] {
  const segments = typeof p === 'string' && p.length > 0 ? p.split('/') : [];
  if (segments.length === 0 || segments.some(isBadSegment)) {
    throw invalid('path must be a clean vault-relative path with forward slashes', 'use a path like 03-Knowledge/note.md');
  }
  return segments;
}

function requireEnum(value: unknown, allowed: readonly string[], field: string): void {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalid(`${field} has an invalid value`);
  }
}

function policyFor(policy: FolderPolicyMap, folder: string): FolderPolicyKind | undefined {
  if (!PRINTABLE_ASCII.test(folder)) return undefined;
  const wanted = asciiLower(folder);
  for (const [name, kind] of Object.entries(policy)) {
    if (asciiLower(name) === wanted) return kind;
  }
  return undefined;
}

/** Checks the folder rule for an agent writing to `segments`; throws POLICY_DENIED. */
function requireAgentWritableFolder(actor: ActorId, segments: string[], policy: FolderPolicyMap): void {
  const folder = segments.length > 1 ? segments[0]! : undefined;
  const kind = folder === undefined ? undefined : policyFor(policy, folder);
  switch (kind) {
    case 'auto':
      return;
    case 'own-folder': {
      const owner = segments[1];
      if (segments.length >= 3 && owner !== undefined && PRINTABLE_ASCII.test(owner) && asciiLower(owner) === asciiLower(actor)) {
        return;
      }
      throw new OpError('POLICY_DENIED', `agents may only write inside ${folder}/${actor}`, {
        hint: `use ${folder}/${actor}/ or another allowed folder`,
      });
    }
    case 'approval':
      throw new OpError('POLICY_DENIED', `${folder} requires approval before agents can write there`, {
        hint: 'use memory_propose',
      });
    case 'append-only':
      throw new OpError('POLICY_DENIED', `${folder} is append-only for agents`, { hint: 'use memory_daily_log' });
    case 'gateway-only':
      throw new OpError('POLICY_DENIED', `${folder} is written by the gateway only`, { hint: 'use an allowed folder' });
    case 'read-only':
      throw new OpError('POLICY_DENIED', `${folder} is read-only for agents`, { hint: 'use an allowed folder' });
    default:
      throw new OpError('POLICY_DENIED', 'agents may not write outside the managed folders', {
        hint: 'use an allowed folder',
      });
  }
}

/**
 * Create check. `target.path` must be the canonical vault-relative path the store will write
 * (see the module header). `policy` can be replaced later by a vault override.
 */
export function checkCreate(
  actor: ActorId,
  target: { path: string; type: NoteType; tier: Tier; status: NoteStatus; sensitivity: Sensitivity },
  clearance: ClearanceProvider,
  policy: FolderPolicyMap = FOLDER_POLICY,
): void {
  void clearance; // raising sensitivity on create is allowed, so clearance does not gate it
  requireActor(actor);
  const segments = splitPath(target.path);
  requireEnum(target.type, NOTE_TYPES, 'type');
  requireEnum(target.status, NOTE_STATUSES, 'status');
  requireEnum(target.tier, TIERS, 'tier');
  requireEnum(target.sensitivity, SENSITIVITIES, 'sensitivity');
  if (!isAgent(actor)) return;

  requireAgentWritableFolder(actor, segments, policy);
  if (target.status !== 'draft') {
    throw new OpError('POLICY_DENIED', "agents can only create notes with status 'draft'", { hint: 'use memory_propose' });
  }
  if (target.tier !== 'auto') {
    throw new OpError('POLICY_DENIED', "agents can only create notes with tier 'auto'", { hint: 'use memory_propose' });
  }
  if (!AGENT_CREATABLE_TYPES.includes(target.type)) {
    throw new OpError('POLICY_DENIED', `agents cannot create notes of type '${target.type}'`, {
      hint: 'use memory_propose',
    });
  }
  if (target.sensitivity === 'secret') {
    throw new OpError('POLICY_DENIED', 'agents cannot create secret notes', {
      hint: 'secret notes are created by the owner in Obsidian',
    });
  }
}

/** The only folder a proposal is written to (compared ASCII-case-insensitively, NTFS does not tell the case). */
export const PROPOSALS_FOLDER = '06-Inbox/proposals';

/**
 * Propose check, for every actor: a proposal is written ONLY to `06-Inbox/proposals/<file>.md`, as type
 * `proposal`, status `proposed`, tier `auto`, never `secret`. `target.path` must be canonical (see the header):
 * a junction that moves the folder elsewhere fails the folder test. Agents are also refused while the effective
 * policy freezes `06-Inbox` (`read-only` or `gateway-only`); `approval`, `own-folder` and `append-only` do not
 * block proposing, which is the sanctioned route into approval-gated areas.
 */
export function checkPropose(
  actor: ActorId,
  target: { path: string; type: NoteType; tier: Tier; status: NoteStatus; sensitivity: Sensitivity },
  policy: FolderPolicyMap = FOLDER_POLICY,
): void {
  requireActor(actor);
  const segments = splitPath(target.path);
  requireEnum(target.type, NOTE_TYPES, 'type');
  requireEnum(target.status, NOTE_STATUSES, 'status');
  requireEnum(target.tier, TIERS, 'tier');
  requireEnum(target.sensitivity, SENSITIVITIES, 'sensitivity');
  const [area, sub, file] = segments;
  const inFolder =
    segments.length === 3 &&
    area !== undefined &&
    sub !== undefined &&
    file !== undefined &&
    PRINTABLE_ASCII.test(area) &&
    PRINTABLE_ASCII.test(sub) &&
    `${asciiLower(area)}/${asciiLower(sub)}` === asciiLower(PROPOSALS_FOLDER) &&
    file.endsWith('.md');
  if (!inFolder) throw invalid(`proposals are written to ${PROPOSALS_FOLDER} only`);
  if (target.type !== 'proposal') throw new OpError('POLICY_DENIED', "proposals must have type 'proposal'");
  if (target.status !== 'proposed') throw new OpError('POLICY_DENIED', "proposals must have status 'proposed'");
  if (target.tier !== 'auto') throw new OpError('POLICY_DENIED', "proposals must have tier 'auto'");
  if (target.sensitivity === 'secret') throw new OpError('POLICY_DENIED', 'proposals cannot be secret');
  if (!isAgent(actor)) return;
  const kind = area === undefined ? undefined : policyFor(policy, area);
  if (kind === 'read-only' || kind === 'gateway-only') {
    throw new OpError('POLICY_DENIED', `${area} is not open to agents`, { hint: 'ask the owner' });
  }
}

/**
 * The spelling a key is compared under for the protected-key check: NFKC (full-width letters become ASCII),
 * invisible format characters (zero-width space, joiners, BOM) and surrounding whitespace removed, ASCII
 * lower-cased. YAML keys are case-sensitive, so `Status` would not change `status` today, but a lookalike
 * of a protected key is refused anyway: it is never a legitimate edit and later readers may fold keys.
 */
function foldKey(key: string): string {
  return asciiLower(key.normalize('NFKC').replace(/\p{Cf}/gu, '').trim());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function rejectPrototypeKeys(value: unknown, depth = 0): void {
  if (value === null || typeof value !== 'object') return;
  if (depth > MAX_PATCH_DEPTH) throw invalid('patch is nested too deeply');
  if (Array.isArray(value)) {
    for (const item of value) rejectPrototypeKeys(item, depth + 1);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (PROTOTYPE_KEYS.includes(key)) throw invalid(`patch key '${key}' is not allowed`);
    rejectPrototypeKeys((value as Record<string, unknown>)[key], depth + 1);
  }
}

/**
 * Update check. `current.path` must be the canonical vault-relative path (see the module header).
 * An unmanaged note (`meta === null`) is treated as `private` for visibility, so an uncleared actor
 * gets the same ACCESS_DENIED as for a private note. The calling service must still answer hidden
 * and missing notes identically (NOT_FOUND for both).
 */
export function checkUpdate(
  actor: ActorId,
  current: { path: string; meta: NoteMeta | null },
  patch: { set?: Record<string, unknown>; body?: string },
  clearance: ClearanceProvider,
  policy: FolderPolicyMap = FOLDER_POLICY,
): void {
  requireActor(actor);
  const segments = splitPath(current.path);
  if (patch.body !== undefined && typeof patch.body !== 'string') throw invalid('body must be a string');
  const set = patch.set;
  if (set !== undefined) {
    if (!isPlainObject(set)) throw invalid('set must be a plain object');
    rejectPrototypeKeys(set);
  }
  const patchesSensitivity = set !== undefined && Object.hasOwn(set, 'sensitivity');
  if (patchesSensitivity) requireEnum(set['sensitivity'], SENSITIVITIES, 'sensitivity');
  if (!isAgent(actor)) return;

  const meta = current.meta;
  if (!canSee(actor, meta?.sensitivity ?? 'private', clearance)) {
    throw new OpError('ACCESS_DENIED', 'this note is not visible to this agent');
  }
  if (meta === null) {
    throw new OpError('POLICY_DENIED', 'agents cannot update notes without Yosai metadata', {
      hint: 'ask the owner to edit this note in Obsidian',
    });
  }
  requireAgentWritableFolder(actor, segments, policy);
  if (NON_UPDATABLE_STATUSES.includes(meta.status)) {
    throw new OpError('POLICY_DENIED', `agents cannot update notes with status '${meta.status}'`, {
      hint: 'use memory_propose',
    });
  }
  if (meta.tier === 'canonical') {
    throw new OpError('POLICY_DENIED', "agents cannot update notes with tier 'canonical'", { hint: 'use memory_propose' });
  }
  if (set === undefined) return;
  for (const key of Object.getOwnPropertyNames(set)) {
    const folded = foldKey(key);
    const protectedKey = AGENT_PROTECTED_KEYS.find((k) => k === folded);
    if (protectedKey !== undefined) {
      throw new OpError('POLICY_DENIED', `agents cannot change '${protectedKey}'`, { hint: 'use memory_propose' });
    }
  }
  if (patchesSensitivity) {
    const to = set['sensitivity'] as Sensitivity;
    if (to === 'secret') {
      throw new OpError('POLICY_DENIED', 'agents cannot set sensitivity to secret', {
        hint: 'secret notes are set by the owner in Obsidian',
      });
    }
    if (SENSITIVITIES.indexOf(to) < SENSITIVITIES.indexOf(meta.sensitivity)) {
      throw new OpError('POLICY_DENIED', 'agents cannot lower sensitivity', {
        hint: 'the owner can lower sensitivity in Obsidian',
      });
    }
  }
}
