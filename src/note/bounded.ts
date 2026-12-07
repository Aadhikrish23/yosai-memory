/**
 * A hard time limit for synchronous work on text we did not write. The `yaml` library has inputs that run for
 * minutes (8 KB of `? ? ?` took over five), and a size limit cannot foresee them all. `vm`'s timeout stops
 * whatever the thread is running, including ordinary functions called from the script, and the running code
 * cannot catch it.
 */
import { createContext, Script } from 'node:vm';

export const PARSE_LIMIT_MS = 1000;

const sandbox = createContext({ run: undefined as unknown });
const script = new Script('run()');

export class ParseTimeoutError extends Error {}

/** Runs `fn` (synchronous, not re-entrant) and throws `ParseTimeoutError` when it takes too long. */
export function bounded<T>(fn: () => T): T {
  sandbox.run = fn;
  try {
    return script.runInContext(sandbox, { timeout: PARSE_LIMIT_MS }) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw new ParseTimeoutError('took too long to read');
    }
    throw err;
  } finally {
    sandbox.run = undefined;
  }
}
