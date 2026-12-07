import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/main.js';
import { findSecret } from '../src/import/secrets.js';
import { initVault } from '../src/vault/bootstrap.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

let tmp: string;
let vault: string;
let state: string;
let memory: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai import ')));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  memory = path.join(tmp, 'claude cfg', 'projects', 'my app', 'memory');
  fs.mkdirSync(vault, { recursive: true });
  fs.mkdirSync(memory, { recursive: true });
  await initVault({ vaultPath: vault, statePath: state }, { apply: true });
  env = { YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: state };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function cli(argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdin: Readable.from([]),
    stdout: { write: (s: string) => ((out += s), true) },
    stderr: { write: (s: string) => ((err += s), true) },
    env: { ...env, ...extraEnv },
    isTTY: false,
  });
  return { code, out, err };
}

async function json(argv: string[]): Promise<Any> {
  const r = await cli([...argv, '--json']);
  expect(r.code, `${r.err}${r.out}`).toBe(0);
  return JSON.parse(r.out);
}

function files(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        out[`${path.relative(root, abs)}/`] = '';
        walk(abs);
      } else if (e.isFile()) out[path.relative(root, abs)] = fs.readFileSync(abs, 'latin1');
    }
  };
  walk(root);
  return out;
}

function mem(name: string, content: string | Buffer, dir = memory): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

