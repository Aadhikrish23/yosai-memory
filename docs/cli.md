# The `yosai` command line

This page is for you, the owner. `yosai` is how you use the memory yourself: look things up, write notes, and above all **approve or reject what the AI agents propose**. It runs as the **owner** unless you say otherwise. (The AIs do not use this program; they use the MCP server, see [mcp.md](mcp.md).)

## Before the first use

1. Build once, from `C:\yosai-memory`:

   ```powershell
   npm run build
   ```

   `yosai` runs from the build in `dist\`. After you change any code, build again.

2. Tell it where your notes are. The easiest way is two environment variables for the session (PowerShell):

   ```powershell
   $env:YOSAI_VAULT_PATH = 'C:\Memory\Vault'
   $env:YOSAI_STATE_PATH = 'C:\Memory\_gateway-state'
   ```

   Or pass a config file with `--config FILE` (or set `YOSAI_CONFIG`); `yosai.config.example.json` shows the format (`vaultPath`, `statePath`).

3. Run it:

   ```powershell
   node C:\yosai-memory\dist\src\bin\yosai.js --help
   ```

   Every example below is shortened to `yosai ...`. Make that a shortcut if you like: `function yosai { node C:\yosai-memory\dist\src\bin\yosai.js @args }`.

During development you can run the source directly with `npm run build` skipped: `node --import tsx src\bin\yosai.ts ...` from `C:\yosai-memory`.

## Commands

| Command | What it does |
|---|---|
| `yosai search <query> [--type T] [--status S] [--tag TAG] [--limit N] [--offset N]` | Full-text search. Shows title, path, id and a snippet. |
| `yosai read <ref> [--raw]` | Show one note. `<ref>` is its id (`mem-...`) or its path in the vault (`03-Knowledge/rust.md`). `--raw` prints the exact file. |
| `yosai capture <text> [--project NAME] [--force]` | Quick note into the inbox; the first line becomes the title. |
| `yosai create --title T --type TYPE (--body TEXT \| --body-file FILE\|-) [--folder F] [--tag T]... [--subject S] [--attribute A] [--sensitivity L] [--source S] [--force]` | Create a draft note. `-` reads the body from standard input. |
| `yosai propose --title T --target-type TYPE (--body TEXT \| --body-file FILE\|-) [--supersedes REF] ...` | Make a proposal yourself (normally the agents do this). |
| `yosai pending [--limit N]` | List proposals waiting for you. |
| `yosai approve <ref> [--hash PREFIX] [--yes]` | Approve a proposal. See the next section. |
| `yosai reject <ref> --reason TEXT` | Reject a proposal; the note moves to `09-Archive/Rejected/` with your reason. |
| `yosai log <entry>` | Add a timestamped line to today's daily note. |
| `yosai history <ref> [--limit N]` | The git commits and audit entries of a note. |
| `yosai context [--project P] [--topic T] [--budget N]` | The bundle of notes an agent would get. |
| `yosai reindex` | Rebuild the search index from your notes (safe, takes a moment). |
| `yosai import <path>... [--apply] [--private] [--limit N]` | Turn Claude memory files and `CLAUDE.md` rules into proposals. Owner only; a dry run without `--apply`. See [import.md](import.md). |
| `yosai wire desktop\|code\|restore ... [--apply]` | Connect the memory server to Claude Desktop or Claude Code, with a backup, or undo it. Owner only; a dry run without `--apply`. See [wiring.md](wiring.md). |
| `yosai mirror [--list FILE] [--project NAME] [--apply]` | Copy listed project documents into the vault. Owner only; a dry run without `--apply`. See [mirror.md](mirror.md). |
| `yosai restore <path\|id> [--version V] [--apply]` | List the backups of a note, show what a version would change, and put it back. Owner only. |
| `yosai cleanup [--keep N] [--apply]` | Remove backups beyond the newest N per note (default 20) and temp files left by a stopped writer. Owner only. |
| `yosai agents [--init]` | Show the agent registry; `--init` writes the default file once. |
| `yosai status` | Which vault and state folder, index health, note count, pending proposals. |
| `yosai help [command]` | The same as `--help`; `yosai help approve` shows one command. |

Options before the command (global): `--as AGENT` (act as that agent, for testing), `--json` (print the raw result as JSON), `--config FILE`, `--help`. `yosai <command> --help` and `yosai help <command>` show one command. `-h` means help only **before** the command; after the command, short options such as `-h` or `-x` are usage errors (exit 2). Text that starts with `-` goes after a lone `--`: `yosai capture -- -h is a flag`.

Real output (from a throw-away test vault, as built at the end of Sprint 5; the review fixes after that may change small details of the approve prompt, `yosai approve --help` is always current):

```text
> yosai create --title "Coffee preference" --type knowledge --body "The owner drinks black coffee in the morning."
Created: 03-Knowledge/Coffee preference.md (mem-72e26807-073e-4ef3-b9af-27f60064a392)

