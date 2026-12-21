import { TICK_HZ, type World } from '@patchwork/shared';

export interface Snapshot {
  world: World;
  stackRevision: number;
  timelineEpoch: number;
}

function interpolate<T extends { x: number; y: number }>(last: T | undefined, current: T, amount: number): T {
  if (!last || Math.hypot(current.x - last.x, current.y - last.y) > 180) return current;
  return {
    ...current,
    x: last.x + (current.x - last.x) * amount,
    y: last.y + (current.y - last.y) * amount,
  };
}

export class SnapshotInterpolator {
  private previous?: Snapshot;
  private current?: Snapshot;
  private receivedAt = 0;
  private previousEntities = new Map<string, World['entities'][number]>();

  push(snapshot: Snapshot, receivedAt = performance.now()): void {
    if (this.current && snapshot.timelineEpoch !== this.current.timelineEpoch) this.flush();
    if (this.current && snapshot.world.tick < this.current.world.tick) return;
    if (this.current && snapshot.world.tick !== this.current.world.tick) {
      this.previous = this.current;
      this.previousEntities = new Map(this.previous.world.entities.map(entity => [entity.id, entity]));
    }
    this.current = snapshot;
    this.receivedAt = receivedAt;
  }

  flush(): void {
    this.previous = this.current = undefined;
    this.previousEntities.clear();
  }

  sample(nowMs: number): Snapshot | undefined {
    const current = this.current;
    const previous = this.previous?.world;
    if (!current || !previous) return current;
    const world = current.world;
    const amount = Math.max(0, Math.min(1, (nowMs - this.receivedAt) / (1000 / TICK_HZ)));
    if (amount === 1) return current;
    const players = Object.fromEntries(Object.entries(world.players).map(([id, player]) =>
      [id, interpolate(previous.players[id], player, amount)],
    ));
    return {
      ...current,
      world: { ...world, players, entities: world.entities.map(entity =>
        interpolate(this.previousEntities.get(entity.id), entity, amount),
      ) },
    };
  }
}
