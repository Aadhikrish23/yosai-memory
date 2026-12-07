# Yosai Gateway: storage core

**What this does, in plain words:**

1. Agents never edit your note files directly. They ask the gateway, and the gateway does the reading and writing.
2. Before changing a note, the gateway checks the note is still the version the agent read. If you (or Obsidian) changed it meanwhile, your edit wins and the agent's version is saved separately in `06-Inbox/conflicts/`.
3. Each write replaces the whole file in one step, so a crash never leaves half a note.
4. Before a note is changed, the old version is copied to a backup folder outside the vault.
5. Every write is logged (who, what, when) and normally committed to the vault's git history (if git is
   missing or fails, the note is still written and the result's `gitNote` says so).

How notes are read and written (Sprint 2). In the gateway's runtime, everything goes through one object,
`VaultStore` (`createVaultStore` in `src/storage/vault-store.ts`, exported from `src/index.ts`): nothing else
in the runtime write path writes to the vault. (The one-time `init-vault` script prepares the vault's
folders, templates and git repository before the gateway is used: see [setup.md](setup.md).)

This document describes what the code does today, including what it does not do. It was written from the
code, not from the plan. The memory operations built on top of it (search, create, update, ...) and the search
index (`<state>/index/search.sqlite`, derived and rebuildable) are described in [operations.md](operations.md).

## The API in one screen

```ts
import { createVaultStore } from './src/index.js';

const store = createVaultStore({ vaultPath, statePath });          // paths come from Config
const ctx = { agent: 'claude-code', operation: 'memory_update' }; // who and why: recorded everywhere

const note = await store.readNote('03-Knowledge/rust.md');         // { path, meta, body, raw, hash, ... }
await store.createNote(path, metaWithoutIdAndDates, body, ctx);     // ALREADY_EXISTS if the path is taken
await store.updateNote(path, { set, body }, note.hash, ctx);        // ConflictError if the note changed since `note`
await store.appendToNote(path, text, ctx);                          // adds text at the end of the body
await store.moveNote(from, to, note.hash, ctx);                     // moves a note, bytes unchanged (see "Moving a note")
```

Every write returns a `WriteResult`: `path`, `noteId`, `changed`, `hashBefore`, `hashAfter`, `backupPath`
(when an old version was saved), `commit` (git sha) and `gitNote` (why there is no commit, when there is
none).

- **Hash:** SHA-256, lowercase hex, of the file's exact bytes. `readNote` returns it; `updateNote` needs it
  as `baseHash` ("I changed the version with this hash"). `appendToNote` takes no hash: it appends to
  whatever is on disk when it holds the lock.
- **Paths are canonical.** The `path` in results, the audit log, the backup folder and the git commit is the
  note's real spelling on disk, not the caller's: `notes/foo.md` for a file stored as `Notes/Foo.md` gives
  `Notes/Foo.md`, a path through a junction gives the junction's target, and an 8.3 short name is expanded.
  A note that does not exist yet keeps the caller's spelling.
- **`WriteContext`:** `agent` must be a known actor (`claude-chat`, `claude-code`, `chatgpt`,
  `gemini`, `opencode`, `owner`, `gateway`); `operation` is a single line of 1 to 100 characters. Anything
  else is refused with `INVALID_CONTEXT` before the disk is touched (and is not audited, because there is no
  valid agent to audit as).
- **Notes are `.md` files.** Other extensions, and a folder whose name ends in `.md`, give
  `NOT_A_NOTE_PATH`. Paths the vault refuses (`..`, absolute paths, `.git`, `.obsidian`, `_gateway-state`,
  `.trash`, Windows device names, links that leave the vault) throw `PathSecurityError`.
- **`createNote`** fills in `id` (`mem-<uuid>`), `created`, `updated`, `created_by` and `updated_by`.
  **`updateNote`** sets `updated` and `updated_by` and refuses to change `id`, `created` or `created_by`
  (`INVALID_NOTE`). An update that would not change any byte (apart from the timestamps) is a no-op:
  `changed: false`, no backup, no write, no commit, but an audit entry.
