import {
  CAPS,
  INPUT_AIM_MAX_X,
  INPUT_AIM_MAX_Y,
  INPUT_AIM_MIN_X,
  INPUT_AIM_MIN_Y,
  RESPAWN_SEC,
  clampSfxSpec,
  stripProtoKeys,
  type ArenaMod,
  type BoundsMode,
  type Entity,
  type HudBadge,
  type PlayerInput,
  type PlayerMod,
  type SfxSpec,
  type ShellSimState,
  type Surface,
  type SurfaceKind,
  type TickCues,
  type World,
} from '@patchwork/shared';

export type HookCommand =
  | { cmd: 'spawn'; id: string; entity: Record<string, unknown> }
  | { cmd: 'despawn'; id: string }
  | { cmd: 'addSurface'; id: string; surface: Record<string, unknown> }
  | { cmd: 'removeSurface'; id: string }
  | { cmd: 'setArenaMod'; mod: Record<string, unknown> }
  | { cmd: 'clearArenaMod' }
  | { cmd: 'setPlayerMod'; playerId: string; mod: Record<string, unknown> }
  | { cmd: 'clearPlayerMod'; playerId?: string }
  | { cmd: 'setHud'; key: string; text: unknown; color?: unknown; align?: unknown }
  | { cmd: 'clearHud'; key: string }
  | { cmd: 'emit'; eventType: string; payload?: unknown }
  | { cmd: 'sfx'; spec: unknown }
  | { cmd: 'particles'; x: number; y: number; opts?: Record<string, unknown> }
  | { cmd: 'shake'; intensity: number; ms: number }
  | { cmd: 'banner'; text: unknown; color?: unknown }
  | { cmd: 'damage'; playerId: string; amount: number; sourceId?: string | null }
  | { cmd: 'heal'; playerId: string; amount: number }
  | { cmd: 'score'; playerId: string; delta: number };

export interface PlayerDelta {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  facing?: number;
  tags?: Record<string, unknown>;
}

export interface OwnedEntityDelta {
  id: string;
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  angle?: number;
  color?: string;
  data?: Record<string, unknown>;
}

export interface HookExecResult {
  ok: boolean;
  skipped?: boolean;
  durationMs: number;
  error?: string;
  nonFinite?: boolean;
  oomEvictedLayerId?: string;
  state?: Record<string, unknown>;
  stateChanged?: boolean;
  playerDeltas?: Record<string, PlayerDelta>;
  ownedEntityDeltas?: OwnedEntityDelta[];
  inputs?: Record<string, Partial<PlayerInput>>;
  commands: HookCommand[];
}

export interface ReconcileResult {
  ok: boolean;
  capExceeded: boolean;
  cues: TickCues;
  error?: string;
}

const MAX_VELOCITY = 2500;
const MAX_GRAVITY = 3000;
const MAX_SFX_PER_TICK = 8;
const MAX_PARTICLES_PER_TICK = 6;
const MAX_DAMAGE_PER_CALL = 50;
const MAX_DAMAGE_PER_SEC = 80;
const MAX_HEAL_PER_CALL = 50;
const MAX_HEAL_PER_SEC = 80;
const MAX_SCORE_PER_CALL = 10;
const MAX_SCORE_PER_SEC = 10;
const BANNER_COOLDOWN_SEC = 2;

