/**
 * MemoryService: the memory operations as plain, Zod-validated functions over the VaultStore (the only
 * write path), the derived search index and the audit log. This file is wiring: the index lifecycle
 * (stale-checked sync, recovery of a broken index) lives here; the operations live in one module per
 * family (`read-search.ts`, `write-ops.ts`, `update-ops.ts`). Later operations are added to `MemoryService` and the object built below.
 *
 * Leakage rules every operation follows: a note the actor may not see and a note that does not exist give
 * the same NOT_FOUND; index rows are re-checked against the note read fresh from disk; `secret` is never
 * returned to anyone; errors and audit entries carry no titles, query text or note text.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { createFtsProvider } from '../search/fts.js';
import { createIndexer, type Indexer, type IndexReport } from '../search/indexer.js';
import type { SearchProvider } from '../search/types.js';
import { createAuditLog } from '../storage/audit.js';
import { StorageError } from '../storage/errors.js';
import { createVaultStore, type VaultStore, type WriteResult } from '../storage/vault-store.js';
import { defaultClearance, type ClearanceProvider } from './access.js';
import { approveOp, pendingOp, rejectOp, type ApproveResult, type PendingResult } from './lifecycle-ops.js';
import { createPolicyProvider } from './policy.js';
import { proposeOp, type ProposeResult } from './propose-ops.js';
import { contextOp, historyOp, type ContextBundle, type HistoryResult } from './read-ops.js';
import { readOp, reindexOp, searchOp, type ReadResult, type SearchResult } from './read-search.js';
import type {
  ApproveInput,
  CaptureInput,
  ContextInput,
  CreateInput,
  DailyLogInput,
  HistoryInput,
  LinkInput,
  PendingInput,
  ProposeInput,
  ReadInput,
  ReindexInput,
  RejectInput,
  SearchInput,
  UpdateInput,
} from './schemas.js';
import { linkOp, updateOp } from './update-ops.js';
import { captureOp, createOp, dailyLogOp, type CreateResult, type DailyLogResult, type WriteOpContext } from './write-ops.js';

export type { ContextBundle, ContextItem, HistoryAuditEntry, HistoryResult } from './read-ops.js';
export type { ReadResult, SearchHitView, SearchResult } from './read-search.js';
export type { CreateResult, DailyLogResult } from './write-ops.js';
export type { ProposeResult } from './propose-ops.js';
export type { ApproveResult, PendingProposal, PendingResult, SupersedeInfo } from './lifecycle-ops.js';
export type { Findings, ContradictionReason } from './findings.js';

export interface MemoryService {
  /** Reads one note fresh from disk by id (`mem-<uuid>`) or vault-relative path. Hidden or missing: NOT_FOUND. */
  read(input: ReadInput): Promise<ReadResult>;
  /** Full-text search over the notes the actor is cleared for; hits carry a snippet, never the body. */
  search(input: SearchInput): Promise<SearchResult>;
  /** Rebuilds the whole search index from the vault. */
  reindex(input: ReindexInput): Promise<IndexReport>;
  /** Creates a `draft`/`auto` note (exact duplicates of a visible note are reported unless `force`). */
  create(input: CreateInput): Promise<CreateResult>;
  /** Quick capture into `06-Inbox`, tagged with the agent and project, with the same duplicate check. */
  capture(input: CaptureInput): Promise<CreateResult>;
  /**
   * Proposes permanent memory: writes `06-Inbox/proposals/<title> (xxxxxx).md` (`type: proposal`, `status: proposed`)
   * with findings over the notes the actor can see. An exact duplicate is reported (`proposed: false`) unless `force`.
   */
  propose(input: ProposeInput): Promise<ProposeResult>;
  /**
   * Owner only (every other actor, the gateway included, gets the same POLICY_DENIED before anything is looked at):
   * promotes a pending proposal to its target folder as an approved note. `baseHash` is the hash the owner saw. With
   * duplicates or contradictions it returns `{ approved: false, reason: 'findings' }` unless `acknowledge`.
   */
  approve(input: ApproveInput): Promise<ApproveResult>;
  /** Owner only: marks a pending proposal `rejected` (with a one-line reason) and moves it to `09-Archive/Rejected/`. */
  reject(input: RejectInput): Promise<WriteResult>;
  /** Pending proposals the actor can see, newest first (default 20, max 50); `hash` is the `baseHash` for approve/reject. */
  pending(input: PendingInput): Promise<PendingResult>;
  /** Appends a timestamped entry to today's `08-Daily/YYYY-MM-DD.md` (local date), creating it if needed. */
  dailyLog(input: DailyLogInput): Promise<DailyLogResult>;
  /** Changes front matter (`set`) and/or replaces the body of a note; `baseHash` from the last read (stale: ConflictError). */
  update(input: UpdateInput): Promise<WriteResult>;
  /** Adds `[[target]]` to `links` and `- relation: [[target]]` under `## Links` of the `from` note. */
  link(input: LinkInput): Promise<WriteResult>;
  /** Git commits and audit entries of a note the actor can see, newest first (hidden or missing: NOT_FOUND). */
  history(input: HistoryInput): Promise<HistoryResult>;
  /** A size-capped bundle of approved identity/preference notes and the notes relevant to `project`/`topic`. */
  context(input: ContextInput): Promise<ContextBundle>;
}

