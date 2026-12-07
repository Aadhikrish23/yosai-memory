import { AGENT_IDS } from '../agents.js';
import {
  NOTE_STATUSES,
  NOTE_TYPES,
  SENSITIVITIES,
  TIERS,
  noteMetaJsonSchema,
  type NoteType,
} from '../schema/note.js';
import { VAULT_FOLDERS } from './layout.js';

const CANONICAL_TYPES: readonly NoteType[] = ['identity', 'preference', 'decision'];
/** Types that start as `proposed`: the canonical ones, and proposals themselves. */
const PROPOSED_TYPES: readonly NoteType[] = [...CANONICAL_TYPES, 'proposal'];

const TYPE_HINTS: Record<NoteType, string> = {
  identity: 'Stable facts about the owner. Agents propose; only the owner approves.',
  preference: 'How the owner likes things done. Agents propose; only the owner approves.',
  decision: 'A decision, with its reasons and alternatives. Agents propose; only the owner approves.',
  project: 'Project facts, progress and log entries.',
  knowledge: 'Reference knowledge worth keeping. Created as a draft.',
  memory:
    'Memory notes are normally created by the gateway when a proposal is approved. This template only shows the layout; a hand-made copy is just a draft.',
  agent: 'A note kept by one agent, in that agent\'s own folder.',
  daily: 'A daily log. Entries are appended.',
  inbox: 'A raw capture waiting to be sorted.',
  proposal: 'A proposed change waiting for the owner to approve or reject it.',
};

/** Markdown template for a note type. Placeholders: {{id}} {{title}} {{now}} {{agent}}. */
export function noteTemplate(type: NoteType): string {
  const canonical = CANONICAL_TYPES.includes(type);
  return [
    '---',
    'id: "{{id}}"',
    `type: ${type}`,
    'title: "{{title}}"',
    `status: ${PROPOSED_TYPES.includes(type) ? 'proposed' : 'draft'}`,
    `tier: ${canonical ? 'canonical' : 'auto'}`,
    `sensitivity: ${type === 'identity' ? 'private' : 'normal'}`,
    'created: "{{now}}"',
    'updated: "{{now}}"',
    'created_by: "{{agent}}"',
    'updated_by: "{{agent}}"',
    'source: "template"',
    'tags: []',
    'links: []',
    '---',
    '',
    '# {{title}}',
    '',
    `> ${TYPE_HINTS[type]}`,
    '',
  ].join('\n');
}

interface FolderInfo {
  purpose: string;
  rule: string;
}

const FOLDER_INFO: Record<string, FolderInfo> = {
  '00-System': { purpose: 'Rules, policy and how-to for this vault.', rule: 'Read-only for agents.' },
  '01-Identity': {
    purpose: 'Who the owner is, and the owner\'s preferences.',
    rule: 'Approval required: agents propose, the owner approves.',
  },
  '02-Projects': {
    purpose: 'Project notes and progress.',
    rule: 'Progress and log appends are automatic. Project facts are automatic, with history kept.',
  },
  '03-Knowledge': {
    purpose: 'Reference knowledge.',
    rule: 'Automatic. New notes are created as drafts.',
  },
  '04-Memory': {
    purpose: 'Approved canonical memories.',
    rule: 'Promotion only, through the approve operation.',
  },
  '05-Agents': { purpose: 'Notes kept by each agent.', rule: 'Each agent writes in its own folder only.' },
  '06-Inbox': { purpose: 'Captures and proposals.', rule: 'Agents may create notes here automatically.' },
  '07-Decisions': {
    purpose: 'Important decisions.',
    rule: 'Approval required: agents propose, the owner approves.',
  },
  '08-Daily': { purpose: 'Daily logs.', rule: 'Entries are appended automatically.' },
  '09-Archive': { purpose: 'Retired notes.', rule: 'Gateway only.' },
  '99-Meta': { purpose: 'Templates and YAML schemas.', rule: 'Read-only for agents.' },
};

function systemReadme(): string {
  const info = FOLDER_INFO['00-System']!;
  return [
    '# 00-System',
    '',
    `${info.purpose} Agent write rule: ${info.rule}`,
    '',
    '## What this vault is',
    '',
    'This is the owner\'s long-term memory, kept as plain Markdown files with YAML front matter.',
    'It can be read and edited in Obsidian or any text editor, with or without the gateway.',
    '',
    '## Agents',
    '',
    'These agents may use the vault through the gateway:',
    '',
    ...AGENT_IDS.map((id) => `- \`${id}\``),
    '',
    '## Approval rules',
    '',
    '- Agents propose. Only the owner approves permanent memory.',
    '- Identity, preference and decision notes are canonical and need approval.',
    '- Every write records who made it and when, in the note front matter.',
    '- Existing notes are never silently overwritten.',
    '',
    '## Folders',
    '',
    ...VAULT_FOLDERS.map((f) => `- \`${f}\`: ${FOLDER_INFO[f]!.purpose} ${FOLDER_INFO[f]!.rule}`),
    '',
    'Templates are in `99-Meta/templates/` and the metadata guide is in `99-Meta/schemas/`.',
    '',
  ].join('\n');
}

/** README for one of the vault folders. `00-System` carries the system overview. */
export function folderReadme(folder: string): string {
  if (folder === '00-System') return systemReadme();
  const info = FOLDER_INFO[folder];
  if (!info) throw new Error(`Unknown vault folder: ${folder}`);
  return [
    `# ${folder}`,
    '',
    info.purpose,
    '',
    `Agent write rule: ${info.rule}`,
    '',
    'See `00-System/README.md` for how this vault works.',
    '',
  ].join('\n');
}

const list = (values: readonly string[]): string => values.map((v) => `\`${v}\``).join(', ');

/** Human-readable field guide, generated from the schema enums. */
export function metadataGuide(): string {
  return [
    '# Note metadata',
    '',
    'Every note starts with YAML front matter. The gateway validates it on every write.',
    '',
    '## Required fields',
    '',
    '| Field | Meaning |',
    '|---|---|',
    '| `id` | `mem-` followed by a UUID |',
    `| \`type\` | one of ${list(NOTE_TYPES)} |`,
    '| `title` | short title |',
    `| \`status\` | one of ${list(NOTE_STATUSES)} |`,
    `| \`tier\` | one of ${list(TIERS)}. Identity, preference and decision notes must be \`canonical\` |`,
    `| \`sensitivity\` | one of ${list(SENSITIVITIES)}. Required; if a note omits it the gateway fills in \`normal\` (\`private\` for identity notes) |`,
    '| `created`, `updated` | ISO 8601 timestamps with an offset |',
    `| \`created_by\`, \`updated_by\` | ${list([...AGENT_IDS, 'owner', 'gateway'])} |`,
    '| `source` | where the note came from |',
    '',
    '## Optional fields',
    '',
    '| Field | Meaning |',
    '|---|---|',
    '| `tags`, `links` | lists of strings |',
    '| `supersedes` | id of the note this one replaces |',
    '| `confidence` | number from 0 to 1 |',
    '| `subject`, `attribute` | used to detect contradictions |',
    '| `expires` | ISO 8601 timestamp |',
    '',
    'Other fields are kept as they are. The machine-readable form is `note.schema.json`.',
    '',
  ].join('\n');
}

/** Contents of `99-Meta/schemas/note.schema.json`. */
export function noteSchemaJson(): string {
  return JSON.stringify(noteMetaJsonSchema(), null, 2);
}
