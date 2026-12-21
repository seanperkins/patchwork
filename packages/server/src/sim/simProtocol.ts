import type {
  PlayerInput,
  SeedType,
  ShellSimState,
  TickCues,
  World,
} from '@patchwork/shared';

export const SAB_HEARTBEAT_SEQ = 0;
export const SAB_ACTIVE_LAYER_IDX = 1;
export const SAB_ACTIVE_HOOK_CODE = 2;
export const SAB_WORKER_READY = 3;
export const SAB_STAGED_LAYER_OFFSET = 100;

export const HOOK_NONE = 0;
export const HOOK_SETUP = 1;
export const HOOK_BEFORE_MOVE = 2;
export const HOOK_UPDATE = 3;
export const HOOK_CLEANUP = 4;

export type SimLayerStatus = 'active' | 'quarantined';

export interface SimLayerSummary {
  layerId: string;
  version: number;
  enabled: boolean;
  status: SimLayerStatus;
}

export interface SimLayerEntry extends SimLayerSummary {
  serverCode: string;
}

export interface SimCheckpoint {
  checkpointId: string;
  stackRevision: number;
  batchId: string;
  world: World;
  shellState: ShellSimState;
  layerStackSnapshot: SimLayerSummary[];
}

export interface StageBatchLayer {
  layerId: string;
  version: number;
  serverCode: string;
}

export interface StageBatchReq {
  batchId: string;
  layers: StageBatchLayer[];
}

export interface SimPlayerInfo {
  id: string;
  name: string;
  color: string;
}

export interface SimTickEvent {
  world: World;
  shellState: ShellSimState;
  cues: TickCues;
  stackRevision: number;
  timelineEpoch: number;
}

export interface SimQuarantineEvent {
  layerId: string;
  reason: string;
  stackRevision: number;
  world: World;
  shellState: ShellSimState;
}

export interface SimRecoveredEvent {
  stackRevision: number;
  timelineEpoch: number;
  message: string;
  quarantinedLayerId?: string;
  world: World;
  shellState: ShellSimState;
}

export interface SimWorkerData {
  sab: SharedArrayBuffer;
  hookTimeoutMs: number;
}

export type HostToWorkerMessage =
  | {
      type: 'sim:init';
      reqId: number;
      world: World;
      shellState: ShellSimState;
      layers: SimLayerEntry[];
      stackRevision: number;
      timelineEpoch: number;
      paused: boolean;
    }
  | { type: 'sim:pause'; reqId: number }
  | { type: 'sim:resume'; reqId: number }
  | { type: 'sim:input'; playerId: string; input: PlayerInput }
  | { type: 'sim:add_player'; reqId: number; player: SimPlayerInfo }
  | { type: 'sim:remove_player'; reqId: number; playerId: string }
  | { type: 'sim:stage_batch'; reqId: number; batch: StageBatchReq }
  | { type: 'sim:toggle_layer'; reqId: number; layerId: string; enabled: boolean }
  | { type: 'sim:remove_layer'; reqId: number; layerId: string }
  | {
      type: 'sim:replace_layer';
      reqId: number;
      layerId: string;
      version: number;
      serverCode: string;
    }
  | {
      type: 'sim:restore_checkpoint';
      reqId: number;
      world: World;
      shellState: ShellSimState;
      layers: SimLayerEntry[];
      stackRevision: number;
      timelineEpoch: number;
    }
  | {
      type: 'sim:reset_round';
      reqId: number;
      seed: SeedType;
      activeRoster: SimPlayerInfo[];
      stackRevision: number;
      timelineEpoch: number;
    }
  | {
      type: 'sim:replace_match';
      reqId: number;
      seed: SeedType;
      layers: SimLayerEntry[];
      activeRoster: SimPlayerInfo[];
      stackRevision: number;
      timelineEpoch: number;
    };

export type WorkerToHostMessage =
  | {
      type: 'sim:ready';
      reqId: number;
      world: World;
      shellState: ShellSimState;
      layers: SimLayerSummary[];
      stackRevision: number;
      timelineEpoch: number;
    }
  | { type: 'sim:paused'; reqId: number }
  | {
      type: 'sim:resumed';
      reqId: number;
      world: World;
      shellState: ShellSimState;
    }
  | {
      type: 'sim:tick';
      world: World;
      shellState: ShellSimState;
      cues: TickCues;
      stackRevision: number;
      timelineEpoch: number;
    }
  | {
      type: 'sim:batch_committed';
      reqId: number;
      checkpoint: SimCheckpoint;
      effectiveTick: number;
      stackRevision: number;
      world: World;
      shellState: ShellSimState;
      layers: SimLayerSummary[];
    }
  | {
      type: 'sim:batch_failed';
      reqId: number;
      error: string;
    }
  | {
      type: 'sim:layer_quarantined';
      layerId: string;
      reason: string;
      stackRevision: number;
      world: World;
      shellState: ShellSimState;
      layers: SimLayerSummary[];
    }
  | {
      type: 'sim:ack';
      reqId: number;
      ok: boolean;
      error?: string;
      stackRevision: number;
      timelineEpoch: number;
      world: World;
      shellState: ShellSimState;
      layers: SimLayerSummary[];
    };
