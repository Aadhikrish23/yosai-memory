export type OpErrorCode = 'INVALID_INPUT' | 'ACCESS_DENIED' | 'POLICY_DENIED' | 'NOT_FOUND';

export interface OpErrorOptions {
  hint?: string;
  cause?: unknown;
}

/**
 * Error raised by memory operations. Messages must never contain note titles or text:
 * only folder names, field names, ids and paths supplied by the caller.
 */
export class OpError extends Error {
  readonly code: OpErrorCode;
  readonly hint?: string;

  constructor(code: OpErrorCode, message: string, opts: OpErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'OpError';
    this.code = code;
    if (opts.hint !== undefined) this.hint = opts.hint;
  }
}

/** The one NOT_FOUND for a note that is missing, hidden from the actor or gone: it says nothing about which. */
export function notFound(): OpError {
  return new OpError('NOT_FOUND', 'note not found');
}
