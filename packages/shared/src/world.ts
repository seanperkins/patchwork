export type SeedType = 'arena' | 'platformer' | 'toybox';
export type BoundsMode = 'clamp' | 'wrap' | 'bounce';
export type PromptMode = 'exquisite_corpse' | 'chaos_code';
export type RevealMode = 'secret' | 'open';

export interface Arena {
  width: number;
  height: number;
  bg: string;
  gravity: number;
  drag: number;
  bounds: BoundsMode;
  seedType: SeedType;
}

export interface Player {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  aimX: number;
  aimY: number;
  score: number;
  hp: number;
  maxHp: number;
  alive: boolean;
  respawnTimer: number;
  invulnTimer: number;
  grounded: boolean;
  facing: number;
  tags: Record<string, unknown>;
}

export interface Entity {
  id: string;
  kind: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  w: number;
  h: number;
  color: string;
  angle: number;
  ttl: number | null;
  ownerId: string | null;
  layerId: string;
  solid: boolean;
  data: Record<string, unknown>;
}

export type SurfaceKind = 'solid' | 'bounce' | 'hazard' | 'zone';

export interface Surface {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: SurfaceKind;
  color: string;
  layerId: string;
  data: Record<string, unknown>;
}

export interface HudBadge {
  id: string;
  layerId: string;
  text: string;
  color: string;
  align: 'top' | 'left' | 'right';
}

export interface WorldEvent {
  type:
    | 'player_action'
    | 'player_collide'
    | 'entity_collide'
    | 'surface_hit'
    | 'scored'
    | 'eliminated'
    | string;
  payload: Record<string, unknown>;
}

export interface World {
  arena: Arena;
  players: Record<string, Player>;
  entities: Entity[];
  surfaces: Surface[];
  hud: HudBadge[];
  state: Record<string, Record<string, unknown>>;
  events: WorldEvent[];
  tick: number;
  time: number;
  round: number;
}

export interface PlayerInput {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  jump: boolean;
  action: boolean;
  aimX: number;
  aimY: number;
  seq: number;
}

export interface ArenaMod {
  gravity?: number;
  drag?: number;
  bg?: string;
  bounds?: BoundsMode;
}

export interface PlayerMod {
  speedMult?: number;
  radiusMult?: number;
  customMovement?: boolean;
}

export interface LayerMods {
  arenaMods: Record<string, ArenaMod>;
  playerMods: Record<string, Record<string, PlayerMod>>;
}

export interface RateBucket {
  windowStart: number;
  total: number;
}

export interface ShellSimState {
  coyoteTicks: Record<string, number>;
  dashCooldown: Record<string, number>;
  prevJump: Record<string, boolean>;
  prevAction: Record<string, boolean>;
  connected: Record<string, boolean>;
  scoreBuckets: Record<string, Record<string, RateBucket>>;
  damageBuckets: Record<string, Record<string, RateBucket>>;
  healBuckets: Record<string, Record<string, RateBucket>>;
  bannerCooldown: Record<string, number>;
  layerMods: LayerMods;
}

export interface LayerMeta {
  title: string;
  summary: string;
  tags: string[];
}
