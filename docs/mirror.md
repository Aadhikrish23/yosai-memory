# `yosai mirror`: project documents in the vault

Copies the files named in a list into the vault so they can be read in Obsidian. The project file stays the real
one: a refresh overwrites the copy. Owner only. Without `--apply` nothing is changed.

```powershell
node C:\yosai-memory\dist\src\bin\yosai.js mirror --apply
```

Run it from `C:\yosai-memory`. `--project NAME` refreshes one project; `--list FILE` uses another list
(default `yosai.mirror.json`, not in git).

```json
{ "pages": [
  { "project": "MyApp", "source": "C:/code/MyApp/docs/SRS.md",
    "folder": "02-Projects/MyApp", "title": "MyApp Requirements" }
] }
```

Rules:

- `folder` must be under `02-Projects` or `03-Knowledge`. A bad list is refused as a whole.
- Only a page tagged `mirror` is overwritten. Anything else at that path is reported as `not a copy page`.
- A source is skipped (the rest carry on) when it is missing, over 200,000 characters, not UTF-8 text, or looks
  like it holds a password or key. The secret check is the heuristic `yosai import` uses: it can miss things and
  can flag harmless text.
- For a false alarm you have checked yourself, add `"reviewedLines": ["<hash>"]` to the entry: the first 16 hex
  characters of the SHA-256 of that exact line. Only those lines are left out of the check, so a changed or new
  flagged line skips the file again.
- The date in a page's header changes only when its content does.
- Removing an entry from the list leaves the page in the vault.
