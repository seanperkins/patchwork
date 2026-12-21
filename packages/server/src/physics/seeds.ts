import {
  DEFAULT_ARENA_HEIGHT,
  DEFAULT_ARENA_WIDTH,
  DEFAULT_PLAYER_HP,
  DEFAULT_PLAYER_RADIUS,
  INVULN_SEC,
  type Arena,
  type Entity,
  type Player,
  type SeedType,
  type ShellSimState,
  type Surface,
  type World,
} from '@patchwork/shared';

export interface PlayerSeedInfo {
  id: string;
  name: string;
  color: string;
}

export function getSeedSpawnPoint(
  seed: SeedType,
  index: number,
  width = DEFAULT_ARENA_WIDTH,
  height = DEFAULT_ARENA_HEIGHT,
): { x: number; y: number } {
  const slot = Math.abs(index) % 8;
  if (seed === 'arena') {
    const angle = (slot / 8) * Math.PI * 2;
    const rx = width * 0.24;
    const ry = height * 0.24;
    return {
      x: width / 2 + Math.cos(angle) * rx,
      y: height / 2 + Math.sin(angle) * ry,
    };
  }
  if (seed === 'platformer') {
    const xs = [180, 320, 460, 740, 880, 1020, 260, 940];
    return { x: xs[slot] ?? width / 2, y: height - 90 };
  }
  const xs = [200, 340, 480, 620, 760, 900, 1020, 560];
  return { x: xs[slot] ?? width / 2, y: height - 100 };
}

export function createDefaultPlayer(
  id: string,
  name: string,
  color: string,
  seed: SeedType,
  index: number,
): Player {
  const spawn = getSeedSpawnPoint(seed, index);
  return {
    id,
    name,
    color,
    x: spawn.x,
    y: spawn.y,
    vx: 0,
    vy: 0,
    r: DEFAULT_PLAYER_RADIUS,
    aimX: DEFAULT_ARENA_WIDTH / 2,
    aimY: DEFAULT_ARENA_HEIGHT / 2,
    score: 0,
    hp: DEFAULT_PLAYER_HP,
    maxHp: DEFAULT_PLAYER_HP,
    alive: true,
    respawnTimer: 0,
    invulnTimer: INVULN_SEC,
    grounded: false,
    facing: 0,
    tags: {},
  };
}

function createArenaForSeed(seed: SeedType): Arena {
  if (seed === 'arena') {
    return {
      width: DEFAULT_ARENA_WIDTH,
      height: DEFAULT_ARENA_HEIGHT,
      bg: '#101624',
      gravity: 0,
      drag: 0.86,
      bounds: 'clamp',
      seedType: 'arena',
    };
  }
  if (seed === 'platformer') {
    return {
      width: DEFAULT_ARENA_WIDTH,
      height: DEFAULT_ARENA_HEIGHT,
      bg: '#131d2f',
      gravity: 1100,
      drag: 0.88,
      bounds: 'clamp',
      seedType: 'platformer',
    };
  }
  return {
    width: DEFAULT_ARENA_WIDTH,
    height: DEFAULT_ARENA_HEIGHT,
    bg: '#1b1628',
    gravity: 420,
    drag: 0.99,
    bounds: 'bounce',
    seedType: 'toybox',
  };
}