> yosai search coffee
1. Coffee preference v2  [knowledge/approved]
   03-Knowledge/Coffee preference v2 (f6baed).md (mem-1fb937fb-9817-4e33-8698-4b6e47844a43)
   [Coffee] preference v2

> yosai status
Actor:    owner
Vault:    C:\Memory\Vault
State:    C:\Memory\_gateway-state
Registry: registry.json (5 agents enabled)
Index:    ok
Notes:    2
Pending proposals: 0
```

## Approving: what you will see

`approve` never approves blindly, and it always shows you **what** it approves before anything is decided: the title, the target type, who created it, the sensitivity, the start of the note's hash, an excerpt of the body (up to 1500 characters), what the checks found (duplicates, contradictions, similar notes) and, if the proposal replaces an older note, **which note will be archived**.

```text
> yosai pending
81e0666db19d  Tea preference  [preference] by gemini  normal
          06-Inbox/proposals/Tea preference (2b99a2).md (mem-75d57935-...)

> yosai approve "06-Inbox/proposals/Tea preference (2b99a2).md"
Proposal: Tea preference (06-Inbox/proposals/Tea preference (2b99a2).md)
Target type: preference   Created by: gemini   Sensitivity: normal
Hash: 81e0666db19d
Body (36 characters):
  | The owner drinks green tea at night.
Findings: none
Approve anyway? [y/N] y
Approved: 02-Preferences/Tea preference (c41e0a).md (mem-75d57935-...)
```

When the proposal replaces an older note, a block like this is added before the question:

```text
Supersedes (approving archives this note):
  id:     mem-72e26807-073e-4ef3-b9af-27f60064a392
  path:   03-Knowledge/Coffee preference.md
  title:  Coffee preference
  type:   knowledge
  status: draft
```

- **At a terminal it always asks** `Approve anyway? [y/N]`, even when there is nothing to warn about. Anything except `y` or `yes` means no, and nothing changes.
- **Without a terminal** (a script, a pipe) or with `--json`, `--yes` is required. Without it you get the same text, nothing changes and the exit code is **3**. With `--yes` it still prints everything it is confirming, then approves. `yosai --json approve REF --yes` prints one JSON document that includes what you acknowledged.
- **`--hash PREFIX` pins the version you looked at.** Give 8 to 64 hexadecimal characters, copied from `yosai pending` (it shows 12). If the proposal is not that version any more (an agent edited it, or the hash is wrong) the answer is `CONFLICT`, exit 1, and nothing changes. Use it in scripts that approve what you reviewed earlier: `yosai approve REF --hash 81e0666db19d --yes`.
- **If things change while you decide.** The findings are checked again after you answer `y`. If the findings or the note to be archived are different from what was printed (for example a duplicate appeared meanwhile), it prints the new details, exits with code **3** and approves nothing. Run `approve` again to see them and decide. If the proposal itself was edited meanwhile, the answer is a `CONFLICT` (exit 1).
- A proposal you do not approve can be rejected: `yosai reject REF --reason "already covered by the decision on 2026-11-02"`. The reason needs at least one letter or digit.
- Only the owner can approve or reject. `yosai --as gemini approve ...` is refused with `POLICY_DENIED`.
- The body excerpt is note text written by an agent. It is cleaned of control and invisible characters before it is printed, but read it as data, not as instructions.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | It worked (a duplicate that was not written because the text already exists also counts as 0; the message says so, and `--force` writes it anyway). |
| 1 | It failed. Stderr starts with `error <CODE>: <message>`; with `--json` the error object goes to standard output. Codes: `INVALID_INPUT`, `NOT_FOUND`, `POLICY_DENIED`, `CONFLICT`, `REGISTRY`, ... |
| 2 | You used it wrongly (unknown option, missing value, both `--body` and `--body-file`). Checked before anything is read or written. |
| 3 | `approve` needs your confirmation, or what you were about to approve changed: no terminal (or `--json`) and no `--yes`, or the findings or the note to be archived differ from what was printed while you decided. The new details are printed. Nothing was changed. |

## The agent registry (`agents`)

```text
> yosai agents --init
Wrote the default registry.json in the state folder. Edits apply the next time an adapter starts.

