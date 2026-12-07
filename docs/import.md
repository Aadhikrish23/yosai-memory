# Importing your existing Claude memory (`yosai import`)

This brings what Claude already remembers (memory files and the rules in `CLAUDE.md`) into the Yosai vault. Nothing is imported directly: every item becomes a **proposal** that waits for your approval, exactly like a proposal from an agent. Your Claude files are only read, never changed.

Set up `yosai` first (see [cli.md](cli.md)). Run these commands as yourself; an AI agent is refused.

## 1. Look first (changes nothing)

```powershell
yosai import "C:\claude-second\projects\D--\memory" "C:\claude-second\CLAUDE.md"
```

This is a **dry run**. It lists, for every file or section, what it would become, or why it is skipped. Nothing is written anywhere.

## 2. Create the proposals

```powershell
yosai import "C:\claude-second\projects\D--\memory" "C:\claude-second\CLAUDE.md" --apply
yosai pending
```

Then approve or reject them one by one (`yosai approve <ref>`, `yosai reject <ref> --reason "..."`).

| Option | Meaning |
|---|---|
| `--apply` | Create the proposals. Without it nothing changes. |
| `--private` | Mark everything `private` (only you, and agents you grant it to, can see it). |
| `--limit N` | Create at most N new proposals this time. Run again for the rest. A dry run with `--limit` cannot know which items are already in the vault, so `--apply` may pick later ones (the output says so). |
| `--json` (before or after the command) | The same report as JSON. |

Exit code: 0, or 1 if any item `failed`. A skipped file does not count as a failure. `yosai pending` shows at most 50 at a time.

## What you can give it

- A **memory folder**: every `*.md` in it except `MEMORY.md` (the index). Sub-folders are not read.
- A **single `.md` file**.
- A file named **`CLAUDE.md`**: one item per `## ` section. Text before the first section is dropped if it is only a heading, and imported as its own item otherwise.

## How items are mapped

| Claude memory type | Becomes | Sensitivity |
|---|---|---|
| `user` | `identity` | `private` |
| `feedback` | `preference` | `normal` |
| `project` | `memory` | `normal` |
| `reference` | `knowledge` | `normal` |
| anything else | `memory` | `normal` |
| `CLAUDE.md` section | `preference` | `normal` |

- **Title**: the `description`, else the `name`, else the first heading, else the file name. One line, at most 200 characters.
- **Body**: the file without its front matter.
- **Source**: `import:<folder>/<file>` (for rules also `#<section title>`).
- **Tags**: `imported`, `claude-memory` or `claude-rules`, and `project:<name>` for files under `projects\<name>\memory`.
- In titles, sources and tags the word "sensitivity" is written `sens-itivity` and `\` is written `/` (the body is not changed). Without this the note would be treated as secret and disappear from search.

## What is skipped

| Reason shown | Meaning |
|---|---|
| `looks like it holds a secret (...)` | See the next section. The value is never shown or stored. For `CLAUDE.md` only that section is skipped, and it is named by number. |
| `the file or folder name looks like it holds a secret` | The name would end up in the note's source or tags. The name is shown as `(hidden)`. |
| `too large` | More than 200 000 characters. |
| `empty body` | Nothing but front matter or a heading. |
| `not valid UTF-8` | Binary or another encoding (including UTF-16). |
| `link`, `not a regular file` | A symlink, junction or folder named like a file. |
| `unreadable`, `not a .md file`, `memory index` | As it says. |

## The secret check

It leaves a file (or a `CLAUDE.md` section) out when it sees any of these:

- Known key and token formats, private key blocks, cloud account keys, Slack and Discord webhook addresses.
- A password or token inside an address (`postgres://user:password@host`, `https://<token>@host`), a `Bearer` or `Basic` header, `--password X`, `mysql -pX`, `curl -u name:password`, `<password>X</password>`.
- A **label followed by a value**: `password`, `passwd`, `pwd`, `pw`, `pass`, `secret`, `client secret`, `api key`, `access key`, `account key`, `private key`, `token`, `cookie`, `connection string`, `webhook`, followed by `:`, `=` or `is` (bold, italics and code marks do not matter), a value on the line after a bare label, or a table column or cell with such a name.
- Any run of 24 or more characters that mixes capitals, small letters and digits and is not a file path, an address path, a UUID or a hex hash.

For password labels **any** value counts unless it is clearly a placeholder (`<...>`, `${NAME}`, all `x` or all `*`). For the vaguer labels (token, secret, cookie, keys) the value must look like one: 6 or more characters with a digit, a symbol or mixed case.

**It is a safety net, not a guarantee.** It cannot recognise a secret that has no label and no known shape (a password written as plain words in a sentence, "we log in with sunflower"). It also skips harmless text sometimes: a long CamelCase name with digits, or `password_min_length: 12`. If a file you want is skipped, edit it or add it with `yosai propose`. **Read each proposal before you approve it.** If one holds a secret, rejecting it is not enough: the text is already in the vault's git history, so change that password or key.

## Running it again

Safe. A text that is already in the vault (waiting or approved) is reported as `already present` and nothing new is made. Differences in spacing or capital letters do not count as new.

Two cases do create a new proposal: a file you **changed** since the last import, and one whose earlier proposal you **rejected** (or whose note is now archived).

## Undo

An import only makes proposals. Reject the ones you do not want:

```powershell
yosai reject <ref> --reason "not needed"
```
