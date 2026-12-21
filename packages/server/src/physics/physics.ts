import {
  CAPS,
  COYOTE_TICKS,
  DASH_COOLDOWN_SEC,
  HAZARD_DPS,
  INVULN_SEC,
  MAX_FALL_SPEED,
  type BoundsMode,
  type Entity,
  type Player,
  type PlayerInput,
  type ShellSimState,
  type Surface,
  type World,
} from '@patchwork/shared';
import { getSeedSpawnPoint } from './seeds.js';

const ARENA_ACCEL = 2200;
const ARENA_DASH_IMPULSE = 680;
const PLATFORM_ACCEL = 2600;
const PLATFORM_JUMP_SPEED = 590;
const TOYBOX_JUMP_SPEED = 420;
const PUNT_RADIUS = 140;
const PUNT_IMPULSE = 520;
const PLAYER_BUMP_IMPULSE = 260;

interface EffectiveArena {
  gravity: number;
  drag: number;
  bounds: BoundsMode;
}

interface EffectivePlayerMod {
  speedMult: number;
  radiusMult: number;
  customMovement: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function pushEvent(world: World, type: string, payload: Record<string, unknown>): void {
  if (world.events.length < CAPS.MAX_EVENTS_PER_TICK) {
    world.events.push({ type, payload });
  }
}

function computeEffectiveArena(world: World, shellState: ShellSimState): EffectiveArena {
  let gravity = world.arena.gravity;
  let drag = world.arena.drag;
  let bounds = world.arena.bounds;

  for (const mod of Object.values(shellState.layerMods.arenaMods)) {
    if (typeof mod.gravity === 'number' && Number.isFinite(mod.gravity)) {
      gravity = mod.gravity;
    }
    if (typeof mod.drag === 'number' && Number.isFinite(mod.drag)) {
      drag = clamp(mod.drag, 0, 1);
    }
    if (mod.bounds === 'clamp' || mod.bounds === 'wrap' || mod.bounds === 'bounce') {
      bounds = mod.bounds;
    }
  }

  return { gravity, drag, bounds };
}

function computeEffectivePlayerMod(shellState: ShellSimState, playerId: string): EffectivePlayerMod {
  let speedMult = 1;
  let radiusMult = 1;
  let customMovement = false;

  for (const layerMap of Object.values(shellState.layerMods.playerMods)) {
    const mod = layerMap[playerId];
    if (!mod) continue;
    if (typeof mod.speedMult === 'number' && Number.isFinite(mod.speedMult)) {
      speedMult = clamp(mod.speedMult, 0, 3);
    }
    if (typeof mod.radiusMult === 'number' && Number.isFinite(mod.radiusMult)) {
      radiusMult = clamp(mod.radiusMult, 0.4, 2.5);
    }
    if (mod.customMovement === true) {
      customMovement = true;
    }
  }

  return { speedMult, radiusMult, customMovement };
}

function applyBoundsToBody(
  body: { x: number; y: number; vx: number; vy: number },
  halfW: number,
  halfH: number,
  width: number,
  height: number,
  bounds: BoundsMode,
  restitution: number,
): { hitBottom: boolean } {
  let hitBottom = false;

  if (bounds === 'wrap') {
    if (body.x < -halfW) body.x += width + halfW * 2;
    else if (body.x > width + halfW) body.x -= width + halfW * 2;
    if (body.y < -halfH) body.y += height + halfH * 2;
    else if (body.y > height + halfH) body.y -= height + halfH * 2;
    return { hitBottom };
  }

  if (bounds === 'bounce') {
    if (body.x < halfW) {
      body.x = halfW;
      body.vx = Math.abs(body.vx) * restitution;
    } else if (body.x > width - halfW) {
      body.x = width - halfW;
      body.vx = -Math.abs(body.vx) * restitution;
    }
    if (body.y < halfH) {
      body.y = halfH;
      body.vy = Math.abs(body.vy) * restitution;
    } else if (body.y > height - halfH) {
      body.y = height - halfH;
      if (Math.abs(body.vy) < 40) body.vy = 0;
      else body.vy = -Math.abs(body.vy) * restitution;
      hitBottom = true;
    }
    return { hitBottom };
  }

  // clamp
  if (body.x < halfW) {
    body.x = halfW;
    if (body.vx < 0) body.vx = 0;
  } else if (body.x > width - halfW) {
    body.x = width - halfW;
    if (body.vx > 0) body.vx = 0;
  }
  if (body.y < halfH) {
    body.y = halfH;
    if (body.vy < 0) body.vy = 0;
  } else if (body.y > height - halfH) {
    body.y = height - halfH;
    if (body.vy > 0) body.vy = 0;
    hitBottom = true;
  }
  return { hitBottom };
}

function resolvePlayerSurface(
  world: World,
  p: Player,
  r: number,
  surface: Surface,
  dt: number,
  recordDamage: (layerId: string, playerId: string, amt: number) => void,
): void {
  const closestX = clamp(p.x, surface.x, surface.x + surface.w);
  const closestY = clamp(p.y, surface.y, surface.y + surface.h);
  const dx = p.x - closestX;
  const dy = p.y - closestY;
  const distSq = dx * dx + dy * dy;

  if (distSq >= r * r) return;

  if (surface.kind === 'hazard') {
    recordDamage(surface.layerId, p.id, HAZARD_DPS * dt);
    return;
  }
  if (surface.kind === 'zone') {
    return;
  }

  let nx = 0;
  let ny = 0;
  let overlap = 0;

  if (distSq > 1e-6) {
    const dist = Math.sqrt(distSq);
    nx = dx / dist;
    ny = dy / dist;
    overlap = r - dist;
  } else {
    // Player center is inside the surface rectangle; pick shallowest exit axis.
    const leftPen = p.x - surface.x;
    const rightPen = surface.x + surface.w - p.x;
    const topPen = p.y - surface.y;
    const bottomPen = surface.y + surface.h - p.y;
    const minPen = Math.min(leftPen, rightPen, topPen, bottomPen);
    if (minPen === topPen) {
      ny = -1;
      overlap = topPen + r;
    } else if (minPen === bottomPen) {
      ny = 1;
      overlap = bottomPen + r;
    } else if (minPen === leftPen) {
      nx = -1;
      overlap = leftPen + r;
    } else {
      nx = 1;
      overlap = rightPen + r;
    }
  }

  p.x += nx * overlap;
  p.y += ny * overlap;

  const vn = p.vx * nx + p.vy * ny;
  if (surface.kind === 'solid') {
    if (vn < 0) {
      p.vx -= vn * nx;
      p.vy -= vn * ny;
    }
    if (ny < -0.5) p.grounded = true;
    return;
  }

  // bounce
  const isPlatformPad = world.arena.seedType === 'platformer' && ny < -0.5;
  const targetSpeed = isPlatformPad ? Math.max(Math.abs(vn) * 1.25, 620) : Math.max(Math.abs(vn) * 1.15, 280);
  if (vn < 0) {
    p.vx += (targetSpeed - vn) * nx;
    p.vy += (targetSpeed - vn) * ny;
  } else {
    p.vx += targetSpeed * nx * 0.5;
    p.vy += targetSpeed * ny * 0.5;
  }
  pushEvent(world, 'surface_hit', {
    playerId: p.id,
    surfaceId: surface.id,
    kind: surface.kind,
  });
}

function resolvePlayerEntityCollision(p: Player, pr: number, e: Entity): void {
  if (!e.solid) return;
  if (e.r > 0) {
    const dx = e.x - p.x;
    const dy = e.y - p.y;
    const minDist = pr + e.r;
    const distSq = dx * dx + dy * dy;
    if (distSq >= minDist * minDist) return;
    const dist = distSq > 1e-6 ? Math.sqrt(distSq) : 1;
    const nx = distSq > 1e-6 ? dx / dist : 1;
    const ny = distSq > 1e-6 ? dy / dist : 0;
    const overlap = minDist - dist;
    e.x += nx * overlap * 0.7;
    e.y += ny * overlap * 0.7;
    p.x -= nx * overlap * 0.3;
    p.y -= ny * overlap * 0.3;
    const relVx = e.vx - p.vx;
    const relVy = e.vy - p.vy;
    const relVn = relVx * nx + relVy * ny;
    if (relVn < 0) {
      e.vx -= nx * relVn * 1.3;
      e.vy -= ny * relVn * 1.3;
      p.vx += nx * relVn * 0.3;
      p.vy += ny * relVn * 0.3;
    }
    return;
  }

  const hw = e.w / 2;
  const hh = e.h / 2;
  const closestX = clamp(p.x, e.x - hw, e.x + hw);
  const closestY = clamp(p.y, e.y - hh, e.y + hh);
  const dx = p.x - closestX;
  const dy = p.y - closestY;
  const distSq = dx * dx + dy * dy;
  if (distSq >= pr * pr) return;
  const dist = distSq > 1e-6 ? Math.sqrt(distSq) : 1;
  const nx = distSq > 1e-6 ? dx / dist : 0;
  const ny = distSq > 1e-6 ? dy / dist : -1;
  const overlap = pr - dist;
  e.x -= nx * overlap * 0.7;
  e.y -= ny * overlap * 0.7;
  p.x += nx * overlap * 0.3;
  p.y += ny * overlap * 0.3;
  const relVn = (p.vx - e.vx) * nx + (p.vy - e.vy) * ny;
  if (relVn < 0) {
    e.vx += nx * relVn * 1.1;
    e.vy += ny * relVn * 1.1;
  }
}

export function stepBasePhysics(
  world: World,
  shellState: ShellSimState,
  inputs: Record<string, PlayerInput>,
  dt: number,
  recordDamage: (layerId: string, playerId: string, amt: number) => void,
): void {
  const effArena = computeEffectiveArena(world, shellState);
  const applyVerticalDrag = world.arena.seedType === 'arena' && effArena.gravity === 0;
  const playerList = Object.values(world.players);
  const effectiveRadii = new Map<string, number>();

  for (let i = 0; i < playerList.length; i++) {
    const p = playerList[i];
    const input = inputs[p.id];

    const prevJ = shellState.prevJump[p.id] ?? false;
    const prevA = shellState.prevAction[p.id] ?? false;
    const jumpDown = Boolean(input?.jump);
    const actionDown = Boolean(input?.action);
    const jumpPressed = jumpDown && !prevJ;
    const actionPressed = actionDown && !prevA;
    shellState.prevJump[p.id] = jumpDown;
    shellState.prevAction[p.id] = actionDown;

    if (!p.alive) {
      p.respawnTimer -= dt;
      if (p.respawnTimer <= 0) {
        const spawn = getSeedSpawnPoint(world.arena.seedType, i, world.arena.width, world.arena.height);
        p.alive = true;
        p.hp = p.maxHp;
        p.invulnTimer = INVULN_SEC;
        p.respawnTimer = 0;
        p.x = spawn.x;
        p.y = spawn.y;
        p.vx = 0;
        p.vy = 0;
        p.grounded = false;
        shellState.coyoteTicks[p.id] = 0;
      }
      continue;
    }

    if (p.invulnTimer > 0) {
      p.invulnTimer = Math.max(0, p.invulnTimer - dt);
    }
    const cd = shellState.dashCooldown[p.id] ?? 0;
    if (cd > 0) {
      shellState.dashCooldown[p.id] = Math.max(0, cd - dt);
    }

    const pMod = computeEffectivePlayerMod(shellState, p.id);
    const effR = p.r * pMod.radiusMult;
    effectiveRadii.set(p.id, effR);

    if (input) {
      p.aimX = input.aimX;
      p.aimY = input.aimY;
      const aimDx = input.aimX - p.x;
      const aimDy = input.aimY - p.y;
      if (aimDx !== 0 || aimDy !== 0) {
        p.facing = Math.atan2(aimDy, aimDx);
      }
    }

    const moveX = (input?.right ? 1 : 0) - (input?.left ? 1 : 0);
    const moveY = (input?.down ? 1 : 0) - (input?.up ? 1 : 0);

    if (!pMod.customMovement) {
      if (world.arena.seedType === 'arena') {
        if (moveX !== 0 || moveY !== 0) {
          const len = Math.hypot(moveX, moveY);
          const nx = moveX / len;
          const ny = moveY / len;
          p.vx += nx * ARENA_ACCEL * pMod.speedMult * dt;
          p.vy += ny * ARENA_ACCEL * pMod.speedMult * dt;
        }
        if ((jumpPressed || actionPressed) && (shellState.dashCooldown[p.id] ?? 0) <= 0) {
          let dx = moveX;
          let dy = moveY;
          if (dx === 0 && dy === 0) {
            dx = Math.cos(p.facing);
            dy = Math.sin(p.facing);
          } else {
            const len = Math.hypot(dx, dy);
            dx /= len;
            dy /= len;
          }
          p.vx += dx * ARENA_DASH_IMPULSE * pMod.speedMult;
          p.vy += dy * ARENA_DASH_IMPULSE * pMod.speedMult;
          shellState.dashCooldown[p.id] = DASH_COOLDOWN_SEC;
          pushEvent(world, 'player_action', { playerId: p.id, action: 'dash', dx, dy });
        }
      } else if (world.arena.seedType === 'platformer') {
        p.vx += moveX * PLATFORM_ACCEL * pMod.speedMult * dt;
        const coyote = p.grounded ? COYOTE_TICKS : shellState.coyoteTicks[p.id] ?? 0;
        if (jumpPressed && coyote > 0) {
          p.vy = -PLATFORM_JUMP_SPEED;
          p.grounded = false;
          shellState.coyoteTicks[p.id] = 0;
        }
        if (actionPressed) {
          pushEvent(world, 'player_action', { playerId: p.id, action: 'primary' });
        }
      } else {
        // toybox
        p.vx += moveX * PLATFORM_ACCEL * 0.85 * pMod.speedMult * dt;
        const coyote = p.grounded ? COYOTE_TICKS : shellState.coyoteTicks[p.id] ?? 0;
        if (jumpPressed && coyote > 0) {
          p.vy = -TOYBOX_JUMP_SPEED;
          p.grounded = false;
          shellState.coyoteTicks[p.id] = 0;
        }
        if (actionPressed) {
          for (const e of world.entities) {
            const dx = e.x - p.x;
            const dy = e.y - p.y;
            const dist = Math.hypot(dx, dy);
            if (dist <= PUNT_RADIUS) {
              const nx = dist > 1e-4 ? dx / dist : Math.cos(p.facing);
              const ny = dist > 1e-4 ? dy / dist : Math.sin(p.facing) - 0.3;
              e.vx += nx * PUNT_IMPULSE;
              e.vy += ny * PUNT_IMPULSE;
            }
          }
          pushEvent(world, 'player_action', { playerId: p.id, action: 'punt' });
        }
      }
    }

    // Apply gravity and drag (horizontal-only drag outside top-down arena)
    p.vy += effArena.gravity * dt;
    p.vx *= effArena.drag;
    if (applyVerticalDrag) {
      p.vy *= effArena.drag;
    } else if (effArena.gravity > 0 && p.vy > MAX_FALL_SPEED) {
      p.vy = MAX_FALL_SPEED;
    }

    p.x += p.vx * dt;
    p.y += p.vy * dt;

    p.grounded = false;
    const boundHit = applyBoundsToBody(
      p,
      effR,
      effR,
      world.arena.width,
      world.arena.height,
      effArena.bounds,
      0.8,
    );
    if (boundHit.hitBottom && effArena.gravity > 0) {
      p.grounded = true;
    }

    for (const surface of world.surfaces) {
      resolvePlayerSurface(world, p, effR, surface, dt, recordDamage);
    }

    if (p.grounded) {
      shellState.coyoteTicks[p.id] = COYOTE_TICKS;
    } else {
      shellState.coyoteTicks[p.id] = Math.max(0, (shellState.coyoteTicks[p.id] ?? 0) - 1);
    }
  }

  // Player-player bump collisions
  for (let i = 0; i < playerList.length; i++) {
    const a = playerList[i];
    if (!a.alive) continue;
    const ra = effectiveRadii.get(a.id) ?? a.r;
    for (let j = i + 1; j < playerList.length; j++) {
      const b = playerList[j];
      if (!b.alive) continue;
      const rb = effectiveRadii.get(b.id) ?? b.r;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const minDist = ra + rb;
      const distSq = dx * dx + dy * dy;
      if (distSq >= minDist * minDist) continue;
      const dist = distSq > 1e-6 ? Math.sqrt(distSq) : 1;
      const nx = distSq > 1e-6 ? dx / dist : 1;
      const ny = distSq > 1e-6 ? dy / dist : 0;
      const overlap = (minDist - dist) / 2;
      a.x -= nx * overlap;
      a.y -= ny * overlap;
      b.x += nx * overlap;
      b.y += ny * overlap;
      a.vx -= nx * PLAYER_BUMP_IMPULSE;
      a.vy -= ny * PLAYER_BUMP_IMPULSE;
      b.vx += nx * PLAYER_BUMP_IMPULSE;
      b.vy += ny * PLAYER_BUMP_IMPULSE;
      pushEvent(world, 'player_collide', { a: a.id, b: b.id });
    }
  }

  // Entity integration, collisions, and TTL expiration
  const surviving: Entity[] = [];
  for (const e of world.entities) {
    if (e.ttl !== null) {
      e.ttl -= dt;
      if (e.ttl <= 0) continue;
    }

    if (world.arena.seedType === 'toybox' && e.solid) {
      e.vy += effArena.gravity * dt;
      if (e.vy > MAX_FALL_SPEED) e.vy = MAX_FALL_SPEED;
      e.vx *= effArena.drag;
    }

    e.x += e.vx * dt;
    e.y += e.vy * dt;

    if (e.solid) {
      const hw = e.r > 0 ? e.r : e.w / 2;
      const hh = e.r > 0 ? e.r : e.h / 2;
      const restitution =
        typeof e.data.restitution === 'number' && Number.isFinite(e.data.restitution)
          ? clamp(e.data.restitution, 0, 1)
          : 0.85;
      applyBoundsToBody(e, hw, hh, world.arena.width, world.arena.height, effArena.bounds, restitution);

      for (const p of playerList) {
        if (!p.alive) continue;
        resolvePlayerEntityCollision(p, effectiveRadii.get(p.id) ?? p.r, e);
      }
    }

    surviving.push(e);
  }
  world.entities = surviving;
}
