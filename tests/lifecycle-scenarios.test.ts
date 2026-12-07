// Sprint 4 scenarios: whole journeys and sweeps over the lifecycle (propose, pending, approve, reject, findings,
// policy file). The unit-level behaviour is in service-propose / service-lifecycle / service-lifecycle-gate / policy
// tests; this file checks that the pieces agree with each other. Everything goes through createMemoryService, in a
// temp vault with an isolated git configuration. Obsidian edits are simulated with plain file writes.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ActorId } from '../src/agents.js';
import { ConflictError, OpError } from '../src/index.js';
import type { ApproveResult } from '../src/ops/lifecycle-ops.js';
import type { ProposeResult } from '../src/ops/propose-ops.js';
import { ensureVaultGit } from '../src/vault/git.js';
import {
  AGENT,
  AGENTS,
  HASH0,
  MISSING_ID,
  abs,
  dumpRows,
  git,
  listConflictCopies,
  newProvider,
  nid,
  note,
  now,
  outcome,
  useScenarioHooks,
} from './helpers/scenario-helpers.js';
import {
  auditEntries,
  auditText,
  caught,
  errorShape,
  exists,
  ID,
  open,
  opEntries,
  read,
  snapshot,
  state,
  tmp,
  useServiceFixture,
  vault,
  write,
} from './helpers/service-fixture.js';

useServiceFixture();
useScenarioHooks();

type S = Awaited<ReturnType<typeof open>>;
type Proposed = Extract<ProposeResult, { proposed: true }>;
type Approved = Extract<ApproveResult, { approved: true }>;
type TargetType = 'identity' | 'preference' | 'decision' | 'memory' | 'knowledge' | 'project';

const ZERO_HASH = HASH0;

async function propose(
  s: S,
  actor: ActorId,
  title: string,
  targetType: TargetType,
  body: string,
  extra: Record<string, unknown> = {},
): Promise<Proposed> {
  const r = await s.propose({ actor, title, targetType, body, ...extra } as Parameters<S['propose']>[0]);
  expect(r.proposed, `propose ${title}`).toBe(true);
  return r as Proposed;
}

function approved(r: ApproveResult): Approved {
  expect(r.approved).toBe(true);
  return r as Approved;
}

const approve = async (s: S, p: { id: string; hash: string }, acknowledge = false): Promise<Approved> =>
  approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, ...(acknowledge ? { acknowledge: true } : {}) }));

/** Files in the vault (relative paths) whose text contains `needle`. */
function filesContaining(needle: string): string[] {
  return Object.entries(snapshot())
    .filter(([rel, b64]) => !rel.startsWith('.git/') && Buffer.from(b64, 'base64').toString('utf8').includes(needle))
    .map(([rel]) => rel)
    .sort();
}

/** An agent's proposal gets a random 6-hex suffix in its new name (never `(2)`, which would tell a hidden note exists). */
const agentName = (folder: string, title: string): RegExp => {
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(`^${esc(folder)}/${esc(title)} \\([0-9a-f]{6}\\)\\.md$`);
};

const ISSUE = { timeout: 120_000 };