const SURFACE_KINDS = new Set<SurfaceKind>(['solid', 'bounce', 'hazard', 'zone']);
const BOUNDS_MODES = new Set<BoundsMode>(['clamp', 'wrap', 'bounce']);
const HUD_ALIGNS = new Set<HudBadge['align']>(['top', 'left', 'right']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function getOwnPlayer(world: World, playerId: string) {
  if (!isSafeKey(playerId) || !Object.hasOwn(world.players, playerId)) return undefined;
  return world.players[playerId];
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function pushEvent(world: World, type: string, payload: Record<string, unknown>): void {
  if (world.events.length < CAPS.MAX_EVENTS_PER_TICK) {
    world.events.push({ type, payload });
  }
}

export function emptyTickCues(): TickCues {
  return { sfx: [], particles: [], banners: [] };
}

export function mergeTickCues(target: TickCues, incoming: TickCues): void {
  for (const s of incoming.sfx) {
    if (target.sfx.length < MAX_SFX_PER_TICK) target.sfx.push(s);
  }
  for (const p of incoming.particles) {
    if (target.particles.length < MAX_PARTICLES_PER_TICK) target.particles.push(p);
  }
  if (incoming.shake) {
    if (!target.shake) {
      target.shake = { ...incoming.shake };
    } else {
      target.shake.intensity = Math.max(target.shake.intensity, incoming.shake.intensity);
      target.shake.ms = Math.max(target.shake.ms, incoming.shake.ms);
    }
  }
  for (const b of incoming.banners) {
    target.banners.push(b);
  }
  if (incoming.dropFlash) {
    target.dropFlash = true;
  }
}

export function applyLayerDamage(
  world: World,
  shellState: ShellSimState,
  layerId: string,
  playerId: string,
  amount: number,
  sourceId?: string | null,
): number {
  const player = getOwnPlayer(world, playerId);
  if (!player || !player.alive || player.invulnTimer > 0) return 0;
  if (!isSafeKey(layerId) || !isFiniteNum(amount) || amount <= 0) return 0;

  const clamped = Math.min(amount, MAX_DAMAGE_PER_CALL);
  const layerBuckets = Object.hasOwn(shellState.damageBuckets, layerId)
    ? shellState.damageBuckets[layerId]
    : (shellState.damageBuckets[layerId] = Object.create(null));
  let bucket = Object.hasOwn(layerBuckets, playerId) ? layerBuckets[playerId] : undefined;
  if (!bucket || world.time - bucket.windowStart >= 1.0) {
    bucket = { windowStart: world.time, total: 0 };
    layerBuckets[playerId] = bucket;
  }

  const remaining = Math.max(0, MAX_DAMAGE_PER_SEC - bucket.total);
  const applied = Math.min(clamped, remaining);
  if (applied <= 0) return 0;

  bucket.total += applied;
  player.hp -= applied;

  if (player.hp <= 0) {
    player.hp = 0;
    player.alive = false;
    player.respawnTimer = RESPAWN_SEC;
    pushEvent(world, 'eliminated', {
      playerId: player.id,
      layerId,
      sourceId: sourceId ?? null,
    });
  }
  return applied;
}

function applyLayerHeal(
  world: World,
  shellState: ShellSimState,
  layerId: string,
  playerId: string,
  amount: number,
): number {
  const player = getOwnPlayer(world, playerId);
  if (!player || !player.alive) return 0;
  if (!isSafeKey(layerId) || !isFiniteNum(amount) || amount <= 0) return 0;

  const clamped = Math.min(amount, MAX_HEAL_PER_CALL);
  const layerBuckets = Object.hasOwn(shellState.healBuckets, layerId)
    ? shellState.healBuckets[layerId]
    : (shellState.healBuckets[layerId] = Object.create(null));
  let bucket = Object.hasOwn(layerBuckets, playerId) ? layerBuckets[playerId] : undefined;
  if (!bucket || world.time - bucket.windowStart >= 1.0) {
    bucket = { windowStart: world.time, total: 0 };
    layerBuckets[playerId] = bucket;
  }

  const remaining = Math.max(0, MAX_HEAL_PER_SEC - bucket.total);
  const applied = Math.min(clamped, remaining);
  if (applied <= 0) return 0;

  bucket.total += applied;
  player.hp = Math.min(player.maxHp, player.hp + applied);
  return applied;
}

function applyLayerScore(
  world: World,
  shellState: ShellSimState,
  layerId: string,
  playerId: string,
  delta: number,
): number {
  const player = getOwnPlayer(world, playerId);
  if (!player) return 0;
  if (!isSafeKey(layerId) || !isFiniteNum(delta) || delta === 0) return 0;

  const clamped = clamp(delta, -MAX_SCORE_PER_CALL, MAX_SCORE_PER_CALL);
  const layerBuckets = Object.hasOwn(shellState.scoreBuckets, layerId)
    ? shellState.scoreBuckets[layerId]
    : (shellState.scoreBuckets[layerId] = Object.create(null));
  let bucket = Object.hasOwn(layerBuckets, playerId) ? layerBuckets[playerId] : undefined;
  if (!bucket || world.time - bucket.windowStart >= 1.0) {
    bucket = { windowStart: world.time, total: 0 };
    layerBuckets[playerId] = bucket;
  }

  const nextTotal = clamp(bucket.total + clamped, -MAX_SCORE_PER_SEC, MAX_SCORE_PER_SEC);
  const applied = nextTotal - bucket.total;
  if (applied === 0) return 0;

  bucket.total = nextTotal;
  player.score += applied;
  pushEvent(world, 'scored', {
    playerId: player.id,
    delta: applied,
    layerId,
  });
  return applied;
}

const SEED_DEFAULT_BG: Record<World['arena']['seedType'], string> = {
  arena: '#101624',
  platformer: '#131d2f',
  toybox: '#1b1628',
};

function syncArenaBgFromMods(world: World, shellState: ShellSimState): void {
  let bg = SEED_DEFAULT_BG[world.arena.seedType] ?? '#101624';
  for (const mod of Object.values(shellState.layerMods.arenaMods)) {
    if (typeof mod.bg === 'string' && mod.bg.length > 0) {
      bg = mod.bg;
    }
  }
  world.arena.bg = bg;
}

export function purgeLayerFromWorld(
  world: World,
  shellState: ShellSimState,
  layerId: string,
): void {
  world.entities = world.entities.filter((e) => e.layerId !== layerId);
  world.surfaces = world.surfaces.filter((s) => s.layerId !== layerId);
  world.hud = world.hud.filter((h) => h.layerId !== layerId);
  delete world.state[layerId];
  delete shellState.layerMods.arenaMods[layerId];
  delete shellState.layerMods.playerMods[layerId];
  delete shellState.scoreBuckets[layerId];
  delete shellState.damageBuckets[layerId];
  delete shellState.healBuckets[layerId];
  delete shellState.bannerCooldown[layerId];
  syncArenaBgFromMods(world, shellState);
}

function validateAndSanitizeOptionalNumber(
  val: unknown,
  fallback: number,
  label: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (val === undefined) return { ok: true, value: fallback };
  if (!isFiniteNum(val)) return { ok: false, error: `Non-finite number for ${label}` };
  return { ok: true, value: val };
}

export function reconcileHookResult(
  world: World,
  shellState: ShellSimState,
  layerId: string,
  result: HookExecResult,
  _preFlightMode: boolean,
  tickInputs?: Record<string, PlayerInput>,
  sharedCues?: TickCues,
): ReconcileResult {
  const cues = emptyTickCues();
  if (!result.ok) {
    return { ok: false, capExceeded: false, cues, error: result.error ?? 'Hook failed' };
  }
  if (result.nonFinite) {
    return {
      ok: false,
      capExceeded: false,
      cues,
      error: result.error ?? 'Non-finite number emitted by layer hook',
    };
  }
  if (result.skipped) {
    return { ok: true, capExceeded: false, cues };
  }

  // Phase A: Validate & sanitize all inputs before mutating world/shellState (atomic rejection on bad data)
  let sanitizedState: Record<string, unknown> | undefined;
  const sanitizedPlayerTags = new Map<string, Record<string, unknown>>();
  const sanitizedEntityData = new Map<string, Record<string, unknown>>();
  const sanitizedCommands: Array<{ cmd: HookCommand; extra?: unknown }> = [];

  try {
    if (result.stateChanged && result.state !== undefined) {
      if (!isPlainObject(result.state)) {
        return { ok: false, capExceeded: false, cues, error: 'api.state must be a plain object' };
      }
      sanitizedState = stripProtoKeys(result.state);
      const stateBytes = Buffer.byteLength(JSON.stringify(sanitizedState), 'utf8');
      if (stateBytes > CAPS.MAX_LAYER_STATE_BYTES) {
        return {
          ok: false,
          capExceeded: true,
          cues,
          error: `api.state exceeds ${CAPS.MAX_LAYER_STATE_BYTES} bytes (${stateBytes})`,
        };
      }
    }

    if (result.playerDeltas) {
      for (const [pid, delta] of Object.entries(result.playerDeltas)) {
        if (!getOwnPlayer(world, pid) || !delta) continue;
        if (delta.x !== undefined && !isFiniteNum(delta.x)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite player.x for ${pid}` };
        }
        if (delta.y !== undefined && !isFiniteNum(delta.y)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite player.y for ${pid}` };
        }
        if (delta.vx !== undefined && !isFiniteNum(delta.vx)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite player.vx for ${pid}` };
        }
        if (delta.vy !== undefined && !isFiniteNum(delta.vy)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite player.vy for ${pid}` };
        }
        if (delta.facing !== undefined && !isFiniteNum(delta.facing)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite player.facing for ${pid}` };
        }
        if (delta.tags !== undefined) {
          if (!isPlainObject(delta.tags)) {
            return { ok: false, capExceeded: false, cues, error: `player.tags must be an object` };
          }
          const cleanTags = stripProtoKeys(delta.tags);
          const tagBytes = Buffer.byteLength(JSON.stringify(cleanTags), 'utf8');
          if (tagBytes > CAPS.MAX_PLAYER_TAGS_BYTES) {
            return {
              ok: false,
              capExceeded: true,
              cues,
              error: `player.tags exceeds ${CAPS.MAX_PLAYER_TAGS_BYTES} bytes`,
            };
          }
          sanitizedPlayerTags.set(pid, cleanTags);
        }
      }
    }

    if (result.ownedEntityDeltas) {
      for (const delta of result.ownedEntityDeltas) {
        if (delta.x !== undefined && !isFiniteNum(delta.x)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite entity.x` };
        }
        if (delta.y !== undefined && !isFiniteNum(delta.y)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite entity.y` };
        }
        if (delta.vx !== undefined && !isFiniteNum(delta.vx)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite entity.vx` };
        }
        if (delta.vy !== undefined && !isFiniteNum(delta.vy)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite entity.vy` };
        }
        if (delta.angle !== undefined && !isFiniteNum(delta.angle)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite entity.angle` };
        }
        if (delta.data !== undefined) {
          if (!isPlainObject(delta.data)) {
            return { ok: false, capExceeded: false, cues, error: `entity.data must be an object` };
          }
          sanitizedEntityData.set(delta.id, stripProtoKeys(delta.data));
        }
      }
    }

    if (result.inputs && tickInputs) {
      for (const [pid, edit] of Object.entries(result.inputs)) {
        if (!isSafeKey(pid) || !Object.hasOwn(tickInputs, pid) || !edit) continue;
        if (edit.aimX !== undefined && !isFiniteNum(edit.aimX)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite inputs.aimX` };
        }
        if (edit.aimY !== undefined && !isFiniteNum(edit.aimY)) {
          return { ok: false, capExceeded: false, cues, error: `Non-finite inputs.aimY` };
        }
      }
    }

    for (const cmd of result.commands) {
      switch (cmd.cmd) {
        case 'spawn': {
          const e = cmd.entity;
          if (!isPlainObject(e)) {
            return { ok: false, capExceeded: false, cues, error: 'api.spawn expects an object' };
          }
          const x = validateAndSanitizeOptionalNumber(e.x, 0, 'spawn.x');
          const y = validateAndSanitizeOptionalNumber(e.y, 0, 'spawn.y');
          const vx = validateAndSanitizeOptionalNumber(e.vx, 0, 'spawn.vx');
          const vy = validateAndSanitizeOptionalNumber(e.vy, 0, 'spawn.vy');
          const r = validateAndSanitizeOptionalNumber(e.r, 0, 'spawn.r');
          const w = validateAndSanitizeOptionalNumber(e.w, 0, 'spawn.w');
          const h = validateAndSanitizeOptionalNumber(e.h, 0, 'spawn.h');
          const angle = validateAndSanitizeOptionalNumber(e.angle, 0, 'spawn.angle');
          for (const check of [x, y, vx, vy, r, w, h, angle]) {
            if (!check.ok) return { ok: false, capExceeded: false, cues, error: check.error };
          }
          let ttl: number | null = null;
          if (e.ttl !== undefined && e.ttl !== null) {
            if (!isFiniteNum(e.ttl)) {
              return { ok: false, capExceeded: false, cues, error: 'Non-finite spawn.ttl' };
            }
            ttl = e.ttl;
          }
          const data = isPlainObject(e.data) ? stripProtoKeys(e.data) : {};
          const built: Entity = {
            id: String(cmd.id),
            kind: typeof e.kind === 'string' ? e.kind.slice(0, 40) : 'entity',
            x: (x as { value: number }).value,
            y: (y as { value: number }).value,
            vx: clamp((vx as { value: number }).value, -MAX_VELOCITY, MAX_VELOCITY),
            vy: clamp((vy as { value: number }).value, -MAX_VELOCITY, MAX_VELOCITY),
            r: Math.max(0, (r as { value: number }).value),
            w: Math.max(0, (w as { value: number }).value),
            h: Math.max(0, (h as { value: number }).value),
            color: typeof e.color === 'string' ? e.color.slice(0, 64) : '#ffffff',
            angle: (angle as { value: number }).value,
            ttl,
            ownerId: typeof e.ownerId === 'string' ? e.ownerId : null,
            layerId,
            solid: Boolean(e.solid),
            data,
          };
          sanitizedCommands.push({ cmd, extra: built });
          break;
        }
        case 'addSurface': {
          const s = cmd.surface;
          if (!isPlainObject(s)) {
            return { ok: false, capExceeded: false, cues, error: 'api.addSurface expects an object' };
          }
          const x = validateAndSanitizeOptionalNumber(s.x, 0, 'surface.x');
          const y = validateAndSanitizeOptionalNumber(s.y, 0, 'surface.y');
          const w = validateAndSanitizeOptionalNumber(s.w, 0, 'surface.w');
          const h = validateAndSanitizeOptionalNumber(s.h, 0, 'surface.h');
          for (const check of [x, y, w, h]) {
            if (!check.ok) return { ok: false, capExceeded: false, cues, error: check.error };
          }
          const rawKind = typeof s.kind === 'string' && SURFACE_KINDS.has(s.kind as SurfaceKind)
            ? (s.kind as SurfaceKind)
            : 'solid';
          const data = isPlainObject(s.data) ? stripProtoKeys(s.data) : {};
          const built: Surface = {
            id: String(cmd.id),
            x: (x as { value: number }).value,
            y: (y as { value: number }).value,
            w: Math.max(0, (w as { value: number }).value),
            h: Math.max(0, (h as { value: number }).value),
            kind: rawKind,
            color: typeof s.color === 'string' ? s.color.slice(0, 64) : '#64748b',
            layerId,
            data,
          };
          sanitizedCommands.push({ cmd, extra: built });
          break;
        }
        case 'setArenaMod': {
          if (!isPlainObject(cmd.mod)) {
            return { ok: false, capExceeded: false, cues, error: 'setArenaMod expects an object' };
          }
          const mod: ArenaMod = {};
          if (cmd.mod.gravity !== undefined) {
            if (!isFiniteNum(cmd.mod.gravity)) {
              return { ok: false, capExceeded: false, cues, error: 'Non-finite arenaMod.gravity' };
            }
            mod.gravity = clamp(cmd.mod.gravity, -MAX_GRAVITY, MAX_GRAVITY);
          }
          if (cmd.mod.drag !== undefined) {
            if (!isFiniteNum(cmd.mod.drag)) {
              return { ok: false, capExceeded: false, cues, error: 'Non-finite arenaMod.drag' };
            }
            mod.drag = clamp(cmd.mod.drag, 0.5, 1);
          }
          if (typeof cmd.mod.bg === 'string') {
            mod.bg = cmd.mod.bg.slice(0, 64);
          }
          if (typeof cmd.mod.bounds === 'string' && BOUNDS_MODES.has(cmd.mod.bounds as BoundsMode)) {
            mod.bounds = cmd.mod.bounds as BoundsMode;
          }
          sanitizedCommands.push({ cmd, extra: mod });
          break;
        }
        case 'setPlayerMod': {
          if (!isPlainObject(cmd.mod)) {
            return { ok: false, capExceeded: false, cues, error: 'setPlayerMod expects an object' };
          }
          const mod: PlayerMod = {};
          if (cmd.mod.speedMult !== undefined) {
            if (!isFiniteNum(cmd.mod.speedMult)) {
              return { ok: false, capExceeded: false, cues, error: 'Non-finite playerMod.speedMult' };
            }
            mod.speedMult = clamp(cmd.mod.speedMult, 0, 3);
          }
          if (cmd.mod.radiusMult !== undefined) {
            if (!isFiniteNum(cmd.mod.radiusMult)) {
              return { ok: false, capExceeded: false, cues, error: 'Non-finite playerMod.radiusMult' };
            }
            mod.radiusMult = clamp(cmd.mod.radiusMult, 0.4, 2.5);
          }
          if (cmd.mod.customMovement !== undefined) {
            mod.customMovement = Boolean(cmd.mod.customMovement);
          }
          sanitizedCommands.push({ cmd, extra: mod });
          break;
        }
        case 'emit': {
          const payload = isPlainObject(cmd.payload) ? stripProtoKeys(cmd.payload) : {};
          sanitizedCommands.push({ cmd, extra: payload });
          break;
        }
        case 'particles': {
          if (!isFiniteNum(cmd.x) || !isFiniteNum(cmd.y)) {
            return { ok: false, capExceeded: false, cues, error: 'Non-finite particles coordinates' };
          }
          const opts = isPlainObject(cmd.opts) ? cmd.opts : {};
          const count = validateAndSanitizeOptionalNumber(opts.count, 10, 'particles.count');
          const speed = validateAndSanitizeOptionalNumber(opts.speed, 160, 'particles.speed');
          const spread = validateAndSanitizeOptionalNumber(opts.spread, Math.PI * 2, 'particles.spread');
          const size = validateAndSanitizeOptionalNumber(opts.size, 4, 'particles.size');
          const life = validateAndSanitizeOptionalNumber(opts.life, 0.5, 'particles.life');
          for (const check of [count, speed, spread, size, life]) {
            if (!check.ok) return { ok: false, capExceeded: false, cues, error: check.error };
          }
          sanitizedCommands.push({
            cmd,
            extra: {
              x: cmd.x,
              y: cmd.y,
              color: typeof opts.color === 'string' ? opts.color.slice(0, 64) : '#ffffff',
              count: Math.floor(clamp((count as { value: number }).value, 1, 30)),
              speed: clamp((speed as { value: number }).value, 0, 1500),
              spread: clamp((spread as { value: number }).value, 0, Math.PI * 2),
              size: clamp((size as { value: number }).value, 1, 40),
              life: clamp((life as { value: number }).value, 0.05, 3),
            },
          });
          break;
        }
        case 'shake': {
          if (!isFiniteNum(cmd.intensity) || !isFiniteNum(cmd.ms)) {
            return { ok: false, capExceeded: false, cues, error: 'Non-finite shake arguments' };
          }
          sanitizedCommands.push({ cmd });
          break;
        }
        case 'damage': {
          if (!isFiniteNum(cmd.amount)) {
            return { ok: false, capExceeded: false, cues, error: 'Non-finite api.damage amount' };
          }
          sanitizedCommands.push({ cmd });
          break;
        }
        case 'heal': {
          if (!isFiniteNum(cmd.amount)) {
            return { ok: false, capExceeded: false, cues, error: 'Non-finite api.heal amount' };
          }
          sanitizedCommands.push({ cmd });
          break;
        }
        case 'score': {
          if (!isFiniteNum(cmd.delta)) {
            return { ok: false, capExceeded: false, cues, error: 'Non-finite api.score delta' };
          }
          sanitizedCommands.push({ cmd });
          break;
        }
        default: {
          sanitizedCommands.push({ cmd });
          break;
        }
      }
    }
  } catch (err) {
    if (err instanceof RangeError) {
      return { ok: false, capExceeded: false, cues, error: err.message };
    }
    return {
      ok: false,
      capExceeded: false,
      cues,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Phase B: Apply validated mutations (with rollback check for 64 KB world cap when needed)
  let capExceeded = false;
  let mutatedWorldSize = false;

  const prevState = world.state[layerId];
  const prevEntitiesLen = world.entities.length;
  const prevSurfacesLen = world.surfaces.length;
  const prevHudLen = world.hud.length;
  const prevTags = new Map<string, Record<string, unknown>>();
  for (const pid of sanitizedPlayerTags.keys()) {
    const p = getOwnPlayer(world, pid);
    if (p) prevTags.set(pid, p.tags);
  }

  if (sanitizedState !== undefined) {
    world.state[layerId] = sanitizedState;
    mutatedWorldSize = true;
  }

  if (result.playerDeltas) {
    for (const [pid, delta] of Object.entries(result.playerDeltas)) {
      const p = getOwnPlayer(world, pid);
      if (!p || !delta) continue;
      if (delta.x !== undefined) p.x = clamp(delta.x, 0, world.arena.width);
      if (delta.y !== undefined) p.y = clamp(delta.y, 0, world.arena.height);
      if (delta.vx !== undefined) p.vx = clamp(delta.vx, -MAX_VELOCITY, MAX_VELOCITY);
      if (delta.vy !== undefined) p.vy = clamp(delta.vy, -MAX_VELOCITY, MAX_VELOCITY);
      if (delta.facing !== undefined) p.facing = delta.facing;
      const cleanTags = sanitizedPlayerTags.get(pid);
      if (cleanTags !== undefined) {
        p.tags = cleanTags;
        mutatedWorldSize = true;
      }
    }
  }

  if (result.ownedEntityDeltas && result.ownedEntityDeltas.length > 0) {
    const ownedById = new Map<string, Entity>();
    for (const e of world.entities) {
      if (e.layerId === layerId) ownedById.set(e.id, e);
    }
    for (const delta of result.ownedEntityDeltas) {
      const e = ownedById.get(delta.id);
      if (!e) continue;
      if (delta.x !== undefined) e.x = delta.x;
      if (delta.y !== undefined) e.y = delta.y;
      if (delta.vx !== undefined) e.vx = clamp(delta.vx, -MAX_VELOCITY, MAX_VELOCITY);
      if (delta.vy !== undefined) e.vy = clamp(delta.vy, -MAX_VELOCITY, MAX_VELOCITY);
      if (delta.angle !== undefined) e.angle = delta.angle;
      if (typeof delta.color === 'string') e.color = delta.color.slice(0, 64);
      const cleanData = sanitizedEntityData.get(delta.id);
      if (cleanData !== undefined) {
        e.data = cleanData;
        mutatedWorldSize = true;
      }
    }
  }

  if (result.inputs && tickInputs) {
    for (const [pid, edit] of Object.entries(result.inputs)) {
      if (!isSafeKey(pid) || !Object.hasOwn(tickInputs, pid) || !edit) continue;
      const target = tickInputs[pid];
      if (edit.up !== undefined) target.up = Boolean(edit.up);
      if (edit.down !== undefined) target.down = Boolean(edit.down);
      if (edit.left !== undefined) target.left = Boolean(edit.left);
      if (edit.right !== undefined) target.right = Boolean(edit.right);
      if (edit.jump !== undefined) target.jump = Boolean(edit.jump);
      if (edit.action !== undefined) target.action = Boolean(edit.action);
      if (edit.aimX !== undefined) target.aimX = clamp(edit.aimX, INPUT_AIM_MIN_X, INPUT_AIM_MAX_X);
      if (edit.aimY !== undefined) target.aimY = clamp(edit.aimY, INPUT_AIM_MIN_Y, INPUT_AIM_MAX_Y);
    }
  }

  for (const item of sanitizedCommands) {
    const { cmd, extra } = item;
    switch (cmd.cmd) {
      case 'spawn': {
        if (world.entities.length >= CAPS.MAX_ENTITIES) {
          capExceeded = true;
        } else {
          world.entities.push(extra as Entity);
          mutatedWorldSize = true;
        }
        break;
      }
      case 'despawn': {
        const idx = world.entities.findIndex((e) => e.id === cmd.id);
        if (idx >= 0) world.entities.splice(idx, 1);
        break;
      }
      case 'addSurface': {
        if (world.surfaces.length >= CAPS.MAX_SURFACES) {
          capExceeded = true;
        } else {
          world.surfaces.push(extra as Surface);
          mutatedWorldSize = true;
        }
        break;
      }
      case 'removeSurface': {
        const idx = world.surfaces.findIndex((s) => s.id === cmd.id);
        if (idx >= 0) world.surfaces.splice(idx, 1);
        break;
      }
      case 'setArenaMod': {
        const existing = shellState.layerMods.arenaMods[layerId] ?? {};
        shellState.layerMods.arenaMods[layerId] = { ...existing, ...(extra as ArenaMod) };
        syncArenaBgFromMods(world, shellState);
        break;
      }
      case 'clearArenaMod': {
        delete shellState.layerMods.arenaMods[layerId];
        syncArenaBgFromMods(world, shellState);
        break;
      }
      case 'setPlayerMod': {
        if (getOwnPlayer(world, cmd.playerId) && isSafeKey(layerId)) {
          const layerMap = Object.hasOwn(shellState.layerMods.playerMods, layerId)
            ? shellState.layerMods.playerMods[layerId]
            : (shellState.layerMods.playerMods[layerId] = Object.create(null));
          const existing = Object.hasOwn(layerMap, cmd.playerId) ? layerMap[cmd.playerId] : {};
          layerMap[cmd.playerId] = { ...existing, ...(extra as PlayerMod) };
        }
        break;
      }
      case 'clearPlayerMod': {
        if (cmd.playerId) {
          if (isSafeKey(cmd.playerId) && Object.hasOwn(shellState.layerMods.playerMods, layerId)) {
            delete shellState.layerMods.playerMods[layerId][cmd.playerId];
          }
        } else if (isSafeKey(layerId)) {
          delete shellState.layerMods.playerMods[layerId];
        }
        break;
      }
      case 'setHud': {
        const badgeId = `${layerId}:${String(cmd.key).slice(0, 32)}`;
        const text = String(cmd.text ?? '').slice(0, 80);
        const color = typeof cmd.color === 'string' ? cmd.color.slice(0, 64) : '#ffffff';
        const align: HudBadge['align'] =
          typeof cmd.align === 'string' && HUD_ALIGNS.has(cmd.align as HudBadge['align'])
            ? (cmd.align as HudBadge['align'])
            : 'top';
        const existingIdx = world.hud.findIndex((h) => h.id === badgeId);
        if (existingIdx >= 0) {
          world.hud[existingIdx] = { id: badgeId, layerId, text, color, align };
        } else {
          const layerCount = world.hud.filter((h) => h.layerId === layerId).length;
          if (layerCount < CAPS.MAX_HUD_PER_LAYER) {
            world.hud.push({ id: badgeId, layerId, text, color, align });
            if (world.hud.length > CAPS.MAX_HUD) {
              world.hud.shift();
            }
            mutatedWorldSize = true;
          }
        }
        break;
      }
      case 'clearHud': {
        const badgeId = `${layerId}:${String(cmd.key).slice(0, 32)}`;
        world.hud = world.hud.filter((h) => h.id !== badgeId);
        break;
      }
      case 'emit': {
        pushEvent(world, String(cmd.eventType).slice(0, 64), extra as Record<string, unknown>);
        break;
      }
      case 'sfx': {
        const totalSfx = (sharedCues?.sfx.length ?? 0) + cues.sfx.length;
        if (totalSfx < MAX_SFX_PER_TICK) {
          const valid = clampSfxSpec(cmd.spec as SfxSpec);
          if (valid !== null) cues.sfx.push(valid);
        }
        break;
      }
      case 'particles': {
        const totalBursts = (sharedCues?.particles.length ?? 0) + cues.particles.length;
        if (totalBursts < MAX_PARTICLES_PER_TICK) {
          cues.particles.push(extra as TickCues['particles'][number]);
        }
        break;
      }
      case 'shake': {
        const intensity = clamp(cmd.intensity, 0, 25);
        const ms = clamp(cmd.ms, 0, 1000);
        if (!cues.shake) {
          cues.shake = { intensity, ms };
        } else {
          cues.shake.intensity = Math.max(cues.shake.intensity, intensity);
          cues.shake.ms = Math.max(cues.shake.ms, ms);
        }
        break;
      }
      case 'banner': {
        const lastTime = shellState.bannerCooldown[layerId];
        if (lastTime === undefined || world.time - lastTime >= BANNER_COOLDOWN_SEC) {
          shellState.bannerCooldown[layerId] = world.time;
          cues.banners.push({
            text: String(cmd.text ?? '').slice(0, 100),
            color: typeof cmd.color === 'string' ? cmd.color.slice(0, 64) : undefined,
          });
        }
        break;
      }
      case 'damage': {
        applyLayerDamage(world, shellState, layerId, cmd.playerId, cmd.amount, cmd.sourceId);
        break;
      }
      case 'heal': {
        applyLayerHeal(world, shellState, layerId, cmd.playerId, cmd.amount);
        break;
      }
      case 'score': {
        applyLayerScore(world, shellState, layerId, cmd.playerId, cmd.delta);
        break;
      }
    }
  }

  if (mutatedWorldSize) {
    const worldBytes = Buffer.byteLength(JSON.stringify(world), 'utf8');
    if (worldBytes > CAPS.MAX_WORLD_BYTES) {
      // Roll back state/tags/collection additions from this hook
      if (prevState === undefined) delete world.state[layerId];
      else world.state[layerId] = prevState;
      for (const [pid, oldTags] of prevTags.entries()) {
        if (world.players[pid]) world.players[pid].tags = oldTags;
      }
      world.entities.length = Math.min(world.entities.length, prevEntitiesLen);
      world.surfaces.length = Math.min(world.surfaces.length, prevSurfacesLen);
      world.hud.length = Math.min(world.hud.length, prevHudLen);
      return {
        ok: false,
        capExceeded: true,
        cues: emptyTickCues(),
        error: `Serialized world exceeds ${CAPS.MAX_WORLD_BYTES} bytes (${worldBytes})`,
      };
    }
  }

  if (sharedCues) {
    mergeTickCues(sharedCues, cues);
  }

  return { ok: true, capExceeded, cues };
}
