/**
 * Entry point of the Yosai MCP stdio server: `yosai-mcp` (YOSAI_VAULT_PATH, YOSAI_STATE_PATH, YOSAI_AGENT).
 * stdout is the protocol channel and nothing else; a startup failure is one line on stderr and exit code 1.
 */
import { describeStartupError, installCrashHandlers, startMcpServer, type McpServerHandle } from '../adapters/mcp-server.js';
import { loadConfig } from '../config.js';

function exitAfterFlush(code: number): void {
  const bail = setTimeout(() => process.exit(code), 1_000);
  bail.unref();
  process.stdout.write('', () => process.exit(code));
}

let current: McpServerHandle | undefined;

installCrashHandlers({
  proc: process,
  stderr: process.stderr,
  close: () => current?.close(),
  exit: (code) => process.exit(code),
});

async function main(): Promise<void> {
  let handle: McpServerHandle;
  try {
    handle = await startMcpServer({ config: loadConfig(process.env), env: process.env });
  } catch (err) {
    process.stderr.write(`yosai-mcp: ${describeStartupError(err)}\n`, () => process.exit(1));
    return;
  }
  current = handle;
  const stop = (): void => {
    void handle.close().then(() => exitAfterFlush(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await handle.closed;
  exitAfterFlush(0);
}

void main();
