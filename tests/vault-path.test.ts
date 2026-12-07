import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathSecurityError, resolveVaultPath, type PathErrorCode } from '../src/security/vault-path.js';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

let tmp: string;
let vault: string;
let outside: string;
let evil: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai test ')));
  vault = path.join(tmp, 'Yosai Memory');
  outside = path.join(tmp, 'outside');
  evil = path.join(tmp, 'Yosai Memory-evil');
  fs.mkdirSync(vault);
  fs.mkdirSync(outside);
  fs.mkdirSync(evil);
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  fs.writeFileSync(path.join(evil, 'secret.md'), 'secret');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const rejections: Array<[string, PathErrorCode]> = [
  ['../x.md', 'TRAVERSAL'],
  ['a/../../x.md', 'TRAVERSAL'],
  ['..\\x.md', 'TRAVERSAL'],
  ['C:\\Windows\\x.md', 'ABSOLUTE'],
  ['/etc/passwd', 'ABSOLUTE'],
  ['\\\\server\\share\\x.md', 'ABSOLUTE'],
  ['.git/config', 'RESERVED'],
  ['.GIT/config', 'RESERVED'],
  ['.Obsidian/app.json', 'RESERVED'],
  ['_gateway-state/audit/x', 'RESERVED'],
  ['03-Knowledge/.obsidian/x', 'RESERVED'],
  ['03-Knowledge/CON.md', 'RESERVED'],
  ['03-Knowledge/nul', 'RESERVED'],
  ['03-Knowledge/note.md:stream', 'INVALID_CHARS'],
  ['03-Knowledge/note.md.', 'INVALID_CHARS'],
  ['03-Knowledge/a\0b.md', 'INVALID_CHARS'],
  ['', 'INVALID_CHARS'],
];

const extraRejections: Array<[string, PathErrorCode]> = [
  // drive-relative, mixed separators, hidden traversal
  ['C:x.md', 'ABSOLUTE'],
  ['c:/x.md', 'ABSOLUTE'],
  ['//server/share/x.md', 'ABSOLUTE'],
  ['\\x.md', 'ABSOLUTE'],
  ['\\\\?\\C:\\x.md', 'ABSOLUTE'],
  ['a/..\\..\\x.md', 'TRAVERSAL'],
  ['a\\../../x.md', 'TRAVERSAL'],
  ['a/b/..', 'TRAVERSAL'],
  ['a//..//x.md', 'TRAVERSAL'],
  // absolute is checked before traversal, traversal before reserved
  ['C:\\..\\x.md', 'ABSOLUTE'],
  ['../.git/config', 'TRAVERSAL'],
  // reserved names: trailing dots/spaces, extensions, devices
  ['.git./config', 'RESERVED'],
  ['.git /config', 'RESERVED'],
  ['.git\\config', 'RESERVED'],
  ['_Gateway-State/x', 'RESERVED'],
  ['a/COM1.txt', 'RESERVED'],
  ['a/lpt9', 'RESERVED'],
  ['a/Aux.tar.gz', 'RESERVED'],
  ['a/PRN .md', 'RESERVED'],
  ['a/COM\u00b9.md', 'RESERVED'],
  ['a/CONOUT$', 'RESERVED'],
  // trailing space/dot, colons, wildcards, control chars
  ['a/note.md ', 'INVALID_CHARS'],
  ['a/...', 'INVALID_CHARS'],
  ['a/ ', 'INVALID_CHARS'],
  ['a/note.md::$DATA', 'INVALID_CHARS'],
  ['a/b:c/d.md', 'INVALID_CHARS'],
  ['a/b*.md', 'INVALID_CHARS'],
  ['a/b?.md', 'INVALID_CHARS'],
  ['a/b|c.md', 'INVALID_CHARS'],
  ['a/b\nc.md', 'INVALID_CHARS'],
  // nothing left after normalisation
  ['.', 'INVALID_CHARS'],
  ['./', 'INVALID_CHARS'],
  ['/', 'ABSOLUTE'],
  ['././.', 'INVALID_CHARS'],
];

