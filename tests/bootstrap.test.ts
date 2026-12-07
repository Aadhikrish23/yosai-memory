import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InitVaultError, initVault } from '../src/vault/bootstrap.js';
import { VAULT_FOLDERS } from '../src/vault/layout.js';
import { metadataGuide, noteTemplate } from '../src/vault/templates.js';
import { NOTE_TYPES, parseNoteMeta } from '../src/schema/note.js';

let tmp: string;
let vault: string;
let statePath: string;
let cfg: { vaultPath: string; statePath: string };

const fixedNow = (): Date => new Date('2026-12-05T10:20:30Z');
const BACKUP_DIR = 'pre-init-20261205T102030';

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai boot ')));
  vault = path.join(tmp, 'My Vault Dir', 'Yosai Memory');
  statePath = path.join(tmp, 'state dir', 'gateway state');
  fs.mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Welcome.md'), 'Welcome');
  fs.writeFileSync(path.join(vault, '.obsidian', 'app.json'), '{}');
  cfg = { vaultPath: vault, statePath };
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function listTree(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true })
    .map((p) => String(p).replaceAll('\\', '/'))
    .sort();
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const TEMPLATE_FILES = NOTE_TYPES.map((t) => `99-Meta/templates/${t}.md`);
const SCHEMA_FILES = ['99-Meta/schemas/note-metadata.md', '99-Meta/schemas/note.schema.json'];
const README_FILES = VAULT_FOLDERS.map((f) => `${f}/README.md`);
const ALL_FILES = [...README_FILES, ...TEMPLATE_FILES, ...SCHEMA_FILES];

