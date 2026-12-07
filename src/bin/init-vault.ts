import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config.js';
import { initVault, InitVaultError } from '../vault/bootstrap.js';
import { ensureVaultGit, type VaultGitReport } from '../vault/git.js';

const USAGE = [
  'Usage: npm run init-vault -- [--apply]',
  '',
  'Sets up the standard Yosai folders, templates and schemas in the vault and gives it its own Git history.',
  'Without --apply this is a DRY RUN: it prints what would happen and changes nothing.',
  '',
  'Options:',
  '  --apply   make the changes (a backup of the vault is taken first)',
  '  --help    show this message',
  '',
  'Configuration: YOSAI_VAULT_PATH, YOSAI_STATE_PATH, YOSAI_AGENT, or a JSON file named by YOSAI_CONFIG',
  '(a yosai.config.json in the current folder is used automatically). See docs/setup.md.',
];

const INCOMPLETE_REPO_WARNING =
  '.git exists but has no commits — it may be left over from an interrupted run; inspect it, or delete the .git folder yourself and re-run';

function printList(out: (line: string) => void, items: string[]): void {
  for (const item of items) out(`  ${item}`);
}

function gitLines(git: VaultGitReport, apply: boolean): string[] {
  if (git.incompleteRepo) return [`Git: warning: ${INCOMPLETE_REPO_WARNING}`];
  if (!git.initialized) return ['Git: the vault already has its own repository; left untouched.'];
  const parts: string[] = [];
  if (git.ignoreWritten) parts.push('write .gitignore');
  parts.push('git init');
  if (git.committed) parts.push('make the initial commit');
  const text = parts.join(', ');
  return [apply ? `Git: done (${text}).` : `Git: would ${text}.`];
}

/** Runs the init flow and returns the process exit code. Never throws. */
export async function runInit(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    for (const line of USAGE) out(line);
    return 0;
  }
  const unknown = argv.filter((a) => a !== '--apply');
  if (unknown.length > 0) {
    out(`Unknown argument: ${unknown.join(' ')}`);
    for (const line of USAGE) out(line);
    return 2;
  }
  const apply = argv.includes('--apply');

  try {
    const cfg = loadConfig(env);
    if (!apply) out('DRY RUN — nothing was changed. Re-run with --apply to make these changes.');
    // Printed before anything is written, so they stay visible if a later step fails.
    out(`Vault: ${cfg.vaultPath}`);
    out(`State: ${cfg.statePath}`);

    let report;
    try {
      report = await initVault(cfg, { apply });
    } catch (err) {
      out(`Error: ${err instanceof Error ? err.message : String(err)}`);
      if (err instanceof InitVaultError) {
        out(`${err.created.length} files and folders were already created in the vault before the failure.`);
        printList(out, err.created);
        if (err.backupPath) out(`Backup of the vault from before this run: ${err.backupPath}`);
        out('Re-running with --apply is safe: it only creates what is missing and never overwrites an existing file.');
      }
      return 1;
    }

    out(`${apply ? 'Created' : 'Would create'}: ${report.created.length}`);
    printList(out, report.created);
    out(`Skipped (already exist): ${report.skipped.length}`);
    if (report.backupPath) out(`Backup: ${report.backupPath}`);
    if (!apply && report.created.length > 0) {
      const backups = path.join(cfg.statePath, 'backups');
      out(`Backup: if the vault has any files, a copy is made first in ${backups}${path.sep}pre-init-<UTC timestamp>${path.sep}`);
    }

    // The report above is printed before the git step so it stays visible if git then fails.
    let git: VaultGitReport;
    try {
      git = await ensureVaultGit(cfg.vaultPath, { apply });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      out(`Error: ${message}`);
      if (apply) {
        out(`The ${report.created.length} files and folders listed above were already created in the vault; the git step did not complete.`);
        if (report.backupPath) out(`Backup of the vault from before this run: ${report.backupPath}`);
        if (message.includes('rollback incomplete')) {
          out('The git step could not be fully undone: part of a git repository may be left in the vault (see the error above for what could not be removed).');
          out('Close anything that may be using the vault (Obsidian, an indexer, antivirus), then delete the .git folder in the vault (and the .gitignore if it names it and you did not write it yourself) and re-run with --apply.');
          out('Until then a re-run stops and reports a repository without commits; it does not retry the git step by itself.');
        } else {
          out('Fix the cause and re-run with --apply: files that exist are skipped, so only the git step is retried.');
        }
      }
      return 1;
    }
    for (const line of gitLines(git, apply)) out(line);
    // A .git without any commit is probably left over from an interrupted run: do not call that a success.
    return git.incompleteRepo && apply ? 1 : 0;
  } catch (err) {
    out(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(entry))).href;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (!env.YOSAI_CONFIG) {
    const local = path.join(process.cwd(), 'yosai.config.json');
    if (fs.existsSync(local)) env.YOSAI_CONFIG = local;
  }
  process.exitCode = await runInit(process.argv.slice(2), env, console.log);
}

if (isEntryPoint()) await main();