export interface MemoryServiceOptions {
  store?: VaultStore;
  /**
   * An injected provider is used as is and NOT closed by `close()` (its owner closes it), and it is not
   * replaced when it fails: index recovery only applies to a provider the service opened itself.
   */
  provider?: SearchProvider;
  /**
   * Opens the service's own provider (default `createFtsProvider`); called again to replace a provider
   * that failed. Ignored when `provider` is given. Mainly a test seam.
   */
  openProvider?: (dbPath: string) => Promise<SearchProvider>;
  clearance?: ClearanceProvider;
  now?: () => Date;
  newId?: () => string;
  /** Search and read sync the index first when the last sync is older than this (ms). 0 = always. Default 2000. */
  syncStaleMs?: number;
  /** The folder policy file is looked at no more often than this (ms). Default 1000; 0 = every operation. */
  policyCheckMs?: number;
  storeOptions?: Parameters<typeof createVaultStore>[1];
}

const DEFAULT_SYNC_STALE_MS = 2_000;

/** The search index as the operations see it: always the current provider and indexer. */
export interface IndexHandle {
  provider(): SearchProvider;
  indexer(): Indexer;
  /**
   * Runs `fn` after a stale-checked sync (when `sync` is true). If the provider fails with a closed or
   * corrupt database (only for a provider the service opened), it is closed, reopened, fully reindexed and
   * `fn` is retried once. Any other provider failure (busy, locked, I/O) is not retried and surfaces as a
   * generic StorageError('READ_FAILED') without paths in its message.
   */
  run<T>(fn: () => Promise<T>, opts: { sync: boolean }): Promise<T>;
  /** Syncs the index: stale-checked and shared with a sync in flight, or (`force`) a new sync now. */
  sync(opts: { force: boolean }): Promise<void>;
  /** Full rebuild; counts as a sync. */
  reindex(): Promise<IndexReport>;
  close(): Promise<void>;
}

// Primary SQLite result codes that mean the file is damaged (the extended code is `errcode & 0xff`).
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * A provider error worth a reopen and rebuild: the database handle is closed (node:sqlite
 * ERR_INVALID_STATE) or SQLite reports corruption. BUSY, LOCKED, IOERR and friends are transient or
 * environmental and a rebuild would not help (and could lose a healthy index).
 */
