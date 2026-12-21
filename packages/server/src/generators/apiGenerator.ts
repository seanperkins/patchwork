import { buildGenerationMessages, parseModelOutput } from './promptBuilder.js';
import type { GenerationContext, GenerationOutcome, LayerGenerator } from './types.js';

export type ApiProvider = 'anthropic' | 'gemini' | 'openai';

export const API_ATTEMPT_TIMEOUT_MS = 20_000;
export const LOCAL_API_ATTEMPT_TIMEOUT_MS = 45_000;
export const MIN_API_TIMEOUT_MS = 5_000;
export const MAX_API_TIMEOUT_MS = 60_000;
export const DEFAULT_LOCAL_BASE_URL = 'http://127.0.0.1:11434/v1';

const PROBE_TIMEOUT_MS = 3_000;
const MAX_OUTPUT_TOKENS = 4096;
const MODEL_PATTERN = /^[a-zA-Z0-9._:/-]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const DEFAULT_MODELS: Record<ApiProvider, string> = {
  anthropic: 'claude-sonnet-5-5',
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4.1-mini',
};

const KEY_ENV: Record<ApiProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
};

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface NormalizedOpenAiEndpoint {
  origin: string;
  chatUrl: string;
  modelsUrl: string;
  isLoopback: boolean;
}

export function normalizeOpenAiBaseUrl(raw: string): NormalizedOpenAiEndpoint {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('CHAOS_API_BASE_URL must not be empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('CHAOS_API_BASE_URL must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('CHAOS_API_BASE_URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('CHAOS_API_BASE_URL must not contain embedded credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('CHAOS_API_BASE_URL must not contain a query string or fragment.');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const chatSuffix = '/chat/completions';
  const basePath = cleanPath.endsWith(chatSuffix)
    ? cleanPath.slice(0, -chatSuffix.length)
    : cleanPath;
  return {
    origin: parsed.origin,
    chatUrl: `${parsed.origin}${basePath}${chatSuffix}`,
    modelsUrl: `${parsed.origin}${basePath}/models`,
    isLoopback: LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()),
  };
}

export function parseApiTimeoutMs(raw: string | undefined, fallbackMs: number): number {
  if (raw === undefined || raw.trim() === '') return fallbackMs;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('CHAOS_API_TIMEOUT_MS must be a positive number of milliseconds.');
  }
  return Math.min(MAX_API_TIMEOUT_MS, Math.max(MIN_API_TIMEOUT_MS, Math.floor(parsed)));
}

export interface ApiGeneratorOptions {
  provider: ApiProvider;
  model: string;
  apiKey: string;
  baseUrl?: string;
  allowNoKey?: boolean;
  name?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  probeTimeoutMs?: number;
}

interface HttpRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function buildRequest(
  provider: ApiProvider,
  model: string,
  apiKey: string,
  system: string,
  user: string,
  customEndpoint?: NormalizedOpenAiEndpoint,
): HttpRequest {
  switch (provider) {
    case 'anthropic':
      return {
        url: 'https://api.anthropic.com/v1/messages',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: {
          model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system,
          messages: [{ role: 'user', content: user }],
        },
      };
    case 'gemini':
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        headers: { 'x-goog-api-key': apiKey },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
        },
      };
    case 'openai': {
      const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
      const messages = [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ];
      if (customEndpoint) {
        return {
          url: customEndpoint.chatUrl,
          headers,
          body: {
            model,
            max_tokens: MAX_OUTPUT_TOKENS,
            messages,
          },
        };
      }
      return {
        url: 'https://api.openai.com/v1/chat/completions',
        headers,
        body: {
          model,
          max_completion_tokens: MAX_OUTPUT_TOKENS,
          messages,
        },
      };
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function textOf(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => (isRecord(p) && typeof p.text === 'string' ? p.text : '')).join('');
}

