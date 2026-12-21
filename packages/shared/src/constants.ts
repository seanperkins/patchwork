export const CAPS = {
  MAX_ROOMS: 32,
  MAX_CONCURRENT_LLM: 4,
  MAX_PREFLIGHT_WORKERS: 2,
  MAX_PLAYERS_PER_ROOM: 16,
  MAX_STORED_LAYERS: 30,
  MAX_ENTITIES: 150,
  MAX_SURFACES: 64,
  MAX_HUD: 12,
  MAX_HUD_PER_LAYER: 2,
  MAX_WORLD_BYTES: 65536,
  MAX_TICK_WIRE_BYTES: 32768,
  MAX_KEYFRAME_BYTES: 98304,
  MAX_LAYER_SOURCE_BYTES: 16384,
  MAX_PROMPT_CHARS: 240,
  MAX_WS_PAYLOAD_BYTES: 1048576,
  MAX_DRAW_OPS_PER_LAYER: 1000,
  MAX_EVENTS_PER_TICK: 100,
  MAX_PLAYER_TAGS_BYTES: 2048,
  MAX_LAYER_STATE_BYTES: 8192,
} as const;

export const DEFAULT_ARENA_WIDTH = 1200;
export const DEFAULT_ARENA_HEIGHT = 750;
export const DEFAULT_PLAYER_RADIUS = 20;
export const DEFAULT_PLAYER_HP = 100;
export const INVULN_SEC = 1.5;
export const RESPAWN_SEC = 2.5;
export const HAZARD_DPS = 20;
export const TICK_HZ = 30;
export const DT = 1 / TICK_HZ;
export const MAX_FALL_SPEED = 900;
export const COYOTE_TICKS = 3;
export const DASH_COOLDOWN_SEC = 0.6;

export const SFX_PRESETS = [
  'boing',
  'laser',
  'explosion',
  'chime',
  'powerup',
  'bump',
  'drop',
  'glitch',
  'alarm',
  'tick',
] as const;

export const SFX_WAVES = ['sine', 'square', 'sawtooth', 'triangle'] as const;

export const INPUT_AIM_MIN_X = -2000;
export const INPUT_AIM_MAX_X = 3200;
export const INPUT_AIM_MIN_Y = -2000;
export const INPUT_AIM_MAX_Y = 2750;
