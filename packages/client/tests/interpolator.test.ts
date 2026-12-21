import { describe, expect, it } from 'vitest';
import type { Entity, Player, World } from '@patchwork/shared';
import { SnapshotInterpolator } from '../src/engine/interpolator';

function world(x: number, tick: number): World {
  const player: Player = {
    id: 'p', name: 'Ada', color: '#fff', x, y: 20, vx: 0, vy: 0, r: 20,
    aimX: 0, aimY: 0, score: 0, hp: 100, maxHp: 100, alive: true,
    respawnTimer: 0, invulnTimer: 0, grounded: false, facing: 1, tags: {},
  };
  const entity: Entity = {
    id: 'e', kind: 'orb', x, y: 60, vx: 0, vy: 0, r: 5, w: 0, h: 0,
    color: '#fff', angle: 0, ttl: null, ownerId: null, layerId: 'base', solid: false, data: {},
  };
  return {
    arena: { width: 1200, height: 750, bg: '#000', gravity: 0, drag: 0, bounds: 'wrap', seedType: 'arena' },
    players: { p: player }, entities: [entity], surfaces: [], hud: [], events: [], state: {},
    tick, time: tick / 30, round: 1,
  };
}

describe('SnapshotInterpolator', () => {
  it('interpolates players and entities halfway through a 30Hz interval', () => {
    const timeline = new SnapshotInterpolator();
    timeline.push({ world: world(20, 1), timelineEpoch: 1, stackRevision: 1 }, 100);
    timeline.push({ world: world(40, 2), timelineEpoch: 1, stackRevision: 1 }, 100 + 1000 / 30);
    const sample = timeline.sample(150)?.world;
    expect(sample?.players.p.x).toBeCloseTo(30);
    expect(sample?.entities[0].x).toBeCloseTo(30);
  });

  it.each([201, 1160])('snaps positions across wraps and teleports from %s', x => {
    const timeline = new SnapshotInterpolator();
    timeline.push({ world: world(x, 1), timelineEpoch: 1, stackRevision: 1 }, 100);
    timeline.push({ world: world(20, 2), timelineEpoch: 1, stackRevision: 1 }, 133);
    expect(timeline.sample(133)?.world.players.p.x).toBe(20);
    expect(timeline.sample(133)?.world.entities[0].x).toBe(20);
  });

  it('ignores late snapshots within the current timeline', () => {
    const timeline = new SnapshotInterpolator();
    timeline.push({ world: world(40, 5), timelineEpoch: 1, stackRevision: 1 }, 100);
    timeline.push({ world: world(20, 4), timelineEpoch: 1, stackRevision: 1 }, 133);
    expect(timeline.sample(150)?.world.tick).toBe(5);
  });

  it('flushes snapshots when a new timeline starts at an earlier tick', () => {
    const timeline = new SnapshotInterpolator();
    timeline.push({ world: world(20, 55), timelineEpoch: 1, stackRevision: 1 }, 100);
    timeline.push({ world: world(50, 1), timelineEpoch: 2, stackRevision: 2 }, 133);
    expect(timeline.sample(133)?.world.players.p.x).toBe(50);
    timeline.flush();
    expect(timeline.sample(150)).toBeUndefined();
  });
});