export function extractText(provider: ApiProvider, json: unknown): string {
  if (!isRecord(json)) return '';
  if (provider === 'anthropic') {
    return Array.isArray(json.content)
      ? json.content.map((b) => (isRecord(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('')
      : '';
  }
  if (provider === 'gemini') {
    const first = Array.isArray(json.candidates) ? json.candidates[0] : undefined;
    return isRecord(first) && isRecord(first.content) ? textOf(first.content.parts) : '';
  }
  const first = Array.isArray(json.choices) ? json.choices[0] : undefined;
  return isRecord(first) && isRecord(first.message) && typeof first.message.content === 'string'
    ? first.message.content
    : '';
}

export class ApiGenerator implements LayerGenerator {
  readonly name: string;
  private readonly provider: ApiProvider;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly customEndpoint: NormalizedOpenAiEndpoint | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly probeTimeoutMs: number;

  constructor(opts: ApiGeneratorOptions) {
    if (!MODEL_PATTERN.test(opts.model)) {
      throw new Error('CHAOS_MODEL contains unsupported characters.');
    }
    let customEndpoint: NormalizedOpenAiEndpoint | undefined;
    if (opts.baseUrl !== undefined) {
      if (opts.provider !== 'openai') {
        throw new Error('CHAOS_API_BASE_URL is only supported for the openai or local provider.');
      }
      customEndpoint = normalizeOpenAiBaseUrl(opts.baseUrl);
    }
    const apiKey = opts.apiKey.trim();
    const keyOptional = Boolean(customEndpoint && (customEndpoint.isLoopback || opts.allowNoKey));
    if (!apiKey && !keyOptional) {
      if (customEndpoint) {
        throw new Error(
          'OPENAI_API_KEY is required for non-loopback CHAOS_API_BASE_URL (or set CHAOS_API_ALLOW_NO_KEY=1).',
        );
      }
      throw new Error(`${KEY_ENV[opts.provider]} is required for the ${opts.provider} API provider.`);
    }
    this.provider = opts.provider;
    this.model = opts.model;
    this.apiKey = apiKey;
    this.customEndpoint = customEndpoint;
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
    this.timeoutMs =
      opts.timeoutMs ?? (customEndpoint ? LOCAL_API_ATTEMPT_TIMEOUT_MS : API_ATTEMPT_TIMEOUT_MS);
    this.probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.name = opts.name ?? (customEndpoint ? 'api:openai-compat' : `api:${opts.provider}`);
  }

  async probe(): Promise<void> {
    if (!this.customEndpoint) return;
    const headers: Record<string, string> = this.apiKey
      ? { authorization: `Bearer ${this.apiKey}` }
      : {};
    let response: Response;
    try {
      response = await this.fetchImpl(this.customEndpoint.modelsUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'connection failed';
      throw new Error(
        `Local LLM server at ${this.customEndpoint.origin} is not reachable (${reason}). Start your local server (Ollama, LM Studio, mlx-serve, llama.cpp) or check CHAOS_API_BASE_URL.`,
      );
    }
    await response.body?.cancel().catch(() => undefined);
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

  private async run(
    ctx: GenerationContext,
    repair: { failedSource: string; error: string } | undefined,
    signal: AbortSignal,
  ): Promise<GenerationOutcome> {
    const { system, user } = buildGenerationMessages(ctx, repair);
    const req = buildRequest(
      this.provider,
      this.model,
      this.apiKey,
      system,
      user,
      this.customEndpoint,
    );
    const response = await this.fetchImpl(req.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...req.headers },
      body: JSON.stringify(req.body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${this.name} request failed with HTTP ${response.status}.`);
    }
    return parseModelOutput(extractText(this.provider, await response.json()));
  }
}

export function createApiGeneratorFromEnv(env: NodeJS.ProcessEnv): ApiGenerator {
  const provider = (env.CHAOS_API_PROVIDER ?? 'anthropic').trim().toLowerCase();
  if (provider !== 'anthropic' && provider !== 'gemini' && provider !== 'openai') {
    throw new Error(`Unsupported CHAOS_API_PROVIDER '${provider}'. Use anthropic, gemini, or openai.`);
  }
  const baseUrl = env.CHAOS_API_BASE_URL?.trim() || undefined;
  const allowNoKey = env.CHAOS_API_ALLOW_NO_KEY?.trim() === '1';
  const defaultTimeout = baseUrl ? LOCAL_API_ATTEMPT_TIMEOUT_MS : API_ATTEMPT_TIMEOUT_MS;
  return new ApiGenerator({
    provider,
    model: env.CHAOS_MODEL?.trim() || DEFAULT_MODELS[provider],
    apiKey: env[KEY_ENV[provider]] ?? '',
    baseUrl,
    allowNoKey,
    timeoutMs: parseApiTimeoutMs(env.CHAOS_API_TIMEOUT_MS, defaultTimeout),
  });
}

export function createLocalGeneratorFromEnv(env: NodeJS.ProcessEnv): ApiGenerator {
  const model = env.CHAOS_MODEL?.trim() || '';
  if (!model) {
    throw new Error(
      'CHAOS_MODEL is required when CHAOS_PROVIDER=local (e.g. CHAOS_MODEL=qwen2.5-coder:14b).',
    );
  }
  const baseUrl =
    env.CHAOS_API_BASE_URL?.trim() || env.CHAOS_LOCAL_URL?.trim() || DEFAULT_LOCAL_BASE_URL;
  const apiKey = env.OPENAI_API_KEY ?? env.CHAOS_API_KEY ?? '';
  const allowNoKey = env.CHAOS_API_ALLOW_NO_KEY?.trim() === '1';
  return new ApiGenerator({
    provider: 'openai',
    model,
    apiKey,
    baseUrl,
    allowNoKey,
    name: 'local',
    timeoutMs: parseApiTimeoutMs(env.CHAOS_API_TIMEOUT_MS, LOCAL_API_ATTEMPT_TIMEOUT_MS),
  });
}