- **Human-written notes survive.** An update rewrites only the front-matter lines it has to. Keys it was not
  asked to change, YAML comments, extra keys, a BOM, CRLF line endings, a `---` line inside the body and a
  missing final newline all stay byte for byte. Front-matter lines the store adds or rewrites use the line
  ending of the note's opening `---`, and every value it writes stays on its key's line (lists become
  `[a, b]`; a text with line breaks is written in double quotes with `\n` escapes). When appending to a body
  that does not end with a newline, the store first adds one in the note's own line ending; the appended
  `text` itself is written exactly as given.

## The write sequence

Create, update and append share one sequence (`commitWrite`). In this order:

1. **Check the context** (`INVALID_CONTEXT`).
2. **Check the path**: `.md` suffix, then the vault's path rules, then the store's extra reserved folder
   (`.trash`). A refused path is written to the audit log as `denied` and the error is rethrown. The path is
   turned into its canonical form (see above).
3. **Take the note's lock**: a file in `<state>/locks/`, one per canonical note path (compared without
   case on Windows). Waits up to 10 seconds (`LOCK_TIMEOUT`; `lock.timeoutMs` changes this).
4. **Read the current file** (bytes and hash; a file another program holds open is retried a few times,
   then `WRITE_FAILED`) and **decide**:
   - create: the file must not exist (`ALREADY_EXISTS`).
   - update: the file must exist (`NOT_FOUND`) and its hash must equal `baseHash`, otherwise a
     `ConflictError`. A note that is not valid UTF-8 is refused first (`INVALID_NOTE`); after that the hash
     is checked before anything else, so a stale update conflicts even if it would have been a no-op.
   - append: the file must exist (`NOT_FOUND`).
   - update and append refuse a file whose bytes are not valid UTF-8 (`INVALID_NOTE`): rewriting it would
     replace those bytes.
5. **Validate the new text** against the note schema. Nothing that fails validation is ever written
   (`INVALID_NOTE`, or `MetadataError` when the front matter breaks the schema).
6. **Back up the old file** (not for a new note): a copy of its exact bytes under `<state>/backups/files/`.
7. **Write atomically**: a temp file in the note's own folder, fsync, then rename over the note. Just before
   **every** rename attempt the file is **read again** and compared with what step 4 decided on; a change
   gives `ConflictError` (`reason: "changed-during-write"`), a file that appeared `ALREADY_EXISTS`, a file
   that vanished `NOT_FOUND` (see the limits for what remains). If Windows refuses the rename because another program has the file
   open (`EPERM`, `EBUSY`, `EACCES`), it retries up to 5 times with waits of 40, 80, 160, 320 and 640 ms
   (re-reading the file before each retry), then fails with `WRITE_FAILED`, the original untouched and the
   temp file removed.
8. **Audit**: one `ok` entry with the agent, operation and hashes. If the audit log cannot be written the
   call fails with `AUDIT_FAILED` (the note is already on disk, but it is then not committed to git).
9. **Commit to git**, still holding the note's lock, so the commit contains exactly the bytes this writer
   wrote and carries this writer's trailers. Commits are serialised vault-wide by their own lock (the note
   lock is always taken first, the git lock second). The commit contains only this note (other staged or
   modified files are left alone), has the subject `<create|update|append>: <path>` and the trailers
   `Agent:`, `Operation:` and `Note:` (the note id). A second audit entry, `<operation>:git`, records the
   commit sha or why there is none. A git problem never fails the call (see `gitNote`).
10. **Release the lock.**

A failed write is audited too, as `error` (or `conflict`, see below), unless the failure was the context
check or the audit log itself.

## Moving a note

`moveNote(from, to, baseHash, ctx)` (`src/storage/move.ts`) gives a note a new path and changes no byte of it
(no `updated` stamp, same hash). It returns the usual result plus `fromPath`; `path` is the new canonical path.

- **Checks:** both paths follow the usual path rules (a refused one is audited `denied`); both locks are taken
  in a fixed order (lower-cased path), then the git lock; under the locks the source is re-read and its hash
  must equal `baseHash` (`ConflictError`, nothing moved, no conflict copy because a move proposes no content).
  Like update, the source must exist (`NOT_FOUND`), be valid UTF-8 and have valid Yosai front matter
  (`INVALID_NOTE` or `MetadataError`): a move needs the note id for the audit line and the commit.