describe('initVault', () => {
  it('dry run writes nothing and lists planned files', async () => {
    const before = listTree(vault);
    const report = await initVault(cfg, { apply: false, now: fixedNow });

    expect(listTree(vault)).toEqual(before);
    expect(fs.existsSync(statePath)).toBe(false);
    expect(report.dryRun).toBe(true);
    expect(report.backupPath).toBeUndefined();
    expect(report.skipped).toEqual([]);
    expect(report.created).toContain('00-System/');
    expect(report.created).toContain('99-Meta/templates/');
    expect(report.created).toContain('99-Meta/templates/identity.md');
    expect(report.created).toContain('99-Meta/schemas/note.schema.json');
    expect(report.created).toContain('00-System/README.md');
  });

  it('apply creates all 11 folders, 10 templates, both schema files and the READMEs', async () => {
    const report = await initVault(cfg, { apply: true, now: fixedNow });

    expect(report.dryRun).toBe(false);
    expect(VAULT_FOLDERS).toHaveLength(11);
    expect(NOTE_TYPES).toHaveLength(10);
    for (const folder of VAULT_FOLDERS) {
      expect(fs.statSync(path.join(vault, folder)).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(vault, folder, 'README.md')).isFile()).toBe(true);
    }
    for (const file of [...TEMPLATE_FILES, ...SCHEMA_FILES]) {
      expect(fs.statSync(path.join(vault, file)).isFile()).toBe(true);
    }
    expect(report.created).toEqual(
      expect.arrayContaining([...VAULT_FOLDERS.map((f) => `${f}/`), ...ALL_FILES]),
    );
    expect(report.created).toHaveLength(VAULT_FOLDERS.length + 2 + ALL_FILES.length);
    expect(report.skipped).toEqual([]);

    const schemaJson = JSON.parse(
      fs.readFileSync(path.join(vault, '99-Meta/schemas/note.schema.json'), 'utf8'),
    ) as { properties?: Record<string, unknown> };
    expect(Object.keys(schemaJson.properties ?? {})).toEqual(expect.arrayContaining(['id', 'type', 'tier']));

    const system = fs.readFileSync(path.join(vault, '00-System/README.md'), 'utf8');
    for (const agent of ['claude-chat', 'claude-code', 'chatgpt', 'gemini', 'opencode']) {
      expect(system).toContain(agent);
    }
  });

  it('apply leaves Welcome.md and .obsidian byte-identical', async () => {
    const welcome = path.join(vault, 'Welcome.md');
    const appJson = path.join(vault, '.obsidian', 'app.json');
    const before = [sha256(welcome), sha256(appJson)];
    const obsidianBefore = listTree(path.join(vault, '.obsidian'));

    const report = await initVault(cfg, { apply: true, now: fixedNow });

    expect([sha256(welcome), sha256(appJson)]).toEqual(before);
    expect(listTree(path.join(vault, '.obsidian'))).toEqual(obsidianBefore);
    expect(report.created.filter((p) => p.includes('.obsidian') || p.includes('Welcome.md'))).toEqual([]);
    expect(report.skipped.filter((p) => p.includes('.obsidian') || p.includes('Welcome.md'))).toEqual([]);
  });

  it('apply backs up the existing vault first', async () => {
    const report = await initVault(cfg, { apply: true, now: fixedNow });

    expect(report.backupPath).toBe(path.join(statePath, 'backups', BACKUP_DIR));
    expect(fs.readFileSync(path.join(report.backupPath!, 'Welcome.md'), 'utf8')).toBe('Welcome');
    expect(fs.readFileSync(path.join(report.backupPath!, '.obsidian', 'app.json'), 'utf8')).toBe('{}');
    // The backup is a snapshot taken before anything was created.
    expect(fs.existsSync(path.join(report.backupPath!, '00-System'))).toBe(false);
  });

  it('second apply creates nothing and makes no new backup', async () => {
    await initVault(cfg, { apply: true, now: fixedNow });
    const backups = listTree(path.join(statePath, 'backups'));
    const vaultTree = listTree(vault);

    const second = await initVault(cfg, { apply: true, now: () => new Date('2026-12-06T08:00:00Z') });

    expect(second.created).toEqual([]);
    expect(second.backupPath).toBeUndefined();
    expect([...second.skipped].sort()).toEqual([...ALL_FILES].sort());
    expect(listTree(path.join(statePath, 'backups'))).toEqual(backups);
    expect(listTree(vault)).toEqual(vaultTree);
  });

  it('an edited template is not overwritten', async () => {
    await initVault(cfg, { apply: true, now: fixedNow });
    const edited = path.join(vault, '99-Meta/templates/project.md');
    fs.writeFileSync(edited, 'my own template');

    const report = await initVault(cfg, { apply: true, now: fixedNow });

    expect(fs.readFileSync(edited, 'utf8')).toBe('my own template');
    expect(report.skipped).toContain('99-Meta/templates/project.md');
    expect(report.created).not.toContain('99-Meta/templates/project.md');
  });

  it('every template validates', () => {
    const canonical = new Set(['identity', 'preference', 'decision']);
    for (const type of NOTE_TYPES) {
      const text = noteTemplate(type)
        .replaceAll('{{id}}', 'mem-00000000-0000-4000-8000-000000000000')
        .replaceAll('{{title}}', 'Sample')
        .replaceAll('{{now}}', '2026-12-05T10:00:00+05:30')
        .replaceAll('{{agent}}', 'owner');
      expect(text).not.toContain('{{');
      const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
      expect(match, `${type} template has front matter`).not.toBeNull();
      const meta = parseNoteMeta(parseYaml(match![1]!));
      expect(meta.type).toBe(type);
      expect(meta.tier).toBe(canonical.has(type) ? 'canonical' : 'auto');
      // Canonical types and proposals start as `proposed`; everything else starts as a draft.
      expect(meta.status).toBe(canonical.has(type) || type === 'proposal' ? 'proposed' : 'draft');
      expect(meta.sensitivity).toBe(type === 'identity' ? 'private' : 'normal');
    }
  });

  it('the memory template says it is only a reference and a hand-made copy is a draft', () => {
    const text = noteTemplate('memory');
    expect(text).toContain('status: draft');
    expect(text).toContain('tier: auto');
    expect(text).toContain('normally created by the gateway when a proposal is approved');
    expect(text).toContain('a hand-made copy is just a draft');
    expect(text).not.toContain('Reached by promotion only');
  });

  it('the metadata guide lists sensitivity as required, with the gateway default', () => {
    const guide = metadataGuide();
    const [required = '', optional = ''] = guide.split('## Optional fields');
    expect(required).toContain('`sensitivity`');
    expect(required).toContain('Required; if a note omits it the gateway fills in `normal` (`private` for identity notes)');
    expect(optional).not.toContain('`sensitivity`');
  });

  it('leaves an existing folder README alone and never lists .obsidian or Welcome.md', async () => {
    fs.mkdirSync(path.join(vault, '03-Knowledge'));
    fs.writeFileSync(path.join(vault, '03-Knowledge', 'README.md'), 'mine');

    const report = await initVault(cfg, { apply: true, now: fixedNow });

    expect(fs.readFileSync(path.join(vault, '03-Knowledge', 'README.md'), 'utf8')).toBe('mine');
    expect(report.skipped).toEqual(['03-Knowledge/README.md']);
    expect(report.created).not.toContain('03-Knowledge/README.md');
    expect(report.created).not.toContain('03-Knowledge/');
    expect(report.created.some((p) => p.includes('.obsidian') || p.includes('Welcome.md'))).toBe(false);
    expect(fs.existsSync(path.join(vault, '03-Knowledge', 'README.md'))).toBe(true);
  });

  it('refuses to overwrite an existing backup folder', async () => {
    const existing = path.join(statePath, 'backups', BACKUP_DIR);
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'keep.txt'), 'precious');

    await expect(initVault(cfg, { apply: true, now: fixedNow })).rejects.toThrow(/Backup folder already exists, refusing to overwrite/);

    expect(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8')).toBe('precious');
    expect(fs.existsSync(path.join(vault, '00-System'))).toBe(false);
  });

  it('skips the backup when the vault holds no files yet', async () => {
    fs.rmSync(path.join(vault, 'Welcome.md'));
    fs.rmSync(path.join(vault, '.obsidian'), { recursive: true });

    const report = await initVault(cfg, { apply: true, now: fixedNow });

    expect(report.backupPath).toBeUndefined();
    expect(fs.existsSync(path.join(statePath, 'backups'))).toBe(false);
    expect(fs.existsSync(path.join(vault, '00-System', 'README.md'))).toBe(true);
  });

  it('a write failure after the backup reports what was created so far, and nothing existing is changed', async () => {
    const realWrite = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith('note.schema.json')) {
        throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
      }
      return realWrite(file, ...rest);
    });

    const error = await initVault(cfg, { apply: true, now: fixedNow }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InitVaultError);
    const failure = error as InitVaultError;
    expect(failure.message).toContain('EPERM');
    expect((failure.cause as NodeJS.ErrnoException).code).toBe('EPERM');
    expect(failure.backupPath).toBe(path.join(statePath, 'backups', BACKUP_DIR));
    expect(failure.created).toContain('00-System/');
    expect(failure.created).toContain('99-Meta/schemas/note-metadata.md');
    expect(failure.created).not.toContain('99-Meta/schemas/note.schema.json');
    expect(fs.readFileSync(path.join(vault, 'Welcome.md'), 'utf8')).toBe('Welcome');
    expect(fs.readFileSync(path.join(vault, '.obsidian', 'app.json'), 'utf8')).toBe('{}');
    expect(fs.existsSync(path.join(vault, '99-Meta/schemas/note.schema.json'))).toBe(false);

    // Re-running after the cause is gone only creates what is missing.
    vi.restoreAllMocks();
    const rerun = await initVault(cfg, { apply: true, now: () => new Date('2026-12-06T08:00:00Z') });
    expect(rerun.created).toEqual(['99-Meta/schemas/note.schema.json']);
  });
});
