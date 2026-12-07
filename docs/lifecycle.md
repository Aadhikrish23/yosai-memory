# Yosai Gateway: how permanent memory is proposed, approved and archived

This page is for you, the owner. It explains the life of a piece of permanent memory in plain words: how an AI asks for it, how you decide, what the warnings mean, where notes end up, and what the system cannot do yet. The exact inputs and error codes of each operation are in [operations.md](operations.md); this page is the story.

## The short version

1. An AI agent may **not** write permanent memory (your identity, preferences, decisions, canonical memory). It may only **propose** it. A proposal is an ordinary note in `06-Inbox/proposals/`. It changes nothing else.
2. Only **you** can approve or reject a proposal. An agent that tries gets "not allowed", always the same answer, whatever it asks for.
3. When you approve, the note moves to its proper folder, becomes `approved`, and from then on appears in `context` for the agents (identity notes are always at least private to you). One git commit records it.
4. When you reject, the note moves to `09-Archive/Rejected/` with your reason. Nothing is ever deleted.
5. When a proposal replaces an older note, approving it moves the old note to `09-Archive/Superseded/`. The old note is still there, readable by you, just no longer "live".

## What to say to an AI

You do not need special words. Something like: "Remember that I prefer dark themes. Propose it as a preference." The AI calls `propose` with a title, what kind of memory it is (`targetType`: `identity`, `preference`, `decision`, `memory`, `knowledge` or `project`) and the text. If it is meant to replace something it already knows, it also gives the old note (`supersedes`).

The AI gets back a receipt: whether it was written, and the **findings** (see below). It cannot approve its own proposal, edit the target type or change the status afterwards.

