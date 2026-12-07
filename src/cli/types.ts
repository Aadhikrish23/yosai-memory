/** Shared types of the `yosai` command line (commands live in commands.ts, import-cmd.ts and wire-cmd.ts). */
import type { Readable } from 'node:stream';
import type { ActorId } from '../agents.js';
import type { Config } from '../config.js';
import type { MemoryService } from '../ops/service.js';

/** A failure with a code that is not an OpError (bad file, registry already there); printed like any other error. */
export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

/** A mistake in the command line itself (exit code 2). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface CliIo {
  stdin: Readable;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  /** Test seam for `wire`: the MCP server script to register (default: this repository's built `yosai-mcp.js`). */
  serverScript?: string;
}

export interface ParsedFlags {
  values: Map<string, string>;
  lists: Map<string, string[]>;
  bools: Set<string>;
}

export interface CliContext {
  cfg: Config;
  svc: MemoryService | undefined;
  actor: ActorId;
  args: string[];
  flags: ParsedFlags;
  json: boolean;
  io: CliIo;
}

export interface FlagSpec {
  values?: string[];
  repeat?: string[];
  bools?: string[];
}

export interface CommandDef {
  name: string;
  usage: string;
  summary: string;
  spec: FlagSpec;
  min: number;
  /** Positionals beyond `max` are a usage error; with `join` several positionals become one text. */
  max: number;
  join?: boolean;
  /** Checked while parsing (before any config is read): flags that must be present, flags that must be whole numbers, one-of groups. */
  required?: string[];
  numeric?: string[];
  oneOf?: string[];
  needsService: boolean;
  run(ctx: CliContext): Promise<number>;
}
