# Claude Desktop (account A): example configuration

**The recommended way is `yosai wire desktop`** ([../wiring.md](../wiring.md)): it shows the change first, backs the file up and can undo it. The rest of this page is the same entry by hand; if you do that, back up the file first (copy `claude_desktop_config.json` to a safe place) and keep the copy until you are sure everything works.

Claude Desktop is **account A** and uses the agent name `claude-chat`.

## Before you start

1. `npm run build` in `C:\yosai-memory` (the client runs the compiled program in `dist\`). Run it again after every code change.
2. Optional but recommended: `node C:\yosai-memory\dist\src\bin\yosai.js agents --init` once, to create `C:\Memory\_gateway-state\registry.json`. Without the file, all five agents are enabled with normal access, which is also the default. See [../mcp.md](../mcp.md#the-registry-file).

## The configuration

Claude Desktop reads `claude_desktop_config.json` (in Claude Desktop: Settings, Developer, Edit Config). Add this to it (merge it with any `mcpServers` you already have; do not paste a second `mcpServers` key):

```json
{
  "mcpServers": {
    "yosai-memory": {
      "command": "node",
      "args": ["C:\\yosai-memory\\dist\\src\\bin\\yosai-mcp.js"],
      "env": {
        "YOSAI_VAULT_PATH": "C:\\Memory\\Vault",
        "YOSAI_STATE_PATH": "C:\\Memory\\_gateway-state",
        "YOSAI_AGENT": "claude-chat"
      }
    }
  }
}
```

JSON needs every backslash doubled (`\\`). Quit Claude Desktop completely (also from the tray) and start it again. The `yosai-memory` server should appear with eleven tools (`memory_search`, `memory_read`, ...). There is no `approve` tool: you approve with `yosai approve` ([../cli.md](../cli.md)).

## Check that it works

Ask Claude: "Search my memory for coffee" or "Capture a note: test from Claude Desktop". Then on your side: `yosai search "test from Claude Desktop"` or `yosai status`. The note's `created_by` is `claude-chat`.

## If it does not start

- The server shows as failed: run it by hand and read the one error line: `node C:\yosai-memory\dist\src\bin\yosai-mcp.js` (with the three variables set). Typical causes: `npm run build` not run, `YOSAI_AGENT` missing or misspelt, a mistake in `registry.json` (the message says `registry.json is not usable: ...`).
- `node` is not found by Claude Desktop: put the full path to `node.exe` in `command` (for example `C:\\Program Files\\nodejs\\node.exe`).
- After you edit `registry.json`, restart Claude Desktop: the registry is read when the server starts.

## Honest limits

Identity is configured, not cryptographic (anything that can start the server with `YOSAI_AGENT` set can claim that agent); registry changes need a restart; per-process locks mean a second client on the same vault gets noisier conflicts; no HTTP until Sprint 8; `yosai restore` (of notes) comes in Sprint 7. Details: [../mcp.md](../mcp.md#known-limits).
