import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInit } from '../src/bin/init-vault.js';
import { VAULT_FOLDERS } from '../src/vault/layout.js';

let tmp: string;
let vault: string;
let statePath: string;
let env: NodeJS.ProcessEnv;
let savedEnv: Record<string, string | undefined>;

const ISOLATED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function run(argv: string[], runEnv: NodeJS.ProcessEnv = env): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runInit(argv, runEnv, (line) => lines.push(line));
  return { code, lines };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai init ')));
  // Never read the machine's global/system git config (same isolation as tests/vault-git.test.ts).
  const emptyConfig = path.join(tmp, 'empty gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;

  vault = path.join(tmp, 'My Vault Dir', 'Yosai Memory');
  statePath = path.join(tmp, 'state dir', 'gateway state');
  fs.mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Welcome.md'), 'Welcome');
  fs.writeFileSync(path.join(vault, '.obsidian', 'app.json'), '{}');
  env = { YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: statePath };
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
  // Git object files are read-only on Windows, hence force.
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('runInit', () => {
  it('without --apply, nothing is written and the output says "dry run"', async () => {
    const { code, lines } = await run([]);

    expect(code).toBe(0);
    expect(lines[0]).toContain('DRY RUN');
    expect(fs.readdirSync(vault).sort()).toEqual(['.obsidian', 'Welcome.md']);
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(vault, '.gitignore'))).toBe(false);
    expect(fs.existsSync(statePath)).toBe(false);
    expect(fs.existsSync(path.dirname(statePath))).toBe(false);
    expect(lines.join('\n')).toMatch(/Backup: .*pre-init-<UTC timestamp>/);
  });

  it('with --apply, folders exist, .git exists and exit code is 0', async () => {
    const { code, lines } = await run(['--apply']);

    expect(code).toBe(0);
    expect(lines[0]).not.toContain('DRY RUN');
    expect(VAULT_FOLDERS).toHaveLength(11);
    for (const folder of VAULT_FOLDERS) {
      expect(fs.statSync(path.join(vault, folder)).isDirectory()).toBe(true);
    }
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(true);
    expect(fs.readFileSync(path.join(vault, 'Welcome.md'), 'utf8')).toBe('Welcome');
    expect(fs.readFileSync(path.join(vault, '.obsidian', 'app.json'), 'utf8')).toBe('{}');
    expect(lines.join('\n')).toMatch(/pre-init-\d{8}T\d{6}/);
  });

  it('a missing YOSAI_VAULT_PATH returns 1 and prints a readable message', async () => {
    const { code, lines } = await run([], {});

    expect(code).toBe(1);
    const text = lines.join('\n');
    expect(text).toContain('YOSAI_VAULT_PATH');
    expect(text).toMatch(/^Error: /);
    expect(text).not.toContain('    at ');
  });

  it('an unknown argument prints usage and returns 2 without touching anything', async () => {
    const { code, lines } = await run(['--bogus']);

    expect(code).toBe(2);
    expect(lines.join('\n')).toContain('Usage');
    expect(fs.readdirSync(vault).sort()).toEqual(['.obsidian', 'Welcome.md']);
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it('--help prints usage and returns 0', async () => {
    const { code, lines } = await run(['--help'], {});

    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('Usage');
  });

  it('a second --apply run exits 0 and reports 0 created', async () => {
    expect((await run(['--apply'])).code).toBe(0);

    const second = await run(['--apply']);

    expect(second.code).toBe(0);
    expect(second.lines.join('\n')).toMatch(/Created: 0\b/);
    expect(second.lines.join('\n')).not.toMatch(/backup/i);
  });

  it('when the git step fails, the created files and backup path are still reported and the exit code is 1', async () => {
    const failingConfig = path.join(tmp, 'failing gitconfig');
    fs.writeFileSync(failingConfig, '[commit]\n\tcleanup = bogus\n');
    process.env.GIT_CONFIG_GLOBAL = failingConfig;

    const { code, lines } = await run(['--apply']);
    const text = lines.join('\n');

    expect(code).toBe(1);
    expect(text).toMatch(/Created: \d+/);
    expect(text).toMatch(/Backup: .*pre-init-\d{8}T\d{6}/);
    expect(text).toMatch(/Error: .*rolled back/);
    expect(text).toMatch(/already created in the vault/);
    expect(text).toMatch(/Backup of the vault from before this run: .*pre-init-\d{8}T\d{6}/);
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(false);
    for (const folder of VAULT_FOLDERS) {
      expect(fs.statSync(path.join(vault, folder)).isDirectory()).toBe(true);
    }
  });

  it('prints Vault and State before anything is written', async () => {
    const seen: string[] = [];
    const realWrite = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, ...rest) => {
      if (seen.length === 0) seen.push(...lines.slice());
      return realWrite(file, ...rest);
    });
    const lines: string[] = [];
    await runInit(['--apply'], env, (line) => lines.push(line));

    expect(seen.some((l) => l.startsWith('Vault: '))).toBe(true);
    expect(seen.some((l) => l.startsWith('State: '))).toBe(true);
  });

  it('a failure while writing reports the backup, the created count and that re-running is safe', async () => {
    const realWrite = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith('note.schema.json')) {
        throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
      }
      return realWrite(file, ...rest);
    });

    const { code, lines } = await run(['--apply']);
    const text = lines.join('\n');

    expect(code).toBe(1);
    expect(text).toMatch(/^Vault: /m);
    expect(text).toMatch(/^State: /m);
    expect(text).toMatch(/Error: EPERM/);
    expect(text).toMatch(/\d+ files and folders were already created in the vault before the failure/);
    expect(text).toMatch(/Backup of the vault from before this run: .*pre-init-\d{8}T\d{6}/);
    expect(text).toMatch(/Re-running with --apply is safe: it only creates what is missing/);
    expect(text).toContain('00-System/README.md');
    expect(text).not.toContain('99-Meta/schemas/note.schema.json');
    expect(fs.readFileSync(path.join(vault, 'Welcome.md'), 'utf8')).toBe('Welcome');
    expect(fs.readFileSync(path.join(vault, '.obsidian', 'app.json'), 'utf8')).toBe('{}');
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(false);

    // The count in the message matches what is really there.
    const reported = Number(/(\d+) files and folders were already created/.exec(text)![1]);
    expect(reported).toBeGreaterThan(0);
    expect(lines.filter((l) => /^ {2}\S/.test(l)).length).toBe(reported);

    // After the cause is gone, a re-run completes.
    vi.restoreAllMocks();
    // Backup folders are named by the second, so move the clock on rather than wait for it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      expect((await run(['--apply'])).code).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(fs.existsSync(path.join(vault, '99-Meta/schemas/note.schema.json'))).toBe(true);
  });

  it('a .git without commits makes apply exit 1 with a warning, and changes nothing about it', async () => {
    execFileSync('git', ['init', '-b', 'main'], { cwd: vault, stdio: 'ignore' });

    const { code, lines } = await run(['--apply']);
    const text = lines.join('\n');

    expect(code).toBe(1);
    expect(text).toContain('.git exists but has no commits');
    expect(text).toContain('delete the .git folder yourself and re-run');
    expect(fs.existsSync(path.join(vault, '.gitignore'))).toBe(false);
    expect(() => execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: vault, stdio: 'ignore' })).toThrow();
  });

  it('a .git without commits only warns in a dry run (exit 0)', async () => {
    execFileSync('git', ['init', '-b', 'main'], { cwd: vault, stdio: 'ignore' });

    const { code, lines } = await run([]);

    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('.git exists but has no commits');
  });

  it('a vault with its own committed repository is reported as left untouched (exit 0)', async () => {
    const gitFlags = ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false'];
    execFileSync('git', ['init', '-b', 'main'], { cwd: vault, stdio: 'ignore' });
    execFileSync('git', [...gitFlags, 'add', '-A'], { cwd: vault, stdio: 'ignore' });
    execFileSync('git', [...gitFlags, 'commit', '-m', 'mine'], { cwd: vault, stdio: 'ignore' });

    const { code, lines } = await run(['--apply']);

    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('the vault already has its own repository; left untouched');
    expect(lines.join('\n')).not.toContain('has no commits');
  });

  it('when the git rollback itself fails, it says what is left over instead of promising a retry', async () => {
    const failingConfig = path.join(tmp, 'failing gitconfig');
    fs.writeFileSync(failingConfig, '[commit]\n\tcleanup = bogus\n');
    process.env.GIT_CONFIG_GLOBAL = failingConfig;
    const realRm = fs.promises.rm.bind(fs.promises);
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, ...rest) => {
      if (String(target).endsWith('.git')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return realRm(target, ...rest);
    });

    const { code, lines } = await run(['--apply']);
    const text = lines.join('\n');

    expect(code).toBe(1);
    expect(text).toMatch(/Error: [\s\S]*rollback incomplete/);
    expect(text).toContain('part of a git repository may be left in the vault');
    expect(text).toContain('delete the .git folder');
    expect(text).not.toContain('only the git step is retried');
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(true);

    // The leftover is then recognised on the next run instead of being called "the vault's own".
    vi.restoreAllMocks();
    const again = await run(['--apply']);
    expect(again.code).toBe(1);
    expect(again.lines.join('\n')).toContain('.git exists but has no commits');
  });
});