Limits: at most 50 pending proposals per agent (the agent's own, including private ones it cannot see itself). If an agent hits the limit, approve or reject some.

## How you see what is waiting

With the `yosai` command line ([cli.md](cli.md)) you run `yosai pending`, `yosai approve REF` and `yosai reject REF --reason "..."`; `approve` shows the findings and the note it would archive before it asks. The same from plain TypeScript:

```ts
const svc = await createMemoryService({ vaultPath, statePath });
const { proposals } = await svc.pending({ actor: 'owner' });
// each entry: id, path, title, targetType, createdBy, supersedes, updated, hash
```

You can also open `06-Inbox/proposals/` in Obsidian and read the notes. Each one shows its target type and the findings (ids of similar notes) in its front matter.

**Approve** (`hash` is the one `pending` just showed you; it proves you looked at the current text):

```ts
await svc.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, dryRun: true }); // owner only: shows the findings and the note it would replace, changes nothing (audited as `preview`)
await svc.approve({ actor: 'owner', ref: p.id, baseHash: p.hash });
await svc.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }); // when it reports findings or a note it would replace
await svc.reject({ actor: 'owner', ref: p.id, baseHash: p.hash, reason: 'Not true any more' }); // one line, with a letter or digit, not starting with --- or ...
```

If the proposal changed after you looked (an agent edited it, or you edited it in Obsidian) you get a conflict and nothing happens. Run `pending` again, read it again, then approve with the new `hash`.

Two things to know:

- An agent may still edit the title, text and tags of its own proposal before you decide. That is why approval re-checks everything from the file as it is **now**, not as it was proposed.
- An approved identity note is at least `private` whatever the agent asked for: agents never see identity notes. Approval also removes the `expires` and `confidence` an agent may have put on the proposal, so an agent cannot make an approved note vanish from `context` by a date.
- A **rejected** note is made at least `private`: your reason is for you, and the proposing agent cannot read or search its own rejection.
- A `preference` (or any other type except identity) approved into `01-Identity` keeps the sensitivity it was proposed with, normally `normal`, so agents can read it and get it through `context`; that is its purpose. Mark it `private` if it must stay yours.
- The result of `approve` has a `warnings` list of fixed words (see "Replacing an older note"). `pending` rows show the note an approval would replace (`id`, `path`, `title`, `type`, `status`), the `sensitivity` the note will have, and any `expires` and `confidence` the agent set. `willSupersede` is `true` only when approving would really archive that older note right now (it is visible, a supported type, live and unchanged since the proposal); if it is `false` while `supersedes` is shown, approval will leave the older note alone and warn.

## Replacing an older note

A proposal can ask to replace an older note (`supersedes`). The older note must be an identity, preference, decision, memory, knowledge or project note that is `approved`, `draft` or `proposed`; anything else (hidden, missing, archived, a daily note and so on) is refused with one and the same message. When the proposal is made it records the older note's exact version (`proposes_supersedes_hash`).

- **Approving needs `acknowledge: true` whenever a live older note exists.** Without it you get `{ approved: false, reason: 'findings', findings, supersedes }`: nothing changed, and `supersedes` shows which note would be archived. Say yes and the older note gets `status: superseded` and moves to `09-Archive/Superseded/`.
- **The older note changed since the proposal** (you or someone edited it): the new note is still approved, the older one is left alone, and the result warns `supersede-changed`.
- **The older note is gone, hidden, no longer live, of another type or the proposal itself:** the approval stands, nothing is archived, and the result warns `supersede-skipped`.
- **Archiving fails** (for example the file is locked): the new note is approved and says it replaces the older one; the older note is left in its original folder with `status: superseded` (so it disappears from `context` and normal search) and the result warns `supersede-failed`. Move it to `09-Archive/Superseded/` by hand when convenient.

## What the findings mean

When something is proposed (and again when you approve) the gateway compares the text with the notes the proposer is allowed to see. For you that includes your private notes; for an agent it does not, so an agent can never learn that a private note exists.

| Finding | Meaning | What it does |
|---|---|---|
| **duplicate** | Another note has the same text, ignoring case and spacing. | For an agent, `propose` writes nothing and says which note it is (unless `force` is given). On approval it needs your `acknowledge`. |
| **similar** | A note shares most of its three-word phrases (60 percent or more). | Information only. It never blocks. |
| **contradiction** | Either the same `subject` and `attribute` with a different text, or a very similar note (50 percent or more) where numbers or a "not" differ. The reason is shown: `same-subject-attribute`, `numbers` or `negation`. | On approval it needs your `acknowledge`. Exception: the note the proposal is replacing never counts, otherwise every replacement would need it. |

Only ids and paths are shown, never text from other notes. These are **helpers, not judges**: they find the obvious cases and can miss subtle ones or raise false alarms (see "Honest limits").

## Where notes end up

| Situation | Where | Status |
|---|---|---|
| Pending proposal | `06-Inbox/proposals/` | `proposed` |
| Approved identity or preference | `01-Identity/` | `approved`, tier `canonical` |
| Approved memory | `04-Memory/` | `approved`, canonical |
| Approved decision | `07-Decisions/` | `approved`, canonical |
| Approved knowledge | `03-Knowledge/` | `approved` |
| Approved project note | `02-Projects/` | `approved` |
| Old note replaced by an approval | `09-Archive/Superseded/` | `superseded`, with `superseded_by` |
| Rejected proposal | `09-Archive/Rejected/` | `rejected`, with `rejected_reason` |

File names come from the title. For a proposal written by an agent the gateway adds a random six-character suffix, like `Editor preference (a1b2c3).md`, in every folder it moves it to (the target folder, `Rejected`, `Superseded`): a counter like `(2)` would tell an agent that a hidden note with that name exists. For your own proposals a taken name (also in another upper/lower case) gets `(2)`, `(3)` and so on. Nothing of yours is ever overwritten. Rejected, superseded and archived notes do not show up in normal search or in `context`; you can still read them by id or path, and search them by asking for those statuses.

## The policy file: making the rules stricter

Optionally you can tighten who may write where with a small text file in your vault: `00-System/policy.yaml`. It can only make things **stricter**, never looser. Agents cannot edit it.

Example: agents must use `propose` for `03-Knowledge`, and may not write to `02-Projects` at all:

```yaml
version: 1
folders:
  03-Knowledge: approval
  02-Projects: read-only
```

The strictness levels, loosest to strictest: `auto`, `own-folder`, `append-only`, `approval`, `read-only`, `gateway-only`. A folder you do not list keeps its built-in rule. The built-in rules for `00-System`, `99-Meta`, `01-Identity`, `04-Memory`, `07-Decisions` and `09-Archive` can never be loosened; a looser value is quietly ignored. Folder names must be spelled exactly as in the vault (`03-Knowledge`, not `03-knowledge`).

**If you make a typo:** the gateway does not guess. It ignores the broken edit and **keeps the last good policy** it read (so a typo can never loosen anything), and writes one line into the audit log saying "policy-invalid" (never the file text). If it has never read a good file since it started, the built-in rules apply. Fix the file and it is picked up again within about a second, without a restart. Deleting the file returns to the built-in rules. A file bigger than 8 KB or 100 lines, a UTF-16 file (some editors save that way), and anything with anchors, lists in `[ ]` or `{ }` or duplicate keys also counts as invalid. Full details: [operations.md](operations.md#the-folder-policy-file).

## Honest limits

These are real gaps, not fine print:

- **Who is calling is configured, not proven.** The MCP server fixes the agent from its start-up configuration (never from a request) and cannot be started as `owner`; the CLI is the owner. But the `actor` is still just a name for anyone who calls the library directly, and a local program that starts the MCP server with its own environment can pick any agent name. Do not expose the library to anything you do not trust. Real proof (tokens) comes with the HTTP adapter in Sprint 8.
- **Approving is done with `yosai approve`** (or plain TypeScript). The MCP server never offers `approve` or `reject`.
- **The contradiction and similarity checks are heuristics.** The "not" and number checks understand English only and are approximate; numbers are compared as text (`10` and `10.0` differ). A contradiction needs the same `subject` and `attribute`, or a very similar text. Only the 30 best index rows (10 notes actually read) are examined per check, so with very many near-identical notes some may not be compared. `ß` is not treated as `SS` when comparing.
- **Old index rows keep old subject keys until the next `reindex`.** A small fix to how subjects are normalised did not bump the index version.
- **The index schema is version 3.** Upgrading from version 2 made the gateway set the old index aside as `search.sqlite.corrupt-<time>`; those copies are now deleted the next time the index is opened.
- **Reading the policy file has no time limit**, and a read error that is only temporary (Obsidian is saving the file) is logged as "policy-invalid" even though the file may be fine.
- **A crash in the middle of an approval** (power cut after the note moved but before it was rewritten) leaves a note in the target folder that still says `proposed`. Agents cannot see it as approved. Repair: approve it again; you may need `acknowledge` again. 
- **A replacement that cannot archive the old note.** If the new note is approved but moving the old one to `09-Archive/Superseded/` fails, the old note is left with `status: superseded` in its original folder (hidden from context and search) and the result warns `supersede-failed`. Move it to `09-Archive/Superseded/` by hand.
- **A crash between the rewrite and the archive of an older note** leaves the new note approved and the older note live. Approving again is refused, so archive the older note by hand.
- **`acknowledge` is one yes/no** for findings and for replacing an older note together. It is not tied to a particular note, so a program that always says yes skips the question. `yosai approve` shows you the findings and the note it will archive before it sends the yes (with `--yes` it still prints them first).
- **A crash after the move can leave an editable proposal.** For a `knowledge` or `project` proposal the target folder is one agents may write to, so after such a crash the agent can still edit the note while it waits, and a retry with the new hash approves the edited text. Look at the note again before you retry.
- **`pending` may return fewer rows than `limit`.** The limit is applied before rows that went stale are dropped; ask again.
- **`reindex()` does not record a `not-indexed` outcome** in its audit detail.
- **A rejected note whose move failed** stays in `06-Inbox/proposals/` with status `rejected`; it is hidden everywhere but can be moved by hand.
- **Two gateway processes** on one vault are protected by the file-level checks (conflicts instead of lost data) but not by the in-process lock that keeps approvals and the proposal cap exact. Run one.
- Everything else from [operations.md](operations.md#known-limits-and-deferred-items) still applies, in particular its limits.
