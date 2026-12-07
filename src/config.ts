import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { AgentIdSchema, type AgentId } from './agents.js';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Config {
  vaultPath: string;
  statePath: string;
  agent?: AgentId;
}

const RawConfigSchema = z.object({
  vaultPath: z.string().min(1, 'vaultPath is required (set YOSAI_VAULT_PATH or "vaultPath" in the config file)'),
  statePath: z.string().min(1).optional(),
  agent: AgentIdSchema.optional(),
});

function readConfigFile(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError(`Cannot read config file ${file}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`Config file ${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`Config file ${file} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function comparable(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isSameOrInside(child: string, parent: string): boolean {
  const c = comparable(child);
  const p = comparable(parent);
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts: { configFile?: string } = {},
): Config {
  const configFile = opts.configFile ?? env.YOSAI_CONFIG;
  const fromFile = configFile ? readConfigFile(path.resolve(configFile)) : {};

  const merged: Record<string, unknown> = { ...fromFile };
  if (env.YOSAI_VAULT_PATH) merged.vaultPath = env.YOSAI_VAULT_PATH;
  if (env.YOSAI_STATE_PATH) merged.statePath = env.YOSAI_STATE_PATH;
  if (env.YOSAI_AGENT) merged.agent = env.YOSAI_AGENT;

  if (merged.vaultPath === undefined) {
    throw new ConfigError('YOSAI_VAULT_PATH is not set (or provide "vaultPath" in the config file)');
  }

  const parsed = RawConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new ConfigError(`Invalid configuration: ${detail}`);
  }

  const vaultPath = path.resolve(parsed.data.vaultPath);
  let isDir = false;
  try {
    isDir = fs.statSync(vaultPath).isDirectory();
  } catch {
    // fall through to the error below
  }
  if (!isDir) {
    throw new ConfigError(`Vault path does not exist or is not a directory: ${vaultPath}`);
  }

  const statePath = parsed.data.statePath
    ? path.resolve(parsed.data.statePath)
    : path.join(path.dirname(vaultPath), '_gateway-state');
  if (isSameOrInside(statePath, vaultPath)) {
    throw new ConfigError(`statePath must not be inside the vault: ${statePath} (vault: ${vaultPath})`);
  }

  const config: Config = { vaultPath, statePath };
  if (parsed.data.agent) config.agent = parsed.data.agent;
  return config;
}
