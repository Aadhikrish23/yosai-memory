# Connecting your Claude accounts (`yosai wire`)

`yosai wire` registers the memory server (`yosai-memory`) with Claude Desktop and Claude Code. It shows what it would do, changes nothing until you add `--apply`, and keeps a backup so you can undo it. Only you can run it; an AI agent is refused.

## Before you start

1. `npm run build` in `C:\yosai-memory` (the clients run the compiled program).
2. Set `YOSAI_VAULT_PATH` and `YOSAI_STATE_PATH` (see [cli.md](cli.md)). **These two paths are written into the Claude configuration**, so check them in the dry run.
3. Close Claude Desktop (also from the tray), and close Claude Code sessions of the account you are about to change.

The server is started with the same `node.exe` that runs this command, from the repository you run it from. If you move the repository or reinstall Node somewhere else, wire again.

## Claude Desktop (account A)

The config file is the one Claude Desktop opens under Settings, Developer, Edit Config (normally `%APPDATA%\Claude\claude_desktop_config.json`). `wire` only acts on a file with the name `claude_desktop_config.json`.

```powershell
yosai wire desktop --config-file "$env:APPDATA\Claude\claude_desktop_config.json" --agent claude-chat
yosai wire desktop --config-file "$env:APPDATA\Claude\claude_desktop_config.json" --agent claude-chat --apply
```

Only the `yosai-memory` entry under `mcpServers` is added or replaced. Other settings and servers stay; the file's byte-order mark, line endings and indentation are kept. A file that is not valid JSON (or has a repeated key, or is a link) is refused and left alone. So is a file with a number that rewriting would change (`1.0`, `1e5`, a very long integer): the message names the setting, and you add the entry by hand ([clients/claude-desktop.md](clients/claude-desktop.md)). A missing file is created. Start Claude Desktop again afterwards.

## Claude Code (account B)

Account B keeps its configuration in `C:\claude-second`:

```powershell
yosai wire code --config-dir "C:\claude-second" --agent claude-code
yosai wire code --config-dir "C:\claude-second" --agent claude-code --apply
```

For the default account (no `CLAUDE_CONFIG_DIR`, file `%USERPROFILE%\.claude.json`) use `--config-dir default`. An empty `--config-dir` (for example an unset variable) is refused.

Yosai does not edit `.claude.json` itself: it runs Claude Code's own `claude mcp add-json --scope user` command, then checks that the entry is there.

| Option | Meaning |
|---|---|
| `--claude <path>` | Where `claude.exe` (or its `cli.js`) is, if it is not found on `PATH`. A `.cmd` or `.ps1` shim is not accepted. |
| `--replace` | Overwrite an existing `yosai-memory` entry (it is removed, then added). Without it an existing entry is only reported. |

If the command fails, the message names the backup. If `--replace` fails, `wire` tries to put the old entry back and says whether it is back; if it is not, it says how to recover it from the backup. After a successful `--replace`, `restore` removes the new entry but does not bring the old one back (it is in the backup file).

## Check that it works

Start the client and ask it to capture a note ("test from Claude Desktop"). Then `yosai search test`. More in [clients/claude-desktop.md](clients/claude-desktop.md) and [clients/claude-code.md](clients/claude-code.md).

## Undo

Every `--apply` prints a backup path and the command to undo it. Backups are in `<state folder>\config-backups\`.

```powershell
yosai wire restore "C:\Memory\_gateway-state\config-backups\<file>.json"          # look
yosai wire restore "C:\Memory\_gateway-state\config-backups\<file>.json" --apply  # do it
```

- **Claude Desktop**: the file is put back exactly as it was, byte for byte (or removed if there was none). Anything changed in that file since the backup is undone too; the current version is backed up first.
- **Claude Code**: only the `yosai-memory` entry is removed (with `claude mcp remove`; add `--claude <path>` if needed). The whole `.claude.json` is **not** copied back, because that would also roll back sign-in and session state. The backup stays there if you ever need it by hand.

## Keep the backups private

A backup of `.claude.json` contains **account sign-in tokens**, and a desktop config may hold keys of other servers. They are kept only in the state folder and never printed. Do not share or upload that folder. Delete old backups when you are sure you no longer need them (nothing removes them automatically).