function createSurfacesForSeed(seed: SeedType): Surface[] {
  if (seed === 'arena') {
    const size = 90;
    const inset = 110;
    const w = DEFAULT_ARENA_WIDTH;
    const h = DEFAULT_ARENA_HEIGHT;
    return [
      { id: 'seed-bumper-tl', x: inset, y: inset, w: size, h: size, kind: 'bounce', color: '#38bdf8', layerId: 'seed', data: {} },
      { id: 'seed-bumper-tr', x: w - inset - size, y: inset, w: size, h: size, kind: 'bounce', color: '#38bdf8', layerId: 'seed', data: {} },
      { id: 'seed-bumper-bl', x: inset, y: h - inset - size, w: size, h: size, kind: 'bounce', color: '#38bdf8', layerId: 'seed', data: {} },
      { id: 'seed-bumper-br', x: w - inset - size, y: h - inset - size, w: size, h: size, kind: 'bounce', color: '#38bdf8', layerId: 'seed', data: {} },
    ];
  }
  if (seed === 'platformer') {
    return [
      { id: 'seed-floor', x: 0, y: 700, w: DEFAULT_ARENA_WIDTH, h: 50, kind: 'solid', color: '#334155', layerId: 'seed', data: {} },
      { id: 'seed-plat-1', x: 110, y: 560, w: 220, h: 24, kind: 'solid', color: '#475569', layerId: 'seed', data: {} },
      { id: 'seed-plat-2', x: 870, y: 560, w: 220, h: 24, kind: 'solid', color: '#475569', layerId: 'seed', data: {} },
      { id: 'seed-plat-3', x: 260, y: 390, w: 240, h: 24, kind: 'solid', color: '#475569', layerId: 'seed', data: {} },
      { id: 'seed-plat-4', x: 700, y: 390, w: 240, h: 24, kind: 'solid', color: '#475569', layerId: 'seed', data: {} },
      { id: 'seed-bounce-pad', x: 520, y: 678, w: 160, h: 22, kind: 'bounce', color: '#f43f5e', layerId: 'seed', data: {} },
    ];
  }
  return [];
}

function createEntitiesForSeed(seed: SeedType): Entity[] {
  if (seed !== 'toybox') return [];
  const palette = ['#f59e0b', '#10b981', '#ec4899', '#60a5fa', '#a78bfa'];
  const entities: Entity[] = [];
  for (let i = 0; i < 10; i++) {
    const isBall = i % 2 === 0;
    const x = 140 + i * 96;
    const y = 180 + (i % 3) * 110;
    entities.push({
      id: `seed-toy-${i}`,
      kind: isBall ? 'ball' : 'crate',
      x,
      y,
      vx: (i % 2 === 0 ? 1 : -1) * (40 + (i % 4) * 20),
      vy: 0,
      r: isBall ? 22 : 0,
      w: isBall ? 0 : 40,
      h: isBall ? 0 : 40,
      color: palette[i % palette.length],
      angle: 0,
      ttl: null,
      ownerId: null,
      layerId: 'seed',
      solid: true,
      data: { restitution: 0.88 },
    });
  }
  return entities;
}

export function createSeedWorld(
  seed: SeedType,
  players: PlayerSeedInfo[],
): { world: World; shellState: ShellSimState } {
  const playerMap: Record<string, Player> = {};
  const coyoteTicks: Record<string, number> = {};
  const dashCooldown: Record<string, number> = {};
  const prevJump: Record<string, boolean> = {};
  const prevAction: Record<string, boolean> = {};
  const connected: Record<string, boolean> = {};

  players.forEach((p, idx) => {
    playerMap[p.id] = createDefaultPlayer(p.id, p.name, p.color, seed, idx);
    coyoteTicks[p.id] = 0;
    dashCooldown[p.id] = 0;
    prevJump[p.id] = false;
    prevAction[p.id] = false;
    connected[p.id] = true;
  });

  const world: World = {
    arena: createArenaForSeed(seed),
    players: playerMap,
    entities: createEntitiesForSeed(seed),
    surfaces: createSurfacesForSeed(seed),
    hud: [],
    state: {},
    events: [],
    tick: 0,
    time: 0,
    round: 1,
  };

  const shellState: ShellSimState = {
    coyoteTicks,
    dashCooldown,
    prevJump,
    prevAction,
    connected,
    scoreBuckets: {},
    damageBuckets: {},
    healBuckets: {},
    bannerCooldown: {},
    layerMods: {
      arenaMods: {},
      playerMods: {},
    },
  };

  return { world, shellState };
}
