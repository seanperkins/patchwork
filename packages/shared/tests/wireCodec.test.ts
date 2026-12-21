import { describe, expect, it } from 'vitest';
import {
  CAPS,
  DEFAULT_PLAYER_HP,
  DT,
  HAZARD_DPS,
  INVULN_SEC,
  RESPAWN_SEC,
  TICK_HZ,
  clampSfxSpec,
  decodeEntityTuple,
  encodeEntityTuple,
  sanitizePlayerInput,
  stripProtoKeys,
  type Entity,
  type SfxSpec,
} from '../src/index.js';

describe('@patchwork/shared constants', () => {
  it('defines exact locked CAPS values', () => {
    expect(CAPS).toEqual({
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
    });
    expect(DEFAULT_PLAYER_HP).toBe(100);
    expect(INVULN_SEC).toBe(1.5);
    expect(RESPAWN_SEC).toBe(2.5);
    expect(HAZARD_DPS).toBe(20);
    expect(TICK_HZ).toBe(30);
    expect(DT).toBeCloseTo(1 / 30, 8);
  });
});

describe('encodeEntityTuple / decodeEntityTuple', () => {
  it('round-trips all 16 Entity fields in exact order with 0.1 quantization', () => {
    const entity: Entity = {
      id: 'e-42',
      kind: 'orb',
      x: 123.456,
      y: 78.94,
      vx: -12.34,
      vy: 56.78,
      r: 14.26,
      w: 0,
      h: 0,
      color: '#ff3366',
      angle: 1.27,
      ttl: 4.56,
      ownerId: 'p1',
      layerId: 'layer-3',
      solid: true,
      data: { bouncy: true, count: 2 },
    };

    const tuple = encodeEntityTuple(entity);
    expect(tuple).toHaveLength(16);
    expect(tuple).toEqual([
      'e-42',
      'orb',
      123.5,
      78.9,
      -12.3,
      56.8,
      14.3,
      0,
      0,
      '#ff3366',
      1.3,
      4.6,
      'p1',
      'layer-3',
      true,
      { bouncy: true, count: 2 },
    ]);

    const decoded = decodeEntityTuple(tuple);
    expect(decoded).toEqual({
      id: 'e-42',
      kind: 'orb',
      x: 123.5,
      y: 78.9,
      vx: -12.3,
      vy: 56.8,
      r: 14.3,
      w: 0,
      h: 0,
      color: '#ff3366',
      angle: 1.3,
      ttl: 4.6,
      ownerId: 'p1',
      layerId: 'layer-3',
      solid: true,
      data: { bouncy: true, count: 2 },
    });
  });

  it('preserves null ttl, null ownerId, and solid=false', () => {
    const entity: Entity = {
      id: 'e-1',
      kind: 'crate',
      x: 10,
      y: 20,
      vx: 0,
      vy: 0,
      r: 0,
      w: 32.14,
      h: 32.16,
      color: '#00ffaa',
      angle: 0,
      ttl: null,
      ownerId: null,
      layerId: 'seed',
      solid: false,
      data: {},
    };

    const tuple = encodeEntityTuple(entity);
    expect(tuple[11]).toBeNull();
    expect(tuple[12]).toBeNull();
    expect(tuple[14]).toBe(false);
    expect(decodeEntityTuple(tuple)).toEqual({
      ...entity,
      w: 32.1,
      h: 32.2,
    });
  });
});