- **The target is never overwritten.** It must be free: a file, folder or link there, or a sibling that
  differs only by case, gives `ALREADY_EXISTS` (a folder: `NOT_A_NOTE_PATH`). Moving a note onto itself, also
  with another spelling, is `ALREADY_EXISTS`; a rename that only changes the case of a name is therefore refused.
  Missing target folders are created inside the vault (a junction that leaves it is refused).
  Windows replaces files silently on rename, so the lock and the free-check are the protection; the check is
  repeated just before every rename attempt, as is the source hash (an Obsidian edit in between gives a
  `ConflictError`). A gap of microseconds between that last check and the rename call itself remains.
- **Steps:** back up the source, rename (same volume, retried like a write when another program holds the
  file), audit one `ok` entry (`path` = new path, `detail` names both paths), then one git commit holding the
  removal and the addition (just the addition when git never tracked the source, or knew it only as staged and
  never committed: `commitVaultPaths` commits only the paths that differ from HEAD after `git add`) with the `Agent:`,
  `Operation:` and `Note:` trailers. A refused or failed move is audited with the target too (`detail` ends in
  `; to=<target path>`).
- **Crash behaviour:** a failure before the rename leaves the source where it was and no target file (an empty
  target folder may remain). A crash after the rename but before the audit line or the commit leaves the note at
  the new path, uncommitted; nothing is lost and a repeated move reports `NOT_FOUND`. A move is **not**
  atomic with a metadata rewrite that follows it (for example `status: approved`): that is a second write
  with its own commit, so a crash between them leaves the note moved but not yet updated, and the caller has
  to be able to finish the second step.

## Guarantees

For writers that go through the gateway:

- **Atomic replace.** A reader sees the old file or the new file, never a half-written one. The new bytes
  are fsynced before the rename. (The rename itself is not flushed separately.)
- **One writer per note at a time.** The lock serialises gateway writers of the same note, across stores
  and processes, whatever spelling of the path they use. A lock whose owner process is dead is taken over;
  a lock whose owner is alive is never taken, however old.
- **No lost update.** A write built on an old version is refused with a `ConflictError` and the note is not
  touched. The 10-writers scenario in `tests/storage-scenarios.test.ts` shows this under real concurrency.
- **No silent overwrite of an Obsidian edit** that lands between the gateway's read and its rename (with the
  limit below).
- **The previous version is kept.** Every write that replaces an existing file has a backup of the old
  bytes first.
- **Every write is attributable.** Agent, operation and timestamp are in the audit log, the git trailers
  and the note's `updated_by` / `updated`. Each successful write is normally its own git commit (see
  `gitNote` for the cases where git could not commit).
- **Two creators of the same path:** exactly one wins; the other gets `ALREADY_EXISTS`.

## What is recorded, and where

### Audit log

`<state>/audit/YYYY-MM-DD.jsonl` (UTC date), one JSON object per line, appended and never rewritten.
Fields: `ts`, `agent`, `operation`, `result` (`ok`, `conflict`, `denied` or `error`) and, when they apply,
`path`, `noteId`, `hashBefore`, `hashAfter`, `backup` (absolute path of the backup file), `commit` and
`detail`. The schema is strict: note content never goes into it, only paths, ids and hashes. Unusual
entries:

- no-op update: `ok`, `detail: "no-op"`, `hashBefore` equals `hashAfter`.
- conflict: `conflict`, `hashBefore` is the hash found on disk, `detail` names the base hash (first 8 hex
  characters) and the conflict copy.
- git: `operation` is `<operation>:git`; `ok` with `commit`, or `ok` with `detail: "no-changes"` (the
  written bytes were already committed, for example a write that restored the committed version), or
  `error` with `detail: "not committed: ..."` (no repository, git failed, git lock timeout).
- other failures: `error`; `detail` is the `StorageError` code, or the error's name (for schema errors also the
  front-matter fields that failed).

