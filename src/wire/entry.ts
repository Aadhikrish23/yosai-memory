/** The `yosai-memory` MCP server entry that `wire` registers. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { AgentId } from '../agents.js';
import { CliError } from '../cli/types.js';
import type { Config } from '../config.js';

export const SERVER_NAME = 'yosai-memory';

export interface ServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** `dist/src/bin/yosai-mcp.js` of this repository, whether this module runs from `src/` or from `dist/`. */
function builtServerScript(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return path.join(dir, 'dist', 'src', 'bin', 'yosai-mcp.js');
}

export function serverEntry(cfg: Config, agent: AgentId, script = builtServerScript()): ServerEntry {
  if (!fs.existsSync(script)) throw new CliError('WIRE', `${script} does not exist: run npm run build`);
  return {
    command: process.execPath,
    args: [script],
    env: { YOSAI_VAULT_PATH: cfg.vaultPath, YOSAI_STATE_PATH: cfg.statePath, YOSAI_AGENT: agent },
  };
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** True when an existing entry already has our command, args and env (an extra `type` is fine). */
export function sameEntry(existing: unknown, wanted: ServerEntry): boolean {
  return (
    isPlainObject(existing) &&
    existing.command === wanted.command &&
    isDeepStrictEqual(existing.args, wanted.args) &&
    isDeepStrictEqual(existing.env, wanted.env)
  );
}
