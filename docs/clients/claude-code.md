# Claude Code (account B): example configuration

**The recommended way is `yosai wire code`** ([../wiring.md](../wiring.md)): it shows the change first, backs the file up and can undo it. The rest of this page does the same by hand; if you do that, `claude mcp add` changes the Claude Code configuration file for the account you run it under: back up that file first (`.claude.json` in the configuration directory, see below).

Claude Code is **account B** and uses the agent name `claude-code`.

## Before you start

1. `npm run build` in `C:\yosai-memory`, and again after every code change.
2. Optional: `node C:\yosai-memory\dist\src\bin\yosai.js agents --init` (creates `C:\Memory\_gateway-state\registry.json`; without it the defaults apply, see [../mcp.md](../mcp.md#the-registry-file)).

## Add the server

From PowerShell:

```powershell
claude mcp add yosai-memory --scope user `
  -e YOSAI_VAULT_PATH="C:\Memory\Vault" `
  -e YOSAI_STATE_PATH="C:\Memory\_gateway-state" `
  -e YOSAI_AGENT=claude-code `
  -- node C:\yosai-memory\dist\src\bin\yosai-mcp.js
```

Check: `claude mcp list` shows `yosai-memory`; inside Claude Code the `/mcp` command shows it as connected with eleven tools. `--scope user` makes it available in every project; `--scope project` would write a `.mcp.json` into the current folder, which you would then have to keep free of anything personal.

The same thing as JSON (what `claude mcp add-json yosai-memory '<json>'` or a `.mcp.json` file holds):

```json
{
  "type": "stdio",
  "command": "node",
  "args": ["C:\\yosai-memory\\dist\\src\\bin\\yosai-mcp.js"],
  "env": {
    "YOSAI_VAULT_PATH": "C:\\Memory\\Vault",
    "YOSAI_STATE_PATH": "C:\\Memory\\_gateway-state",
    "YOSAI_AGENT": "claude-code"
  }
}
```

## Account B has its own configuration directory

Your two Claude accounts are kept apart by `CLAUDE_CONFIG_DIR` (account B currently uses `C:\claude-second`). `claude mcp add` writes into whichever configuration directory is active in that shell, so run it **in the environment that account B uses**:

```powershell
$env:CLAUDE_CONFIG_DIR = 'C:\claude-second'
claude mcp add yosai-memory --scope user ...   # as above
```

Without that, the server would be added to the default account's configuration. Account A (Claude Desktop) is a separate program with its own file ([claude-desktop.md](claude-desktop.md)); do not give both accounts the same `YOSAI_AGENT`, or the audit log can no longer tell them apart.

## Check that it works

Ask Claude Code: "Use the yosai-memory server to capture a note: test from Claude Code". Then `yosai search "test from Claude Code"`; the note's `created_by` is `claude-code`. To see what this agent can see without involving the model: `yosai --as claude-code search coffee`.

## Honest limits

Identity is configured, not cryptographic; registry changes need a restart of Claude Code (or `/mcp` reconnect); per-process locks mean two clients on one vault get noisier conflicts; no HTTP until Sprint 8; `yosai restore` (of notes) comes in Sprint 7. Details: [../mcp.md](../mcp.md#known-limits).