Reads (`readNote`) are not audited. `createAuditLog(statePath).read({ date })` returns one day's entries and
refuses a day file with any damaged line (`AUDIT_FAILED`); `readTolerant({ date })` returns the valid entries
plus the line numbers it skipped (a torn last line after a crash, a garbled line, a leading BOM or blank
lines are tolerated there).

### Backups

`<state>/backups/files/<note path>/<yyyymmddTHHMMSSmmm>-<hash8>.bak`. The note path (canonical spelling) is
used as a folder name (`.md` included), so the history of `03-Knowledge/rust.md` is the folder
`<state>/backups/files/03-Knowledge/rust.md/`. The time is UTC, to the millisecond, taken when the write
started; `hash8` is the first 8 hex characters of the SHA-256 of the backed-up bytes. Two backups in the same
millisecond get a `-1`, `-2` suffix. A backup is created exclusively and never overwritten. The file is a
byte-exact copy of the note as it was just before the write.

A backup is taken before the write, so a write that then fails (crash, refused rename, conflict found at the
last moment) leaves a backup that equals the current note. That is harmless but means backups are not
one-to-one with successful writes.

### Conflict copies

Not in the state folder but in the vault, so they show up in Obsidian: see the next section.

## What a conflict looks like, and resolving one by hand

A `ConflictError` (`code: "CONFLICT"`, a `StorageError`) is thrown when the note on disk is not the version
the writer based its change on. The note is left exactly as it is. The error carries:

| Field | Meaning |
|---|---|
| `path` | the note |
| `reason` | `stale-base`: the caller's `baseHash` was out of date before the write started. `changed-during-write`: the note changed while the gateway was writing it (found by the re-read before the rename; the only kind an append can get) |
| `baseHash` | the hash the change was based on (the caller's, or for `changed-during-write` the one the gateway read under the lock) |
| `currentHash` | the hash found on disk |
| `current` | the note as it is on disk now (a `StoredNote`) |
| `proposed` | what the writer wanted to write; see below |
| `conflictCopyPath` | where the proposed version was saved, if that worked |
| `conflictCopyError` | why saving it failed, if it did (the conflict is reported anyway) |

What `proposed` holds:

- **`stale-base`:** the writer's change applied to the **current** text on disk (the version that was there
  when the conflict was found, including the other edit), with the writer's `updated`/`updated_by`. If the
  change cannot be applied to the current text (for example the current front matter is broken), it is the
  change itself as JSON (`{"set": {...}, "body": "..."}`), not a note.
- **`changed-during-write`:** the full text the gateway had built and was about to write, based on the
  version it read under the lock (so it does **not** contain the edit that arrived during the write).

