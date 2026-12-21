import { describe, expect, it, vi } from 'vitest';
import {
  DT,
  HAZARD_DPS,
  INVULN_SEC,
  RESPAWN_SEC,
  type PlayerInput,
} from '@patchwork/shared';
import { createDefaultPlayer, createSeedWorld, stepBasePhysics } from '../../src/physics/index.js';

function neutralInput(overrides: Partial<PlayerInput> = {}): PlayerInput {
  return {
    up: false,
    down: false,
    left: false,
    right: false,
    jump: false,
    action: false,
    aimX: 600,
    aimY: 375,
    seq: 0,
    ...overrides,
  };
}

const twoPlayers = [
  { id: 'p1', name: 'Alice', color: '#ff5555' },
  { id: 'p2', name: 'Bob', color: '#55aaff' },
];

describe('createSeedWorld', () => {
  it('initializes arena seed with 0 gravity, 0.86 drag, clamp bounds, and 4 corner bounce bumpers', () => {
    const { world, shellState } = createSeedWorld('arena', twoPlayers);
    expect(world.arena.seedType).toBe('arena');
    expect(world.arena.width).toBe(1200);
    expect(world.arena.height).toBe(750);
    expect(world.arena.gravity).toBe(0);
    expect(world.arena.drag).toBe(0.86);
    expect(world.arena.bounds).toBe('clamp');
    const bumpers = world.surfaces.filter((s) => s.kind === 'bounce');
    expect(bumpers).toHaveLength(4);
    expect(Object.keys(world.players)).toHaveLength(2);
    expect(shellState.coyoteTicks.p1).toBe(0);
    expect(shellState.dashCooldown.p1).toBe(0);
  });

  it('initializes platformer seed with 1100 gravity, 0.88 drag, clamp bounds, floor, 4 platforms, and 1 bounce pad', () => {
    const { world } = createSeedWorld('platformer', twoPlayers);
    expect(world.arena.gravity).toBe(1100);
    expect(world.arena.drag).toBe(0.88);
    expect(world.arena.bounds).toBe('clamp');
    const solids = world.surfaces.filter((s) => s.kind === 'solid');
    const bounces = world.surfaces.filter((s) => s.kind === 'bounce');
    expect(solids).toHaveLength(5); // floor + 4 staggered platforms
    expect(bounces).toHaveLength(1);
  });

  it('initializes toybox seed with 420 gravity, 0.99 drag, bounce bounds, and 10 starter solid entities', () => {
    const { world } = createSeedWorld('toybox', twoPlayers);
    expect(world.arena.gravity).toBe(420);
    expect(world.arena.drag).toBe(0.99);
    expect(world.arena.bounds).toBe('bounce');
    expect(world.entities).toHaveLength(10);
    expect(world.entities.every((e) => e.solid)).toBe(true);
  });

  it('createDefaultPlayer initializes shell-owned defaults cleanly', () => {
    const p = createDefaultPlayer('p9', 'Zoe', '#aabbcc', 'arena', 0);
    expect(p.id).toBe('p9');
    expect(p.hp).toBe(100);
    expect(p.maxHp).toBe(100);
    expect(p.alive).toBe(true);
    expect(p.invulnTimer).toBe(INVULN_SEC);
    expect(p.respawnTimer).toBe(0);
    expect(p.score).toBe(0);
    expect(p.tags).toEqual({});
  });
});