function isRecoverable(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 4 && typeof e === 'object' && e !== null; depth++) {
    const { code, errcode } = e as { code?: unknown; errcode?: unknown };
    if (code === 'ERR_INVALID_STATE') return true;
    if (typeof errcode === 'number' && ((errcode & 0xff) === SQLITE_CORRUPT || (errcode & 0xff) === SQLITE_NOTADB)) {
      return true;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

function indexUnavailable(cause: unknown): StorageError {
  return new StorageError('READ_FAILED', 'the search index is busy or unavailable; try again', { cause });
}

async function createIndexHandle(args: {
  vaultPath: string;
  dbPath: string;
  injected?: SearchProvider;
  openProvider: (dbPath: string) => Promise<SearchProvider>;
  syncStaleMs: number;
}): Promise<IndexHandle> {
  const { vaultPath, dbPath, syncStaleMs } = args;
  const owns = args.injected === undefined;
  /** Errors that came out of the provider: only these can trigger recovery (not vault or store errors). */
  const providerErrors = new WeakSet<object>();
  const isProviderError = (err: unknown): boolean => typeof err === 'object' && err !== null && providerErrors.has(err);

  function tagged(p: SearchProvider): SearchProvider {
    const wrap =
      <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
      async (...a: A): Promise<R> => {
        try {
          return await fn(...a);
        } catch (err) {
          if (typeof err === 'object' && err !== null) providerErrors.add(err);
          throw err;
        }
      };
    return {
      search: wrap((q) => p.search(q)),
      list: wrap((f) => p.list(f)),
      findById: wrap((id, o) => p.findById(id, o)),
      findByPath: wrap((x) => p.findByPath(x)),
      findByContentHash: wrap((h, o) => p.findByContentHash(h, o)),
      upsert: wrap((n, b) => p.upsert(n, b)),
      remove: wrap((x) => p.remove(x)),
      manifest: wrap(() => p.manifest()),
      clear: wrap(() => p.clear()),
      close: () => p.close(),
    };
  }

  let raw = args.injected ?? (await args.openProvider(dbPath));
  let provider = tagged(raw);
  let indexer = createIndexer({ vaultPath, provider });
  let generation = 0;
  let lastSyncAt = Number.NEGATIVE_INFINITY;
  let syncing: Promise<void> | null = null;
  let recovering: Promise<void> | null = null;
  let closed = false;

  /** A forced sync that is still waiting for the running one: it has not looked at the vault yet, so it serves later callers too. */
  let waiting: Promise<void> | null = null;

  /** Single flight: callers that arrive while a sync runs share it. A forced sync starts after it. */
  function sync(force: boolean): Promise<void> {
    if (!force) {
      if (syncing) return syncing;
      if (syncStaleMs > 0 && Date.now() - lastSyncAt < syncStaleMs) return Promise.resolve();
    }
    if (force && waiting) return waiting;
    const previous = syncing;
    const run = (async () => {
      if (previous) {
        await previous.catch(() => undefined);
        waiting = null; // from here on the vault is being read: a later caller needs its own run
      }
      const started = Date.now();
      await indexer.sync();
      lastSyncAt = started;
    })();
    syncing = run;
    if (previous) waiting = run;
    const clear = (): void => {
      if (syncing === run) syncing = null;
    };
    run.then(clear, clear);
    return run;
  }

  /** Replaces a failed provider once per generation; every caller waits until the rebuild is done. */
  async function recover(failedGeneration: number): Promise<void> {
    if (!recovering && generation === failedGeneration) {
      const run = (async () => {
        await raw.close().catch(() => undefined);
        syncing = null;
        waiting = null;
        raw = await args.openProvider(dbPath);
        provider = tagged(raw);
        indexer = createIndexer({ vaultPath, provider });
        generation++;
        const started = Date.now();
        await indexer.reindex();
        lastSyncAt = started;
      })();
      recovering = run;
      const clear = (): void => {
        if (recovering === run) recovering = null;
      };
      run.then(clear, clear);
    }
    if (recovering) await recovering;
  }

  async function withRecovery<T>(fn: () => Promise<T>): Promise<T> {
    if (recovering) await recovering.catch(() => undefined);
    const gen = generation;
    try {
      return await fn();
    } catch (err) {
      if (!isProviderError(err)) throw err;
      if (!owns || closed || !isRecoverable(err)) throw indexUnavailable(err);
      try {
        await recover(gen);
      } catch (recoverErr) {
        throw indexUnavailable(recoverErr);
      }
      try {
        return await fn();
      } catch (retryErr) {
        throw isProviderError(retryErr) ? indexUnavailable(retryErr) : retryErr;
      }
    }
  }

  return {
    provider: () => provider,
    indexer: () => indexer,
    run: (fn, opts) =>
      withRecovery(async () => {
        if (opts.sync) await sync(false);
        return fn();
      }),
    sync: (opts) => sync(opts.force),
    reindex: () =>
      withRecovery(async () => {
        const started = Date.now();
        const report = await indexer.reindex();
        lastSyncAt = started;
        return report;
      }),
    async close() {
      if (closed) return;
      closed = true;
      await syncing?.catch(() => undefined);
      await recovering?.catch(() => undefined);
      if (owns) await raw.close();
    },
  };
}

export async function createMemoryService(
  cfg: Pick<Config, 'vaultPath' | 'statePath'>,
  opts: MemoryServiceOptions = {},
): Promise<MemoryService & { close(): Promise<void> }> {
  const indexDir = path.join(cfg.statePath, 'index');
  await fs.promises.mkdir(indexDir, { recursive: true });

  const storeOptions = { ...opts.storeOptions };
  if (opts.now) storeOptions.now = opts.now;
  if (opts.newId) storeOptions.newId = opts.newId;

  const index = await createIndexHandle({
    vaultPath: cfg.vaultPath,
    dbPath: path.join(indexDir, 'search.sqlite'),
    injected: opts.provider,
    openProvider: opts.openProvider ?? ((dbPath) => createFtsProvider(dbPath)),
    syncStaleMs: opts.syncStaleMs ?? DEFAULT_SYNC_STALE_MS,
  });

  let closed = false;
  const audit = createAuditLog(cfg.statePath, opts.now ? { now: opts.now } : {});
  const ctx: WriteOpContext = {
    vaultPath: cfg.vaultPath,
    store: opts.store ?? createVaultStore(cfg, storeOptions),
    audit,
    policy: createPolicyProvider(cfg.vaultPath, opts.policyCheckMs === undefined ? { audit } : { audit, intervalMs: opts.policyCheckMs }),
    statePath: cfg.statePath,
    clearance: opts.clearance ?? defaultClearance,
    index,
    isClosed: () => closed,
    now: opts.now ?? (() => new Date()),
  };

  return {
    read: (input) => readOp(ctx, input),
    search: (input) => searchOp(ctx, input),
    reindex: (input) => reindexOp(ctx, input),
    create: (input) => createOp(ctx, input),
    capture: (input) => captureOp(ctx, input),
    propose: (input) => proposeOp(ctx, input),
    approve: (input) => approveOp(ctx, input),
    reject: (input) => rejectOp(ctx, input),
    pending: (input) => pendingOp(ctx, input),
    dailyLog: (input) => dailyLogOp(ctx, input),
    update: (input) => updateOp(ctx, input),
    link: (input) => linkOp(ctx, input),
    history: (input) => historyOp(ctx, input),
    context: (input) => contextOp(ctx, input),
    async close() {
      if (closed) return;
      closed = true;
      await index.close();
    },
  };
}
