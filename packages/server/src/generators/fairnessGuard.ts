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

const INVISIBLE_CHARS =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]|[\u{E0000}-\u{E007F}]/gu;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Removes invisible/format/control characters and collapses whitespace so filters and the LLM see what players see. */
export function sanitizePromptText(prompt: string, controlReplacement = ' '): string {
  return String(prompt ?? '')
    .normalize('NFKC')
    .replace(INVISIBLE_CHARS, '')
    .replace(CONTROL_CHARS, controlReplacement)
    .replace(/\s+/g, ' ')
    .trim();
}

export function preScreenPrompt(prompt: string): PreScreenResult {
  const trimmed = sanitizePromptText(prompt);
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Empty prompt: even chaos needs a seed of an idea.' };
  }
  if (trimmed.length > CAPS.MAX_PROMPT_CHARS) {
    return {
      ok: false,
      reason: `Too long: keep it under ${CAPS.MAX_PROMPT_CHARS} characters. Haiku energy.`,
    };
  }
  const joined = sanitizePromptText(prompt, '');
  for (const { pattern, reason } of BLOCKED_PHRASES) {
    if (pattern.test(trimmed) || pattern.test(joined)) return { ok: false, reason };
  }
  return { ok: true, sanitized: trimmed };
}

export function escapePromptDelimiters(text: string): string {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
