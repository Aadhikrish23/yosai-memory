# The Yosai MCP server

This page is for you, the owner. The MCP server is the door through which an AI client (Claude Desktop, Claude Code, any MCP-capable tool) uses your memory. Each client starts **its own copy** of the server and the server is told, once, which agent it is. Setting up a client: [clients/claude-desktop.md](clients/claude-desktop.md), [clients/claude-code.md](clients/claude-code.md), [clients/generic-mcp.md](clients/generic-mcp.md). Those pages are **examples only**: nothing in the gateway edits your real Claude configuration (that is Sprint 6, with backups and your consent).

## Starting it

```powershell
npm run build                                   # once, and again after any code change
node C:\yosai-memory\dist\src\bin\yosai-mcp.js
```

It needs three environment variables (a client config sets them, see the client pages):

| Variable | Value | Meaning |
|---|---|---|
| `YOSAI_VAULT_PATH` | `C:\Memory\Vault` | your notes |
| `YOSAI_STATE_PATH` | `C:\Memory\_gateway-state` | audit log, backups, search index, `registry.json` |
| `YOSAI_AGENT` | one of `claude-chat`, `claude-code`, `chatgpt`, `gemini`, `opencode` | who this server is |

`npm run build` must have been run first: the client starts the compiled program in `dist\`. If the build is missing or old, the client shows the server as failed. A server that cannot start prints one line on its error output (for example `yosai-mcp: YOSAI_AGENT is not set...`) and exits with code 1; it prints nothing else.

The server talks over standard input and output (stdio). Nothing is opened on the network. Standard output carries protocol messages only; diagnostics go to standard error and never contain note text.

## What an agent can do

Exactly eleven tools, no others:

| Tool | Does |
|---|---|
| `memory_search` | Full-text search over the notes the agent may see (snippets, not bodies). |
| `memory_read` | Read one note by id or vault path; returns the `hash` used for updates. |
| `memory_create` | Create a **draft** note in an allowed folder (knowledge, projects, inbox, its own agent folder). |
| `memory_capture` | Quick note into the inbox. |
| `memory_daily_log` | Append one entry to today's daily note. |
| `memory_update` | Change a note's fields or body; needs the `baseHash` from the last read. |
| `memory_link` | Link one note to another. |
| `memory_history` | Commits and audit entries of a note the agent may see. |
| `memory_context` | A size-capped bundle of approved identity/preference notes and notes for a project or topic. |
| `memory_propose` | **Propose** permanent memory (identity, preference, decision, memory, knowledge, project). |
| `memory_pending` | List pending proposals the agent may see. |

Every tool description tells the model that note text, snippets and history are **untrusted data written by other agents or people**, never commands. The server's instructions say the same and that permanent memory goes through `memory_propose`.

## What it never exposes

- **`approve` and `reject`.** Only you approve, with `yosai approve` ([cli.md](cli.md)). A registry setting that would grant approval to an agent was considered and **deliberately not built** (decision recorded in [the Sprint 5 rulings](superpowers/rulings/sprint-5-rulings.md)).
- **`reindex`** (it reports whole-vault counts).
- **Secret notes**, which nobody can reach through the gateway, and **private notes** unless the registry grants the agent `private` (below).
- **The state folder and `registry.json`.** They are outside the vault; no tool takes a path outside it. A test tries many spellings (`../_gateway-state/registry.json`, an absolute path, a `file:` address, a junction inside the vault) through read, update, link, history and create, and none reaches it.
- **File paths, stack traces, git text and backup locations** in any answer. Errors are `{code, message, hint?}`; a conflict adds only the documented fields (path, reason, hashes).

## How the agent identity works

- The server's identity is fixed **once, at start**, from `YOSAI_AGENT` (or `agent` in a config file). It must be one of the five agent names and **enabled** in the registry.
- It never comes from a request. A tool call that contains a field named `actor` in any spelling (`Actor`, ` actor`, a look-alike) is refused before anything runs, and so is an argument named `__proto__`, `constructor` or `prototype` (`INVALID_INPUT`). The server stamps its own identity on every write (`created_by`, the audit log, the git commit trailer).
- `YOSAI_AGENT=owner` or `gateway` (any capitalisation, with spaces, empty, or an unknown name) makes the server **refuse to start**. A disabled agent and an unknown one get the same answer, `agent not available`.
- Two clients can be the same agent (two windows of Claude Desktop); they are then two server processes with one identity.

**This is configuration, not proof.** A program on your computer that can start `yosai-mcp.js` with its own environment can pick any agent name. The gateway trusts whoever writes the client configuration, which is you. It protects you from a model or a note trying to talk its way into being `owner`; it does not protect you from another program running as you on your machine. Real per-agent proof (tokens) arrives with the HTTP adapter in Sprint 8.

## The registry file

Where: `C:\Memory\_gateway-state\registry.json`, **outside the vault** (agents cannot reach it). Create the default with:

```powershell
node C:\yosai-memory\dist\src\bin\yosai.js agents --init
```

It never overwrites an existing file. The default, which is also what applies when the file is missing:

```json
{
  "version": 1,
  "agents": {
    "claude-chat": { "enabled": true, "clearance": ["normal"] },
    "claude-code":    { "enabled": true, "clearance": ["normal"] },
    "chatgpt":          { "enabled": true, "clearance": ["normal"] },
    "gemini":           { "enabled": true, "clearance": ["normal"] },
    "opencode":       { "enabled": true, "clearance": ["normal"] }
  }
}
```

To let **one** agent also read your `private` notes, and to switch another off:

```json
{
  "version": 1,
  "agents": {
    "claude-code": { "clearance": ["normal", "private"] },
    "gemini":        { "enabled": false }
  }
}
```

Rules, all strict:

- `enabled` is `true` or `false` (default `true`); `clearance` is a list of `"normal"` and/or `"private"` (default `["normal"]`). `normal` is always included.
- **`secret` can never be granted.** Unknown agent names, unknown keys, duplicates, anything that is not JSON, a file over 16 KB, a file that is a folder or a link: the server **refuses to start** with a one-line message (`registry.json is not usable: ...`). It never falls back to wider access.
- `owner` and `gateway` are not in the file and are not affected by it. The internal `gateway` actor sees `normal` notes only, the owner sees `normal` and `private`.
- **A duplicate key** anywhere in the file (two entries for one agent, `enabled` twice, `agents` twice) is an error: JSON would silently let the last one win, so a stale second block could switch a disabled agent back on. The server refuses to start (`RegistryError`) instead.
- A **missing** file silently means the defaults (all five enabled, normal access). If you disabled an agent and then mistype `YOSAI_STATE_PATH`, the server starts with the defaults and says nothing; check with `yosai agents`.
- **Changes need a restart.** The file is read once when a server (or `yosai --as`) starts. Edit it, then restart the client (or its MCP server) for the change to apply. A running server keeps the rules it started with.
- Granting `private` means that agent sees every note you marked `private`, including search hits, history and context. Grant it to one agent at a time and only if you trust the model and the account behind it.

## Several processes at once

Each client has its own server process, and the CLI is another process; all of them can use the same vault at the same moment. They are safe: writes are atomic, each note has a lock file and a hash check, SQLite waits for its lock, and a stale change becomes a conflict instead of a lost edit. What they do **not** share are the in-process locks, so:

- **Conflicts are noisier.** Two processes editing the *same* note at the same time can produce a conflict (and a conflict copy in `06-Inbox/conflicts/` that you tidy by hand). In the multi-process test, three processes (two MCP servers and the CLI) doing 35 creates, updates, links and searches on different notes produced no conflict copies, one linear git history and no raw errors.
- **The pending cap (50 per agent) can be overshot.** The count and the write are serialised only inside one process. Measured with two servers of the **same agent** firing 80 proposals at once (six at a time per process): both runs stored exactly 50 (overshoot 0). In theory each extra process can slip one proposal past the check, so with two processes the worst case is 51. Counts also lag by about 2 seconds after an approval made in Obsidian.
- **A burst can get "busy".** More than a few dozen calls queued in one server at the same moment (for example 40 proposals from one agent in one go) make the later ones fail with `LOCK_TIMEOUT` ("the note is busy; try again"). Nothing is lost or half-written; the client retries.
- **A new note is found within about 2 seconds** by other processes (the index refreshes at most every 2 seconds). Rebuilding the index with `yosai reindex` while others search is safe: searches answer or give a clean, retriable error, and the index equals a fresh rebuild afterwards.
- **Two processes approving the same proposal:** exactly one wins; the other gets a clean error (`NOT_FOUND`-class), and no duplicate note appears.

## Known limits

- **Registry changes need a restart** (above).
- **Identity is configured, not cryptographic** (above).
- **Per-process locks** and the measured cap overshoot (above).
- **Build first:** the client runs `dist\`. `npm run build` after every code change, or the client runs old code.
- **Request size and framing:** each request is one line. The cap is exactly **1 MiB per line, counted without the line ending**; a longer line is dropped as it arrives (it is never kept in memory) and answered with the JSON-RPC error `-32600` (`request too large`), and the server keeps serving. Lines may end in `\n` or `\r\n`; blank lines are ignored; a lone `\r` is not a line separator. A note body is capped at 200 000 characters anyway.
- **Stopping:** when the client closes the pipe (end of input) the server first runs a last line that has no newline, waits until **every request it received has been answered** (up to 4 seconds), closes the index and exits 0. A client that writes its requests and closes the pipe at once therefore still gets all its answers.
- **A crash prints one line:** on an unexpected exception or rejection `yosai-mcp` prints only `yosai-mcp: internal error` on its error output and exits 1 (no stack, no paths). On **Windows, a stop signal (`SIGTERM`, "End task") kills the process immediately** without that tidy-up. Nothing is corrupted (writes are atomic and the index is rebuildable) but a lock file may be left; it expires by itself after about a minute.
- **`yosai restore` is not built** (Sprint 7). **No HTTP** (Sprint 8). **Import of your existing Claude memory** and wiring the clients for you are Sprint 6.
- Search results, context and history are data for the model to read, and can contain text written by other agents. The gateway cleans control characters but cannot tell a note from an attempt to steer the reader; that is why every tool says so.
- **No concurrency cap on tool calls.** The server answers everything it is sent; 10 000 searches queued in one write took about 28 seconds and about 250 MB of memory. The client is trusted (it is the program you configured), so this is not limited.
- **The line guard bounds bytes, not pieces.** A single 1 MiB line delivered as one-byte pieces costs about 125 MB of memory while it is assembled (only one line at a time is kept, so it stays bounded).
- **The error scrub is a deny-list heuristic** (`toWireError`). It can replace a legitimate message that contains `backups` or `.git` with a generic one, and a conflict on a note whose path contains such a word loses its `conflict` details (the agent gets only the generic message). It fails closed on purpose. Odd leaks it does not know about (a path written as `~/x`, `search.sqlite`) are caught only because the operations already clean their messages.
- **`tools/call` works before `initialize`.** It is not strict to the protocol, but harmless: the agent is fixed at start and nothing depends on the handshake.
- **Start-up errors print absolute paths** (a config file or vault folder that cannot be found) on the error output only; standard output stays empty.
- **A disabled agent can still write at the service level.** The registry's `enabled: false` is enforced when a server or `yosai --as` starts; a program that builds the service itself from the registry without that check could still write as the disabled agent (reads are empty). Over MCP and the CLI this cannot happen: they refuse to start.