describe('resolveVaultPath', () => {
  it.each(rejections)('rejects %j with %s', async (rel, code) => {
    await expect(resolveVaultPath(vault, rel)).rejects.toMatchObject({ code });
    await expect(resolveVaultPath(vault, rel)).rejects.toBeInstanceOf(PathSecurityError);
  });

  it.each(extraRejections)('rejects tricky input %j with %s', async (rel, code) => {
    await expect(resolveVaultPath(vault, rel)).rejects.toMatchObject({ code });
  });

  it('resolves a normal note path inside a vault whose path has a space', async () => {
    const real = fs.realpathSync.native(vault);
    const expected = path.join(real, '03-Knowledge', 'Notes', 'a b.md');
    expect(await resolveVaultPath(vault, '03-Knowledge/Notes/a b.md')).toBe(expected);
    expect(await resolveVaultPath(vault, '03-Knowledge\\Notes\\a b.md')).toBe(expected);
    expect(await resolveVaultPath(vault, '03-Knowledge/Notes\\a b.md')).toBe(expected);
    expect(await resolveVaultPath(vault, 'Welcome.md')).toBe(path.join(real, 'Welcome.md'));
  });

  it('normalises dot segments and repeated separators', async () => {
    const real = fs.realpathSync.native(vault);
    const expected = path.join(real, 'a', 'b.md');
    expect(await resolveVaultPath(vault, 'a/./b.md')).toBe(expected);
    expect(await resolveVaultPath(vault, './a//b.md')).toBe(expected);
    expect(await resolveVaultPath(vault, 'a\\\\.\\b.md')).toBe(expected);
  });

  it('allows names that merely resemble reserved ones', async () => {
    const real = fs.realpathSync.native(vault);
    for (const name of ['.gitignore', 'git', 'console.md', 'CON1.md', 'COM10.md', 'obsidian.md', '_gateway-state-notes.md']) {
      expect(await resolveVaultPath(vault, `a/${name}`)).toBe(path.join(real, 'a', name));
    }
  });

  it('returns the real path of an existing file', async () => {
    fs.writeFileSync(path.join(vault, 'Welcome.md'), 'hi');
    expect(await resolveVaultPath(vault, 'Welcome.md')).toBe(path.join(fs.realpathSync.native(vault), 'Welcome.md'));
  });

  it('throws a plain Error when the vault root does not exist', async () => {
    const err = await resolveVaultPath(path.join(tmp, 'missing'), 'a.md').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PathSecurityError);
  });

  it('rejects a junction to an outside directory', async () => {
    fs.symlinkSync(outside, path.join(vault, 'link'), linkType);
    await expect(resolveVaultPath(vault, 'link/secret.md')).rejects.toMatchObject({ code: 'ESCAPES_VAULT' });
    await expect(resolveVaultPath(vault, 'link/does-not-exist.md')).rejects.toMatchObject({ code: 'ESCAPES_VAULT' });
    await expect(resolveVaultPath(vault, 'link/new/deep/er/x.md')).rejects.toMatchObject({ code: 'ESCAPES_VAULT' });
    await expect(resolveVaultPath(vault, 'link')).rejects.toMatchObject({ code: 'ESCAPES_VAULT' });
  });

  it('rejects a junction to a sibling directory whose name starts with the vault name', async () => {
    fs.symlinkSync(evil, path.join(vault, 'link'), linkType);
    await expect(resolveVaultPath(vault, 'link/secret.md')).rejects.toMatchObject({ code: 'ESCAPES_VAULT' });
    await expect(resolveVaultPath(vault, 'link/nope.md')).rejects.toMatchObject({ code: 'ESCAPES_VAULT' });
  });

  it('rejects a junction whose target no longer exists (dangling)', async () => {
    const gone = path.join(tmp, 'gone');
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, path.join(vault, 'dangling'), linkType);
    fs.rmdirSync(gone);
    await expect(resolveVaultPath(vault, 'dangling/x.md')).rejects.toMatchObject({ code: 'ESCAPES_VAULT' });
  });

  it('allows a junction pointing to a directory inside the vault', async () => {
    const real = fs.realpathSync.native(vault);
    fs.mkdirSync(path.join(vault, 'real-dir'));
    fs.writeFileSync(path.join(vault, 'real-dir', 'n.md'), 'x');
    fs.symlinkSync(path.join(vault, 'real-dir'), path.join(vault, 'alias'), linkType);
    expect(await resolveVaultPath(vault, 'alias/n.md')).toBe(path.join(real, 'real-dir', 'n.md'));
    expect(await resolveVaultPath(vault, 'alias/new.md')).toBe(path.join(real, 'real-dir', 'new.md'));
  });

  it('does not let a link inside the vault reach a reserved directory', async () => {
    fs.mkdirSync(path.join(vault, '.git'));
    fs.symlinkSync(path.join(vault, '.git'), path.join(vault, 'sneaky'), linkType);
    await expect(resolveVaultPath(vault, 'sneaky/config')).rejects.toMatchObject({ code: 'RESERVED' });
  });

  it('accepts a vault root given through a junction and compares real paths', async () => {
    const viaLink = path.join(tmp, 'vault-link');
    fs.symlinkSync(vault, viaLink, linkType);
    const real = fs.realpathSync.native(vault);
    expect(await resolveVaultPath(viaLink, 'a/b.md')).toBe(path.join(real, 'a', 'b.md'));
  });

  it.runIf(process.platform === 'win32')('is case-insensitive about the vault root on win32', async () => {
    const real = fs.realpathSync.native(vault);
    const shouted = path.join(path.dirname(vault), path.basename(vault).toUpperCase());
    expect(await resolveVaultPath(shouted, 'a/b.md')).toBe(path.join(real, 'a', 'b.md'));
  });

  // One PowerShell start-up is slow (seconds), so both names are read in a single call, and the
  // vault path travels in the environment, never inside the command text (a quote in the path is safe).
  it.runIf(process.platform === 'win32')(
    'rejects 8.3 short names that alias a reserved directory',
    async (ctx) => {
      fs.mkdirSync(path.join(vault, '.git'));
      fs.mkdirSync(path.join(vault, '.obsidian'));
      const script =
        "$fso = New-Object -ComObject Scripting.FileSystemObject; " +
        "foreach ($n in '.git', '.obsidian') { $fso.GetFolder((Join-Path $env:YOSAI_TEST_VAULT $n)).ShortName }";
      let lines: string[];
      try {
        const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          encoding: 'utf8',
          env: { ...process.env, YOSAI_TEST_VAULT: vault },
          timeout: 25000,
        });
        lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      } catch (err) {
        ctx.skip(`could not read 8.3 short names via PowerShell: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const [shortGit, shortObs] = lines;
      if (lines.length !== 2 || !shortGit || !shortObs || shortGit.toLowerCase() === '.git' || shortObs.toLowerCase() === '.obsidian') {
        ctx.skip('8.3 short name generation is disabled on this volume');
        return;
      }
      await expect(resolveVaultPath(vault, `${shortGit}/config`)).rejects.toMatchObject({ code: 'RESERVED' });
      await expect(resolveVaultPath(vault, `${shortObs}/app.json`)).rejects.toMatchObject({ code: 'RESERVED' });
    },
    30000,
  );
});
