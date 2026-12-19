import { spawn } from 'node:child_process';
import { buildMeta } from '../core/usage.js';
import type { ProviderCallContext } from '../types/lifecycle.js';
import type { CompletionRequest, Message } from '../types/messages.js';
import type { NexusResponse, NexusStream, StreamChunk } from '../types/response.js';
import { BaseProvider, type ProviderInfo } from './base.js';
import { NexusProviderError } from './errors.js';

/** Outcome of executing one subscription CLI command. */
export interface CliCommandResult {
  /** Standard output collected from the subprocess. */
  stdout: string;
  /** Standard error collected from the subprocess. */
  stderr: string;
  /** Exit code, or `null` when terminated by a signal. */
  exitCode: number | null;
}

/** Injectable subprocess runner for deterministic unit testing without spawning real CLIs. */
export type CliCommandRunner = (params: {
  command: string;
  args: string[];
  stdin?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}) => Promise<CliCommandResult>;

/** Common configuration for local subscription CLI providers (Claude Code, Codex, Gemini CLI). */
export interface CliProviderConfig {
  /** Path or binary name of the CLI executable. */
  command?: string;
  /** Default model alias or identifier passed to the CLI when the request does not specify one. */
  defaultModel?: string;
  /** Working directory for subprocess invocation. */
  cwd?: string;
  /** Extra CLI flags appended before prompt invocation. */
  extraArgs?: string[];
  /** Extra environment variables merged into the subprocess environment. */
  env?: Record<string, string | undefined>;
  /** Custom provider registration name. */
  providerName?: string;
  /** Replaces subprocess execution, primarily for tests. */
  runner?: CliCommandRunner;
}

const QUOTA_PATTERNS = [
  /usage limit/i,
  /rate limit/i,
  /hit your limit/i,
  /quota exceeded/i,
  /too many requests/i,
  /credit balance/i,
  /capacity/i,
  /429/,
];

const AUTH_PATTERNS = [
  /not logged in/i,
  /unauthorized/i,
  /authentication/i,
  /login required/i,
  /invalid api key/i,
  /session expired/i,
];

function defaultRunner(params: {
  command: string;
  args: string[];
  stdin?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}): Promise<CliCommandResult> {
  return new Promise((resolve, reject) => {
    const isWindowsCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(params.command);
    const child = spawn(params.command, params.args, {
      cwd: params.cwd,
      env: params.env ? { ...process.env, ...params.env } : process.env,
      shell: isWindowsCmd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // Best-effort process cleanup on abort.
      }
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.on('error', (error) => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(error);
    });

    child.on('close', (exitCode) => {
      params.signal?.removeEventListener('abort', onAbort);
      resolve({ stdout, stderr, exitCode });
    });

    if (params.stdin !== undefined) {
      child.stdin?.write(params.stdin);
    }
    child.stdin?.end();
  });
}

function renderPrompt(messages: Message[]): { system?: string; prompt: string } {
  const systemParts: string[] = [];
  const turns: string[] = [];
  for (const msg of messages) {
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n');
    if (msg.role === 'system') {
      systemParts.push(text);
    } else {
      turns.push(`${msg.role.toUpperCase()}:\n${text}`);
    }
  }
  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    prompt:
      turns.length === 1 && messages.some((m) => m.role === 'user')
        ? (turns[0] ?? '').replace(/^USER:\n/, '')
        : turns.join('\n\n'),
  };
}

function classifyCliFailure(provider: string, model: string, result: CliCommandResult): NexusProviderError {
  const combined = `${result.stderr}\n${result.stdout}`.trim().slice(0, 1000);
  if (QUOTA_PATTERNS.some((pattern) => pattern.test(combined))) {
    return new NexusProviderError({
      provider,
      model,
      category: 'rate-limit',
      retryable: true,
      message: `${provider} CLI quota/rate limit reached (exit ${result.exitCode}): ${combined}`,
    });
  }
  if (AUTH_PATTERNS.some((pattern) => pattern.test(combined))) {
    return new NexusProviderError({
      provider,
      model,
      category: 'auth',
      retryable: false,
      message: `${provider} CLI authentication required (exit ${result.exitCode}): ${combined}`,
    });
  }
  return new NexusProviderError({
    provider,
    model,
    category: 'server-error',
    retryable: true,
    message: `${provider} CLI failed (exit ${result.exitCode}): ${combined || 'unknown error'}`,
  });
}

abstract class BaseCliProvider extends BaseProvider {
  readonly info: ProviderInfo;
  protected readonly command: string;
  protected readonly config: CliProviderConfig;
  protected readonly runner: CliCommandRunner;

  constructor(name: string, defaultCommand: string, config: CliProviderConfig = {}) {
    super();
    this.config = config;
    this.command = config.command || defaultCommand;
    this.runner = config.runner || defaultRunner;
    this.info = { name: config.providerName || name, isLocal: false };
  }

  protected stripPrefix(model: string): string {
    const prefix = `${this.info.name}/`;
    const stripped = model.startsWith(prefix) ? model.slice(prefix.length) : model;
    return stripped === 'default' && this.config.defaultModel ? this.config.defaultModel : stripped;
  }

  protected abstract buildArgs(model: string, system: string | undefined): string[];
  protected abstract parseOutput(stdout: string): { content: string; inputTokens?: number; outputTokens?: number };