describe('stepBasePhysics — arena', () => {
  it('supports 8-dir movement, dash with 0.6s cooldown emitting player_action, and applies drag to both axes', () => {
    const { world, shellState } = createSeedWorld('arena', [twoPlayers[0]]);
    const p1 = world.players.p1;
    p1.x = 600;
    p1.y = 375;
    p1.vx = 0;
    p1.vy = 0;
    p1.invulnTimer = 0;

    stepBasePhysics(
      world,
      shellState,
      { p1: neutralInput({ right: true, down: true }) },
      DT,
      vi.fn(),
    );
    expect(p1.vx).toBeGreaterThan(0);
    expect(p1.vy).toBeGreaterThan(0);

    const vxAfterMove = p1.vx;
    const vyAfterMove = p1.vy;
    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(p1.vx).toBeCloseTo(vxAfterMove * 0.86, 3);
    expect(p1.vy).toBeCloseTo(vyAfterMove * 0.86, 3);

    world.events = [];
    stepBasePhysics(
      world,
      shellState,
      { p1: neutralInput({ right: true, jump: true, action: true }) },
      DT,
      vi.fn(),
    );
    expect(world.events.some((e) => e.type === 'player_action')).toBe(true);
    expect(shellState.dashCooldown.p1).toBeGreaterThan(0.5);

    world.events = [];
    stepBasePhysics(
      world,
      shellState,
      { p1: neutralInput({ right: true, action: true }) },
      DT,
      vi.fn(),
    );
    expect(world.events.some((e) => e.type === 'player_action')).toBe(false);
  });

  it('bounces player off corner bumper surface and emits surface_hit', () => {
    const { world, shellState } = createSeedWorld('arena', [twoPlayers[0]]);
    const p1 = world.players.p1;
    const bumper = world.surfaces.find((s) => s.kind === 'bounce')!;
    p1.x = bumper.x + bumper.w + p1.r - 4;
    p1.y = bumper.y + bumper.h / 2;
    p1.vx = -200;
    p1.vy = 0;

    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(p1.vx).toBeGreaterThan(0);
    expect(world.events.some((e) => e.type === 'surface_hit')).toBe(true);
  });

  it('applies player-player knockback bump and emits player_collide', () => {
    const { world, shellState } = createSeedWorld('arena', twoPlayers);
    world.players.p1.x = 500;
    world.players.p1.y = 300;
    world.players.p1.vx = 0;
    world.players.p1.vy = 0;
    world.players.p2.x = 520;
    world.players.p2.y = 300;
    world.players.p2.vx = 0;
    world.players.p2.vy = 0;

    stepBasePhysics(
      world,
      shellState,
      { p1: neutralInput(), p2: neutralInput() },
      DT,
      vi.fn(),
    );

    expect(world.players.p1.vx).toBeLessThan(0);
    expect(world.players.p2.vx).toBeGreaterThan(0);
    expect(world.players.p2.x - world.players.p1.x).toBeGreaterThanOrEqual(
      world.players.p1.r + world.players.p2.r - 0.1,
    );
    expect(world.events.some((e) => e.type === 'player_collide')).toBe(true);
  });
});

describe('stepBasePhysics — platformer', () => {
  it('applies drag horizontally ONLY and clamps gravity fall speed to 900 px/s', () => {
    const { world, shellState } = createSeedWorld('platformer', [twoPlayers[0]]);
    const p1 = world.players.p1;
    p1.x = 600;
    p1.y = 100;
    p1.vx = 200;
    p1.vy = 0;
    p1.grounded = false;

    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(p1.vx).toBeCloseTo(200 * 0.88, 3);
    expect(p1.vy).toBeCloseTo(1100 * DT, 3);

    p1.vy = 895;
    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(p1.vy).toBe(900);
  });

  it('supports 3-tick (100ms) coyote jump after leaving ground and rejects jump after expiry', () => {
    const { world, shellState } = createSeedWorld('platformer', [twoPlayers[0]]);
    const p1 = world.players.p1;
    p1.x = 600;
    p1.y = 200;
    p1.grounded = false;
    shellState.coyoteTicks.p1 = 3;

    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(shellState.coyoteTicks.p1).toBe(1);

    stepBasePhysics(world, shellState, { p1: neutralInput({ jump: true }) }, DT, vi.fn());
    expect(p1.vy).toBeLessThan(0);
    expect(shellState.coyoteTicks.p1).toBe(0);

    p1.vy = 100;
    p1.grounded = false;
    shellState.coyoteTicks.p1 = 0;
    stepBasePhysics(world, shellState, { p1: neutralInput({ jump: true }) }, DT, vi.fn());
    expect(p1.vy).toBeGreaterThan(100);
  });

  it('bounces strongly off central bounce pad and emits player_action on actionPressed', () => {
    const { world, shellState } = createSeedWorld('platformer', [twoPlayers[0]]);
    const p1 = world.players.p1;
    const pad = world.surfaces.find((s) => s.kind === 'bounce')!;
    p1.x = pad.x + pad.w / 2;
    p1.y = pad.y - p1.r + 3;
    p1.vx = 0;
    p1.vy = 200;

    stepBasePhysics(world, shellState, { p1: neutralInput({ action: true }) }, DT, vi.fn());
    expect(p1.vy).toBeLessThan(-400);
    expect(world.events.some((e) => e.type === 'player_action')).toBe(true);
    expect(world.events.some((e) => e.type === 'surface_hit')).toBe(true);
  });
});

