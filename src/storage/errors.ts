export type StorageErrorCode =
  | 'ALREADY_EXISTS'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'LOCK_TIMEOUT'
  | 'WRITE_FAILED'
  | 'AUDIT_FAILED'
  | 'INVALID_NOTE'
  | 'NOT_A_NOTE_PATH'
  | 'INVALID_CONTEXT'
  | 'READ_FAILED';

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, opts?: { cause?: unknown }) {
    super(message, opts && 'cause' in opts ? { cause: opts.cause } : undefined);
    this.name = 'StorageError';
    this.code = code;
  }
}