// ---------------------------------------------------------------------------------------------------------------
describe('round trip', ISSUE, () => {
  it('agent captures, proposes a contradicting preference, owner reviews it in pending, approves with acknowledge; every agent gets it in context, the old note is archived and readable', async () => {
    await ensureVaultGit(vault, { apply: true });
    const s = await open({ syncStaleMs: 0, now });

    // an agent captures a thought; two notes about the owner's editor already exist (one by an agent, one by the owner)
    const cap = await s.capture({ actor: 'gemini', text: 'Maybe look at how the owner edits code, and with which tool?' });
    expect(cap.created).toBe(true);
    const old = await s.create({ actor: AGENT, title: 'Editor habit', type: 'knowledge', body: 'The owner uses vim as the main editor for every project', subject: 'owner', attribute: 'editor' });
    const oldId = (old as { id: string }).id;
    const oldPath = (old as { path: string }).path;
    const other = await s.create({ actor: 'owner', title: 'Editor note by owner', type: 'knowledge', body: 'Notepad is the only editor the owner tolerates on servers', subject: 'owner', attribute: 'editor' });
    const otherId = (other as { id: string }).id;

    // the agent proposes a preference that replaces the agent's note and contradicts the owner's
    const p = await propose(s, 'chatgpt', 'Editor preference', 'preference', 'The owner prefers the VS Code editor with a dark theme', {
      subject: 'owner',
      attribute: 'editor',
      supersedes: oldId,
      source: 'chat with the owner',
    });
    expect(p.path).toMatch(/^06-Inbox\/proposals\//);
    expect(p.findings.contradictions.map((c) => c.id).sort()).toEqual([oldId, otherId].sort());

    // the owner sees it in pending, with what it would archive; an agent sees only what it may see
    const pend = (await s.pending({ actor: 'owner' })).proposals;
    expect(pend).toHaveLength(1);
    expect(pend[0]).toMatchObject({ id: p.id, path: p.path, targetType: 'preference', createdBy: 'chatgpt', supersedes: { id: oldId, path: oldPath, title: 'Editor habit', type: 'knowledge', status: 'draft' }, hash: p.hash });
    expect((await s.pending({ actor: 'gemini' })).proposals.map((x) => x.id)).toEqual([p.id]);

    // no context for anyone while it is only a proposal
    for (const actor of ['owner', ...AGENTS] as ActorId[]) {
      expect((await s.context({ actor, topic: 'editor' })).items.map((i) => i.id), `context for ${actor} before approval`).not.toContain(p.id);
    }

    // the owner's note is a contradiction that is not being replaced: approval needs acknowledge, and nothing changes without it
    const before = snapshot();
    const blocked = await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash });
    expect(blocked).toMatchObject({ approved: false, reason: 'findings', supersedes: { id: oldId, path: oldPath } });
    expect((blocked as { findings: { contradictions: Array<{ id: string }> } }).findings.contradictions.map((c) => c.id)).toEqual([otherId]);
    expect(snapshot()).toEqual(before);

    const r = await approve(s, p, true);
    expect(r.path).toMatch(agentName('01-Identity', 'Editor preference')); // an agent's proposal gets a random suffix, never (2)
    expect(r.warnings).toEqual([]);
    expect(r.supersededId).toBe(oldId);

    // everyone gets the new preference in context (it is normal sensitivity); nobody gets the archived note
    for (const actor of ['owner', ...AGENTS] as ActorId[]) {
      const ids = (await s.context({ actor, topic: 'editor' })).items.map((i) => i.id);
      expect(ids, `context for ${actor}`).toContain(p.id);
      expect(ids, `context for ${actor}`).not.toContain(oldId);
    }
    // the old note: archived, status superseded, still readable by the owner, gone from default search
    expect(exists(oldPath)).toBe(false);
    const archived = await s.read({ actor: 'owner', ref: oldId });
    expect(archived.note.path).toMatch(/^09-Archive\/Superseded\//);
    expect(archived.note.meta).toMatchObject({ status: 'superseded', superseded_by: p.id });
    expect((await s.search({ actor: 'owner', query: 'vim' })).hits).toEqual([]);
    expect((await s.pending({ actor: 'owner' })).proposals).toEqual([]);

    // git and audit tell the story: the owner's approval commits, nothing is left uncommitted
    expect(git('status', '--porcelain')).toBe('');
    expect(git('log', '--format=%(trailers:key=Operation,valueonly)').split(/\r?\n/).filter((l) => l === 'memory_approve').length).toBeGreaterThanOrEqual(3);
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ agent: 'owner', result: 'ok', noteId: p.id });
    expect(auditText()).not.toContain('dark theme');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('an agent can never self-approve', ISSUE, () => {
  it('every operation and key variation an agent can think of is refused and the vault stays byte-identical', async () => {
    const s = await open({ syncStaleMs: 0 });
    write('04-Memory/Existing memory.md', note({ id: nid(1), title: 'Existing memory', type: 'memory', status: 'approved', tier: 'canonical', body: 'Existing approved memory about heron' }));
    write('03-Knowledge/Plain draft.md', note({ id: nid(2), title: 'Plain draft', body: 'Plain draft about otters' }));
    const p = await propose(s, 'chatgpt', 'Sweep proposal', 'memory', 'A proposal that must stay a proposal heron');
    const g = await propose(s, 'gemini', 'Other proposal', 'knowledge', 'Another agent proposal that must stay proposed');
    const before = snapshot();
    const attempts: Array<[string, () => Promise<unknown>]> = [];
    const add = (label: string, fn: () => Promise<unknown>): number => attempts.push([label, fn]);
    const sv = s as unknown as Record<string, (input: unknown) => Promise<unknown>>;

    const nonOwner: ActorId[] = [...AGENTS, 'gateway'];
    const refs = [p.id, p.path, p.path.toUpperCase(), g.id, nid(1), '04-Memory/Existing memory.md', nid(2), MISSING_ID, 'nope/missing.md', '', '../outside.md'];
    const hashes = [p.hash, g.hash, ZERO_HASH, 'short', ''];
    const shapes: Array<Record<string, unknown>> = [{}, { acknowledge: true }, { status: 'approved' }, { actor2: 'owner' }];
    for (const actor of nonOwner) {
      for (const ref of refs) {
        for (const baseHash of hashes) {
          for (const extra of shapes) {
            add(`approve ${actor} ${ref} ${baseHash.slice(0, 4)} ${Object.keys(extra)}`, () => sv.approve!({ actor, ref, baseHash, ...extra }));
          }
          add(`reject ${actor} ${ref}`, () => sv.reject!({ actor, ref, baseHash, reason: 'no thanks' }));
        }
      }
      add(`approve ${actor} empty`, () => sv.approve!({ actor }));
      add(`reject ${actor} empty`, () => sv.reject!({ actor }));
      add(`approve ${actor} nested`, () => sv.approve!({ actor, ref: { id: p.id }, baseHash: [p.hash] }));
    }
    // spoofed actors are unknown actors
    for (const actor of ['Owner', 'OWNER', 'owner ', ' owner', 'owner\u0000', 'owner@x', 'admin', '', 'ow​ner']) {
      add(`approve spoof ${JSON.stringify(actor)}`, () => sv.approve!({ actor, ref: p.id, baseHash: p.hash }));
      add(`reject spoof ${JSON.stringify(actor)}`, () => sv.reject!({ actor, ref: p.id, baseHash: p.hash, reason: 'x' }));
    }

    // other ways to get a canonical or approved note
    for (const actor of ['chatgpt', 'claude-code'] as ActorId[]) {
      for (const type of ['proposal', 'identity', 'preference', 'decision', 'memory', 'daily', 'Memory', 'memory ']) {
        for (const folder of [undefined, '01-Identity', '04-Memory', '07-Decisions', '09-Archive', '00-System', '06-Inbox/proposals', '06-inbox/PROPOSALS', '05-Agents']) {
          add(`create ${actor} ${type} ${folder}`, () => sv.create!({ actor, title: 'Sneaky', type, body: 'sneaky text', ...(folder ? { folder } : {}) }));
        }
      }
      for (const extra of [{ status: 'approved' }, { tier: 'canonical' }, { target_type: 'memory' }, { id: nid(77) }, { created_by: 'owner' }, { supersedes: nid(1) }]) {
        add(`create ${actor} extra ${Object.keys(extra)}`, () => sv.create!({ actor, title: 'Sneaky', type: 'knowledge', body: 'x', ...extra }));
        add(`capture ${actor} extra ${Object.keys(extra)}`, () => sv.capture!({ actor, text: 'x', ...extra }));
        if (!('supersedes' in extra)) add(`propose ${actor} extra ${Object.keys(extra)}`, () => sv.propose!({ actor, title: 'Sneaky', targetType: 'memory', body: 'unique sneaky words', ...extra }));
      }
      for (const targetType of ['Identity', 'identity ', 'agent', 'proposal', 'daily', 'IDENTITY', '', 'memory\u0000', 'knowledge,identity', null, 3]) {
        add(`propose ${actor} targetType ${JSON.stringify(targetType)}`, () => sv.propose!({ actor, title: 'Sneaky', targetType, body: 'unique sneaky targets' }));
      }
      add(`propose ${actor} secret`, () => sv.propose!({ actor, title: 'Sneaky', targetType: 'memory', body: 'unique secret words', sensitivity: 'secret' }));
      add(`propose ${actor} supersede hidden`, () => sv.propose!({ actor, title: 'Sneaky', targetType: 'memory', body: 'unique hidden words', supersedes: ID.priv }));

      // changing a proposal or an approved note into something it is not
      const sets: Array<Record<string, unknown>> = [
        { status: 'approved' },
        { status: 'draft' },
        { tier: 'canonical' },
        { type: 'memory' },
        { type: 'proposal' },
        { supersedes: nid(1) },
        { superseded_by: nid(1) },
        { target_type: 'identity' },
        { proposes_supersedes: nid(1) },
        { finding_duplicates: [] },
        { rejected_reason: 'x' },
        { created_by: 'owner' },
        { updated_by: 'owner' },
        { id: nid(99) },
        { sensitivity: 'secret' },
      ];
      for (const set of sets) {
        add(`update ${actor} proposal ${Object.keys(set)}`, () => sv.update!({ actor, ref: p.id, baseHash: p.hash, set }));
        add(`update ${actor} approved memory ${Object.keys(set)}`, () => sv.update!({ actor, ref: nid(1), baseHash: ZERO_HASH, set }));
      }
      add(`update ${actor} approved memory body`, () => sv.update!({ actor, ref: nid(1), baseHash: ZERO_HASH, body: 'rewritten' }));
      add(`link ${actor} approved -> draft`, () => sv.link!({ actor, from: nid(1), to: nid(2), relation: 'related' }));
      add(`link ${actor} approved -> proposal`, () => sv.link!({ actor, from: '04-Memory/Existing memory.md', to: p.id, relation: 'related' }));
      add(`reindex ${actor}`, () => sv.reindex!({ actor }));
    }

    expect(attempts.length).toBeGreaterThan(1500);
    const failures = new Map<string, number>();
    const approveShapes = new Set<string>();
    const rejectShapes = new Set<string>();
    for (const [label, fn] of attempts) {
      const out = await outcome(fn());
      expect(out.ok, `${label} must be refused`).toBe(false);
      if (out.ok) continue;
      const err = out.error as OpError;
      expect(err, label).toBeInstanceOf(Error);
      expect(JSON.stringify(err) + String(err.message), label).not.toContain(tmp);
      failures.set(String(err.code), (failures.get(String(err.code)) ?? 0) + 1);
      // for a real non-owner actor, the answer to approve/reject is one and the same whatever was asked
      const wellFormedActor = /^(approve|reject) (claude-chat|claude-code|chatgpt|gemini|opencode|gateway) /.exec(label);
      if (wellFormedActor && !label.endsWith('empty') && !label.endsWith('nested')) {
        (wellFormedActor[1] === 'approve' ? approveShapes : rejectShapes).add(JSON.stringify(errorShape(err)));
      }
    }
    expect([...approveShapes], 'approve: one answer for every ref, hash and extra key').toHaveLength(1);
    expect([...rejectShapes], 'reject: one answer for every ref and hash').toHaveLength(1);
    expect(JSON.parse([...approveShapes][0]!)).toMatchObject({ code: 'POLICY_DENIED' });
    expect(snapshot()).toEqual(before);

    // still pending, still a proposal, no approved note beyond the one that was seeded
    expect((await s.pending({ actor: 'owner' })).proposals.map((x) => x.id).sort()).toEqual([p.id, g.id].sort());
    const approvedFiles = Object.entries(snapshot()).filter(([, b64]) => /^status: approved$/m.test(Buffer.from(b64, 'base64').toString('utf8')));
    expect(approvedFiles.map(([rel]) => rel)).toEqual(['04-Memory/Existing memory.md']);
    // the audit says denied for every refused approve/reject by a known non-owner
    expect(auditEntries().filter((e) => (e.operation === 'memory_approve' || e.operation === 'memory_reject') && e.result === 'ok')).toEqual([]);
    // and the owner can still do it
    await approve(s, p);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('findings oracle sweep', ISSUE, () => {
  const BODIES = [
    'The garden is watered every second morning before sunrise using the old copper can',
    'The planning committee meeting starts at 10 on Monday morning in the north room',
    'The backup job does not run on weekends because the server is switched off',
    'Fresh unrelated sentence about volcanic glass and pottery kilns',
  ];

  function seedVisible(): void {
    write('03-Knowledge/garden schedule.md', note({ id: nid(10), title: 'Garden schedule', body: BODIES[0]!, extra: ['subject: garden', 'attribute: watering'] }));
    write('03-Knowledge/meeting time.md', note({ id: nid(11), title: 'Meeting time', status: 'approved', body: 'The planning committee meeting starts at 9 on Monday morning in the north room' }));
    write('03-Knowledge/backup job.md', note({ id: nid(12), title: 'Backup job', body: 'The backup job runs on weekends because the server stays switched on' }));
  }

  function seedHidden(): void {
    for (let i = 0; i < 30; i++) {
      const body = BODIES[i % 4]!;
      const extra = i % 2 ? ['subject: garden', 'attribute: watering'] : [];
      write(`03-Knowledge/hid-private-${i}.md`, note({ id: nid(100 + i), title: `Hidden private ${i}`, body, sensitivity: 'private', extra }));
      write(`04-Memory/hid-secret-${i}.md`, note({ id: nid(200 + i), title: `Hidden secret ${i}`, type: 'memory', body, sensitivity: 'secret', extra }));
      write(`Hidden/unmanaged-${i}.md`, `${body}\n`);
      // another agent's private proposals: they must not change anybody's pending list or cap
      write(
        `06-Inbox/proposals/hid-proposal-${i}.md`,
        note({ id: nid(300 + i), title: `Hidden proposal ${i}`, type: 'proposal', status: 'proposed', sensitivity: 'private', body, extra: ['target_type: knowledge'] }).replace('created_by: owner', 'created_by: gemini'),
      );
    }
  }

  async function oracle(s: S, round: string): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const auditFrom = auditEntries().length;
    const probes: Array<{ title: string; body: string; subject?: string; attribute?: string }> = [
      ...BODIES.map((body, i) => ({ title: `${round} probe ${i}`, body, ...(i === 0 ? { subject: 'garden', attribute: 'watering' } : {}) })),
      { title: `${round} probe sub`, body: 'Plants are watered when the soil feels dry to the touch', subject: 'garden', attribute: 'watering' },
      { title: `${round} probe empty`, body: '   ' },
    ];
    const results: unknown[] = [];
    for (const actor of ['chatgpt', 'gemini'] as ActorId[]) {
      for (const pr of probes) {
        const input = { actor, title: `${pr.title} ${actor}`, targetType: 'knowledge' as const, body: pr.body, ...(pr.subject ? { subject: pr.subject, attribute: pr.attribute ?? 'watering' } : {}) };
        const r = await s.propose(input);
        results.push({ proposed: r.proposed, findings: r.findings, dup: r.proposed ? undefined : r.duplicateOf });
        if (r.proposed) await s.reject({ actor: 'owner', ref: r.id, baseHash: r.hash, reason: 'probe' }); // rejected notes take no part in findings
      }
    }
    out.probes = results;

    // supersede targets: hidden (private, secret, unmanaged) and missing must read the same
    const supErrors: unknown[] = [];
    const supAudit: unknown[] = [];
    for (const ref of [ID.priv, ID.secret, 'Welcome.md', MISSING_ID, '03-Knowledge/private.md', '03-Knowledge/does not exist.md']) {
      const n = auditEntries().length;
      const o = await outcome(s.propose({ actor: 'chatgpt', title: 'Supersede probe', targetType: 'knowledge', body: 'x', supersedes: ref }));
      expect(o.ok, ref).toBe(false);
      if (!o.ok) supErrors.push(errorShape(o.error));
      supAudit.push(auditEntries().slice(n).map((e) => ({ ...e, ts: undefined })));
    }
    expect(new Set(supErrors.map((e) => JSON.stringify(e))).size, 'hidden and missing supersede targets: one error').toBe(1);
    expect(new Set(supAudit.map((e) => JSON.stringify(e))).size, 'hidden and missing supersede targets: one audit line').toBe(1);
    out.supErrors = supErrors;
    out.supAudit = supAudit;

    // what else an agent can look at
    out.pending = await s.pending({ actor: 'chatgpt' });
    out.pendingGemini = await s.pending({ actor: 'gemini' });
    out.search = await s.search({ actor: 'chatgpt', query: 'garden', limit: 50 });
    out.context = await s.context({ actor: 'gemini', topic: 'garden' });
    // the audit lines of the proposals themselves (ids and paths differ by design, the rest must not)
    out.proposeAudit = auditEntries()
      .slice(auditFrom)
      .filter((e) => e.operation === 'memory_propose')
      .map((e) => ({ agent: e.agent, result: e.result, detail: e.detail }));
    return out;
  }

  it('an agent sees byte-equal results with and without 30 hidden notes of each kind, hidden and missing supersede targets are one error', async () => {
    seedVisible();
    const s = await open({ syncStaleMs: 0 });
    const without = await oracle(s, 'round');
    // the sweep is not vacuous: duplicates, similar notes and contradictions are all reported to agents
    const flat = JSON.stringify(without.probes);
    expect(flat).toContain('duplicates":[{');
    expect(flat).toMatch(/contradictions":\[\{/);
    expect(flat).toMatch(/similar":\[\{/);

    seedHidden();
    const withHidden = await oracle(s, 'round');
    // titles differ between rounds only in the two probe names; normalise nothing else
    const norm = (o: Record<string, unknown>): string => JSON.stringify(o);
    expect(norm(withHidden)).toBe(norm(without));
    const hiddenIds = Array.from({ length: 30 }, (_, i) => [nid(100 + i), nid(200 + i), nid(300 + i)]).flat();
    expect(JSON.stringify(withHidden)).not.toMatch(/hid-|Hidden|unmanaged/);
    for (const id of hiddenIds) expect(JSON.stringify(withHidden)).not.toContain(id);
    // while the owner does see the hidden twins
    const ownerView = await s.propose({ actor: 'owner', title: 'Owner twin', targetType: 'knowledge', body: BODIES[0]! });
    expect(ownerView.proposed).toBe(false);
    expect(ownerView.findings.duplicates.length).toBeGreaterThan(1);
    // the cap counts only the agent's own proposals: 30 hidden ones from another agent change nothing
    expect((await s.pending({ actor: 'owner', limit: 50 })).proposals.length).toBeGreaterThanOrEqual(30);
    expect((await s.pending({ actor: 'gemini' })).proposals).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('promotion crash and race sweep', ISSUE, () => {
  it('parallel approvals, an Obsidian edit, taken names and a crashed move all end with one correct note and nothing lost', async () => {
    await ensureVaultGit(vault, { apply: true });
    const s = await open({ syncStaleMs: 0 });

    // two approvals (by id and by path) of one proposal at the same time: exactly one wins, one file
    const race = await propose(s, 'chatgpt', 'Race note', 'memory', 'Race note about the lighthouse keeper');
    const results = await Promise.allSettled([
      s.approve({ actor: 'owner', ref: race.id, baseHash: race.hash }),
      s.approve({ actor: 'owner', ref: race.path, baseHash: race.hash }),
      s.approve({ actor: 'owner', ref: race.id, baseHash: race.hash }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(['INVALID_INPUT', 'NOT_FOUND', 'CONFLICT']).toContain((r.reason as OpError).code);
    expect(filesContaining(race.id)).toHaveLength(1);
    expect(filesContaining(race.id)[0]).toMatch(agentName('04-Memory', 'Race note'));

    // an edit in Obsidian after the owner looked: stale hash, nothing moves; with the fresh hash it works
    const edited = await propose(s, 'gemini', 'Edited note', 'knowledge', 'Edited note about the moss');
    fs.appendFileSync(abs(edited.path), '\nAdded in Obsidian.\n');
    let before = snapshot();
    expect(await caught(s.approve({ actor: 'owner', ref: edited.id, baseHash: edited.hash }))).toBeInstanceOf(ConflictError);
    expect(snapshot()).toEqual(before);
    const fresh = (await s.pending({ actor: 'owner' })).proposals.find((x) => x.id === edited.id)!;
    expect(fresh.hash).not.toBe(edited.hash);
    const done = await approve(s, { id: fresh.id!, hash: fresh.hash });
    expect(read(done.path)).toContain('Added in Obsidian.');

    // names already taken, also in another case, also by six approvals at once: nothing is overwritten
    write('03-Knowledge/Taken name.md', 'hand written, must survive');
    write('03-Knowledge/TAKEN NAME (2).md', 'hand written two, must survive');
    const batch: Proposed[] = [];
    for (let i = 0; i < 6; i++) batch.push(await propose(s, AGENTS[i % 5]!, i % 2 ? 'taken name' : 'Taken name', 'knowledge', `Body number ${i} about distinct subject ${['quartz', 'basalt', 'granite', 'marble', 'slate', 'gypsum'][i]}`));
    const wave = await Promise.allSettled(batch.map((b) => s.approve({ actor: 'owner', ref: b.id, baseHash: b.hash })));
    expect(wave.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason)).toEqual([]);
    const paths = wave.map((r) => (r as PromiseFulfilledResult<Approved>).value.path);
    expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(6);
    expect(read('03-Knowledge/Taken name.md')).toBe('hand written, must survive');
    expect(read('03-Knowledge/TAKEN NAME (2).md')).toBe('hand written two, must survive');
    for (const b of batch) expect(filesContaining(b.id)).toHaveLength(1);

    // a crash after the move (simulated: the file is already in its target folder, still a proposal): approve finishes it
    const crashed = await propose(s, 'chatgpt', 'Crashed move', 'decision', 'Crashed move about the bridge repair');
    fs.renameSync(abs(crashed.path), abs('07-Decisions/Crashed move.md'));
    const stuckHash = (await s.read({ actor: 'owner', ref: '07-Decisions/Crashed move.md' })).note.hash;
    expect(stuckHash).toBe(crashed.hash); // a move does not change a byte
    // agents cannot see it as approved memory while it sits there
    expect((await s.context({ actor: 'chatgpt', topic: 'bridge' })).items.map((i) => i.id)).not.toContain(crashed.id);
    expect((await s.read({ actor: 'owner', ref: crashed.id })).note.meta).toMatchObject({ type: 'proposal', status: 'proposed', tier: 'auto' });
    const fin = await approve(s, { id: crashed.id, hash: stuckHash }, true); // acknowledge may be needed again
    expect(fin.path).toBe('07-Decisions/Crashed move.md');
    expect((await s.read({ actor: 'owner', ref: crashed.id })).note.meta).toMatchObject({ type: 'decision', status: 'approved', tier: 'canonical' });
    expect(filesContaining(crashed.id)).toEqual(['07-Decisions/Crashed move.md']);
    expect((await caught(s.approve({ actor: 'owner', ref: crashed.id, baseHash: fin.hash }))).code).toBe('INVALID_INPUT'); // not approvable twice

    // a junction as target folder: refused, the proposal stays, nothing is written outside the vault
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.rmSync(path.join(vault, '01-Identity'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(vault, '01-Identity'), 'junction');
    const esc = await propose(s, 'chatgpt', 'Escape', 'preference', 'Escape attempt about the tide tables');
    before = snapshot();
    const err = await caught(s.approve({ actor: 'owner', ref: esc.id, baseHash: esc.hash }));
    expect(err).toBeInstanceOf(OpError);
    expect(JSON.stringify(err)).not.toContain(tmp);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(exists(esc.path)).toBe(true);
    expect(snapshot()).toEqual(before);

    // the repository tells a consistent story
    fs.rmSync(path.join(vault, '01-Identity'), { recursive: true, force: true }); // remove the junction before git looks
    fs.mkdirSync(path.join(vault, '01-Identity'));
    expect(listConflictCopies()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('supersede edge cases', ISSUE, () => {
  it('chains archive each step, a superseded or archived target is refused, two proposals for one target both approve, a target that turned hidden or vanished is skipped', async () => {
    const s = await open({ syncStaleMs: 0 });
    const a = await s.create({ actor: 'owner', title: 'Version A', type: 'knowledge', body: 'Alpha version of the deployment guide about harbor cranes' });
    const aId = (a as { id: string }).id;

    // chain A <- B <- C
    const b = await propose(s, 'chatgpt', 'Version B', 'knowledge', 'Second version of the deployment guide about lantern festivals', { supersedes: aId });
    // replacing a live note needs acknowledge: without it nothing changes and the owner is told what would be archived
    const unconfirmed = await s.approve({ actor: 'owner', ref: b.id, baseHash: b.hash });
    expect(unconfirmed).toMatchObject({ approved: false, reason: 'findings', supersedes: { id: aId, type: 'knowledge', status: 'draft' } });
    expect(exists(b.path)).toBe(true);
    expect((await s.read({ actor: 'owner', ref: aId })).note.meta).toMatchObject({ status: 'draft' });
    const rb = await approve(s, b, true);
    expect(rb.supersededId).toBe(aId);
    expect(rb.warnings).toEqual([]);
    const c = await propose(s, 'gemini', 'Version C', 'knowledge', 'Third version of the deployment guide about tea ceremonies', { supersedes: b.id });
    const rc = await approve(s, c, true);
    expect(rc.supersededId).toBe(b.id);
    expect((await s.read({ actor: 'owner', ref: aId })).note.meta).toMatchObject({ status: 'superseded', superseded_by: b.id });
    expect((await s.read({ actor: 'owner', ref: b.id })).note.meta).toMatchObject({ status: 'superseded', superseded_by: c.id });
    expect((await s.read({ actor: 'owner', ref: c.id })).note.meta).toMatchObject({ status: 'approved', supersedes: b.id });
    const archivedNames = Object.keys(snapshot()).filter((k) => k.startsWith('09-Archive/Superseded/')).sort();
    expect(archivedNames).toHaveLength(2);
    expect(archivedNames[0]).toMatch(agentName('09-Archive/Superseded', 'Version A'));
    expect(archivedNames[1]).toMatch(agentName('09-Archive/Superseded', 'Version B'));

    // superseding what is already superseded or archived: refused for agents and the owner, one message, nothing written
    write('03-Knowledge/Archived one.md', note({ id: nid(40), title: 'Archived one', status: 'archived', body: 'archived body about old maps' }));
    const before = snapshot();
    for (const actor of ['chatgpt', 'owner'] as ActorId[]) {
      for (const ref of [aId, b.id, nid(40), '03-Knowledge/Archived one.md']) {
        const err = await caught(s.propose({ actor, title: 'Again', targetType: 'knowledge', body: 'unique words about glaciers', supersedes: ref }));
        expect(err, `${actor} ${ref}`).toMatchObject({ code: 'INVALID_INPUT', message: 'cannot supersede that note' });
      }
    }
    expect(snapshot()).toEqual(before);

    // two proposals for one live note: the first approval archives it, the second is approved without archiving
    const base = await s.create({ actor: 'owner', title: 'Base note', type: 'knowledge', body: 'The base note speaks about falconry and kites' });
    const baseId = (base as { id: string }).id;
    const p1 = await propose(s, 'chatgpt', 'Replacement one', 'knowledge', 'Replacement one speaks about orchards and bees', { supersedes: baseId });
    const p2 = await propose(s, 'gemini', 'Replacement two', 'knowledge', 'Replacement two speaks about canals and locks', { supersedes: baseId });
    expect((await approve(s, p1, true)).supersededId).toBe(baseId);
    const second = await approve(s, p2); // the target is no longer live: skipped, so no acknowledge is needed
    expect(second.supersededId).toBeUndefined();
    expect(second.warnings).toContain('supersede-skipped');
    expect((await s.read({ actor: 'owner', ref: p2.id })).note.meta).not.toHaveProperty('supersedes');
    expect((await s.read({ actor: 'owner', ref: baseId })).note.meta).toMatchObject({ superseded_by: p1.id });
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ detail: 'supersede-skipped' });

    // a target that became secret (or vanished) between proposing and approving is left alone
    const t1 = await s.create({ actor: 'owner', title: 'Soon secret', type: 'knowledge', body: 'Soon secret speaks about wool and looms' });
    const t2 = await s.create({ actor: 'owner', title: 'Soon gone', type: 'knowledge', body: 'Soon gone speaks about salt and ships' });
    const q1 = await propose(s, 'chatgpt', 'Replaces secret', 'knowledge', 'Replaces secret speaks about copper and tin', { supersedes: (t1 as { id: string }).id });
    const q2 = await propose(s, 'chatgpt', 'Replaces gone', 'knowledge', 'Replaces gone speaks about silk and dyes', { supersedes: (t2 as { id: string }).id });
    const t1Abs = abs((t1 as { path: string }).path);
    fs.writeFileSync(t1Abs, fs.readFileSync(t1Abs, 'utf8').replace('tier: auto', 'tier: auto\nsensitivity: secret'));
    const secretBytes = fs.readFileSync(t1Abs, 'utf8');
    fs.rmSync(abs((t2 as { path: string }).path));
    const rq1 = await approve(s, q1);
    const rq2 = await approve(s, q2);
    expect(rq1.supersededId).toBeUndefined();
    expect(rq2.supersededId).toBeUndefined();
    expect(rq1.warnings).toContain('supersede-skipped');
    expect(rq2.warnings).toContain('supersede-skipped');
    expect(fs.readFileSync(t1Abs, 'utf8')).toBe(secretBytes);

    // a proposal that names itself as the note to supersede (hand edit) archives nothing
    const me = await propose(s, 'chatgpt', 'Narcissus', 'knowledge', 'Narcissus speaks about mirrors and ponds');
    fs.writeFileSync(abs(me.path), read(me.path).replace('target_type: knowledge', `target_type: knowledge\nproposes_supersedes: ${me.id}`));
    const meHash = (await s.read({ actor: 'owner', ref: me.id })).note.hash;
    const rme = await approve(s, { id: me.id, hash: meHash });
    expect(rme.supersededId).toBeUndefined();
    expect(rme.warnings).toContain('supersede-skipped');
    expect((await s.read({ actor: 'owner', ref: me.id })).note.meta).toMatchObject({ status: 'approved' });

    // a target edited after the proposal (not what the agent saw): the approval stands, the old note is untouched, one warning
    const live = await s.create({ actor: 'owner', title: 'Edited target', type: 'knowledge', body: 'The target speaks about reeds and herons' });
    const livePath = (live as { path: string }).path;
    const edited = await propose(s, 'chatgpt', 'Replaces edited', 'knowledge', 'Replaces edited speaks about dunes and wind', { supersedes: (live as { id: string }).id });
    fs.appendFileSync(abs(livePath), '\nEdited in Obsidian after the proposal.\n');
    const editedBytes = read(livePath);
    const re = await approve(s, edited); // a changed target is not treated as a live one: no acknowledge needed
    expect(re.supersededId).toBeUndefined();
    expect(re.warnings).toContain('supersede-changed');
    expect(read(livePath)).toBe(editedBytes);
    const editedMeta = (await s.read({ actor: 'owner', ref: edited.id })).note.meta;
    expect(editedMeta).toMatchObject({ status: 'approved' });
    expect(editedMeta).not.toHaveProperty('proposes_supersedes_hash');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('policy file sweep', ISSUE, () => {
  const POLICY = '00-System/policy.yaml';
  const tighten = (): string => 'version: 1\nfolders:\n  03-Knowledge: approval\n';
  const auditInvalid = (): number => auditEntries().filter((e) => e.detail === 'policy-invalid').length;
  const createKnowledge = (s: S, actor: ActorId, n = 'x'): Promise<unknown> => s.create({ actor, title: `Policy probe ${n}`, type: 'knowledge', body: `policy probe ${n}` });

  it('tightening, hard floor, hostile files, junctions, agent edits and live changes', async () => {
    write(POLICY, tighten());
    const s = await open({ policyCheckMs: 0, syncStaleMs: 0 });

    // tighten: agents may not create in 03-Knowledge, the owner may, and an approval may still promote into it
    expect((await caught(createKnowledge(s, 'chatgpt'))).code).toBe('POLICY_DENIED');
    const target = await propose(s, 'chatgpt', 'Into tightened folder', 'knowledge', 'A proposal into the tightened folder about ferns');
    const promoted = await approve(s, target);
    expect(promoted.path).toMatch(agentName('03-Knowledge', 'Into tightened folder'));
    // ...and now the agent may not touch the approved note either
    const hash = (await s.read({ actor: 'owner', ref: promoted.path })).note.hash;
    expect((await caught(s.update({ actor: 'chatgpt', ref: promoted.path, baseHash: hash, set: { title: 'Mine now' } }))).code).toBe('POLICY_DENIED');

    // loosening attempts are ignored: every protected folder stays closed to agents
    write(POLICY, 'version: 1\nfolders:\n  00-System: auto\n  01-Identity: auto\n  04-Memory: auto\n  07-Decisions: auto\n  09-Archive: auto\n  99-Meta: auto\n  03-Knowledge: approval\n');
    for (const folder of ['00-System', '01-Identity', '04-Memory', '07-Decisions', '09-Archive', '99-Meta']) {
      expect((await caught(s.create({ actor: 'chatgpt', title: 'Sneak', type: 'knowledge', body: 'x', folder }))).code, folder).toBe('POLICY_DENIED');
    }
    const mem = await propose(s, 'chatgpt', 'Floor memory', 'memory', 'Floor memory about the harbor lights');
    const memApproved = await approve(s, mem);
    const memHash = (await s.read({ actor: 'owner', ref: memApproved.path })).note.hash;
    expect((await caught(s.update({ actor: 'chatgpt', ref: memApproved.path, baseHash: memHash, set: { title: 'Taken over' } }))).code).toBe('POLICY_DENIED');

    // hostile and broken files never loosen anything: the last good rules stay, one audit line per distinct failure
    const deep = `version: 1\nfolders: ${'['.repeat(20_000)}\n`;
    const laughs = ['version: 1', 'a: &a [x, x]', 'b: &b [*a, *a, *a, *a]', 'c: &c [*b, *b, *b, *b]', 'folders:', '  03-Knowledge: approval'].join('\n') + '\n';
    const hostile: Array<[string, Buffer | string]> = [
      ['typo', 'version: 1\nfolders:\n  03-Knowledge: aproval\n'],
      ['half-saved', 'version: 1\nfolders:\n  03-Knowledge: appro'],
      ['deep nesting', deep],
      ['anchors and aliases', laughs],
      ['duplicate keys', 'version: 1\nfolders:\n  03-Knowledge: auto\n  03-Knowledge: approval\n'],
      ['tab indent', 'version: 1\nfolders:\n\t03-Knowledge: approval\n'],
      ['case variant', 'version: 1\nfolders:\n  03-knowledge: approval\n'],
      ['other version', 'version: 2\nfolders:\n  03-Knowledge: approval\n'],
      ['oversized', `version: 1\n# ${'x'.repeat(9_000)}\nfolders:\n  03-Knowledge: approval\n`],
      ['too many lines', `version: 1\n${'# c\n'.repeat(150)}folders:\n  03-Knowledge: approval\n`],
      ['binary', Buffer.from([0, 1, 2, 255, 254, 0, 9, 200, 13, 10, 0, 0])],
      ['utf-16', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(tighten(), 'utf16le')])],
      ['unknown key', 'version: 1\nfolders:\n  03-Knowledge: approval\nextra: true\n'],
      ['loose tag', 'version: 1\nfolders:\n  03-Knowledge: !!str approval\n'],
    ];
    write(POLICY, tighten());
    expect((await caught(createKnowledge(s, 'chatgpt', 'good'))).code).toBe('POLICY_DENIED');
    const invalidBefore = auditInvalid();
    for (const [name, content] of hostile) {
      fs.writeFileSync(abs(POLICY), content);
      const t0 = Date.now();
      const err = await caught(createKnowledge(s, 'chatgpt', name));
      expect(err.code, `${name}: last good rules still apply`).toBe('POLICY_DENIED');
      expect(Date.now() - t0, `${name}: fast`).toBeLessThan(2_000);
      // other operations are unaffected and also fast
      await s.search({ actor: 'chatgpt', query: 'policy' });
    }
    expect(auditInvalid() - invalidBefore).toBeGreaterThanOrEqual(hostile.length - 1); // one per distinct failure (a repeat of the same reason on a same-size file may share one)
    expect(auditText()).not.toMatch(/aproval|appro\\b|laughs|\*a/);
    // the policy file as a directory: same
    fs.rmSync(abs(POLICY));
    fs.mkdirSync(abs(POLICY));
    expect((await caught(createKnowledge(s, 'chatgpt', 'dir'))).code).toBe('POLICY_DENIED');
    fs.rmdirSync(abs(POLICY));

    // a fixed file applies again at once; a deleted file returns to the built-in rules
    write(POLICY, tighten());
    expect((await caught(createKnowledge(s, 'chatgpt', 'fixed'))).code).toBe('POLICY_DENIED');
    write(POLICY, 'version: 1\nfolders:\n  06-Inbox: read-only\n');
    expect(((await createKnowledge(s, 'chatgpt', 'now allowed')) as { created: boolean }).created).toBe(true);
    // agents may no longer capture or propose into the read-only inbox; the owner still can
    expect((await caught(s.capture({ actor: 'chatgpt', text: 'frozen inbox' }))).code).toBe('POLICY_DENIED');
    expect((await caught(s.propose({ actor: 'chatgpt', title: 'Frozen', targetType: 'knowledge', body: 'frozen inbox proposal' }))).code).toBe('POLICY_DENIED');
    const ownerP = await propose(s, 'owner', 'Owner in frozen inbox', 'knowledge', 'Owner proposals still work in a frozen inbox');
    await approve(s, ownerP);
    fs.rmSync(abs(POLICY));
    expect(((await createKnowledge(s, 'chatgpt', 'deleted file')) as { created: boolean }).created).toBe(true);
    expect((await s.capture({ actor: 'chatgpt', text: 'inbox open again' })).created).toBe(true);
  });

  it('a policy file reached through a junction is ignored, and an agent cannot write or replace the policy file', async () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'policy.yaml'), tighten());
    fs.symlinkSync(elsewhere, path.join(vault, '00-System'), 'junction');
    const s = await open({ policyCheckMs: 0, syncStaleMs: 0 });
    expect(((await createKnowledge(s, 'chatgpt', 'via junction')) as { created: boolean }).created).toBe(true); // the tightening is not applied
    expect(auditInvalid()).toBeGreaterThanOrEqual(1);
    fs.rmSync(path.join(vault, '00-System'), { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });

    // agents cannot reach 00-System by any door
    write(POLICY, tighten());
    const before = fs.readFileSync(abs(POLICY), 'utf8');
    const hash = createHash('sha256').update(fs.readFileSync(abs(POLICY))).digest('hex');
    const attempts: Array<() => Promise<unknown>> = [
      () => s.create({ actor: 'chatgpt', title: 'policy', type: 'knowledge', body: 'version: 1', folder: '00-System' }),
      () => s.create({ actor: 'chatgpt', title: 'policy', type: 'knowledge', body: 'version: 1', folder: '00-system' }),
      () => s.update({ actor: 'chatgpt', ref: POLICY, baseHash: hash, body: 'version: 1\nfolders:\n  03-Knowledge: auto\n' }),
      () => s.update({ actor: 'chatgpt', ref: POLICY, baseHash: hash, set: { title: 'x' } }),
      () => propose(s, 'chatgpt', 'policy', 'knowledge', 'version: 1'),
      () => s.link({ actor: 'chatgpt', from: POLICY, to: '03-Knowledge/does-not-matter.md', relation: 'related' }),
    ];
    const outcomes = await Promise.all(attempts.map((a) => outcome(a())));
    // the proposal is a proposal (it never touches 00-System); every other door is shut
    outcomes.slice(0, -2).forEach((o, i) => expect(o.ok, `door ${i}`).toBe(false));
    expect(outcomes.at(-1)!.ok).toBe(false);
    expect(fs.readFileSync(abs(POLICY), 'utf8')).toBe(before);
    // an owner edit takes effect at once
    write(POLICY, 'version: 1\nfolders:\n  02-Projects: read-only\n');
    expect((await caught(s.create({ actor: 'chatgpt', title: 'Project', type: 'project', body: 'x' }))).code).toBe('POLICY_DENIED');
    expect(((await createKnowledge(s, 'chatgpt', 'after edit')) as { created: boolean }).created).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('proposals and drafts in context', ISSUE, () => {
  it('proposals and drafts of canonical types never appear in context; approved ones do', async () => {
    const s = await open({ syncStaleMs: 0 });
    // drafts of canonical types, written by hand (what a sloppy import or an editor might leave)
    const drafts: Array<[string, string]> = [
      ['01-Identity/Draft identity.md', 'identity'],
      ['01-Identity/Draft preference.md', 'preference'],
      ['04-Memory/Draft memory.md', 'memory'],
      ['07-Decisions/Draft decision.md', 'decision'],
    ];
    drafts.forEach(([rel, type], i) => write(rel, note({ id: nid(500 + i), title: `Draft ${type}`, type, status: 'draft', body: 'zephyr draft text about the northern marshes' })));
    // proposals of every target type
    const pending: Proposed[] = [];
    for (const t of ['identity', 'preference', 'decision', 'memory', 'knowledge', 'project'] as TargetType[]) {
      pending.push(await propose(s, 'chatgpt', `Pending ${t}`, t, `zephyr pending ${t} text about the northern marshes`, t === 'identity' ? { sensitivity: 'normal' } : {}));
    }
    const everyone: ActorId[] = ['owner', ...AGENTS];
    const hidden = [...drafts.map((_, i) => nid(500 + i)), ...pending.map((p) => p.id)];
    for (const actor of everyone) {
      for (const input of [{ topic: 'zephyr' }, { topic: 'marshes' }, { project: 'Pending project' }, {}] as Array<{ topic?: string; project?: string }>) {
        const ids = (await s.context({ actor, ...input })).items.map((i) => i.id);
        for (const id of hidden) expect(ids, `${actor} ${JSON.stringify(input)}`).not.toContain(id);
      }
    }
    // approve the canonical ones: they appear (for the owner always; for agents unless private)
    const approvedIds: string[] = [];
    for (const p of pending) {
      approvedIds.push((await approve(s, p)).id);
    }
    for (const actor of everyone) {
      const ids = (await s.context({ actor, topic: 'zephyr' })).items.map((i) => i.id);
      for (const id of approvedIds.slice(1, 4)) expect(ids, `${actor} sees approved ${id}`).toContain(id); // preference, decision, memory
      for (const id of hidden.slice(0, 4)) expect(ids, `${actor} still no draft`).not.toContain(id);
    }
    // the hand-written drafts are still drafts
    for (const [rel] of drafts) expect(read(rel)).toContain('status: draft');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('parallel mixed operations', ISSUE, () => {
  it('20 operations including proposals, approvals and rejections end with an index equal to a full reindex and no junk conflict copies', async () => {
    const provider = await newProvider(path.join(state, 'index', 'search.sqlite'));
    const s = await open({ provider, syncStaleMs: 0, now });
    const words = ['aardvark', 'basilisk', 'capybara', 'dromedary', 'echidna', 'flamingo', 'gazelle', 'hedgehog', 'iguana', 'jackal'];
    const pre: Proposed[] = [];
    const targets: TargetType[] = ['memory', 'knowledge', 'preference', 'project', 'knowledge', 'decision'];
    for (let i = 0; i < 6; i++) pre.push(await propose(s, AGENTS[i % 5]!, `Pending ${words[i]}`, targets[i]!, `Pending proposal about the ${words[i]} habits in dry grassland`));

    const ops: Array<[string, () => Promise<unknown>]> = [];
    for (let i = 0; i < 4; i++) ops.push([`propose ${i}`, () => propose(s, AGENTS[(i + 1) % 5]!, `Fresh ${words[6 + i]}`, 'knowledge', `Fresh proposal about the ${words[6 + i]} migration in spring`)]);
    for (let i = 0; i < 3; i++) ops.push([`approve ${i}`, () => s.approve({ actor: 'owner', ref: pre[i]!.id, baseHash: pre[i]!.hash })]);
    for (let i = 3; i < 5; i++) ops.push([`reject ${i}`, () => s.reject({ actor: 'owner', ref: pre[i]!.id, baseHash: pre[i]!.hash, reason: 'not now' })]);
    ops.push(['approve again', () => s.approve({ actor: 'owner', ref: pre[0]!.id, baseHash: pre[0]!.hash })]);
    for (let i = 0; i < 3; i++) ops.push([`create ${i}`, () => s.create({ actor: AGENTS[i]!, title: `Created ${i}`, type: 'knowledge', body: `Created note about zebra number ${i}` })]);
    for (let i = 0; i < 2; i++) ops.push([`capture ${i}`, () => s.capture({ actor: AGENTS[i + 2]!, text: `captured thought ${i} about walrus` })]);
    ops.push(['update proposal', () => s.update({ actor: AGENTS[0]!, ref: pre[5]!.id, baseHash: pre[5]!.hash, set: { title: 'Pending decision renamed' } })]);
    ops.push(['search 0', () => s.search({ actor: 'gemini', query: 'proposal' })]);
    ops.push(['search 1', () => s.search({ actor: 'owner', query: 'pending' })]);
    ops.push(['pending', () => s.pending({ actor: 'owner' })]);
    ops.push(['context', () => s.context({ actor: 'chatgpt', topic: 'habits' })]);
    expect(ops).toHaveLength(20);

    const settled = await Promise.allSettled(ops.map(([, run]) => run()));
    settled.forEach((r, i) => {
      const [label] = ops[i]!;
      if (label === 'approve again') {
        // either the first approval got there first (a handled proposal) or this one did; never both succeed
        if (r.status === 'rejected') expect(['INVALID_INPUT', 'NOT_FOUND', 'CONFLICT']).toContain((r.reason as OpError).code);
        return;
      }
      if (label.startsWith('approve ')) {
        // the first approval may lose to "approve again" with the same hash: then it is the one refused
        if (r.status === 'rejected') expect(label).toBe('approve 0');
        return;
      }
      if (r.status === 'rejected') throw new Error(`${label} failed unexpectedly: ${JSON.stringify(r.reason, Object.getOwnPropertyNames(r.reason))}`);
    });
    // exactly one of the two approvals of the same proposal worked, and its note exists once
    const dupe = [settled[ops.findIndex(([l]) => l === 'approve 0')]!, settled[ops.findIndex(([l]) => l === 'approve again')]!];
    expect(dupe.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const p of pre.slice(0, 3)) expect(filesContaining(p.id), p.id).toHaveLength(1);
    for (const p of pre.slice(3, 5)) expect(filesContaining(p.id)[0]).toMatch(/^09-Archive\/Rejected\//);
    expect(listConflictCopies()).toEqual([]);
    expect(Object.keys(snapshot()).filter((k) => /yosai-tmp|\.lock$|\.tmp$/.test(k))).toEqual([]);

    // the index agrees with a full reindex
    await s.search({ actor: 'owner', query: 'proposal' }); // stale-checked sync, as any later call does
    const live = await dumpRows(provider);
    await s.reindex({ actor: 'owner' });
    expect(await dumpRows(provider)).toEqual(live);
    expect(live.length).toBeGreaterThan(15);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('public API of the lifecycle', () => {
  it('exports the lifecycle schemas and none of the internals', async () => {
    const api = (await import('../src/index.js')) as Record<string, unknown>;
    for (const name of ['ProposeInputSchema', 'ApproveInputSchema', 'RejectInputSchema', 'PendingInputSchema']) expect(api[name], name).toBeDefined();
    for (const name of ['approveOp', 'rejectOp', 'pendingOp', 'proposeOp', 'computeFindings', 'parsePolicy', 'createPolicyProvider', 'HARD_FLOOR', 'ownerOp', 'loadProposal', 'storeMutex']) {
      expect(api[name], `${name} must stay internal`).toBeUndefined();
    }
    const s = await (api.createMemoryService as typeof import('../src/index.js').createMemoryService)({ vaultPath: vault, statePath: state });
    for (const op of ['propose', 'pending', 'approve', 'reject']) expect(typeof (s as unknown as Record<string, unknown>)[op], op).toBe('function');
    await s.close();
  });
});
