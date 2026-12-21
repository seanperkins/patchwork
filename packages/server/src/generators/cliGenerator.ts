import { execFile, spawn, type SpawnOptions, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGenerationMessages, parseModelOutput } from './promptBuilder.js';
import type { GenerationContext, GenerationOutcome, LayerGenerator } from './types.js';

export type CliPreset = 'omp' | 'claude';

export const CLI_ATTEMPT_TIMEOUT_MS = 25_000;
const MAX_STDOUT_BYTES = 256 * 1024;
const MODEL_PATTERN = /^[a-zA-Z0-9._:/-]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TERM',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR',
] as const;

const REQUIRED_FLAGS: Record<CliPreset, readonly string[]> = {
  omp: ['--no-tools', '--no-session', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files'],
  claude: ['--tools', '--strict-mcp-config', '--mcp-config', '--no-session-persistence', '--setting-sources'],
};

export interface CliSpawnConfig {
  command: CliPreset;
  args: string[];
  options: SpawnOptions & { shell: false; cwd: string; env: NodeJS.ProcessEnv };
}

export function validateCliModel(model: string | undefined): string {
  if (!model || !MODEL_PATTERN.test(model) || model.startsWith('-')) {
    throw new Error('CHAOS_MODEL is required for cli mode and must match ^[a-zA-Z0-9._:/-]+$.');
  }
  return model;
}

export function buildCliArgs(preset: CliPreset, model: string): string[] {
  const safeModel = validateCliModel(model);
  if (preset === 'omp') {
    return [
      '-p',
      '--no-tools',
      '--no-session',
      '--no-extensions',
      '--no-skills',
      '--no-rules',
      '--no-context-files',
      '--model',
      safeModel,
    ];
  }
  return [
    '-p',
    '--tools',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--no-session-persistence',
    '--setting-sources',
    '',
    '--model',
    safeModel,
  ];
}

export function minimalProviderEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function buildCliSpawnConfig(
  preset: CliPreset,
  model: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): CliSpawnConfig {
  return {
    command: preset,
    args: buildCliArgs(preset, model),
    options: {
      shell: false,
      cwd,
      env: minimalProviderEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  };
}

export function assertCliSecurityConstraints(env: NodeJS.ProcessEnv): void {
  const host = (env.CHAOS_HOST ?? '127.0.0.1').trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(host) && env.CHAOS_ALLOW_REMOTE_CLI !== '1') {
    throw new Error(
      `Refusing cli provider with non-loopback CHAOS_HOST '${host}': anyone who can reach the server could drive your subscription. Bind 127.0.0.1 or set CHAOS_ALLOW_REMOTE_CLI=1.`,
    );
  }
}

function parsePreset(value: string | undefined): CliPreset {
  const preset = (value ?? '').trim().toLowerCase();
  if (preset !== 'omp' && preset !== 'claude') {
    throw new Error("CHAOS_CLI_PRESET must be 'omp' or 'claude'.");
  }
  return preset;
}

function advertisesFlag(help: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  return new RegExp(`(^|[\\s,|\\[<(])${escaped}(?=$|[\\s,|=\\]>)])`, 'm').test(help);
}

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
export type HelpFn = (command: string, env: NodeJS.ProcessEnv) => Promise<string>;

export function defaultHelp(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ['--help'],
      { shell: false, timeout: 10_000, maxBuffer: 1024 * 1024, env: minimalProviderEnv(env) },
      (err, stdout, stderr) => {
        const truncated = err !== null && (err.killed === true || (err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        if (err && (truncated || (!stdout && !stderr))) reject(err);
        else resolve(`${stdout}\n${stderr}`);
      },
    );
  });
}

export interface CliGeneratorOptions {
  preset: CliPreset;
  model: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  helpFn?: HelpFn;
  timeoutMs?: number;
}

export class CliGenerator implements LayerGenerator {
  readonly name: string;
  private readonly preset: CliPreset;
  private readonly model: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnFn: SpawnFn;
  private readonly timeoutMs: number;
  private readonly ready: Promise<void>;

  constructor(opts: CliGeneratorOptions) {
    this.preset = opts.preset;
    this.model = validateCliModel(opts.model);
    this.env = opts.env ?? process.env;
    assertCliSecurityConstraints(this.env);
    this.spawnFn = opts.spawnFn ?? spawn;
    this.timeoutMs = opts.timeoutMs ?? CLI_ATTEMPT_TIMEOUT_MS;
    this.name = `cli:${opts.preset}`;
    this.ready = this.verifyLockdown(opts.helpFn ?? defaultHelp);
    this.ready.catch(() => undefined);
  }

  /** Resolves once the CLI binary is present and advertises every lockdown flag; rejects otherwise (fail closed). */
  probe(): Promise<void> {
    return this.ready;
  }

  generate(ctx: GenerationContext, signal: AbortSignal): Promise<GenerationOutcome> {
    return this.run(ctx, undefined, signal);
  }

  repair(
    ctx: GenerationContext,
    failedSource: string,
    error: string,
    signal: AbortSignal,
  ): Promise<GenerationOutcome> {
    return this.run(ctx, { failedSource, error }, signal);
  }

  private async verifyLockdown(helpFn: HelpFn): Promise<void> {
    let help: string;
    try {
      help = await helpFn(this.preset, this.env);
    } catch {
      throw new Error(`CLI '${this.preset}' is not installed or not runnable; refusing to start cli provider.`);
    }
    const missing = REQUIRED_FLAGS[this.preset].filter((flag) => !advertisesFlag(help, flag));
    if (missing.length > 0) {
      throw new Error(
        `CLI '${this.preset}' does not support required lockdown flags (${missing.join(', ')}); refusing to start cli provider.`,
      );
    }
  }

  private async run(
    ctx: GenerationContext,
    repair: { failedSource: string; error: string } | undefined,
    signal: AbortSignal,
  ): Promise<GenerationOutcome> {
    await this.ready;
    signal.throwIfAborted();
    const { system, user } = buildGenerationMessages(ctx, repair);
    const cwd = await mkdtemp(join(tmpdir(), 'patchwork-cli-'));
    try {
      signal.throwIfAborted();
      const config = buildCliSpawnConfig(this.preset, this.model, cwd, this.env);
      const stdout = await this.execute(config, `${system}\n\n${user}\n`, signal);
      return parseModelOutput(stdout);
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private execute(config: CliSpawnConfig, stdin: string, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = this.spawnFn(config.command, config.args, config.options);
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = (): void => {
        child.kill('SIGKILL');
        finish(() => reject(signal.reason ?? new Error('Generation aborted.')));
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(() => reject(new Error(`CLI '${this.preset}' timed out after ${this.timeoutMs}ms.`)));
      }, this.timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_STDOUT_BYTES) {
          child.kill('SIGKILL');
          finish(() => reject(new Error(`CLI '${this.preset}' produced oversized output.`)));
          return;
        }
        chunks.push(chunk);
      });
      child.stderr?.resume();
      child.on('error', () => finish(() => reject(new Error(`CLI '${this.preset}' failed to start.`))));
      child.on('close', (code) => {
        finish(() => {
          if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
          else reject(new Error(`CLI '${this.preset}' exited with code ${code}.`));
        });
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(stdin);
    });
  }
}

export function createCliGeneratorFromEnv(env: NodeJS.ProcessEnv): CliGenerator {
  assertCliSecurityConstraints(env);
  return new CliGenerator({
    preset: parsePreset(env.CHAOS_CLI_PRESET),
    model: validateCliModel(env.CHAOS_MODEL?.trim()),
    env,
  });
}
