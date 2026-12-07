import { createHash } from 'node:crypto';

/** Lowercase hex SHA-256 of `data`; strings are hashed as UTF-8 bytes. */
export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
