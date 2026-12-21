import type { SFX_PRESETS, SFX_WAVES } from './constants.js';
import type {
  Arena,
  HudBadge,
  Player,
  PlayerInput,
  PromptMode,
  RevealMode,
  SeedType,
  Surface,
  World,
} from './world.js';

export type SfxPreset = (typeof SFX_PRESETS)[number];
export type SfxWave = (typeof SFX_WAVES)[number];

export interface CustomSfxSpec {
  freq: number;
  endFreq?: number;
  duration: number;
  gain: number;
  wave: SfxWave;
}

export type SfxSpec = SfxPreset | CustomSfxSpec;

export interface ParticleBurst {
  x: number;
  y: number;
  color: string;
  count: number;
  speed: number;
  spread: number;
  size: number;
  life: number;
}

export interface ShakeCue {
  intensity: number;
  ms: number;
}

export interface BannerCue {
  text: string;
  color?: string;
}

export interface TickCues {
  sfx: SfxSpec[];
  particles: ParticleBurst[];
  shake?: ShakeCue;
  banners: BannerCue[];
  dropFlash?: boolean;
}

export type EntityTuple = [
  id: string,
  kind: string,
  x: number,
  y: number,
  vx: number,
  vy: number,
  r: number,
  w: number,
  h: number,
  color: string,
  angle: number,
  ttl: number | null,
  ownerId: string | null,
  layerId: string,
  solid: boolean,
  data: Record<string, unknown>,
];

export type LayerStatus = 'active' | 'quarantined';

export interface LayerManifestEntry {
  layerId: string;
  version: number;
  order: number;
  enabled: boolean;
  status: LayerStatus;
  revealed: boolean;
}

export interface RoomSettings {
  seed: SeedType;
  mode: PromptMode;
  revealMode: RevealMode;
}

export interface LayerManifest {
  stackRevision: number;
  timelineEpoch: number;
  effectiveTick: number;
  layers: LayerManifestEntry[];
  settings?: RoomSettings;
  dropFlash?: boolean;
}

export interface LayerBundlePayload {
  stackRevision: number;
  layerId: string;
  version: number;
  order: number;
  authorId: string;
  authorName: string;
  title: string;
  summary?: string;
  enabled: boolean;
  status: LayerStatus;
  revealed: boolean;
  prompt?: string;
  clientCode: string;
}

export interface PlayerSummary {
  id: string;
  name: string;
  color: string;
  score: number;
  connected: boolean;
}

export type RoomPhase =
  | 'lobby'
  | 'plotting'
  | 'cooking'
  | 'committing'
  | 'dropped'
  | 'wave_plotting'
  | 'wave_cooking'
  | 'wave_dropped'
  | 'cap_reached';

export interface TurnState {
  turnId: number;
  spotlightPlayerId?: string;
  deadlineMs?: number;
  readyCount?: number;
  totalCount?: number;
  submittedPlayerIds?: string[];
  returnPhase?: 'plotting' | 'wave_plotting';
}

export interface MonsterSnapshotLayer {
  title: string;
  summary: string;
  prompt: string;
  source: string;
  enabled: boolean;
}

export interface MonsterSnapshot {
  schemaVersion: 1;
  seed: SeedType;
  settings: RoomSettings;
  layers: MonsterSnapshotLayer[];
}

export type ClientMessage =
  | { type: 'room:create'; playerName: string; seed: SeedType; mode: PromptMode; revealMode: RevealMode }
  | { type: 'room:join'; roomCode: string; playerName: string; reconnectToken?: string }
  | { type: 'room:update_settings'; seed?: SeedType; mode?: PromptMode; revealMode?: RevealMode }
  | { type: 'room:start' }
  | ({ type: 'player:input' } & PlayerInput)
  | { type: 'turn:submit_prompt'; prompt: string }
  | { type: 'turn:skip' }
  | { type: 'turn:next' }
  | { type: 'turn:force_drop' }
  | { type: 'layer:reveal'; layerId: string }
  | { type: 'layer:reveal_wave' }
  | { type: 'layer:toggle'; layerId: string; enabled: boolean }
  | { type: 'layer:retry'; layerId: string }
  | { type: 'layer:remove'; layerId: string }
  | { type: 'layer:client_error'; layerId: string; version: number; message: string }
  | { type: 'room:undo' }
  | { type: 'room:reset_round' }
  | { type: 'room:export_monster' }
  | { type: 'room:import_monster'; snapshot: MonsterSnapshot };

export type ServerMessage =
  | {
      type: 'room:joined';
      roomCode: string;
      playerId: string;
      reconnectToken: string;
      hostId: string;
      providerName: string;
      settings: RoomSettings;
      phase: RoomPhase;
      turnState: TurnState;
      stackRevision: number;
      timelineEpoch: number;
      manifest: LayerManifest;
      bundles: LayerBundlePayload[];
      world: World;
    }
  | { type: 'room:players'; players: PlayerSummary[]; hostId: string }
  | { type: 'room:phase'; phase: RoomPhase; turnState: TurnState }
  | { type: 'turn:rejected'; reason: string }
  | { type: 'turn:fizzled'; attemptId: string; layerId?: string; reason: string }
  | ({ type: 'layer:bundle' } & LayerBundlePayload)
  | ({ type: 'layer:manifest' } & LayerManifest)
  | {
      type: 'layer:meta_update';
      stackRevision: number;
      layerId: string;
      enabled: boolean;
      status: LayerStatus;
      revealed: boolean;
      prompt?: string;
      title?: string;
      summary?: string;
    }
  | { type: 'layer:removed'; stackRevision: number; layerId: string }
  | {
      type: 'room:recovered';
      stackRevision: number;
      timelineEpoch: number;
      message: string;
      quarantinedLayerId?: string;
    }
  | { type: 'room:monster_exported'; snapshot: MonsterSnapshot }
  | {
      type: 'world:keyframe';
      tick: number;
      time: number;
      stackRevision: number;
      timelineEpoch: number;
      world: World;
      cues?: TickCues;
    }
  | {
      type: 'world:tick';
      tick: number;
      time: number;
      stackRevision: number;
      timelineEpoch: number;
      players: Record<string, Player>;
      entities: EntityTuple[];
      cues: TickCues;
      arena?: Arena;
      surfaces?: Surface[];
      hud?: HudBadge[];
      layerStates?: Record<string, Record<string, unknown>>;
    }
  | { type: 'room:error'; message: string };
