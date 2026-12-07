export const VERSION = '0.1.0';

// Public storage API (see docs/storage.md).
export { createVaultStore } from './storage/vault-store.js';
export type { MoveResult, NewNoteInput, VaultStore, VaultStoreOptions, WriteResult } from './storage/vault-store.js';
export type { StoredNote, WriteContext } from './storage/types.js';
export { StorageError } from './storage/errors.js';
export type { StorageErrorCode } from './storage/errors.js';
export { ConflictError } from './storage/conflict.js';
export type { LockOptions } from './storage/lock.js';
export type { AtomicWriteOptions } from './storage/atomic.js';
// Also thrown by the store: a path the vault refuses, and front matter that fails the note schema.
export { PathSecurityError } from './security/vault-path.js';
export { MetadataError } from './schema/note.js';
export type { NoteMeta } from './schema/note.js';
export type { ActorId } from './agents.js';
export type { Config } from './config.js';

// Memory operations (Sprint 3, see docs/operations.md): `createMemoryService` is the entry point.
export { createMemoryService } from './ops/service.js';
export type {
  MemoryService,
  MemoryServiceOptions,
  ReadResult,
  SearchResult,
  SearchHitView,
  CreateResult,
  ProposeResult,
  ApproveResult,
  SupersedeInfo,
  PendingProposal,
  PendingResult,
  Findings,
  ContradictionReason,
  DailyLogResult,
  HistoryResult,
  HistoryAuditEntry,
  ContextBundle,
  ContextItem,
} from './ops/service.js';
export { OpError } from './ops/errors.js';
export type { OpErrorCode, OpErrorOptions } from './ops/errors.js';
export { defaultClearance } from './ops/access.js';
export type { ClearanceProvider } from './ops/access.js';
export {
  ReadInputSchema,
  SearchInputSchema,
  ReindexInputSchema,
  CreateInputSchema,
  CaptureInputSchema,
  ProposeInputSchema,
  ApproveInputSchema,
  RejectInputSchema,
  PendingInputSchema,
  DailyLogInputSchema,
  UpdateInputSchema,
  LinkInputSchema,
  HistoryInputSchema,
  ContextInputSchema,
} from './ops/schemas.js';
export type {
  ReadInput,
  SearchInput,
  ReindexInput,
  CreateInput,
  CaptureInput,
  ProposeInput,
  ApproveInput,
  RejectInput,
  PendingInput,
  DailyLogInput,
  UpdateInput,
  LinkInput,
  HistoryInput,
  ContextInput,
} from './ops/schemas.js';
export type { CommitRecord } from './vault/git-log.js';
// The search index: a provider interface and the SQLite FTS5 implementation.
export { createFtsProvider } from './search/fts.js';
export type { IndexedNote, SearchFilters, SearchHit, SearchProvider, SearchQuery } from './search/types.js';
export type { IndexReport } from './search/indexer.js';
export type { NoteStatus, NoteType, Sensitivity, Tier } from './schema/note.js';

// Agent registry (Sprint 5, see docs/mcp.md): which agents are enabled and what each may see.
export { loadRegistry, assertActorAllowed, defaultRegistryJson, RegistryError, REGISTRY_FILE } from './registry/registry.js';
export type { Registry, RegistryAgent } from './registry/registry.js';

// Adapter layer shared by the MCP server and the CLI (Sprint 5).
export { buildAgentTools, callTool } from './adapters/tools.js';
export type { ToolDef, ToolResult } from './adapters/tools.js';
export { toWireError, stringifyWire, MAX_REQUEST_BYTES } from './adapters/wire.js';
export type { WireError, WireConflict } from './adapters/wire.js';
export { startMcpServer, LineGuard } from './adapters/mcp-server.js';
export type { McpServerOptions, McpServerHandle } from './adapters/mcp-server.js';
export { runCli } from './cli/main.js';
export type { CliIo } from './cli/main.js';
// Update input: the strict object without the refinement, for adapters that omit `actor` (Zod 4 cannot omit on a refined object).
export { UpdateInputBaseSchema, hasUpdateChange } from './ops/schemas.js';
