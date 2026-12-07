/**
 * `runCli(argv, io)`: the testable heart of the `yosai` command line. Parses the arguments (a tiny parser:
 * `--flag value`, `--flag=value`, `--`), picks the actor (the owner unless `--as <agent>`, which must pass
 * the registry), opens the memory service and runs one command. Returns the exit code:
 * 0 ok, 1 failure, 2 usage error, 3 needs confirmation. It never throws and never prints a stack.
 */
import type { ActorId } from '../agents.js';
import { registerWireScrubPaths, stringifyWire, toWireError, type WireError } from '../adapters/wire.js';
import { ConfigError, loadConfig, type Config } from '../config.js';
import { createMemoryService, type MemoryService } from '../ops/service.js';
import { assertActorAllowed, loadRegistry, RegistryError, type Registry } from '../registry/registry.js';
import { CliError, COMMANDS, isWholeNumber, UsageError, type CliContext, type CliIo, type CommandDef, type FlagSpec, type ParsedFlags } from './commands.js';

export type { CliIo } from './commands.js';

const GLOBAL_SPEC: Required<FlagSpec> = { values: ['as', 'config'], repeat: [], bools: ['json', 'help'] };

const HELP_HEAD = [
  'yosai: the Yosai memory command line',
  '',
  'Usage: yosai [--as AGENT] [--json] [--config FILE] <command> [arguments]',
  '',
  'Commands:',
];
const HELP_TAIL = [
  '',
  'Global options:',
  '  --as AGENT      act as that agent (registry rules apply); without it the actor is the agent named by the YOSAI_AGENT',
  '                  environment variable, or the owner when that is not set',
  '  --json          print the raw result (or the error) as JSON',
  '  --config FILE   JSON config file (otherwise YOSAI_CONFIG or the YOSAI_* variables)',
  '  --help, -h      show this message (before the command); `yosai help <command>` or `yosai <command> --help` shows one command',
  '',
  'Exit codes: 0 ok, 1 failed, 2 usage error, 3 confirmation needed (approve without --yes and without a terminal).',
  'Put text that starts with -- after a lone -- (for example: yosai capture -- --not-a-flag).',
];

function helpText(cmd?: CommandDef): string {
  if (cmd !== undefined) return `Usage: yosai [global options] ${cmd.usage}\n${cmd.summary}\n`;
  const rows = COMMANDS.map((c) => `  ${c.name.padEnd(9)} ${c.summary}`);
  return [...HELP_HEAD, ...rows, ...HELP_TAIL].join('\n') + '\n';
}

interface Parsed {
  command: CommandDef | undefined;
  help: boolean;
  json: boolean;
  as: string | undefined;
  config: string | undefined;
  args: string[];
  flags: ParsedFlags;
}

function splitFlag(token: string): { name: string; inline: string | undefined } {
  const body = token.slice(2);
  const eq = body.indexOf('=');
  return eq === -1 ? { name: body, inline: undefined } : { name: body.slice(0, eq), inline: body.slice(eq + 1) };
}

/** A token that looks like a short option (`-h`, `-x`, `-abc`), as opposed to text such as `-5` or `-`. */
function looksLikeShortFlag(t: string): boolean {
  if (t.length < 2 || t.length > 16 || t.startsWith('--')) return false;
  const c = t.charCodeAt(1);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/**
 * Throws UsageError. Tokens that start with a single `-` (and a lone `-`) are ordinary arguments, except that a short
 * option such as `-h` or `-x` after the command is a usage error: help is never taken from the middle of free text
 * (`capture hello -h` must not silently print help or capture the wrong text); `--` quotes everything after it.
 * Help is `-h`/`--help` before the command, `help [command]`, or `<command> --help`.
 */
export function parseArgs(argv: string[]): Parsed {
  const out: Parsed = { command: undefined, help: false, json: false, as: undefined, config: undefined, args: [], flags: { values: new Map(), lists: new Map(), bools: new Set() } };
  let i = 0;
  // Before the command only the global options are allowed.
  for (; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === '--') {
      i++;
      break;
    }
    if (t === '-h') {
      out.help = true;
      continue;
    }
    if (!t.startsWith('--')) break;
    const { name, inline } = splitFlag(t);
    if (name === 'json' || name === 'help') {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      if (name === 'json') out.json = true;
      else out.help = true;
    } else if (name === 'as' || name === 'config') {
      let value = inline;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) throw new UsageError(`--${name} needs a value`);
        value = next;
        i++;
      }
      if (out[name] !== undefined) throw new UsageError(`--${name} was given twice`);
      out[name] = value;
    } else {
      throw new UsageError(`unknown option --${name} before the command (command options go after the command name)`);
    }
  }
  const name = argv[i];
  if (name === undefined) {
    if (out.help) return out;
    throw new UsageError('missing command');
  }
  if (name === 'help') {
    const topic = argv[i + 1];
    if (argv.length > i + 2) throw new UsageError('help takes at most one command name');
    out.help = true;
    if (topic !== undefined) {
      const c = COMMANDS.find((x) => x.name === topic);
      if (c === undefined) throw new UsageError(`unknown command: ${topic.length > 40 ? `${topic.slice(0, 40)}...` : topic}`);
      out.command = c;
    }
    return out;
  }
  const command = COMMANDS.find((c) => c.name === name);
  if (command === undefined) throw new UsageError(`unknown command: ${name.length > 40 ? `${name.slice(0, 40)}...` : name}`);
  out.command = command;

  const values = new Set([...GLOBAL_SPEC.values, ...(command.spec.values ?? [])]);
  const repeat = new Set(command.spec.repeat ?? []);
  const bools = new Set([...GLOBAL_SPEC.bools, ...(command.spec.bools ?? [])]);
  const positional: string[] = [];
  let onlyArgs = false;
  for (i++; i < argv.length; i++) {
    const t = argv[i]!;
    if (onlyArgs || !t.startsWith('-') || t === '-') {
      positional.push(t);
      continue;
    }
    if (t === '--') {
      onlyArgs = true;
      continue;
    }
    if (!t.startsWith('--')) {
      if (looksLikeShortFlag(t)) throw new UsageError(`unknown option ${t} for ${command.name} (help: \`yosai help ${command.name}\`; text that starts with - goes after a lone --)`);
      positional.push(t);
      continue;
    }
    const { name: f, inline } = splitFlag(t);
    if (bools.has(f)) {
      if (inline !== undefined) throw new UsageError(`--${f} takes no value`);
      if (f === 'json') out.json = true;
      else if (f === 'help') out.help = true;
      else out.flags.bools.add(f);
    } else if (values.has(f) || repeat.has(f)) {
      let value = inline;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) throw new UsageError(`--${f} needs a value (use --${f}=VALUE if the value starts with --)`);
        value = next;
        i++;
      }
      if (f === 'as' || f === 'config') {
        if (out[f] !== undefined) throw new UsageError(`--${f} was given twice`);
        out[f as 'as' | 'config'] = value;
      } else if (repeat.has(f)) {
        out.flags.lists.set(f, [...(out.flags.lists.get(f) ?? []), value]);
      } else {
        if (out.flags.values.has(f)) throw new UsageError(`--${f} was given twice`);
        out.flags.values.set(f, value);
      }
    } else {
      throw new UsageError(`unknown option --${f} for ${command.name}`);
    }
  }
  if (out.help) return out;
  if (positional.length < command.min) throw new UsageError(`${command.name}: missing argument (usage: ${command.usage})`);
  for (const name of command.required ?? []) if (!out.flags.values.has(name)) throw new UsageError(`${command.name}: missing --${name} (usage: ${command.usage})`);
  for (const name of command.numeric ?? []) {
    const v = out.flags.values.get(name);
    if (v !== undefined && !isWholeNumber(v)) throw new UsageError(`--${name} must be a whole number`);
  }
  if (command.oneOf !== undefined) {
    const given = command.oneOf.filter((n) => out.flags.values.has(n));
    if (given.length !== 1) throw new UsageError(`${command.name}: give exactly one of ${command.oneOf.map((n) => `--${n}`).join(' or ')}`);
  }
  if (positional.length > command.max) throw new UsageError(`${command.name}: too many arguments (usage: ${command.usage})`);
  out.args = command.join === true && positional.length > 1 ? [positional.join(' ')] : positional;
  return out;
}

