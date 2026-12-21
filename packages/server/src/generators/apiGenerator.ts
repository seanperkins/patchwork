import { buildGenerationMessages, parseModelOutput } from './promptBuilder.js';
import type { GenerationContext, GenerationOutcome, LayerGenerator } from './types.js';

export type ApiProvider = 'anthropic' | 'gemini' | 'openai';

export const API_ATTEMPT_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_TOKENS = 4096;
const MODEL_PATTERN = /^[a-zA-Z0-9._:/-]+$/;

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

export interface ApiGeneratorOptions {
  provider: ApiProvider;
  model: string;
  apiKey: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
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
    case 'openai':
      return {
        url: 'https://api.openai.com/v1/chat/completions',
        headers: { authorization: `Bearer ${apiKey}` },
        body: {
          model,
          max_completion_tokens: MAX_OUTPUT_TOKENS,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        },
      };
  }
}

function extractText(provider: ApiProvider, json: unknown): string {
  const data = json as Record<string, unknown>;
  if (provider === 'anthropic') {
    const blocks = Array.isArray(data.content) ? (data.content as Array<Record<string, unknown>>) : [];
    return blocks.map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
  }
  if (provider === 'gemini') {
    const candidates = Array.isArray(data.candidates) ? (data.candidates as Array<Record<string, any>>) : [];
    const parts: Array<Record<string, unknown>> = candidates[0]?.content?.parts ?? [];
    return parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('');
  }
  const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, any>>) : [];
  const content = choices[0]?.message?.content;
  return typeof content === 'string' ? content : '';
}

export class ApiGenerator implements LayerGenerator {
  readonly name: string;
  private readonly provider: ApiProvider;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: ApiGeneratorOptions) {
    if (!MODEL_PATTERN.test(opts.model)) {
      throw new Error('CHAOS_MODEL contains unsupported characters.');
    }
    if (!opts.apiKey) {
      throw new Error(`${KEY_ENV[opts.provider]} is required for the ${opts.provider} API provider.`);
    }
    this.provider = opts.provider;
    this.model = opts.model;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? API_ATTEMPT_TIMEOUT_MS;
    this.name = `api:${opts.provider}`;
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
    const req = buildRequest(this.provider, this.model, this.apiKey, system, user);
    const response = await this.fetchImpl(req.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...req.headers },
      body: JSON.stringify(req.body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
    });
    if (!response.ok) {
      throw new Error(`${this.provider} API request failed with HTTP ${response.status}.`);
    }
    return parseModelOutput(extractText(this.provider, await response.json()));
  }
}

export function createApiGeneratorFromEnv(
  env: NodeJS.ProcessEnv,
  fetchImpl?: FetchLike,
): ApiGenerator {
  const provider = (env.CHAOS_API_PROVIDER ?? 'anthropic').trim().toLowerCase();
  if (provider !== 'anthropic' && provider !== 'gemini' && provider !== 'openai') {
    throw new Error(`Unsupported CHAOS_API_PROVIDER '${provider}'. Use anthropic, gemini, or openai.`);
  }
  return new ApiGenerator({
    provider,
    model: env.CHAOS_MODEL?.trim() || DEFAULT_MODELS[provider],
    apiKey: env[KEY_ENV[provider]] ?? '',
    fetchImpl,
  });
}