  /** Verifies the CLI executable responds to `--version`. */
  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.runner({
        command: this.command,
        args: ['--version'],
        cwd: this.config.cwd,
        env: this.config.env,
        signal: AbortSignal.timeout(4000),
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  /** Runs one completion via the configured subscription CLI, passing prompt over stdin. */
  async complete(request: CompletionRequest, _context?: ProviderCallContext): Promise<NexusResponse> {
    const model = this.stripPrefix(request.model);
    try {
      this.throwIfAborted(request);
      const { system, prompt } = renderPrompt(request.messages);
      const args = [...this.buildArgs(model, system), ...(this.config.extraArgs ?? [])];
      const started = Date.now();
      const res = await this.runner({
        command: this.command,
        args,
        stdin: prompt,
        cwd: this.config.cwd,
        env: this.config.env,
        signal: request.signal,
      });
      if (res.exitCode !== 0) {
        throw classifyCliFailure(this.info.name, model, res);
      }
      const parsed = this.parseOutput(res.stdout);
      return {
        content: parsed.content,
        role: 'assistant',
        finishReason: 'stop',
        meta: buildMeta({
          provider: this.info.name,
          model,
          latencyMs: Date.now() - started,
          inputTokens: parsed.inputTokens ?? 0,
          outputTokens: parsed.outputTokens ?? 0,
        }),
      };
    } catch (error) {
      throw this.normalizeProviderError(error, request, { model });
    }
  }

  /** Streams one completion by emitting the CLI output as a text chunk followed by `done`. */
  stream(request: CompletionRequest, context?: ProviderCallContext): NexusStream {
    const self = this;
    return this.createStream(async function* () {
      const response = await self.complete(request, context);
      if (response.content) {
        yield { type: 'text', content: response.content } satisfies StreamChunk;
      }
      yield { type: 'done', meta: response.meta } satisfies StreamChunk;
    }, request.signal);
  }
}

/**
 * Claude Code CLI provider (`claude -p --output-format json`), allowing Claude Pro/Max subscription
 * plans to participate in NexusAI routing and failover.
 */
export class ClaudeCodeCliProvider extends BaseCliProvider {
  constructor(config: CliProviderConfig = {}) {
    super('claude-code', process.platform === 'win32' ? 'claude.cmd' : 'claude', config);
  }

  protected buildArgs(model: string, system: string | undefined): string[] {
    const args = ['-p', '--output-format', 'json'];
    if (model && model !== 'default') args.push('--model', model);
    if (system) args.push('--system-prompt', system);
    return args;
  }

  protected parseOutput(stdout: string): { content: string; inputTokens?: number; outputTokens?: number } {
    const trimmed = stdout.trim();
    try {
      const parsed = JSON.parse(trimmed) as {
        result?: string;
        content?: string;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      return {
        content: parsed.result ?? parsed.content ?? trimmed,
        inputTokens: parsed.usage?.input_tokens,
        outputTokens: parsed.usage?.output_tokens,
      };
    } catch {
      return { content: trimmed };
    }
  }
}

/**
 * OpenAI Codex CLI provider (`codex exec --json`), allowing ChatGPT Plus/Pro Codex subscription
 * plans to participate in NexusAI routing and failover.
 */
export class CodexCliProvider extends BaseCliProvider {
  constructor(config: CliProviderConfig = {}) {
    super('codex-cli', process.platform === 'win32' ? 'codex.cmd' : 'codex', config);
  }

  protected buildArgs(model: string, system: string | undefined): string[] {
    const args = ['exec', '--json'];
    if (model && model !== 'default') args.push('-m', model);
    if (system) args.push('-c', `developer_instructions=${system}`);
    return args;
  }

  protected parseOutput(stdout: string): { content: string; inputTokens?: number; outputTokens?: number } {
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    let text = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let parsedAny = false;
    for (const line of lines) {
      try {
        const event = JSON.parse(line) as {
          type?: string;
          text?: string;
          item?: { type?: string; text?: string };
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        parsedAny = true;
        if (event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
          text = event.item.text;
        } else if (typeof event.text === 'string') {
          text += event.text;
        }
        if (event.usage) {
          inputTokens = event.usage.input_tokens ?? inputTokens;
          outputTokens = event.usage.output_tokens ?? outputTokens;
        }
      } catch {
        // Ignore non-JSON status lines.
      }
    }
    return {
      content: parsedAny && text ? text : stdout.trim(),
      inputTokens,
      outputTokens,
    };
  }
}

/**
 * Google Gemini CLI provider (`gemini -p`), allowing Gemini CLI plans to participate in NexusAI
 * routing and failover.
 */
export class GeminiCliProvider extends BaseCliProvider {
  constructor(config: CliProviderConfig = {}) {
    super('gemini-cli', process.platform === 'win32' ? 'gemini.cmd' : 'gemini', config);
  }

  protected buildArgs(model: string, _system: string | undefined): string[] {
    const args = ['-p', '', '--output-format', 'json'];
    if (model && model !== 'default') args.push('-m', model);
    return args;
  }

  protected parseOutput(stdout: string): { content: string; inputTokens?: number; outputTokens?: number } {
    const trimmed = stdout.trim();
    try {
      const parsed = JSON.parse(trimmed) as { response?: string; text?: string };
      return { content: parsed.response ?? parsed.text ?? trimmed };
    } catch {
      return { content: trimmed };
    }
  }
}