function writeError(io: CliIo, json: boolean, wire: WireError | { code: string; message: string }): void {
  if (json) io.stdout.write(`${stringifyWire(wire)}\n`);
  else io.stderr.write(`error ${wire.code}: ${wire.message}${'hint' in wire && wire.hint !== undefined ? ` (${wire.hint})` : ''}\n`);
}

/** The config loader would validate YOSAI_AGENT itself; the CLI handles it below (one uniform refusal), so it is not passed on. */
function envForConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.YOSAI_AGENT;
  return copy;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let json = argv.includes('--json');
  let svc: (MemoryService & { close(): Promise<void> }) | undefined;
  try {
    let parsed: Parsed;
    try {
      parsed = parseArgs(argv);
    } catch (err) {
      if (!(err instanceof UsageError)) throw err;
      io.stderr.write(`error USAGE: ${err.message}\nRun \`yosai --help\` for usage.\n`);
      return 2;
    }
    json = parsed.json;
    if (parsed.help) {
      io.stdout.write(helpText(parsed.command));
      return 0;
    }
    const command = parsed.command!;

    let cfg: Config;
    try {
      cfg = loadConfig(envForConfig(io.env), parsed.config === undefined ? {} : { configFile: parsed.config });
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      writeError(io, json, { code: 'CONFIG', message: err.message });
      return 1;
    }
    registerWireScrubPaths(cfg.vaultPath, cfg.statePath);

    // The actor: `--as`, else the YOSAI_AGENT of the process environment (the identity an MCP client was started with; the
    // config file's `agent` is not used here), else the owner. Agents must pass the registry; `owner`/`gateway` as a requested
    // agent fail like an unknown one, so an agent identity in the environment can never approve or reject.
    const envAgent = io.env.YOSAI_AGENT;
    const requested = parsed.as ?? (envAgent !== undefined && envAgent !== '' ? envAgent : undefined);
    let actor: ActorId = 'owner';
    let registry: Registry | undefined;
    if (requested !== undefined) {
      try {
        registry = loadRegistry(cfg.statePath);
      } catch (err) {
        if (!(err instanceof RegistryError)) throw err;
        writeError(io, json, { code: 'REGISTRY', message: err.message });
        return 1;
      }
      actor = assertActorAllowed(registry, requested);
    }

    if (command.needsService) {
      svc = await createMemoryService(cfg, registry === undefined ? {} : { clearance: registry.clearance });
    }
    const ctx: CliContext = { cfg, svc, actor, args: parsed.args, flags: parsed.flags, json, io };
    return await command.run(ctx);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`error USAGE: ${err.message}\nRun \`yosai --help\` for usage.\n`);
      return 2;
    }
    if (err instanceof CliError) writeError(io, json, { code: err.code, message: err.message });
    else if (err instanceof RegistryError) writeError(io, json, { code: 'REGISTRY', message: err.message });
    else writeError(io, json, toWireError(err));
    return 1;
  } finally {
    if (svc !== undefined) await svc.close().catch(() => undefined);
  }
}
