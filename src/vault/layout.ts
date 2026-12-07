/** The top-level folders of a Yosai vault, in order. Design doc section 6. */
export const VAULT_FOLDERS = [
  '00-System',
  '01-Identity',
  '02-Projects',
  '03-Knowledge',
  '04-Memory',
  '05-Agents',
  '06-Inbox',
  '07-Decisions',
  '08-Daily',
  '09-Archive',
  '99-Meta',
] as const satisfies readonly string[];

export type VaultFolder = (typeof VAULT_FOLDERS)[number];
