import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, ConfigError } from '../src/config.js';

let tmp: string;
let vault: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai test '));
  vault = path.join(tmp, 'Yosai Memory');
  fs.mkdirSync(vault);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('loadConfig', () => {
  it('throws ConfigError mentioning YOSAI_VAULT_PATH when unset', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/YOSAI_VAULT_PATH/);
  });

  it('throws ConfigError when the vault directory does not exist', () => {
    const missing = path.join(tmp, 'nope');
    expect(() => loadConfig({ YOSAI_VAULT_PATH: missing })).toThrow(ConfigError);
  });

  it('throws ConfigError when the vault path is a file', () => {
    const file = path.join(tmp, 'file.txt');
    fs.writeFileSync(file, 'x');
    expect(() => loadConfig({ YOSAI_VAULT_PATH: file })).toThrow(ConfigError);
  });

  it('defaults statePath to <vault parent>/_gateway-state', () => {
    const cfg = loadConfig({ YOSAI_VAULT_PATH: vault });
    expect(cfg.statePath).toBe(path.join(tmp, '_gateway-state'));
    expect(cfg.agent).toBeUndefined();
  });

  it('rejects a statePath inside the vault', () => {
    const inside = path.join(vault, '_state');
    expect(() =>
      loadConfig({ YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: inside }),
    ).toThrow(ConfigError);
  });

  it('rejects a statePath equal to the vault', () => {
    expect(() =>
      loadConfig({ YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: vault }),
    ).toThrow(ConfigError);
  });

  it('accepts a sibling statePath whose name merely starts with the vault name', () => {
    const sibling = path.join(tmp, 'Yosai Memory-state');
    const cfg = loadConfig({ YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: sibling });
    expect(cfg.statePath).toBe(sibling);
  });

  it.runIf(process.platform === 'win32')(
    'compares paths case-insensitively on win32',
    () => {
      const inside = path.join(vault.toUpperCase(), '_state');
      expect(() =>
        loadConfig({ YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: inside }),
      ).toThrow(ConfigError);
    },
  );

  it("accepts a valid YOSAI_AGENT and rejects 'gpt-4'", () => {
    const ok = loadConfig({ YOSAI_VAULT_PATH: vault, YOSAI_AGENT: 'claude-code' });
    expect(ok.agent).toBe('claude-code');
    expect(() =>
      loadConfig({ YOSAI_VAULT_PATH: vault, YOSAI_AGENT: 'gpt-4' }),
    ).toThrow(ConfigError);
  });

  it('env var overrides the same key in the config file', () => {
    const other = path.join(tmp, 'Other Vault');
    fs.mkdirSync(other);
    const file = path.join(tmp, 'cfg.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ vaultPath: other, agent: 'gemini', statePath: path.join(tmp, 'file state') }),
    );
    const cfg = loadConfig(
      { YOSAI_VAULT_PATH: vault, YOSAI_AGENT: 'chatgpt' },
      { configFile: file },
    );
    expect(cfg.vaultPath).toBe(vault);
    expect(cfg.agent).toBe('chatgpt');
    expect(cfg.statePath).toBe(path.join(tmp, 'file state'));
  });

  it('reads the config file named by YOSAI_CONFIG', () => {
    const file = path.join(tmp, 'cfg.json');
    fs.writeFileSync(file, JSON.stringify({ vaultPath: vault, agent: 'opencode' }));
    const cfg = loadConfig({ YOSAI_CONFIG: file });
    expect(cfg.vaultPath).toBe(vault);
    expect(cfg.agent).toBe('opencode');
  });

  it('prefers opts.configFile over YOSAI_CONFIG', () => {
    const a = path.join(tmp, 'a.json');
    const b = path.join(tmp, 'b.json');
    fs.writeFileSync(a, JSON.stringify({ vaultPath: vault, agent: 'gemini' }));
    fs.writeFileSync(b, JSON.stringify({ vaultPath: vault, agent: 'chatgpt' }));
    const cfg = loadConfig({ YOSAI_CONFIG: b }, { configFile: a });
    expect(cfg.agent).toBe('gemini');
  });

  it('throws ConfigError when a named config file does not exist', () => {
    const missing = path.join(tmp, 'missing.json');
    expect(() => loadConfig({ YOSAI_VAULT_PATH: vault }, { configFile: missing })).toThrow(
      ConfigError,
    );
  });

  it('throws ConfigError when a named config file is not valid JSON', () => {
    const file = path.join(tmp, 'bad.json');
    fs.writeFileSync(file, '{ not json');
    expect(() => loadConfig({ YOSAI_VAULT_PATH: vault }, { configFile: file })).toThrow(
      ConfigError,
    );
  });

  it('throws ConfigError when a config file is not a JSON object', () => {
    const file = path.join(tmp, 'arr.json');
    fs.writeFileSync(file, '[]');
    expect(() => loadConfig({ YOSAI_VAULT_PATH: vault }, { configFile: file })).toThrow(
      ConfigError,
    );
  });

  it('returns absolute paths for a vault path containing a space', () => {
    const rel = path.relative(process.cwd(), vault);
    const cfg = loadConfig({ YOSAI_VAULT_PATH: rel.includes('..') ? vault : rel });
    expect(path.isAbsolute(cfg.vaultPath)).toBe(true);
    expect(path.isAbsolute(cfg.statePath)).toBe(true);
    expect(cfg.vaultPath).toBe(vault);
    expect(cfg.vaultPath).toContain(' ');
  });

  it('normalises the vault path (trailing separator, dot segments)', () => {
    const cfg = loadConfig({ YOSAI_VAULT_PATH: path.join(vault, '.', 'x', '..') + path.sep });
    expect(cfg.vaultPath).toBe(vault);
  });
});
