# Any other MCP client: example configuration

**This is an example only.** Only `yosai wire` edits a configuration, and only for Claude Desktop and Claude Code ([../wiring.md](../wiring.md)); other clients you set up by hand. Use this page for ChatGPT-style desktop clients, Gemini tools, the Hina agent, an editor plug-in, or your own script: anything that can start a program and talk MCP over standard input and output (stdio).

## Before you start

1. `npm run build` in `C:\yosai-memory`.
2. Pick the agent name for this client from the list: `claude-chat`, `claude-code`, `chatgpt`, `gemini`, `opencode`. One name per client; two clients with the same name cannot be told apart in the audit log.
3. Optional: `node C:\yosai-memory\dist\src\bin\yosai.js agents --init` creates the registry file where you can switch an agent off or give it `private` access ([../mcp.md](../mcp.md#the-registry-file)).

## What to tell the client

| Setting | Value |
|---|---|
| Transport | stdio |
| Command | `node` (or the full path to `node.exe`) |
| Arguments | `C:\yosai-memory\dist\src\bin\yosai-mcp.js` |
| Environment | `YOSAI_VAULT_PATH=C:\Memory\Vault`, `YOSAI_STATE_PATH=C:\Memory\_gateway-state`, `YOSAI_AGENT=<agent name>` |

In the common `mcpServers` JSON format:

```json
{
  "mcpServers": {
    "yosai-memory": {
      "command": "node",
      "args": ["C:\\yosai-memory\\dist\\src\\bin\\yosai-mcp.js"],
      "env": {
        "YOSAI_VAULT_PATH": "C:\\Memory\\Vault",
        "YOSAI_STATE_PATH": "C:\\Memory\\_gateway-state",
        "YOSAI_AGENT": "gemini"
      }
    }
  }
}
```

If the client has no way to set environment variables, create a small config file and point to it with `YOSAI_CONFIG` (`vaultPath`, `statePath`, `agent`; see `yosai.config.example.json`). Environment variables win over the file.

## A quick test without any client

You can talk to the server by hand. In PowerShell (set the three variables first), start it and type one JSON message per line:

```powershell
$env:YOSAI_VAULT_PATH = 'C:\Memory\Vault'
$env:YOSAI_STATE_PATH = 'C:\Memory\_gateway-state'
$env:YOSAI_AGENT = 'gemini'
node C:\yosai-memory\dist\src\bin\yosai-mcp.js
```

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"hand","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"coffee"}}}
```

Each answer is one line of JSON. Close the input (Ctrl+Z, Enter in PowerShell) to stop it. Note that **no message may contain `actor`**: the server decides who the caller is.

## What the client gets, and what it does not

Eleven `memory_*` tools (search, read, create, capture, daily_log, update, link, history, context, propose, pending). No approve, reject or reindex. Errors are `{code, message, hint?}` with `isError: true`, never paths or stack traces. A message line longer than 1 MiB is dropped and answered with an error; the server keeps running. The full list and rules are in [../mcp.md](../mcp.md).

## Honest limits

Identity is configured, not cryptographic (whoever writes this configuration chooses the agent name); registry changes need a restart of the server; per-process locks (several processes on one vault are safe but give noisier conflicts and can overshoot the 50-proposal cap by one per extra process); on Windows a kill signal ends the server at once without a tidy-up; no HTTP until Sprint 8; `yosai restore` comes in Sprint 7.