describe('stepBasePhysics — toybox, hazard, respawn, and layerMods', () => {
  it('bounces entities and players off arena walls in toybox mode', () => {
    const { world, shellState } = createSeedWorld('toybox', [twoPlayers[0]]);
    const p1 = world.players.p1;
    p1.x = world.arena.width - p1.r - 1;
    p1.y = 300;
    p1.vx = 500;
    p1.vy = 0;

    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(p1.vx).toBeLessThan(0);

    const crate = world.entities[0];
    p1.x = 500;
    p1.y = 500;
    p1.vx = 0;
    p1.vy = 0;
    crate.x = 540;
    crate.y = 500;
    crate.vx = 0;
    crate.vy = 0;
    stepBasePhysics(world, shellState, { p1: neutralInput({ action: true }) }, DT, vi.fn());
    expect(crate.vx).toBeGreaterThan(0);
  });

  it('deals 20 dmg/s on hazard surface via recordDamage callback', () => {
    const { world, shellState } = createSeedWorld('arena', [twoPlayers[0]]);
    world.players.p1.x = 400;
    world.players.p1.y = 400;
    world.players.p1.invulnTimer = 0;
    world.surfaces.push({
      id: 'hz-1',
      x: 350,
      y: 350,
      w: 100,
      h: 100,
      kind: 'hazard',
      color: '#ff2200',
      layerId: 'lava-layer',
      data: {},
    });

    const recordDamage = vi.fn();
    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, recordDamage);
    expect(recordDamage).toHaveBeenCalledTimes(1);
    expect(recordDamage).toHaveBeenCalledWith('lava-layer', 'p1', HAZARD_DPS * DT);
  });

  it('counts down respawnTimer when dead and respawns with full hp and 1.5s invuln', () => {
    const { world, shellState } = createSeedWorld('arena', [twoPlayers[0]]);
    const p1 = world.players.p1;
    p1.alive = false;
    p1.hp = 0;
    p1.respawnTimer = 0.05;
    p1.vx = 250;
    p1.vy = -120;

    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(p1.alive).toBe(false);

    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(p1.alive).toBe(true);
    expect(p1.hp).toBe(p1.maxHp);
    expect(p1.invulnTimer).toBe(INVULN_SEC);
    expect(p1.vx).toBe(0);
    expect(p1.vy).toBe(0);
    expect(RESPAWN_SEC).toBe(2.5);
  });

  it('applies layerMods arenaMods/playerMods in stack order and skips default movement when customMovement is true', () => {
    const { world, shellState } = createSeedWorld('arena', [twoPlayers[0]]);
    const p1 = world.players.p1;
    p1.x = 600;
    p1.y = 375;
    p1.vx = 0;
    p1.vy = 0;
    shellState.layerMods.arenaMods['l1'] = { gravity: 500, bounds: 'wrap' };
    shellState.layerMods.playerMods['l1'] = { p1: { customMovement: true } };

    stepBasePhysics(world, shellState, { p1: neutralInput({ right: true }) }, DT, vi.fn());
    // Default horizontal input skipped due to customMovement
    expect(p1.vx).toBe(0);
    // Gravity override applied from arenaMods
    expect(p1.vy).toBeCloseTo(500 * DT, 3);
  });

  it('expires entities with ttl <= 0 and integrates entity velocity', () => {
    const { world, shellState } = createSeedWorld('arena', [twoPlayers[0]]);
    world.entities.push(
      {
        id: 'short',
        kind: 'spark',
        x: 100,
        y: 100,
        vx: 30,
        vy: 0,
        r: 4,
        w: 0,
        h: 0,
        color: '#fff',
        angle: 0,
        ttl: 0.01,
        ownerId: null,
        layerId: 'l1',
        solid: false,
        data: {},
      },
      {
        id: 'stay',
        kind: 'ball',
        x: 100,
        y: 200,
        vx: 60,
        vy: 0,
        r: 8,
        w: 0,
        h: 0,
        color: '#fff',
        angle: 0,
        ttl: null,
        ownerId: null,
        layerId: 'l1',
        solid: false,
        data: {},
      },
    );

    stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    expect(world.entities.find((e) => e.id === 'short')).toBeUndefined();
    const stay = world.entities.find((e) => e.id === 'stay');
    expect(stay).toBeDefined();
    expect(stay!.x).toBeGreaterThan(100);
  });

  it('clamps extreme gravity and vertical speed and wraps cleanly across multiple arena spans', () => {
    const { world, shellState } = createSeedWorld('arena', [twoPlayers[0]]);
    const p1 = world.players.p1;
    shellState.layerMods.arenaMods['grav'] = { gravity: -1e308, bounds: 'wrap' };
    for (let i = 0; i < 300; i++) {
      stepBasePhysics(world, shellState, { p1: neutralInput() }, DT, vi.fn());
    }
    expect(Number.isFinite(p1.y)).toBe(true);
    expect(Number.isFinite(p1.vy)).toBe(true);
    expect(p1.y).toBeGreaterThanOrEqual(-p1.r);
    expect(p1.y).toBeLessThanOrEqual(world.arena.height + p1.r);
  });
});