The proposed version is saved as an ordinary note `06-Inbox/conflicts/<note name>.conflict-<yyyymmddTHHMMSS>-<agent>-<id8>.md`
(type `inbox`, status `draft`, `source: conflict:<note path>`; the note name is cut to 100 characters). Its
body says who tried what and when, then holds `proposed` in a fenced `markdown` block. The conflict is also
in the audit log (`result: "conflict"`, with the copy's path in `detail`).

**The copy carries the stricter sensitivity of the two versions.** The copy's front matter gets the more
restrictive `sensitivity` of the note on disk and the proposed version (a note without valid Yosai front
matter counts as `private`), so a copy made because of a private note is private too and agents cannot find
or read it. If either version is `secret` no copy is written at all (`conflictCopySkipped` is set on the error
and the audit detail says `conflict-copy-skipped`), because the copy would hold secret text in an ordinary
note. The operations layer additionally strips both versions of the note from the `ConflictError` it hands to
agents ([operations.md](operations.md)); the store itself returns the full error to its caller.

To resolve one by hand:

1. Open the note (it contains the other edit, which was kept) and the conflict copy.
2. Look at the fenced block of the copy. If it is a note (it starts with `---`), it holds the whole proposed
   note including its front matter; normally you only want its body changes, so copy those into the note.
   If it is JSON, it is the change that could not be applied: `body` is the body the writer wanted, `set`
   the front-matter fields; apply what you want by hand.
3. Delete the conflict copy (or move it to the archive) when done.

A program should instead re-read the note (`readNote` gives the new hash), apply its change again to the new
text and call `updateNote` again. Each failed attempt leaves its own conflict copy, so a client that retries
automatically will leave one copy per conflict it hit.

## Reading an old version from `backups/files`

List the backups of a note, newest last (the names sort by time):

```powershell
$state = "C:\Memory\_gateway-state"
Get-ChildItem -LiteralPath "$state\backups\files\03-Knowledge\rust.md" | Sort-Object Name
```

A `.bak` is a plain copy of the note: open it in any editor. Before trusting one, compare the 8 characters in
its name with its hash (see the limits for why):

```powershell
(Get-FileHash -LiteralPath "<file>.bak" -Algorithm SHA256).Hash.Substring(0, 8).ToLower()
```

To put an old version back:

```powershell
yosai restore "03-Knowledge/rust.md"
```

That lists the versions. Add `--version <the 8 characters>` to see what would change, and `--apply` to do it. A
restore goes through the normal write path: the text it replaces is backed up first, it is audited and committed,
and it refuses a damaged backup or a note that changed while you were looking. A deleted note can be restored by
its path.

`yosai cleanup` (a dry run) and `yosai cleanup --apply` remove all but the newest 20 backups of each note
(`--keep N`) and temp files left behind by a writer that was killed. Nothing is removed automatically.

## Error codes

All are `StorageError.code`. `ConflictError` is a `StorageError` with code `CONFLICT`.

| Code | When |
|---|---|
| `ALREADY_EXISTS` | `createNote` on a path that exists, or a file appeared there before the rename. |
| `NOT_FOUND` | `readNote`, `updateNote` or `appendToNote` on a missing note, or the note vanished before the rename. |
| `CONFLICT` | `ConflictError`: the note is not the version the change was based on (see above; `reason` says which kind). |
| `LOCK_TIMEOUT` | The note's lock was not free within the timeout (default 10 s). |
| `WRITE_FAILED` | Temp file, backup or rename failed, including a rename refused for good by Windows (the message says another program may have the file open), or the note could not be read during a write (for example held open by another program after a few retries). |
| `READ_FAILED` | `readNote` could not read the file (for example held open by another program after a few retries). The original error is the `cause`. |
| `AUDIT_FAILED` | The audit entry could not be written (for a real write). When it comes out of a write, the note is already on disk and was not committed. **Do not retry the call**: the write already happened, and a retried append would add the text twice. |
| `INVALID_NOTE` | The front matter is missing, not terminated, not valid YAML or not a block mapping; an update tried to change `id`, `created` or `created_by`; a value cannot be written on one line; or (update and append) the file is not valid UTF-8. |
| `NOT_A_NOTE_PATH` | The path does not end in `.md`, or it is a folder. |
| `INVALID_CONTEXT` | Unknown `agent`, or an `operation` that is empty, longer than 100 characters or has control characters. |

Two other errors can reach the caller and are not `StorageError`s: `PathSecurityError` (a path the vault
refuses; has its own `code`) and `MetadataError` (front matter that parses but breaks the note schema; lists
the `issues`). Both are exported from `src/index.ts`. Git problems never reach the caller as errors: see
`gitNote`.

## Limits

These are the things this layer does not do. They are deliberate cuts or inherent to the platform, not
promises.

- **The note lock is held for the whole write, including git.** Backup, the rename attempts (up to a few
  seconds if Windows keeps refusing) and the git commit all happen while the note's lock is held. A second
  writer of the same note waits for it and gives up with `LOCK_TIMEOUT` after 10 seconds, so a very slow git
  can make a concurrent write to the same note fail with `LOCK_TIMEOUT` (nothing is lost; retry later).
- **Backups are removed only when you run `yosai cleanup --apply`.** Until then the folder grows with every write.
- **Locks and hashes protect only writers that use the gateway.** Obsidian does not take the gateway's
  locks. An Obsidian edit is detected, not prevented: the gateway re-reads the file just before every
  rename attempt (including the retries while Windows refuses the rename) and gives up with a conflict if it
  changed. What remains is the gap between the last re-read and the rename call itself, normally very
  short, because no file system call can say "replace only if unchanged". An edit landing in that gap is
  overwritten and lost: the backup the gateway took holds the version from before that edit, not the edit
  itself.
- **Git commits what is on disk at commit time.** The commit runs right after the write, under the note's
  lock, but Obsidian does not take that lock: an Obsidian edit saved between the rename and `git add` is
  committed under the agent's `Agent:` trailer. A `git commit` that fails after `git add` leaves the note
  staged in the vault's index.
- **A git failure does not undo a write.** If the commit fails (no repository, git error, git lock timeout),
  the note stays written and audited; the result carries `gitNote` and the audit log gets an `error` entry
  `<operation>:git`. The change is then uncommitted until someone commits it.
- **The write replaces the file, so file attributes go.** The temp file plus rename creates a new file:
  Windows ACLs set on the note itself, the read-only or hidden attribute and alternate data streams are not
  carried over (the new file inherits from its folder).
- **Do not retry after `AUDIT_FAILED`.** The note is already written; a retried append duplicates its text
  and a retried update conflicts with the write that did land.
- **A crashed writer can leave debris.** A process killed during a write can leave a `.<name>.<pid>-<hex>.yosai-tmp`
  file next to the note, a lock file and a lock temp file (`.<name>.<hex>.tmp`) or takeover guard in
  `<state>/locks/`. A lock of a dead process is taken over by the next writer automatically; the temp files
  are not cleaned up automatically. If a crashed writer's process id is reused by another running program,
  that lock looks alive and its note waits until `LOCK_TIMEOUT`; delete the lock file by hand.
- **A truncated backup is possible after a hard crash.** Backups are written straight to their final name
  (not via a temp file). A power cut or kill during that write can leave a `.bak` with a valid name but
  incomplete contents. Check `hash8` against the contents before restoring from one.
- **The in-process note lock does not cover a second gateway process.** The operations layer serialises `update`
  and `link` of one note with a lock inside its own process, which avoids needless conflicts between parallel
  calls. Two gateway processes on one vault do not share it: the store's file lock and the hash check still
  make sure no write is lost, but parallel changes of one note can end as conflicts that leave extra conflict
  copies in `06-Inbox/conflicts/` (noisy, not lossy).
- **Conflict copies are plain files.** They are not committed to git and are not audited separately (the
  `conflict` audit entry names the copy). They need cleaning up by hand.
- **Hard links and swapped junctions are not defended against.** Paths are checked once, before the write.
  A hard link inside the vault to a file outside it looks like an ordinary file, and a symlink or junction
  swapped in after the check is not noticed.
- **Audit ordering is per `createVaultStore` instance.** Appends inside one store are serialised so lines never
  interleave. Two stores, or two processes, append to the same day file independently. The log is
  append-only by convention only: it is a plain file and not tamper-proof.
- **Lock files rely on hard links.** A lock is published with `link()`. On a file system without hard links
  it falls back to exclusive-create then write, in which an empty lock file can briefly be seen (such a file
  is only taken over once it is older than 60 s), and the protection of lock takeovers against races is
  weaker. The project targets NTFS, which supports hard links.
- **`StoredNote.meta` can be `null`.** A note without front matter, or with front matter that is not valid Yosai
  metadata (for example one a human wrote by hand), is returned by `readNote` with `meta: null` and the reason
  in `metaError`. It cannot be updated or appended to through the store (`INVALID_NOTE` or `MetadataError`);
  fix its front matter in Obsidian first.
- **Front matter must be a block mapping** to be edited. Flow style (`{ a: 1 }`) is refused. A note with mixed
  line endings keeps its existing lines as they are, and new lines use the line ending of the opening `---`.
- **UTF-8 only.** Note bytes are read as UTF-8. `readNote` returns a note that is not valid UTF-8 (its bad
  bytes show as U+FFFD in `raw` and `body`; `hash` is still of the exact bytes), but update and append refuse
  it with `INVALID_NOTE` so the bytes are never replaced. Fix the encoding in an editor first.
