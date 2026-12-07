# Yosai Gateway: memory operations

**In five lines:**

1. Agents (and you) use these operations on the vault: `read`, `search`, `create`, `capture`, `dailyLog`, `update`, `link`, `history`, `context`, `reindex` and, for permanent memory, `propose`, `pending`, `approve` and `reject` (the story of those four is in [lifecycle.md](lifecycle.md)). They are plain TypeScript functions, and since Sprint 5 also reachable through the `yosai` command line for you ([cli.md](cli.md)) and an MCP stdio server for the AI agents ([mcp.md](mcp.md)). There is no HTTP API yet (Sprint 8).
2. Every write still goes through the storage core ([storage.md](storage.md)): atomic, backed up, audited, one git commit each. Every operation, reads included, adds one line to the audit log.
3. Agents can only create and change simple `draft` notes in the "auto" folders. Anything that would be approved, canonical, identity, or in a protected folder is refused. (To ask you to approve something an agent uses `propose`; only you can `approve` or `reject` it.)
4. Notes you marked `private`, `secret`, or that have no valid Yosai front matter are invisible to agents: not found, not searchable, not in history or context. `secret` notes are invisible to everyone, you included, through the gateway.
5. Search uses a small index file that can always be thrown away and rebuilt from your notes. If it is lost or damaged the gateway rebuilds it by itself. Known limits are listed honestly at the end.

This document describes what the code does today. It was written from the code and its tests (`tests/operations-scenarios.test.ts` and the other `tests/service-*.test.ts` files).

## Contents

The plain-language story of proposing, approving and archiving is in [lifecycle.md](lifecycle.md).

