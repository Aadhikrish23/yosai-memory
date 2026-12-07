# Yosai Gateway: setup

Yosai Gateway is a local-first gateway to an Obsidian vault. For the full walk-through see [../SETUP.md](../SETUP.md);
this page explains the install, the configuration and the `init-vault` script in detail.

## Prerequisites

- Node.js v24.18 or newer (`node --version`). The project declares `"node": ">=24"`.
- npm 10 (`npm --version`), which ships with Node.
- Git 2.41 or newer (`git --version`). The script runs `git` in the vault.
- Obsidian, with an existing vault folder. The script does not create the vault itself.

## Install

From the repository root:

```powershell
npm install
```

## Configure

Copy the example file and edit it:

```powershell
Copy-Item yosai.config.example.json yosai.config.json
```

`yosai.config.json` is git-ignored, so your local paths are never committed. Fields:

| Field | Env var | Meaning |
|---|---|---|
| `vaultPath` | `YOSAI_VAULT_PATH` | Required. Absolute path of the Obsidian vault folder. It must already exist. |
| `statePath` | `YOSAI_STATE_PATH` | Where the gateway keeps its own files, such as backups. It must not be inside the vault. Default: a `_gateway-state` folder next to the vault folder. |
| `agent` | `YOSAI_AGENT` | Optional. Which agent this process acts as. One of `claude-chat`, `claude-code`, `chatgpt`, `gemini`, `opencode`. |
| (none) | `YOSAI_CONFIG` | Path of a JSON config file to read. |

Rules:

- Environment variables override values from the config file.
- `YOSAI_CONFIG` selects the config file. When it is not set, `npm run init-vault` uses `yosai.config.json`
  in the current folder if that file exists.
- In the JSON config file every backslash must be doubled, as in the example (`"C:\\Memory\\Vault"`). A relative path is
  resolved against the current folder, so prefer absolute paths. In PowerShell, quote a path that contains spaces
  when you set it in an environment variable.

## Check the project

```powershell
npm test
npm run typecheck
npm run lint
```

All three should finish without errors. The tests use temporary folders only; they never touch your vault.

## Prepare the vault: dry run, then apply

Step 1, dry run. This is the default and changes nothing:

```powershell
npm run init-vault
```

The first line reads `DRY RUN — nothing was changed.` The output lists every folder and file that would be
created, how many existing files would be skipped, where the backup would go, and what would happen with Git. Read it before going on.

Step 2, apply:

```powershell
npm run init-vault -- --apply
```

(The `--` is needed so npm passes `--apply` to the script.) Applying does this, in order:

1. If the vault has any files and something needs to be created, it first copies the whole vault to
   `<state>/backups/pre-init-<UTC timestamp>/`, for example `pre-init-20261205T102030`. If that folder
   already exists, the script stops instead of overwriting it.
2. It creates only what is missing: the numbered top-level folders (`00-System` to `09-Archive`, and
   `99-Meta`), a `README.md` in each, the note templates and schemas under `99-Meta`.
3. It never overwrites an existing file. `Welcome.md` and the `.obsidian/` folder are left alone.
4. If the vault has no `.git` of its own, it runs `git init -b main` in the vault, writes a `.gitignore`
   (skipped if you already have one) that excludes `.obsidian/workspace*.json`, `.obsidian/cache` and
   `.trash/`, and makes one commit, `chore: initialise vault`. A vault that already has its own `.git`
   with history is not touched. A parent repository does not count; the vault gets its own.
   If the Git step fails, the script tries to remove the new `.git` (and the `.gitignore`, if it wrote it) again.
   A `.git` that has no commits at all is not treated as yours: see "A `.git` without commits" below.

The `Vault:` and `State:` lines are printed before anything is written, and the created files and the backup
are listed before the Git step runs. If a step fails part-way, the script prints the error and exits with 1,
but whatever was already created stays in the vault and the backup exists (the output names the backup and
says how many files and folders were already created). A failed Git step is rolled back on a best-effort
basis. If the script cannot remove the new `.git` (for example because Obsidian, an indexer or antivirus has it
open), it says so in the error, and the next run refuses to continue until you have looked at it (below).

Running `--apply` again is safe: it only creates what is missing, files that exist are skipped, and a run that
needs to create nothing takes no new backup. A run that has nothing left to do reports `Created: 0`.

The script exits with 0 on success, 1 on an error (the message is printed as `Error: ...`, for example when
`YOSAI_VAULT_PATH` is missing or the vault folder does not exist), and 2 for an unknown argument.
`npm run init-vault -- --help` prints the usage text.

### A `.git` without commits

If the vault has a `.git` folder that holds no commit, it is probably left over from an interrupted run (for
example Ctrl-C during the Git step, or a rollback that could not finish). The script does not treat it as your
own repository and does not change it: it prints `.git exists but has no commits` and, with `--apply`, exits
with 1 (a dry run only warns). Inspect it, or delete the `.git` folder yourself
(`Remove-Item -Recurse -Force "<vault>\.git"`) and run `--apply` again. A repository with at least one commit is
yours and is always left alone.

## Restore from the pre-init backup

The backup is a plain copy of the vault as it was before the script ran, so restoring is copying files back.
Find it under the state folder, for example `<state>\backups\pre-init-20261205T102030`.

> **Warning: a bulk restore overwrites your newer work.** Every file in the backup replaces the vault's current
> copy. Any note you edited, or any content you added to an existing file, after the backup was taken goes back
> to its old content. Use the bulk restore only right after a bad init. If you have kept working in the vault
> since, restore single files instead (below). Close Obsidian before restoring.

The paths below are examples; use your own.

```powershell
$backup = "C:\Memory\_gateway-state\backups\pre-init-20261205T102030"
$vault  = "C:\Memory\Vault"
```

Restore a single file (create the target folder first if it is missing):

```powershell
Copy-Item -LiteralPath (Join-Path $backup "Welcome.md") -Destination (Join-Path $vault "Welcome.md") -Force
```

Restore everything. First copy the current vault to a new folder, so nothing can be lost by the restore:

```powershell
$safety = "C:\Memory\_gateway-state\before-restore-$(Get-Date -Format yyyyMMddTHHmmss)"
Copy-Item -LiteralPath $vault -Destination $safety -Recurse
Copy-Item -Path (Join-Path $backup "*") -Destination $vault -Recurse -Force
```

The `$safety` folder must not exist yet and must not be inside the vault (the example puts it next to the backups).

A bulk restore can also bring back files that you deleted after the backup was taken, because the backup still
holds them. Folders and files that the script added are not in the backup, so they stay after the copy. New folders can
simply be deleted. To also drop the Git history the script created, delete the vault's `.git` folder
(Git object files are read-only, so use `Remove-Item -Recurse -Force "$vault\.git"`) and the `.gitignore` if the
script wrote it.