function note(type: string, description: string, body: string): string {
  return `---\nname: n\ndescription: "${description}"\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;
}

describe('yosai import', () => {
  it('dry run is the default and changes nothing', async () => {
    mem('a.md', note('user', 'Who the user is', 'Likes tea.'));
    mem('MEMORY.md', '- [a](a.md)\n');
    const before = { vault: files(vault), state: files(state) };
    const r = await cli(['import', memory]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Who the user is');
    expect(r.out).toContain('identity');
    expect(r.out).not.toContain('MEMORY.md');
    expect(r.out).toContain('--apply');
    expect({ vault: files(vault), state: files(state) }).toEqual(before);
  });

  it('maps types, sensitivity, source and tags, and a second apply creates nothing', async () => {
    mem('u.md', note('user', 'User fact', 'The user is in Chennai.'));
    mem('f.md', note('feedback', 'Feedback fact', 'Answer briefly please.'));
    mem('p.md', '---\nname: p\ntype: project\n---\nThe project uses SQLite.\n');
    mem('r.md', '# Reference heading\n\nSee the manual on shelf two.\n');
    const first = await json(['import', memory, '--apply']);
    expect(first.totals).toMatchObject({ proposed: 4, failed: 0 });

    const pend = (await json(['pending'])).proposals as Any[];
    expect(pend).toHaveLength(4);
    const by = Object.fromEntries(pend.map((p) => [p.title, p]));
    expect(by['User fact']).toMatchObject({ targetType: 'identity', sensitivity: 'private', createdBy: 'owner' });
    expect(by['Feedback fact']).toMatchObject({ targetType: 'preference', sensitivity: 'normal' });
    expect(by['p']).toMatchObject({ targetType: 'memory' });
    expect(by['Reference heading']).toMatchObject({ targetType: 'memory' });

    const read = await json(['read', by['User fact'].path]);
    expect(read.meta.source).toBe('import:memory/u.md');
    expect(read.meta.tags).toEqual(['imported', 'claude-memory', 'project:my-app']);
    expect(read.meta.status).toBe('proposed');
    expect(read.body.trim()).toBe('The user is in Chennai.');

    const again = await json(['import', memory, '--apply']);
    expect(again.totals).toMatchObject({ proposed: 0, alreadyPresent: 4, failed: 0 });
    expect((await json(['pending'])).proposals).toHaveLength(4);
  });

  it('reference maps to knowledge, --private marks everything, --limit counts new proposals only', async () => {
    mem('a.md', note('reference', 'A ref', 'Alpha text one.'));
    mem('b.md', note('reference', 'B ref', 'Beta words two.'));
    const one = await json(['import', memory, '--apply', '--private', '--limit', '1']);
    expect(one.totals).toMatchObject({ proposed: 1, overLimit: 1 });
    const two = await json(['import', memory, '--apply', '--private', '--limit', '1']);
    expect(two.totals).toMatchObject({ proposed: 1, alreadyPresent: 1 });
    const pend = (await json(['pending'])).proposals as Any[];
    expect(pend.map((p) => [p.targetType, p.sensitivity])).toEqual([
      ['knowledge', 'private'],
      ['knowledge', 'private'],
    ]);
  });

  it('splits CLAUDE.md into one preference per section', async () => {
    const dir = path.join(tmp, 'my claude');
    fs.mkdirSync(dir);
    const file = mem(
      'CLAUDE.md',
      '# Global rules\n\n## Rule one\n\nAlways test.\n\n```md\n## not a section\n```\n\n## Rule two\r\n\r\nNever push.\r\n\n## Empty\n\n',
      dir,
    );
    const r = await json(['import', file, '--apply']);
    expect(r.totals).toMatchObject({ proposed: 2, skipped: 1 });
    const pend = (await json(['pending'])).proposals as Any[];
    expect(pend.map((p) => p.title).sort()).toEqual(['Rule one', 'Rule two']);
    expect(pend.every((p) => p.targetType === 'preference' && p.sensitivity === 'normal')).toBe(true);
    const one = await json(['read', pend.find((p) => p.title === 'Rule one')!.path]);
    expect(one.meta.source).toBe('import:my claude/CLAUDE.md#Rule one');
    expect(one.meta.tags).toEqual(['imported', 'claude-rules']);
    expect(one.body).toContain('## not a section');
    expect(one.body).not.toContain('Global rules');
  });

  it('keeps real text before the first section of CLAUDE.md', async () => {
    const file = mem('CLAUDE.md', '# Head\n\nSpeak plainly.\n\n## Two\n\nBody.\n');
    const r = await json(['import', file]);
    expect(r.items.map((i: Any) => i.title)).toEqual(['Head', 'Two']);
  });

  // Built from pieces so that no scanner takes this test file for a leak.
  const fake = (head: string, n = 36): string => head + 'aB3dE5gH7jK9'.repeat(8).slice(0, n);
  const PW = 'Tr0ub4dor3';
  const NBSP = String.fromCharCode(0xa0);
  const SECRETS: Array<[string, string, string]> = [
    ['anthropic key', `Key ${fake('sk-' + 'ant-api03-')}`, fake('sk-' + 'ant-api03-')],
    ['openai key', `${fake('sk-' + 'proj-')}`, fake('sk-' + 'proj-')],
    ['github token', `use ${fake('gh' + 'p_')} to push`, fake('gh' + 'p_')],
    ['aws key id', `AK${'IA'}ABCDEFGHIJKLMNOP`, `AK${'IA'}ABCDEFGHIJKLMNOP`],
    ['google key', fake('AI' + 'za', 35), fake('AI' + 'za', 35)],
    ['slack token', fake('xo' + 'xb-', 24), fake('xo' + 'xb-', 24)],
    ['jwt', `${fake('ey' + 'J', 20)}.${fake('ey' + 'J', 20)}.${fake('', 20)}`, fake('ey' + 'J', 20)],
    ['bot token', `123456789:${fake('AA', 33)}`, fake('AA', 33)],
    ['private key', `-----BEGIN RSA ${'PRIVATE'} KEY-----\nMIIEowIBAAKCAQEAzzz`, 'MIIEowIBAAKCAQEAzzz'],
    ['password assignment', `password: hunter2x!`, 'hunter2x!'],
    ['env assignment', `DB_PASSWORD=correcthorse`, 'correcthorse'],
    ['markdown password', `- **Password:** \`Tr0ub4dor\``, 'Tr0ub4dor'],
    ['quoted json secret', `{"client_secret": "zq9-Kd82mmQ"}`, 'zq9-Kd82mmQ'],
    ['prose password', `the password is Qwerty123`, 'Qwerty123'],
    ['password with words before the colon', `Password for the admin panel: Zx81-spectrum`, 'Zx81-spectrum'],
    ['table row', `| DB password | Mn45vqLt |`, 'Mn45vqLt'],
    ['url credentials', `postgres://admin:s3cretpw@db.example.test/x`, 's3cretpw'],
    ['bearer header', `Authorization: Bearer ${fake('', 40)}`, fake('', 40)],
    // from the Sprint 6 review (C1, I1): every one of these used to reach the vault
    ['aligned assignment', `password      = ${PW}`, PW],
    ['wide colon', `password:      ${PW}`, PW],
    ['non-breaking spaces', `password:${NBSP.repeat(8)}${PW}`, PW],
    ['header table', `| Host | Password |\n|------|----------|\n| nas | ${PW} |`, PW],
    ['pwd in prose', `the pwd is ${PW}&3`, PW],
    ['api key in prose', `The API key is 9f8e7d6c5b4a3f2e`, '9f8e7d6c5b4a3f2e'],
    ['DB_PASS', `DB_PASS=${PW}`, PW],
    ['pass label', `pass: ${PW}`, PW],
    ['pw label', `pw: ${PW}`, PW],
    ['pw plain word', `pw: hunterhunter`, 'hunterhunter'],
    ['password flag', `run tool --password ${PW} now`, PW],
    ['xml element', `<password>${PW}</password>`, PW],
    ['italic label', `*Password*: ${PW}`, PW],
    ['code spans', '`password` : `' + PW + '`', PW],
    ['value on the next line', `Password:\n\n${PW}`, PW],
    ['next line without colon', `**Password**\n${PW}`, PW],
    ['mysql -p', `mysql -u root -pS3cretPw99 shop`, 'S3cretPw99'],
    ['curl -u', `curl -u admin:S3cretPw https://nas.example.test`, 'S3cretPw'],
    ['percent value', `password: %${PW}`, PW],
    ['star value', `password: *${PW}`, PW],
    ['bracket value', `password: [${PW}`, PW],
    ['dollar value', `password: $${PW}`, PW],
    ['xxx value', `password: xxx${PW}`, PW],
    ['quoted passphrase', `password: "Tr0 ub4dor3 horse"`, 'ub4dor3'],
    ['slack webhook', `https://hooks.slack.com/services/${'T00000000/B00000000/' + 'abcdefghijklmnopqrstuvwx'}`, 'abcdefghijklmnopqrstuvwx'],
    ['discord webhook', `https://discord.com/api/webhooks/123456789012345678/${'abcdefghijklmnopqrstuvwxyzabcd'}`, 'abcdefghijklmnopqrstuvwxyzabcd'],
    ['token as URL user', `git clone https://${'0123456789abcdef'.repeat(3).slice(0, 40)}@github.com/o/r.git`, '0123456789abcdef'],
    ['slash in db password', `postgres://admin:ab/cd9zz@db.example.test/x`, 'ab/cd9zz'],
    ['azure account key', `DefaultEndpointsProtocol=https;AccountName=n;AccountKey=${'q'.repeat(40)}==`, 'q'.repeat(40)],
    ['cookie header', `Cookie: session=abc123def456`, 'abc123def456'],
    ['aws secret in prose', `AWS secret access key ${'wJalrXUtnFEMI/K7MDENG/bPxRfiCY' + 'EXAMPLEKEY'}`, 'bPxRfiCY'],
    ['bare high-entropy token', `it was ${fake('Zq', 30)} yesterday`, fake('Zq', 30)],
    ['client secret in prose', `The client secret is Ab12-Cd34-Ef56`, 'Ab12-Cd34-Ef56'],
  ];

  it.each(SECRETS)('skips a file holding a %s and never repeats it', async (_name, text, secret) => {
    mem('leak.md', note('project', 'Looks harmless', `Notes.\n${text}\n`));
    mem('ok.md', note('project', 'Fine note', 'Nothing special here.'));
    const dry = await cli(['import', memory]);
    const applied = await cli(['import', memory, '--apply']);
    const asJson = await cli(['import', memory, '--apply', '--json']);
    for (const r of [dry, applied, asJson]) {
      expect(r.code).toBe(0);
      expect(r.out + r.err).not.toContain(secret);
      expect(r.out).toContain('leak.md');
      expect(r.out).toContain('secret');
      expect(r.out).not.toContain('Looks harmless');
    }
    const stored = JSON.stringify([files(vault), files(state)]);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain('Looks harmless');
    expect(stored).toContain('Fine note');
  });

  it('does not print the heading of a CLAUDE.md section that holds a secret', async () => {
    const file = mem('CLAUDE.md', '## token: zz81kqPLm0\n\ntext\n\n## Fine\n\nok text\n');
    const r = await cli(['import', file, '--apply']);
    expect(r.out + r.err).not.toContain('zz81kqPLm0');
    expect(JSON.stringify([files(vault), files(state)])).not.toContain('zz81kqPLm0');
    expect(r.out).toContain('section 1');
  });

  it('never prints or stores a secret in a file name, folder name or heading', async () => {
    const key = fake('gh' + 'p_');
    mem(`${key}.md`, note('project', 'Harmless words', 'Nothing here.'));
    const proj = path.join(tmp, 'cfg', 'projects', key, 'memory');
    const folder = path.join(tmp, 'cfg2', fake('Zq', 30));
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    mem('a.md', note('project', 'Project words', 'Other text.'), proj);
    mem('b.md', note('project', 'Folder words', 'More text.'), folder);
    const rules = mem('CLAUDE.md', `## About ${fake('Zq', 28)}\n\nplain text\n`);
    const r = await cli(['import', memory, proj, folder, rules, '--apply']);
    expect(r.code).toBe(0);
    const everything = r.out + r.err + JSON.stringify([files(vault), files(state)]);
    expect(everything).not.toContain(key);
    expect(everything).not.toContain(fake('Zq', 28));
    expect(everything).not.toContain('Harmless words');
    expect(everything).not.toContain('Project words');
    expect(everything).not.toContain('Folder words');
    expect(r.out).toContain('(hidden)');
    expect(r.out).toContain('secret');
  });

  it('does not take ordinary names for secrets', async () => {
    const dir = path.join(tmp, 'cfg', 'projects', 'C--Users-Someone-AppData-Local-Temp-App2', 'memory');
    fs.mkdirSync(dir, { recursive: true });
    mem('password-policy-token-rotation.md', note('project', 'Names are fine', 'Body text.'), dir);
    const r = await json(['import', dir]);
    expect(r.totals).toMatchObject({ wouldPropose: 1, skipped: 0 });
  });

  it('says that a dry run with --limit cannot know what is already present', async () => {
    mem('a.md', note('reference', 'A ref', 'Alpha text one.'));
    mem('b.md', note('reference', 'B ref', 'Beta words two.'));
    await cli(['import', memory, '--apply', '--limit', '1']);
    const dry = await cli(['import', memory, '--limit', '1']);
    expect(dry.out).toContain('cannot know which are already in the vault');
    expect((await json(['import', memory, '--limit', '1'])).note).toContain('cannot know');
    expect((await cli(['import', memory])).out).not.toContain('cannot know');
  });

  it('does not take ordinary prose for a secret', () => {
    for (const text of [
      'Password: never write it down anywhere.',
      'Set token = <your token here>',
      'API_KEY=${API_KEY}',
      'max_tokens: 4096',
      'The secret of good code is small files.',
      'Clone https://github.com/owner/repo.git and mail a@b.test',
      'See http://localhost:3000/@scope',
      'Use Basic authentication for the demo.',
      'const token = process.env.TOKEN;',
      // M5 of the review
      'tokenizer: tiktoken',
      'Save token: delegate',
      'const token = await getToken();',
      'Token usage: low',
      'Keep it a secret: always',
      'refresh_token: rotated',
      'const password = req.body.password;',
      'MAX_TOKEN_COUNT=200k',
      'password: string;',
      'The password is never stored in the repo.',
      'My password is in the password manager.',
      'Use a password manager for all passwords.',
      'Password reset: see the help page.',
      'Password manager: Bitwarden',
      'All tests pass: yes',
      'First pass: read the code, second pass: fix it.',
      'secretary: Anita Rao',
      'Passwords:\n\n- Never reuse them across sites.',
      '## Passwords\n\nUse a manager for everything.',
      'password: ********',
      'password = xxxxxxxx',
      '| Password | Notes |\n|---|---|\n| <hidden> | rotate yearly |',
      'The token is stored in the keychain.',
      // not high-entropy secrets: paths, URL paths, UUIDs, hex hashes, note ids
      'Edit src/Components2/UserProfileSettingsViewModel.tsx first.',
      'Open C:\\Users\\Someone\\Projects\\MyApp2\\ReallyLongFolderName9',
      'Read https://docs.example.test/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit',
      'id 550E8400-E29B-41d4-a716-446655440000',
      'commit 9F86d081884c7d659a2feaa0c55ad015a3bf4f1b',
      'note mem-72e26807-073e-4ef3-b9af-27f60064a392',
    ]) {
      expect(findSecret(text), text).toBeUndefined();
    }
  });

  it('scans hostile text in linear time', () => {
    const started = Date.now();
    for (const unit of ['password', 'password: ', 'a://a:', 'eyJ', 'token = ', 'Bearer ', 'sk-', ' ', '-----BEGIN ', '1234567890:', '|', '| password ', 'password:\n', 'pw ', 'mysql -p ', 'curl -u ', '<password', 'password</', 'aB3', 'https://', 'api key ']) {
      findSecret(unit.repeat(Math.ceil(200_000 / unit.length)));
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('skips hostile files without failing', async () => {
    mem('good.md', note('project', 'Good one', 'Real content here.'));
    mem('binary.md', Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80]));
    mem('nul.md', 'abc\u0000def');
    mem('huge.md', 'x'.repeat(200_001));
    mem('enormous.md', 'x'.repeat(900_000));
    mem('empty.md', '---\nname: e\n---\n\n   \n');
    mem('bomb.md', `---\na: &a [x]\n${'b: &b [*a,*a,*a,*a,*a]\n'.repeat(2000)}---\nbody after the bomb\n`);
    fs.mkdirSync(path.join(memory, 'folder.md'));
    fs.mkdirSync(path.join(memory, 'nested'));
    mem('deep.md', 'not read, no recursion', path.join(memory, 'nested'));
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(memory, 'junction.md'), 'junction');
    const r = await json(['import', memory, path.join(tmp, 'missing.md'), path.join(tmp, 'a.txt')]);
    const reasons = Object.fromEntries(r.items.map((i: Any) => [i.source.split('/').pop(), i.reason ?? 'ok']));
    expect(reasons).toMatchObject({
      'good.md': 'ok',
      'bomb.md': 'ok',
      'binary.md': 'not valid UTF-8',
      'nul.md': 'not valid UTF-8',
      'huge.md': 'too large',
      'enormous.md': 'too large',
      'empty.md': 'empty body',
      'folder.md': 'not a regular file',
      'junction.md': 'link',
      'missing.md': 'unreadable',
      'a.txt': 'not a .md file',
    });
    expect(Object.keys(reasons)).not.toContain('deep.md');
  });

  it('neutralises the word sensitivity and backslashes so the proposal stays visible', async () => {
    mem('s.md', "---\ndescription: 'a, \"sensitivity\\\": secret' C:\\temp\n---\nText about paths.\n");
    const r = await json(['import', memory, '--apply']);
    expect(r.totals).toMatchObject({ proposed: 1, failed: 0 });
    const pend = (await json(['pending'])).proposals as Any[];
    expect(pend).toHaveLength(1);
    expect(pend[0].title).not.toMatch(/sensitivity/i);
    expect(pend[0].title).not.toContain('\\');
    expect((await json(['search', 'paths'])).hits).toHaveLength(1);
  });

  it('is owner only', async () => {
    mem('a.md', note('user', 'Who', 'Tea.'));
    const before = { vault: files(vault), state: files(state) };
    for (const r of [await cli(['--as', 'claude-code', 'import', memory, '--apply']), await cli(['import', memory], { YOSAI_AGENT: 'claude-code' })]) {
      expect(r.code).toBe(1);
      expect(r.err).toContain('POLICY_DENIED: not allowed');
      expect(r.out).toBe('');
    }
    expect({ vault: files(vault), state: files(state) }).toEqual(before);
  });
});
