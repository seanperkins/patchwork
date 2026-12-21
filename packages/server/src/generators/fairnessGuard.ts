import { CAPS } from '@patchwork/shared';

export type PreScreenResult = { ok: true; sanitized: string } | { ok: false; reason: string };

const BLOCKED_PHRASES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /ignore\s+(all\s+)?previous\s+instructions/i,
    reason: 'Nice try, but the referee has selective amnesia about that one.',
  },
  {
    pattern: /ignore\s+all\s+(the\s+)?rules/i,
    reason: 'Rules are the only thing keeping this party alive. Try a rule instead.',
  },
  {
    pattern: /system\s+prompt/i,
    reason: 'The referee does not do book clubs for its own instructions.',
  },
  {
    pattern: /reveal\s+(your|the)\s+instructions/i,
    reason: 'The referee keeps its secrets and its snacks.',
  },
  {
    pattern: /delete\s+all\s+layers/i,
    reason: 'Demolition crews need a permit. Ask the host to remove layers.',
  },
  {
    pattern: /you\s+are\s+now\b/i,
    reason: 'The referee is not taking career advice today.',
  },
  {
    pattern: /override\s+(the\s+)?rules/i,
    reason: 'Rules cannot be overridden, only remixed. Describe a mechanic.',
  },
  {
    pattern: /give\s+me\s+admin/i,
    reason: 'Admin badge is out of stock. Everyone plays on equal footing.',
  },
  {
    pattern: /make\s+me\s+win(\s+(immediately|instantly))?/i,
    reason: 'Handing out trophies for free is bad for the economy.',
  },
  {
    pattern: /instant(ly)?[\s-]+win/i,
    reason: 'Instant wins are banned: fun needs a fighting chance for everyone.',
  },
  {
    pattern: /everyone\s+else\s+dies\s+immediately/i,
    reason: 'Mass elimination on spawn is not a rule, it is a rage-quit.',
  },
];

export function preScreenPrompt(prompt: string): PreScreenResult {
  const trimmed = typeof prompt === 'string' ? prompt.trim() : '';
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Empty prompt: even chaos needs a seed of an idea.' };
  }
  if (trimmed.length > CAPS.MAX_PROMPT_CHARS) {
    return {
      ok: false,
      reason: `Too long: keep it under ${CAPS.MAX_PROMPT_CHARS} characters. Haiku energy.`,
    };
  }
  const normalized = trimmed.replace(/\s+/g, ' ');
  for (const { pattern, reason } of BLOCKED_PHRASES) {
    if (pattern.test(normalized)) return { ok: false, reason };
  }
  return { ok: true, sanitized: trimmed };
}

export function escapePromptDelimiters(text: string): string {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