- [Using it](#using-it)
- [The operations](#the-operations)
- [Who may do what](#who-may-do-what)
- [The folder policy file](#the-folder-policy-file)
- [What is hidden from whom](#what-is-hidden-from-whom)
- [The search index and how to rebuild it](#the-search-index-and-how-to-rebuild-it)
- [Audit log and git](#audit-log-and-git)
- [Errors](#errors)
- [Limits](#limits)
- [Known limits and deferred items](#known-limits-and-deferred-items)
- [Security notes for the adapters](#security-notes-for-the-adapters)

## Using it

```ts
import { createMemoryService } from './src/index.js';

const svc = await createMemoryService({ vaultPath, statePath });   // paths come from Config
const hits = await svc.search({ actor: 'claude-code', query: 'rust ownership' });
const note = await svc.read({ actor: 'claude-code', ref: hits.hits[0].path });
await svc.update({ actor: 'claude-code', ref: note.note.path, baseHash: note.note.hash, body: 'new text' });
await svc.close();                                                    // releases the index file
```

- Every call names an `actor`: one of `claude-chat`, `claude-code`, `chatgpt`, `gemini`, `opencode` (agents), `owner` (you) or `gateway`. An unknown actor is refused. Called from code, the caller says who it is. The MCP server and the CLI do not let a client choose: the MCP server fixes the agent at start and the CLI is the owner (or `--as AGENT`); the registry ([mcp.md](mcp.md#the-registry-file)) decides which agents are enabled and what each may see. Identity is configured, not cryptographic.
- Inputs are checked strictly: an unknown field is an error, never ignored.
- A note is named by `ref`: its id (`mem-<uuid>`) or its vault-relative path with forward slashes (`03-Knowledge/rust.md`).
- Exported from `src/index.ts`: `createMemoryService`, `OpError`, `defaultClearance`, `createFtsProvider`, the input schemas (`CreateInputSchema`, ...) and all input and result types.

## The operations

| Operation | What it does | Main inputs | Result |
|---|---|---|---|
| `read` | Reads one note fresh from disk. | `ref` | `{ note, indexed }`. `note` has `path`, `meta`, `body`, `raw`, `hash`. `indexed` is false when the index row had to be refreshed first. |
| `search` | Full-text search over the notes the actor may see. | `query`, optional `filters` (`types`, `statuses`, `tags` (all must match), `pathPrefix`, `createdBy`), `limit`, `offset` | `{ hits, limit, offset }`. A hit is `id`, `path`, `title`, `type`, `status`, `snippet`, `score`. Never the body. |
| `create` | Makes a new note: `draft`, `auto`, with the actor as author. | `title`, `type` (`knowledge`, `project`, `inbox`, `agent`), `body`, optional `folder`, `tags`, `subject`, `attribute`, `sensitivity`, `source`, `force` | `{ created: true, id, path, hash, write }`, or `{ created: false, duplicateOf }` when a visible note has the same text. |
| `capture` | Quick capture into `06-Inbox`. The first line becomes the title; tagged `agent:<actor>` and `project:<project>`. | `text`, optional `project`, `force` | Same as `create`. |
| `propose` | Asks for permanent memory. Writes a proposal note; the owner approves or rejects it later (`approve`, `reject`). | `title`, `targetType` (`identity`, `preference`, `decision`, `memory`, `knowledge`, `project`), `body`, optional `subject`, `attribute`, `tags`, `sensitivity` (`normal` or `private`), `supersedes` (note id or path), `source`, `force` | `{ proposed: true, id, path, hash, findings, write }`, or `{ proposed: false, duplicateOf, findings }` when a visible note has the same text. |
| `approve` | Owner only. Promotes a pending proposal to its target folder as an approved note. | `ref`, `baseHash`, optional `acknowledge`, optional `dryRun` | `{ approved: true, id, path, hash, supersededId?, warnings, write }`, or `{ approved: false, reason: 'findings', findings, supersedes? }`. `warnings` is a list of fixed words (`supersede-skipped`, `supersede-changed`, `supersede-failed`, `index-stale`). |
| `reject` | Owner only. Rejects a pending proposal with a reason and archives it. | `ref`, `baseHash`, `reason` | The write result (`path` is under `09-Archive/Rejected`). |
| `pending` | Lists the pending proposals the actor can see, newest first. | optional `limit` (default 20, at most 50) | `{ proposals: [{ id, path, title, targetType, createdBy, supersedes, willSupersede, sensitivity, expires, confidence, updated, hash }] }`; `supersedes` is `{ id, path, title, type, status }` or `null`; `willSupersede` is true only when `approve` would supersede that note right now. |
| `dailyLog` | Appends `- HH:MM [actor] entry` to today's `08-Daily/YYYY-MM-DD.md` (local date), creating it if needed. | `entry` | `{ created, path, noteId, changed, hashAfter, commit, gitNote }`: one shape for create and append. |
| `update` | Changes front matter fields and/or replaces the body. | `ref`, `baseHash` (from your last read), `set`, `body` | The write result: `path`, `noteId`, `changed`, `hashBefore`, `hashAfter`, `commit`, `gitNote`. |
| `link` | Adds `[[target]]` to the `links` field of the `from` note and `- relation: [[target]]` under its `## Links` heading. | `from`, `to`, `relation` (`related`, `depends-on`, ...) | The write result. |
| `history` | The git commits and audit entries of a note the actor can see, newest first. | `ref`, optional `limit` | `{ path, commits, audit }`. |
| `context` | A size-capped bundle of what a client should know before it starts: approved identity and preference notes, matching project notes and decisions, and search hits. | optional `project`, `topic`, `budget` | `{ items, charsUsed, budget, truncated }`. An item is `id`, `path`, `type`, `title`, `excerpt`, `hash`. |
| `reindex` | Rebuilds the whole search index from the vault. Owner and gateway only. | none | `{ scanned, added, updated, removed, skipped }`. |

Details worth knowing:

- **Search words.** Only words count (letters, digits, underscore, in any script). All words must be present; the last one also matches as a start (`own` finds `ownership`). `AND`, `OR`, quotes, `*`, `-`, `:` and brackets have no special meaning: they are ignored or plain words. Case and accents do not matter. At most 32 words are used. A query with no words (`!!!`) finds nothing. Hits are ranked with the title weighing more than tags, and tags more than the body. `score` is only the position (1, 1/2, 1/3, ...), never a raw search score. Notes with status `archived`, `rejected` or `superseded` are left out unless you ask for that status in `filters.statuses`.
- **Snippets** show a few words around the first match with the matched words in `[brackets]`. A search for a word that is in the title and the body shows the title.
- **`create` and file names.** The file name comes from the title (letters, digits, spaces, `-`, `_`, `(`, `)`; everything else becomes a space; at most 80 characters). Agents always get a short random suffix, `Title (a1b2c3).md`, so they can never tell whether a file with that name already exists. You and the gateway get clean names, with `(2)`, `(3)` when the name is taken. An agent that does not give a `folder` writes to `03-Knowledge` (`knowledge`), `02-Projects` (`project`), `06-Inbox` (`inbox`) or `05-Agents/<its own name>` (`agent`). The note is `draft`, tier `auto`, sensitivity `normal` unless the caller asks for `private`.
- **Duplicates.** If another note the actor can see has exactly the same text (ignoring case and spacing; empty text never counts), `create` and `capture` write nothing and say which note it is. `force: true` skips the check. Similar (not identical) notes are reported by `propose`, not by `create`.
- **`propose`.** The note goes to `06-Inbox/proposals/<title>.md` (agents get a random 6-hex suffix, you and the gateway `(2)` counters) with `type: proposal`, `status: proposed`, `tier: auto`, `created_by` the actor, `source` `agent:<actor>` unless given, `sensitivity` as given (default `private` for `identity`, otherwise `normal`; never `secret`) and these extra keys: `target_type`, `proposes_supersedes` (only with `supersedes`), `finding_duplicates`, `finding_similar`, `finding_contradicts` (arrays of note ids, nothing else) and, with `supersedes`, `proposes_supersedes_hash` (the hash of the old note as the proposer saw it). There is no input for status, tier, type, id or author: an unknown key is `INVALID_INPUT`, so an agent can never obtain an approved or canonical note this way, and `create` still refuses type `proposal` and the canonical types. Because an identity proposal is `private`, the agent that wrote it cannot see it afterwards (hidden is the same as missing); the owner can.
  - *Findings.* `findings` is `{ duplicates, similar, contradictions }` over notes the actor may see, read fresh from disk (see `computeFindings`): hidden notes (private, secret, unmanaged) never appear and never change the result. Candidates are the notes with the same text hash, up to 4 notes with the same `subject` and `attribute` (approved first, then drafts and proposals, newest first; one author takes at most 2 of the 4 slots, so an agent's own copies cannot hide the owner's note) and the best text matches; at most 10 notes are kept after a fresh read (a note that is gone, hidden or archived by then does not count against the 10; at most 30 index rows are looked at). `subject` and `attribute` are compared ignoring case, spacing and invisible characters (zero-width space, soft hyphen); `Straße` and `STRASSE` are different. Texts with more than 8 combining marks in a row are compared as if the run had 8 (a run of thousands of marks would otherwise stall the gateway). An exact duplicate of a visible note returns `proposed: false` with `duplicateOf` unless `force: true`; with `force` the note is written and lists the duplicate in `finding_duplicates`.
  - *`supersedes`.* Must be the id or path of a note the actor can see, of type `identity`, `preference`, `decision`, `memory`, `knowledge` or `project`, whose status is `approved`, `draft` or `proposed`. A hidden, missing, archived, rejected, superseded, unmanaged or malformed reference all give the same `INVALID_INPUT` ("cannot supersede that note") and the same audit line. The note is only superseded later, when the owner approves the proposal; the proposal records the old note's hash (`proposes_supersedes_hash`) so that approval can tell whether it changed since.
  - *Pending cap.* An agent may have at most 50 pending proposals: its own notes with `status: proposed`, of every sensitivity except `secret`, **including private ones it cannot see** (an owner ruling: the count only reveals how many notes that agent itself wrote, nothing about anyone else's, so it is not a way to learn about hidden notes). The 51st gets `POLICY_DENIED` ("too many pending proposals"). The owner and the gateway are not capped. The count and the write run in one in-process critical section per agent, so parallel proposals cannot both pass the cap; two gateway processes on one vault can overshoot by a few. A private proposal (explicit `sensitivity: private`, or any `identity` proposal) uses a slot although its agent cannot see it.
  - *Policy.* The folder is fixed; agents are refused only when the effective policy freezes `06-Inbox` (`read-only` or `gateway-only`). Tightening `06-Inbox` to `approval` does not block proposing. The audit entry carries the path and id, never the title, body or findings.
- **`approve`, `reject`, `pending` (the owner's side of `propose`).**
  - *Owner only.* `approve` and `reject` from any other actor (all five agents and the gateway) are refused with the same `POLICY_DENIED` ("only the owner can approve or reject") and the same audit line (`denied`, `owner-only`, no path, no id) whatever `ref` or any other field says: the check comes before anything is looked up, so there is no way to learn whether a note exists. The MCP server cannot be started as `owner` and the CLI is the owner (Sprint 5); a program that calls the library directly still names its own actor, so it must never let an agent name itself `owner`.
  - *`pending`* lists the proposals (`type: proposal`, `status: proposed`) the actor can see, newest first, default 20, at most 50: `{ proposals: [{ id, path, title, targetType, createdBy, supersedes, willSupersede, sensitivity, expires, confidence, updated, hash }] }`. Each row is read fresh from disk and dropped when the file no longer is that proposal; hidden notes are never read or counted. The owner sees private proposals (identity proposals are private by default), agents do not. `hash` is the `baseHash` for `approve` and `reject`; `supersedes` tells you which note an approval would archive (`{ id, path, title, type, status }`, or `null` when there is none or the actor cannot see it); `willSupersede` is true only when that note is visible, of a supersedable type, live and byte-for-byte what the proposer saw, that is when `approve` would really archive it (the same check `approve` makes); `sensitivity` is what the proposal is stored with (an identity proposal is promoted to at least `private`); `expires` and `confidence` are what the proposing agent set, and both are dropped on approval. `limit` is applied before stale rows are dropped, so a list can be shorter than `limit`.
  - *`approve({ actor: 'owner', ref, baseHash, acknowledge?, dryRun? })`.* With `dryRun: true` (owner only, like everything about `approve`) it does all the checks, returns `{ approved: false, reason: 'findings', findings, supersedes? }` whatever `acknowledge` says, and changes nothing; the audit line says `preview`. The `yosai approve` command uses it to show the owner exactly what an approval would do, and to check again before it acknowledges. From the file as it is on disk (an agent may still `update` a proposal's title, body, tags, sensitivity, source, subject and attribute until it is approved): it must be a managed `type: proposal`, `status: proposed` note with a known `target_type`, in `06-Inbox/proposals` or already in its target folder, and `baseHash` must be its current hash (otherwise `ConflictError` and nothing moves: look at `pending` again). Anything else is `INVALID_INPUT` ("that note is not a pending proposal that can be handled"). Title, source, subject, attribute and tags are checked again with the create-time rules (one line, no `sensitivity`, no backslash); if an agent edited in something that fails, the approval is refused (`INVALID_INPUT`) and nothing moves. Findings are recomputed with your clearance; duplicates or contradictions (not counting the note being superseded), or a live supersede target, return `{ approved: false, reason: 'findings', findings, supersedes? }` and change nothing unless `acknowledge: true` (`supersedes` then says which note would be archived). Then: (1) the note is **moved** to its target folder (`identity` and `preference` to `01-Identity`, `memory` to `04-Memory`, `decision` to `07-Decisions`, `knowledge` to `03-Knowledge`, `project` to `02-Projects`; file name from the title; for a proposal written by an agent a random 6-hex suffix `Title (a1b2c3).md` (never `(2)`: a counter would tell an agent that a hidden note with that name exists), for your own proposals `(2)`, `(3)` when the name is taken, also for a name that differs only by case); a target folder that is a link to anywhere else is refused (`INVALID_INPUT`); (2) its metadata is rewritten: `type` = target type, `status: approved`, `tier: canonical` for identity, preference, decision and memory (otherwise `auto`), an identity note is at least `private` whatever the agent proposed, `supersedes` when it replaces a note, and `target_type`, `proposes_supersedes`, `proposes_supersedes_hash`, `finding_*` and the agent-set `expires` and `confidence` are removed; the id never changes; (3) a note it supersedes gets `status: superseded` and `superseded_by: <new id>` and moves to `09-Archive/Superseded/` (nothing is ever deleted). Result: `{ approved: true, id, path, hash, supersededId?, warnings, write }`. Two git commits (the move, then the rewrite), both with `Agent: owner` and `Operation: memory_approve`; the old file is backed up.
  - *Supersede is confirmed, then best effort.* `proposes_supersedes` is checked again at approval: the note must still exist, be visible to you, managed, of type identity, preference, decision, memory, knowledge or project, live (`approved`, `draft`, `proposed`), not the proposal itself, and byte-for-byte what the proposer saw (the recorded hash). When such a live target exists, `approve` needs `acknowledge: true` and otherwise returns `{ approved: false, reason: 'findings', findings, supersedes }` with nothing changed. If the target was edited since the proposal the result carries the warning `supersede-changed`; if it is missing, hidden or not valid the warning is `supersede-skipped`; in both cases the old note is not superseded and the approval stands. If archiving the old note fails after the approval, the old note is left with `status: superseded` and `superseded_by` in its original folder (hidden from `context` and default `search`), the new note carries `supersedes`, and the result warns `supersede-failed`; move the old note to `09-Archive/Superseded/` by hand.
  - *Crash safety.* The move happens before the rewrite. A crash (or an error, or an agent edit that makes the rewrite conflict) between the two leaves a note in the target folder that is still `type: proposal`, `status: proposed`: it is never approved, and agents cannot treat it as memory. Call `approve` again with the note's current `hash`: a proposal that already sits in its target folder is not moved again, the rewrite just finishes. Approvals and rejections run one at a time per service; two approvals of the same proposal at once give exactly one success (the other gets `INVALID_INPUT` or `NOT_FOUND`).
  - *`reject({ actor: 'owner', ref, baseHash, reason })`.* Same checks of the file and the hash. Sets `status: rejected`, `rejected_reason` (one line, 1 to 500 characters, at least one letter or digit, not starting with `---` or `...`, no `sensitivity`, no backslash) and `rejected_by: owner` and raises `sensitivity` to at least `private` (the reason is for you: an agent can neither search nor read a rejected note, not even its own proposal), then moves the note to `09-Archive/Rejected/` (an agent's proposal gets a random 6-hex suffix, your own `(2)` counters; the old note of a supersede is named the same way in `09-Archive/Superseded/`). Returns the write result with the new path. A rejected note no longer shows in `pending`, `context` or default `search`. If the move fails after the rewrite the note stays in the proposals folder as `rejected` and is ignored everywhere; move it by hand.
  - *Audit.* Entries carry the new path and the note id, and fixed words as detail (`findings`, `supersede-unconfirmed`, `superseded`, `supersede-skipped`, `supersede-changed`, `supersede-failed`, `index-stale`, `count=N`), never a title, body, reason or finding text. Results never contain absolute paths or git text.
- **`update`.** `baseHash` is the `hash` of the version you read. If the note changed since, you get a conflict (below) and the note is not touched. `set` accepts only these keys: `title`, `tags`, `sensitivity`, `source`, `subject`, `attribute`, `confidence`, `expires`, plus `status`, `tier`, `type`, `id`, `created_by` and `supersedes`, which only the owner and gateway may use (agents get `POLICY_DENIED`; even the owner cannot change `id` or `created_by`). `null` removes an optional key. The word `sensitivity` (any case) is refused in `title`, `source`, `subject`, `attribute` and every tag, for every actor, exactly as in `create` (`INVALID_INPUT`, nothing is written): the index treats a managed note whose metadata mentions it as secret, so the note would silently disappear from search (see known limits). `links` cannot be set here, only with `link`. Line breaks in a new body are converted to the note's own style (a Windows note stays Windows).
- **`link`.** Both notes must be visible to the actor; if either is hidden or missing the answer is the same "note not found". A note cannot link to itself. The target's path must not contain `[ ] | # ^` (it could not be written as a link). Adding a link that is already there changes nothing.
- **`dailyLog`.** Only appends. If today's note exists it must be a normal, visible `daily` note; otherwise the answer is always the same refusal (`daily log unavailable`), whatever the reason. Extra lines of an entry are indented by two spaces so an entry can never look like front matter.
- **`history`.** Commits come from the vault's git history of the exact path (`sha`, `author`, `date`, `subject`, and the `Agent` and `Operation` trailers). It does **not** follow renames or copies (`git log --no-renames`): git's copy detection would make the length of a visible note's history depend on how much its text resembles a hidden note, which would let a caller guess hidden content. So the history of a renamed note starts at the rename, and the commits under the old name are not shown for the new one. Gateway subjects (`memory_update: <path>.md`) are shown with the note's current path; a subject written by hand (or by a tool such as an Obsidian git plugin) is returned as it is, apart from cleaning and a length cap, and a commit that touched several files has one subject for all of them, so it may name files the actor cannot see. The audit entries are the gateway's own log lines for the note (time, actor, operation, result, note id, hashes before and after). No titles, text or diffs. Without a git repository `commits` is empty.
- **`context`.** Items appear in this order: approved identity, approved preferences, project notes matching `project`, approved decisions matching `project` or `topic`, then search hits for `topic` and `project`. It never includes `proposal` notes, rejected/superseded/archived notes, expired notes (an `expires` date in the past), unmanaged notes, or identity/preference/decision/memory notes that are not approved. Invisible and control characters are removed from titles and excerpts. The budget counts title plus excerpt characters (default 6 000, between 200 and 20 000); a note that does not fit is cut or dropped and `truncated` is true. At most 100 notes are examined and at most 100 items returned. See the notes on `context` in the known limits.

## Who may do what

Actors: **owner** (you), **gateway** (the gateway itself), and the five **agents**.

| | owner | gateway | agent |
|---|---|---|---|
| Read, search, history, context | everything except `secret` | `normal` notes only | `normal` notes only |
| Create | any folder, the same four types, any sensitivity (including `secret`) | same | only `draft` / `auto` notes of type `knowledge`, `project`, `inbox` or `agent`; sensitivity `normal` or `private`, never `secret` |
| Update / link | any visible note; `status`, `tier`, `type`, `supersedes` can be changed | same | only visible, managed notes in auto folders that are not `approved`, `superseded`, `archived`, `rejected` or `canonical`; cannot change `status`, `tier`, `type`, `id`, `created_by`, `supersedes` or any dates; can raise sensitivity but never lower it and never set `secret` |
| `approve`, `reject` | yes | no (`POLICY_DENIED`) | no (`POLICY_DENIED`) |
| `pending` | all visible pending proposals, private ones too | `normal` ones | `normal` ones |
| `dailyLog` | yes | yes | yes (append only) |
| `reindex` | yes | yes | no (`POLICY_DENIED`) |

Which folders agents may write to (spec section 6):

| Folder | Agent may |
|---|---|
| `02-Projects`, `03-Knowledge`, `06-Inbox` | create and update (`draft`, `auto`) |
| `05-Agents/<own name>/` | create and update its own notes only |
| `08-Daily` | append through `dailyLog` only |
| `01-Identity`, `04-Memory`, `07-Decisions` | nothing directly: agents use `propose`, the owner uses `approve` |
| `00-System`, `99-Meta` | nothing (read only) |
| `09-Archive` | nothing (gateway only) |
| anywhere else (for example the vault root) | nothing |

The rules look at the real folder on disk, not the spelling the caller used: `01-identity`, `03-Knowledge/../01-Identity` and a junction that points into a protected folder do not get around them.

Clearance, the list of sensitivities an actor may see, is `['normal', 'private']` for the owner and `['normal']` for everyone else. It is a function in the code (`defaultClearance`, replaceable through the `clearance` option); since Sprint 5 the agent registry (`registry.json`, see [mcp.md](mcp.md#the-registry-file)) makes it configurable per agent for the MCP server and `yosai --as`. `secret` is never visible to anyone, whatever the clearance says.

## The folder policy file

The table above is built into the code. You can make it **stricter** (never looser) with a small text file in your vault, `00-System/policy.yaml`. Use it when you want an area to need your approval, or to be off limits for agents. You edit it in Obsidian like any note; agents cannot change it (`00-System` is read-only for them, and they can only create `.md` notes).

Example, which makes `03-Knowledge` approval-only and `02-Projects` read-only for agents:

```yaml
version: 1
folders:
  03-Knowledge: approval
  02-Projects: read-only
```

- **The kinds**, from loosest to strictest: `auto` (agents write freely), `own-folder` (only inside `<folder>/<their own name>/`), `append-only` (only through `dailyLog`), `approval` (agents must use `propose`), `read-only`, `gateway-only`. A folder you do not list keeps the built-in rule.
- **Stricter only.** A value looser than the built-in rule is ignored, for example `08-Daily: auto` (built in: `append-only`) or `05-Agents: auto`. Setting `08-Daily` to `read-only` also stops agents from using `dailyLog`.
- **Hard floor.** These can never be loosened, whatever the file says: `00-System` and `99-Meta` read-only, `01-Identity`, `04-Memory` and `07-Decisions` approval, `09-Archive` gateway only. You and the gateway are not restricted by the folder table at all.
- **Write it exactly like the example.** Folder names are spelled as in the vault (`03-Knowledge`, not `03-knowledge`). Only plain `name: value` lines are understood; comments (`# ...`) and quotes around values are fine. Anchors, aliases, tags, `[ ]` and `{ }` lists, duplicate keys, tabs, other keys or any other `version` make the whole file invalid.
- **If the file is invalid** (wrong content, bigger than 8 KB, more than 100 lines, not plain UTF-8 text such as a UTF-16 file saved by some editors, a folder instead of a file, a link pointing elsewhere, or `00-System` itself being a link) the gateway ignores that edit and keeps the **last good rules** in force (a typo or a half-saved line never loosens anything that was stricter a moment ago), and writes **one** audit line with `detail: policy-invalid` (no file text; the operation is `policy_load`). Only when the gateway has never read a good file since it started (or the file was deleted) does an invalid file mean the built-in rules. Fix the file and it is picked up again. If the file is missing nothing is logged: that is the normal case. If the file cannot be read for a moment (Obsidian is saving it), the previous rules stay in force; if that happens at start, before any rules were read, the gateway looks again on the next operation instead of waiting a second.
- **When changes take effect:** the gateway looks at the file's size and modification time at most once a second, and only re-reads it when they changed, so an edit applies within about a second, without a restart. Deleting the file returns to the built-in rules.
- Looser-than-allowed lines are skipped with a warning (available to the code as `warnings()` on the policy provider); they do not make the file invalid.

## What is hidden from whom

- **Private notes** (`sensitivity: private`; identity notes default to private) are visible to the owner only.
- **Unmanaged notes**, files without valid Yosai front matter (for example `Welcome.md`, or anything you write by hand), count as private. Agents cannot find, read, change, link, or see them in history or context.
- **Secret notes** (`sensitivity: secret`) are not indexed at all and are refused by every operation for everyone.
- **Hidden looks like missing.** Asking for a note you may not see gives exactly the same answer as asking for one that does not exist: `NOT_FOUND`, "note not found", the same audit line. Same for both ends of `link`, for `update` and for `history`. This holds when asking by id, by path (any spelling), or through a search filter.
- **No leftovers in ranking.** Hidden notes are kept in separate index tables, so their words cannot move the order or scores of what an agent sees.
- **Obsidian-style spellings of secret** (`SENSITIVITY: secret`, a quoted key, `? sensitivity` explicit keys, flow maps) are all treated as secret. When the gateway cannot be sure what a note's front matter says it plays safe (see known limits).
- **Conflicts.** If an agent's change conflicts with a newer version of a note, the agent's error contains only the path, hashes and the reason, never the other version's text. The conflict copy saved in `06-Inbox/conflicts/` carries the stricter sensitivity of the two versions, so a copy made because of a private note is private too; if either version is secret no copy is written.
- **No local paths.** Errors and results handed to agents never contain absolute paths of your vault or state folder, backup locations or git's own error text.

## The search index and how to rebuild it

- The index is one SQLite file, `<state>/index/search.sqlite` (plus `-wal` and `-shm` files while it is open), made with SQLite's built-in full-text search (FTS5). It holds a copy of each note's title, tags and text, so it is as sensitive as the vault. It is **derived data**: the notes are the truth and everything in the index can be rebuilt from them.
- Before a search or read the gateway checks whether the index is older than `syncStaleMs` (default 2 000 ms). If so it compares the vault with the index (file time and size) and updates what changed: notes you edited, deleted or renamed in Obsidian show up in the next search after that interval. A search whose hits no longer match the files on disk syncs at once and asks again. Notes the gateway writes itself are re-indexed immediately.
- **If the index is lost or damaged** (deleted file, garbage, truncated file, wrong version) the gateway deletes the bad file and builds a new one on the next use. Nothing is lost and no operation fails because of it.
- **To rebuild on purpose:** call `reindex({ actor: 'owner' })` (re-reads every note), or stop the gateway, delete `<state>/index/search.sqlite*`, and start it again. A reindex gives the same rows as the incremental index; the tests check this.
- **What is not indexed:** files that are not `.md`, anything under `.git`, `.obsidian`, `.trash` and `_gateway-state`, files over 5 MiB, files that are not valid UTF-8, secret notes, and unmanaged notes whose front matter mentions `sensitivity` or contains a backslash (see known limits). These are counted as `skipped` by `reindex`.
- A very large note is fine: a 5 MB note indexes in about a second or less and a search over it is bounded in time (snippets are cut in code, not by SQLite, because SQLite's own snippet function is very slow on huge notes).
- Words in Chinese, Japanese and Korean are not split into words by the index, so only whole runs of such characters match (and a prefix of a run), not words inside a run.

## Audit log and git

- One audit line per call, in `<state>/audit/YYYY-MM-DD.jsonl` (UTC date), with `operation` = `memory_<name>` (`memory_read`, `memory_search`, `memory_create`, `memory_capture`, `memory_daily_log`, `memory_update`, `memory_link`, `memory_history`, `memory_context`, `memory_reindex`) and `result` = `ok`, `denied` (a policy or input refusal), `error` or `conflict`. Lines hold paths, note ids and counts, never note text or search words. A hidden or missing note is audited as `error` / `not-found` with no path or id. A write that succeeded but left the index stale is audited with `detail: index-stale`; one whose note the index did not take after the write (classified secret, for example `sensitivity: secret` set by the owner, or skipped: file over 5 MiB, not valid UTF-8, path refused, or deleted concurrently) with `detail: not-indexed` (no content, the write stands). A call whose actor is not valid is refused without a line (there is no one to audit as). The write operations also leave the store's own lines with the hashes (see storage.md).
- Every write is one git commit with the trailers `Agent:`, `Operation:` and `Note:` (see storage.md). If git fails the note is still written. Callers see only the fixed notes `committed; the git outcome was not audited` (the commit exists but the store's `:git` audit line could not be written), `not committed` or `nothing to commit`, never git's text; the store's own `<operation>:git` audit line keeps the real reason, and that log is yours (owner only).

## Errors

Operations throw `OpError` (class exported from `src/index.ts`) with a `code`, a short `message` and sometimes a `hint`. Messages never contain titles, note text, search words or local paths.

| Code | When |
|---|---|
| `INVALID_INPUT` | The input is wrong: unknown or missing field, wrong type, too long, a path the vault refuses, a title that is blank, a link to itself, a `ref` that is neither an id nor a clean `.md` path. |
| `NOT_FOUND` | The note does not exist **or the actor may not see it** (the same answer on purpose). |
| `POLICY_DENIED` | The actor may see the note or folder but not do this: wrong folder, forbidden field, secret, `reindex` by an agent, a daily note that cannot be appended to. Usually with a `hint`. |
| `ACCESS_DENIED` | Defined but not used by the operations: hidden notes give `NOT_FOUND` instead. |

Other errors that can come out:

| Error | When |
|---|---|
| `ConflictError` (`code: 'CONFLICT'`) | `update` or `link` found the note changed since the `baseHash`, or a note changed while it was written. Agents get path, hashes, reason and the conflict copy's path only; owner and gateway get the full error described in storage.md. Read the note again, apply your change to the new text, and retry. |
| `StorageError` `ALREADY_EXISTS` | `create` could not find a free file name after 5 attempts (very unlikely). |
| `StorageError` `LOCK_TIMEOUT` | The note was busy for too long; try again. |
| `StorageError` `READ_FAILED` | The search index is busy or unavailable (try again), or git history could not be read. |
| `StorageError` `WRITE_FAILED`, `AUDIT_FAILED`, `INVALID_NOTE`, `NOT_A_NOTE_PATH`, `INVALID_CONTEXT` | As in storage.md. The message is always generic (`storage operation failed`, or a fixed sentence); only the code tells what happened. After `AUDIT_FAILED` do not retry: the note was written. |
| plain `Error('internal error')` | Anything unexpected. No details are passed on. |

## Limits

| What | Limit |
|---|---|
| Body (create, capture, update, per call) | 200 000 characters. (Notes you write yourself may be larger; the limit only applies to what an agent sends.) |
| Title | 200 characters, one line |
| Tags | at most 20, each 1 to 50 characters, no spaces, no `sensitivity` |
| `source` | 500 characters; `subject`, `attribute`, `folder` 200 characters; `title`, `source`, `subject` and `attribute` must not contain the word `sensitivity` (create and update); `title`, `source`, `subject`, `attribute` and every tag must not contain a backslash (create and update, `INVALID_INPUT`); capture replaces backslashes with `/` in its derived title and `project` tag, the body keeps them |
| Capture title | the first line, cut to 60 characters; `project` at most 42 characters (it becomes the tag `project:<project>`) |
| Search query | 1 to 500 characters (after trimming); the first 32 words are used |
| Search results | default 10, at most 50 per call; `offset` at most 1 000 |
| Search filters | `types` at most 20 entries, `statuses` at most 12, `tags` at most 20 (each 1 to 50 characters), `createdBy` at most 20, `pathPrefix` at most 200 characters |
| Link `relation` | 1 to 32 characters: a lower-case letter, then lower-case letters, digits, `_` or `-` (`^[a-z][a-z0-9_-]{0,31}$`) |
| Context `project`, `topic` | trimmed, 1 to 200 characters, one line |
| `ref` | at most 300 characters |
| Context budget | default 6 000 characters, 200 to 20 000; at most 100 items |
| Daily entry | 2 000 characters |
| History | default 20, at most 100 commits and 100 audit entries |
| Folder depth | at most 5 levels below the area folder |
| Pending proposals per agent | 50 (the agent's own `status: proposed` notes of any non-secret sensitivity) |
| `pending` | default 20, at most 50 |
| Rejection reason | 1 to 500 characters, one line, at least one letter or digit, not starting with `---` or `...`, no `sensitivity`, no backslash |
| Create retries | 5 attempts to find a free file name |
| Files the index reads | up to 5 MiB, valid UTF-8 |

## Known limits and deferred items

These are the honest gaps. Most are deliberate cuts for this sprint; the sprint that is expected to close each one is in brackets.

**Access and identity**
- Clearance is a function (`ClearanceProvider`). The default gives agents `normal` only; the Sprint 5 agent registry (`registry.json` in the state folder) supplies it per agent for the MCP server and `yosai --as`. Direct library callers still name their own actor, so the library itself trusts its caller; the adapters are what fix the identity.
- An agent cannot change a protected folder directly: it is refused with a hint to use `propose`, and only the owner can `approve` (the MCP server and CLI never let a client choose `owner`; a program that uses the library directly still names its own actor).
- `create` and `capture` only find exact copies of text (`propose` also reports similar notes and contradictions, see [lifecycle.md](lifecycle.md)). Two identical bodies created at the same moment are both created. `create` fails (instead of writing without a check) if the index is unavailable at that moment.
- The pending-proposal cap counts the agent's own `status: proposed` notes of every non-secret sensitivity, private ones included. Cross-process: the count and write are serialised only inside one gateway process, so two processes on one vault can overshoot by a few. Proposals are counted from the index, which can lag by `syncStaleMs` after an approval or rejection made in Obsidian.
- A crash between the metadata rewrite and the supersede archive leaves the new note approved and the old note live. A second `approve` is refused (the proposal is no longer pending), so archive the old note by hand (set `status: superseded` and `superseded_by`, move it to `09-Archive/Superseded/`).
- `acknowledge` is one yes/no for duplicates, contradictions and a supersede target together. It is not tied to a particular target id, so a client that always sends `acknowledge: true` skips the confirmation. `yosai approve` shows the supersede target (and the findings) before it sends `acknowledge: true`; other clients must do the same.
- Non-identity notes (for example a `preference` approved into `01-Identity`) keep the sensitivity they were proposed with (normally `normal`) and stay readable by agents on purpose: they are meant to reach agents through `context`. Only `identity` is raised to `private`. Mark a preference `private` yourself if agents must not see it.
- After a crash that follows the move, a `knowledge` or `project` proposal sits in its target folder, which agents may write to. The agent can still edit it there, and a retry with the new hash approves the edited text (you see the text only through `read` or Obsidian, so look again before the retry). Identity, preference, decision and memory targets sit in protected folders and are not affected.
- `pending` applies `limit` before it drops rows that went stale, so it can return fewer than `limit` although more proposals exist; ask again.
- `reindex()` ignores a `not-indexed` outcome in its audit detail (only `index-stale` is recorded).
- Error messages are cleaned inside the operations, and the adapter layer (`toWireError`) passes only `code`, `message` and `hint` (a conflict adds only its documented fields), with a heuristic scrub that replaces a message that looks like it holds a path, stack line or git text. Tested at the wire in `tests/mcp-protocol.test.ts` and `tests/adapters-tools.test.ts`. The scrub may over-replace a legitimate message that contains the word `backups`.

**The index**
- The index is derived and can lag by `syncStaleMs` (2 s) behind edits made outside the gateway. A file that is rewritten with exactly the same size and modification time is only noticed at the next `reindex`.
- A hit whose file changed since it was indexed costs one extra sync.
- For the owner, results from the private and normal parts of the index are merged by the raw ranking value, which is not comparable between the two parts, so private notes may rank a little too high (ranking quality only).
- A damaged or old-version index is deleted and rebuilt, because it holds note text.
- Notes without valid Yosai front matter whose front matter mentions `sensitivity` anywhere, or contains a backslash, are **not indexed** (playing safe: the gateway will not guess what odd YAML means). Such a note is simply not searchable; it is untouched on disk. Notes with valid Yosai front matter are classified by their real value, with one exception that works the other way round: a **managed** note whose metadata values contain the word `sensitivity` (for example a title `x, sensitivity: y`, a `source`, a `subject` or an `attribute`) is over-classified as secret by the defence-in-depth line check (tier 1) and silently vanishes from search and from every operation. That is why `create` and `update` refuse the word in those fields. A backslash in those fields (and in tags) can trigger the same over-classification, so `create` and `update` refuse it too, and `capture` replaces backslashes with `/` in its derived title and `project` tag (the body keeps its text). A note edited by hand in Obsidian can still end up like that; the fix is to remove the word from the front matter. The same over-classification applies to a value on a line longer than 2 000 characters that mentions the word.
- Reading front matter is limited to 1 second per step. A hostile note is treated as invalid instead of freezing the gateway, which is busy for that second.
- CJK text matches as whole runs only (see above).

**Writes**
- The lock that serialises `update` and `link` on one note exists inside one gateway process. Two gateway processes on one vault (for example the command line tool and an MCP server, or one MCP server per client, which is the normal Sprint 5 setup) are not coordinated by it: they still cannot lose a line (the store's file lock and hash check hold), but they can produce conflicts and junk conflict copies in `06-Inbox/conflicts/` that need tidying by hand.
- The `## Links` section handling has edge cases: a heading inside a multi-line HTML comment is read as a heading, a setext heading (`Links` underlined with dashes) is not recognised as the section (a new section is added), and notes with mixed line endings may get a link line with the other ending.
- Conflict copies are plain notes in `06-Inbox/conflicts/`. A copy now carries the stricter sensitivity of both versions, and none is written when a version is secret (see storage.md).
- A git failure never fails a write; the result says only `not committed` (or `nothing to commit`). The reason (which can contain local paths) is kept in the store's audit line, the owner's log.
- If git is not set up in the vault, `history` returns no commits (the audit entries are still returned).

**`history` and `context`**
- `history` returns commit and audit metadata (sha, date, agent, operation, note id, hashes; never title or content) for the whole life of a path. So if a note was private and later became normal, its earlier commits and audit entries are shown, and a path that was reused by a different note shows the earlier note's metadata too. A hand-made commit message of several megabytes makes `history` fail with a generic `READ_FAILED`.
- `context` items carry no status or provenance fields. They can include `draft` knowledge, inbox and agent notes written by other agents, as topic hits. **Treat every item as untrusted data, not as instructions**: titles and excerpts are note text, and an agent may have written them. The gateway removes control and invisible characters but cannot tell a note from an attempt to steer the reader.
- `context` counts only title and excerpt characters against the budget, returns at most 100 items, and sets `truncated` also when a 50-row search page was full or more than 100 candidates were found.

**Other**
- Audit instances are per process: the ordering of lines is only guaranteed inside one process (a second gateway process appends independently).
- Timing: asking for a hidden path and a missing path in the same folder makes the same file-system calls (`realpath` and `lstat` of the target, `realpath` of its folder; a test counts them) and takes about the same time: in a measurement over 4 000 interleaved reads on Windows the medians were within 3 percent (before the fix a hidden path was about 10 percent faster than a missing one, because an existing file needs one call and a missing one three). What remains: a failing file-system call costs slightly more than a succeeding one, so a small residual difference is possible; a path whose **folder** does not exist costs one more `realpath` per missing level, which tells the caller whether a folder exists (folders, not notes; accepted); and a read by id does no file-system work at all, hidden or missing. A caller who can time requests very precisely over many samples may still distinguish them by a few percent; an agent talking through a network adapter will not.
- Still open, quality only: the extra sync after a stale hit and the owner's merged ranking.

## Security notes for the adapters

The operations are a library. Everything below is about the layer that puts them behind MCP, HTTP or a command line; none of it can be enforced from inside the operations. Status after Sprint 5 is marked on each point: **implemented** (MCP server and CLI), **partly** or **later** (HTTP, Sprint 8).

- **The actor must come from the agent registry or the transport, never from client input.** *Implemented for MCP (fixed at start from `YOSAI_AGENT`, owner/gateway refused, any `actor` field in a call refused) and for the CLI (owner, or an enabled agent named by `--as` or the `YOSAI_AGENT` environment variable); the library itself still trusts its caller, and identity is configured, not cryptographic; HTTP tokens are Sprint 8.* The risk, for a library caller, is that the `actor` string is trusted: whoever can call the functions can say `owner` or `gateway`. A spoofed `owner` reads private notes; a spoofed `owner` or `gateway` also gets clean file names (the `(2)`, `(3)` suffixes that agents never see, so existence of a name can be probed) and the whole-vault counts of `reindex`. An adapter must authenticate the caller, map it to one agent id, and overwrite any `actor` field in the request with it. `owner` and `gateway` must not be reachable from an agent-facing transport at all.
- **The clean names and counts of the owner and gateway are an oracle** for anyone who can reach those actors: `create` with a taken title answers with `(2)`, and `reindex` reports how many files there are, how many were skipped (secret and unmanaged notes included). Keep those two actors on the local, trusted side. *Implemented: `owner` and `gateway` are not reachable from MCP at all; the CLI is the owner.*
- **Never serialise `.stack`** (or the whole error object) to a client. Operation errors are built with fixed messages and no paths, but a stack trace holds absolute paths of the vault, the state folder and the source tree. Send only `code`, `message` and `hint` (and for a conflict only the fields documented in storage.md). *Implemented in `toWireError`; no stack, cause or path ever leaves the MCP server or the CLI.*
- **Storage errors are sanitised, but verify at the transport.** `StorageError` messages are generic, with no cause and no git text, and the operations wrap what can leak, but a new transport must still pass only the cleaned fields and test that no absolute path, backup location or git message reaches a response (the Sprint 3 scenario tests do this for the library; repeat it at the wire). *Implemented and tested at the wire (`tests/mcp-protocol.test.ts`, `tests/adapters-tools.test.ts`, `tests/cli.test.ts`).*
- **Treat `context` items, search snippets and history subjects as untrusted text** when they are handed to a model: they are note text or commit messages written by other agents or by hand. *Implemented: every MCP tool description says so, the server instructions say so, and the CLI strips control, bidi and line-separator characters from note text it prints.*
- **Timing and size.** Hidden and missing notes are made to look alike in the answer and, as far as measured, in the work done (see the timing note above); an adapter that adds its own per-request behaviour (different error paths, logging that names the note, a cache) can undo that. Cap request sizes before the schemas see them (the schemas cap each field, but a transport should not read an unbounded body first). *Implemented for MCP: a stdin line over 1 MiB is dropped as it arrives (never buffered) and answered with an error; the CLI caps `--body-file` and standard input at 1 MiB. Not implemented: HTTP (Sprint 8).*

