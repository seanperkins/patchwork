import {
  INPUT_AIM_MAX_X,
  INPUT_AIM_MAX_Y,
  INPUT_AIM_MIN_X,
  INPUT_AIM_MIN_Y,
  SFX_PRESETS,
  SFX_WAVES,
} from './constants.js';
import type { CustomSfxSpec, EntityTuple, SfxPreset, SfxSpec, SfxWave } from './protocol.js';
import type { Entity, PlayerInput } from './world.js';

const PRESET_SET = new Set<string>(SFX_PRESETS);
const WAVE_SET = new Set<string>(SFX_WAVES);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function quantize(v: number): number {
  return Math.round(v * 10) / 10;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function encodeEntityTuple(e: Entity): EntityTuple {
  return [
    e.id,
    e.kind,
    quantize(e.x),
    quantize(e.y),
    quantize(e.vx),
    quantize(e.vy),
    quantize(e.r),
    quantize(e.w),
    quantize(e.h),
    e.color,
    quantize(e.angle),
    e.ttl === null ? null : quantize(e.ttl),
    e.ownerId,
    e.layerId,
    e.solid,
    e.data,
  ];
}

export function decodeEntityTuple(t: EntityTuple): Entity {
  return {
    id: t[0],
    kind: t[1],
    x: t[2],
    y: t[3],
    vx: t[4],
    vy: t[5],
    r: t[6],
    w: t[7],
    h: t[8],
    color: t[9],
    angle: t[10],
    ttl: t[11],
    ownerId: t[12],
    layerId: t[13],
    solid: t[14],
    data: t[15],
  };
}

export function clampSfxSpec(spec: SfxSpec): SfxSpec | null {
  if (typeof spec === 'string') {
    return PRESET_SET.has(spec) ? (spec as SfxPreset) : null;
  }
  if (!spec || typeof spec !== 'object') return null;

  const { freq, endFreq, duration, gain, wave } = spec as Partial<CustomSfxSpec>;
  if (typeof freq !== 'number' || !Number.isFinite(freq)) return null;
  if (endFreq !== undefined && (typeof endFreq !== 'number' || !Number.isFinite(endFreq))) {
    return null;
  }
  if (typeof duration !== 'number' || !Number.isFinite(duration)) return null;
  if (typeof gain !== 'number' || !Number.isFinite(gain) || gain <= 0) return null;
  if (typeof wave !== 'string' || !WAVE_SET.has(wave)) return null;

  const out: CustomSfxSpec = {
    freq: clamp(freq, 30, 6000),
    duration: clamp(duration, 0.02, 1.5),
    gain: clamp(gain, 0, 0.25),
    wave: wave as SfxWave,
  };
  if (endFreq !== undefined) {
    out.endFreq = clamp(endFreq, 30, 6000);
  }
  return out;
}

export function sanitizePlayerInput(raw: unknown): PlayerInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.aimX !== 'number' || !Number.isFinite(obj.aimX)) return null;
  if (typeof obj.aimY !== 'number' || !Number.isFinite(obj.aimY)) return null;
  if (typeof obj.seq !== 'number' || !Number.isFinite(obj.seq)) return null;

  return {
    up: Boolean(obj.up),
    down: Boolean(obj.down),
    left: Boolean(obj.left),
    right: Boolean(obj.right),
    jump: Boolean(obj.jump),
    action: Boolean(obj.action),
    aimX: clamp(obj.aimX, INPUT_AIM_MIN_X, INPUT_AIM_MAX_X),
    aimY: clamp(obj.aimY, INPUT_AIM_MIN_Y, INPUT_AIM_MAX_Y),
    seq: obj.seq,
  };
}

const MAX_STRIP_DEPTH = 64;

export function stripProtoKeys<T>(val: T, depth = 0): T {
  if (depth > MAX_STRIP_DEPTH) {
    throw new RangeError(`Object nesting exceeds maximum depth (${MAX_STRIP_DEPTH}).`);
  }
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => stripProtoKeys(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    out[key] = stripProtoKeys((val as Record<string, unknown>)[key], depth + 1);
  }
  return out as T;
}
