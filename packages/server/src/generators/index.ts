import { createApiGeneratorFromEnv, createLocalGeneratorFromEnv } from './apiGenerator.js';
import { createCliGeneratorFromEnv } from './cliGenerator.js';
import { MockGenerator } from './mockGenerator.js';
import type { LayerGenerator } from './types.js';

export type { GenerationContext, GenerationOutcome, LayerGenerator } from './types.js';
export { escapePromptDelimiters, preScreenPrompt, type PreScreenResult } from './fairnessGuard.js';
export { buildGenerationMessages, parseModelOutput } from './promptBuilder.js';
export { MockGenerator, MOCK_LAYERS } from './mockGenerator.js';
export {
  ApiGenerator,
  DEFAULT_LOCAL_BASE_URL,
  LOCAL_API_ATTEMPT_TIMEOUT_MS,
  createApiGeneratorFromEnv,
  createLocalGeneratorFromEnv,
  normalizeOpenAiBaseUrl,
  parseApiTimeoutMs,
} from './apiGenerator.js';
export {
  CliGenerator,
  assertCliSecurityConstraints,
  buildCliSpawnConfig,
  createCliGeneratorFromEnv,
} from './cliGenerator.js';

export function createGeneratorFromEnv(env: NodeJS.ProcessEnv = process.env): LayerGenerator {
  const provider = (env.CHAOS_PROVIDER ?? 'mock').trim().toLowerCase();
  switch (provider) {
    case 'mock':
      return new MockGenerator();
    case 'api':
      return createApiGeneratorFromEnv(env);
    case 'local':
      return createLocalGeneratorFromEnv(env);
    case 'cli':
      return createCliGeneratorFromEnv(env);
    default:
      throw new Error(`Unknown CHAOS_PROVIDER '${provider}'. Use mock, api, local, or cli.`);
  }
}