describe('clampSfxSpec', () => {
  it('accepts valid presets and rejects unknown preset strings', () => {
    const presets = [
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

    for (const preset of presets) {
      expect(clampSfxSpec(preset)).toBe(preset);
    }
    expect(clampSfxSpec('nonexistent' as SfxSpec)).toBeNull();
    expect(clampSfxSpec(null as unknown as SfxSpec)).toBeNull();
    expect(clampSfxSpec(42 as unknown as SfxSpec)).toBeNull();
  });

  it('clamps custom sfx specs to safe numeric bounds', () => {
    expect(
      clampSfxSpec({
        freq: 99999,
        endFreq: 5,
        duration: 60,
        gain: 1000,
        wave: 'sawtooth',
      }),
    ).toEqual({
      freq: 6000,
      endFreq: 30,
      duration: 1.5,
      gain: 0.25,
      wave: 'sawtooth',
    });

    expect(
      clampSfxSpec({
        freq: 440,
        duration: 0.001,
        gain: 0.1,
        wave: 'sine',
      }),
    ).toEqual({
      freq: 440,
      duration: 0.02,
      gain: 0.1,
      wave: 'sine',
    });
  });

  it('rejects non-finite, non-positive gain, and invalid wave specs', () => {
    expect(clampSfxSpec({ freq: Number.NaN, duration: 0.1, gain: 0.1, wave: 'sine' })).toBeNull();
    expect(clampSfxSpec({ freq: 440, endFreq: Infinity, duration: 0.1, gain: 0.1, wave: 'sine' })).toBeNull();
    expect(clampSfxSpec({ freq: 440, duration: 0.1, gain: 0, wave: 'sine' })).toBeNull();
    expect(clampSfxSpec({ freq: 440, duration: 0.1, gain: -0.2, wave: 'sine' })).toBeNull();
    expect(
      clampSfxSpec({
        freq: 440,
        duration: 0.1,
        gain: 0.1,
        wave: 'noise' as 'sine',
      }),
    ).toBeNull();
  });
});

describe('sanitizePlayerInput', () => {
  it('sanitizes valid input and clamps aim coordinates', () => {
    expect(
      sanitizePlayerInput({
        up: true,
        down: false,
        left: 1,
        right: 0,
        jump: true,
        action: false,
        aimX: 99999,
        aimY: -99999,
        seq: 12,
      }),
    ).toEqual({
      up: true,
      down: false,
      left: true,
      right: false,
      jump: true,
      action: false,
      aimX: 3200,
      aimY: -2000,
      seq: 12,
    });
  });

  it('clamps lower bound of aimX and upper bound of aimY', () => {
    const out = sanitizePlayerInput({
      up: false,
      down: false,
      left: false,
      right: false,
      jump: false,
      action: false,
      aimX: -5000,
      aimY: 5000,
      seq: 0,
    });
    expect(out?.aimX).toBe(-2000);
    expect(out?.aimY).toBe(2750);
  });

  it('rejects non-objects and non-finite aimX/aimY/seq', () => {
    expect(sanitizePlayerInput(null)).toBeNull();
    expect(sanitizePlayerInput(undefined)).toBeNull();
    expect(sanitizePlayerInput('invalid')).toBeNull();
    expect(sanitizePlayerInput([])).toBeNull();
    expect(sanitizePlayerInput({ aimX: Number.NaN, aimY: 0, seq: 1 })).toBeNull();
    expect(sanitizePlayerInput({ aimX: 0, aimY: Infinity, seq: 1 })).toBeNull();
    expect(sanitizePlayerInput({ aimX: 0, aimY: 0, seq: -Infinity })).toBeNull();
    expect(sanitizePlayerInput({ aimX: '10', aimY: 0, seq: 1 })).toBeNull();
  });
});

describe('stripProtoKeys', () => {
  it('recursively removes own __proto__, constructor, and prototype keys without mutating prototypes', () => {
    const payload = JSON.parse(
      '{"safe":1,"__proto__":{"polluted":true},"nested":{"constructor":{"evil":1},"prototype":{"bad":2},"ok":"yes"},"arr":[{"__proto__":{"x":1},"v":2}]}',
    ) as Record<string, unknown>;

    const cleaned = stripProtoKeys(payload) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(cleaned, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(cleaned.safe).toBe(1);

    const nested = cleaned.nested as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(nested, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(nested, 'prototype')).toBe(false);
    expect(nested.ok).toBe('yes');

    const arr = cleaned.arr as Array<Record<string, unknown>>;
    expect(Object.prototype.hasOwnProperty.call(arr[0], '__proto__')).toBe(false);
    expect(arr[0].v).toBe(2);
  });

  it('returns primitives and null unchanged', () => {
    expect(stripProtoKeys(null)).toBeNull();
    expect(stripProtoKeys(undefined)).toBeUndefined();
    expect(stripProtoKeys(42)).toBe(42);
    expect(stripProtoKeys('hi')).toBe('hi');
    expect(stripProtoKeys(true)).toBe(true);
  });

  it('throws RangeError on deeply nested arrays beyond max depth', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 2000; i++) deep = [deep];
    expect(() => stripProtoKeys(deep)).toThrow(RangeError);
  });
});