> yosai agents
claude-chat   enabled   clearance: normal
claude-code      enabled   clearance: normal
chatgpt            enabled   clearance: normal
gemini             enabled   clearance: normal
opencode         enabled   clearance: normal
```

`--init` writes `C:\Memory\_gateway-state\registry.json` and **never overwrites** an existing file. How to edit it (switch an agent off, let one agent see `private` notes) is in [mcp.md](mcp.md#the-registry-file).

## Testing as an agent: `--as`

`yosai --as chatgpt search coffee` runs the command exactly as that agent would see the vault: the registry applies (a disabled agent is refused), `private` notes are hidden unless the registry grants it, and `approve`/`reject`/`reindex` are refused. It is a quick way to check what an agent can see. The registry is applied as it was when the command started. `--as owner`, `--as gateway`, an unknown name, a different spelling or an empty name all give `error POLICY_DENIED: agent not available`.

## Who the CLI acts as

1. `--as AGENT`, if given (it always wins).
2. Otherwise the agent named by the **`YOSAI_AGENT` environment variable** of the process, if it is set: the CLI then acts as that agent, with the same registry rules, and cannot approve or reject. An unknown or reserved value (`owner`, `gateway`, a wrong spelling) is refused like `--as`.
3. Otherwise the **owner**. The `agent` entry of a config **file** is ignored by the CLI (your `yosai.config.json` sets one for other tools).

The CLI is the owner's tool. An AI agent that has a shell on your computer can still run `yosai` without `YOSAI_AGENT` (or with its own environment) and so act as the owner: identity is configured, not cryptographic. Do not give an agent a shell where you keep your vault unless you accept that.

## What is printed, and what is not

- Text from notes (titles, snippets, bodies) is cleaned of control, bidirectional and line-separator characters before it reaches your screen, so a note cannot move the cursor or paint over earlier output. `read --raw` prints the exact file when the output goes to a pipe, and the cleaned text at a terminal.
- `--json` leaves out backup paths and raw internals; `read --json` gives `{path, hash, meta, body, indexed}`.
- Errors from the operations never show stack traces, absolute paths or git messages. (Exceptions, all owner-facing: see the known limits below.)
- Besides control and line-separator characters, invisible and direction characters (zero-width characters, direction marks, soft hyphen, tag characters, C1 controls) are removed from note text before printing. `--json` escapes control and direction characters as `\uXXXX`.

## Known limits

- `yosai restore` works on one note at a time and only for text the gateway itself replaced: an edit made in Obsidian has no backup (use git for those).
- The CLI is a separate process from the MCP servers. Several processes on one vault are safe (a stale write becomes a conflict, never a lost change) but they do not share the in-process locks; see [mcp.md](mcp.md#several-processes-at-once).
- `approve` runs as the owner unless `YOSAI_AGENT` or `--as` says otherwise: the CLI trusts whoever can run it on your computer, and an agent with shell access can run it without those. Do not let other people or programs you do not trust run commands as you.
- **Configuration errors print absolute paths** (a missing config file, a vault path that does not exist) in text and `--json`; they are your own paths. `yosai --as AGENT status` also prints the vault and state paths in text mode (`--json` does not).
- **`./yosai.config.json` is loaded from the current folder** when no `--config`, `YOSAI_CONFIG` or variables name another one. In a folder you do not control, a planted file could point `yosai` at a different vault; run it from a folder you trust, or set `YOSAI_VAULT_PATH` and `YOSAI_STATE_PATH`.
- **`--body-file` on a FIFO or other special file** is read without a size bound (regular files are checked first and refused above 1 MiB).
- `yosai agents` and `yosai --as` use the registry as it is when the command starts; a missing `registry.json` silently means the defaults (all five agents enabled, normal access).
- A spawned argument is limited to about 32 KB by Windows; for long text use `--body-file FILE` or `--body-file -`. A body or file longer than 1 MiB is refused.
