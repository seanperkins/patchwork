import type { PromptMode, RoomPhase, TurnState } from '@patchwork/shared';

export interface TurnTimerConfig {
  plotTimeoutMs: number;
  cookTimeoutMs: number;
  fizzleGraceMs: number;
  secretDropBeatMs: number;
  openDropBeatMs: number;
  revealClampMs: number;
  wavePlotTimeoutMs: number;
  waveDropBeatMs: number;
  spotlightGraceMs: number;
  hostGraceMs: number;
  seatHoldMs: number;
  emptyRoomExpiryMs: number;
}

export const DEFAULT_TURN_TIMERS: TurnTimerConfig = {
  plotTimeoutMs: 45_000,
  cookTimeoutMs: 60_000,
  fizzleGraceMs: 20_000,
  secretDropBeatMs: 20_000,
  openDropBeatMs: 10_000,
  revealClampMs: 5_000,
  wavePlotTimeoutMs: 25_000,
  waveDropBeatMs: 25_000,
  spotlightGraceMs: 5_000,
  hostGraceMs: 10_000,
  seatHoldMs: 15_000,
  emptyRoomExpiryMs: 60_000,
};

export interface WaveSubmission {
  playerId: string;
  authorName: string;
  prompt: string;
  attemptId: string;
  submittedAt: number;
}

export class PausableTimer {
  private handle: NodeJS.Timeout | null = null;
  private callback: (() => void) | null = null;
  private deadline: number | undefined = undefined;
  private pausedRemaining: number | undefined = undefined;
  private isPaused = false;

  get deadlineMs(): number | undefined {
    return this.isPaused ? undefined : this.deadline;
  }

  get active(): boolean {
    return this.callback !== null;
  }

  start(durationMs: number, onFire: () => void, startPaused = false): number | undefined {
    this.cancel();
    const clamped = Math.max(0, Math.floor(durationMs));
    this.callback = onFire;
    this.isPaused = startPaused;
    if (startPaused) {
      this.pausedRemaining = clamped;
      this.deadline = undefined;
      return undefined;
    }
    this.deadline = Date.now() + clamped;
    this.handle = setTimeout(() => {
      const cb = this.callback;
      this.cancel();
      cb?.();
    }, clamped);
    return this.deadline;
  }

  pause(): void {
    if (this.isPaused || !this.callback) return;
    this.isPaused = true;
    if (this.handle) {
      clearTimeout(this.handle);
      this.handle = null;
    }
    this.pausedRemaining =
      this.deadline !== undefined ? Math.max(0, this.deadline - Date.now()) : 0;
    this.deadline = undefined;
  }

  resume(): number | undefined {
    if (!this.isPaused) return this.deadline;
    this.isPaused = false;
    if (!this.callback) {
      this.pausedRemaining = undefined;
      return undefined;
    }
    const rem = Math.max(0, this.pausedRemaining ?? 0);
    this.pausedRemaining = undefined;
    this.deadline = Date.now() + rem;
    this.handle = setTimeout(() => {
      const cb = this.callback;
      this.cancel();
      cb?.();
    }, rem);
    return this.deadline;
  }

  clampTo(maxRemainingMs: number): number | undefined {
    if (!this.callback) return undefined;
    const clamped = Math.max(0, Math.floor(maxRemainingMs));
    if (this.isPaused) {
      if (this.pausedRemaining !== undefined && this.pausedRemaining > clamped) {
        this.pausedRemaining = clamped;
      }
      return undefined;
    }
    if (this.deadline === undefined) return undefined;
    const rem = this.deadline - Date.now();
    if (rem <= clamped) return this.deadline;
    const cb = this.callback;
    return this.start(clamped, cb, false);
  }

  cancel(): void {
    if (this.handle) {
      clearTimeout(this.handle);
      this.handle = null;
    }
    this.callback = null;
    this.deadline = undefined;
    this.pausedRemaining = undefined;
    this.isPaused = false;
  }
}

export class TurnMachine {
  phase: RoomPhase = 'lobby';
  turnId = 0;
  spotlightPlayerId: string | undefined = undefined;
  rejectionsThisTurn = 0;
  returnPhase: 'plotting' | 'wave_plotting' | undefined = undefined;

  readonly waveEligibleIds = new Set<string>();
  readonly waveSubmissions = new Map<string, WaveSubmission>();
  readonly waveOrder: string[] = [];

  readonly phaseTimer = new PausableTimer();
  readonly timers: TurnTimerConfig;

  private lastSpotlightIndex = -1;
  private paused = false;

  constructor(timers?: Partial<TurnTimerConfig>) {
    this.timers = { ...DEFAULT_TURN_TIMERS, ...timers };
  }

  get isPaused(): boolean {
    return this.paused;
  }

  pause(): void {
    this.paused = true;
    this.phaseTimer.pause();
  }

  resume(): void {
    this.paused = false;
    this.phaseTimer.resume();
  }

  nextTurnId(): number {
    this.turnId += 1;
    return this.turnId;
  }

  pickNextSpotlight(connectedPlayerIds: string[]): string | undefined {
    if (connectedPlayerIds.length === 0) {
      this.spotlightPlayerId = undefined;
      return undefined;
    }
    if (this.spotlightPlayerId) {
      const idx = connectedPlayerIds.indexOf(this.spotlightPlayerId);
      if (idx >= 0) {
        const nextIdx = (idx + 1) % connectedPlayerIds.length;
        this.lastSpotlightIndex = nextIdx;
        this.spotlightPlayerId = connectedPlayerIds[nextIdx];
        return this.spotlightPlayerId;
      }
      const nextIdx =
        this.lastSpotlightIndex >= 0
          ? this.lastSpotlightIndex % connectedPlayerIds.length
          : 0;
      this.lastSpotlightIndex = nextIdx;
      this.spotlightPlayerId = connectedPlayerIds[nextIdx];
      return this.spotlightPlayerId;
    }
    const nextIdx = (this.lastSpotlightIndex + 1) % connectedPlayerIds.length;
    this.lastSpotlightIndex = nextIdx;
    this.spotlightPlayerId = connectedPlayerIds[nextIdx];
    return this.spotlightPlayerId;
  }

  enterCapReached(mode: PromptMode): void {
    this.phaseTimer.cancel();
    this.phase = 'cap_reached';
    this.returnPhase = mode === 'chaos_code' ? 'wave_plotting' : 'plotting';
    this.spotlightPlayerId = undefined;
    this.clearWaveState();
  }

  enterPlotting(
    spotlightPlayerId: string | undefined,
    timeoutMs: number,
    onTimeout: () => void,
    bumpTurn = true,
  ): void {
    this.phaseTimer.cancel();
    this.clearWaveState();
    this.returnPhase = undefined;
    if (bumpTurn) {
      this.turnId += 1;
      this.rejectionsThisTurn = 0;
    }
    this.phase = 'plotting';
    this.spotlightPlayerId = spotlightPlayerId;
    if (spotlightPlayerId) {
      this.phaseTimer.start(timeoutMs, onTimeout, this.paused);
    }
  }

  enterCooking(onTimeout: () => void): void {
    this.phaseTimer.cancel();
    this.phase = 'cooking';
    this.phaseTimer.start(this.timers.cookTimeoutMs, onTimeout, this.paused);
  }

  enterCommitting(): void {
    this.phaseTimer.cancel();
    this.phase = 'committing';
  }

  enterDropped(revealMode: 'secret' | 'open', onTimeout: () => void): void {
    this.phaseTimer.cancel();
    this.phase = 'dropped';
    const beatMs =
      revealMode === 'secret' ? this.timers.secretDropBeatMs : this.timers.openDropBeatMs;
    this.phaseTimer.start(beatMs, onTimeout, this.paused);
  }

  enterWavePlotting(
    eligiblePlayerIds: string[],
    onTimeout: () => void,
    bumpTurn = true,
  ): void {
    this.phaseTimer.cancel();
    this.clearWaveState();
    this.returnPhase = undefined;
    this.spotlightPlayerId = undefined;
    if (bumpTurn) {
      this.turnId += 1;
      this.rejectionsThisTurn = 0;
    }
    this.phase = 'wave_plotting';
    for (const id of eligiblePlayerIds) {
      this.waveEligibleIds.add(id);
    }
    this.phaseTimer.start(this.timers.wavePlotTimeoutMs, onTimeout, this.paused);
  }

  addWaveSubmission(sub: WaveSubmission): boolean {
    if (this.phase !== 'wave_plotting') return false;
    if (this.waveSubmissions.has(sub.playerId)) return false;
    this.waveEligibleIds.add(sub.playerId);
    this.waveSubmissions.set(sub.playerId, sub);
    this.waveOrder.push(sub.playerId);
    return true;
  }

  allWaveEligibleSubmitted(connectedPlayerIds: string[]): boolean {
    const activeEligible = [...this.waveEligibleIds].filter((id) =>
      connectedPlayerIds.includes(id),
    );
    if (activeEligible.length === 0) return this.waveSubmissions.size > 0;
    return activeEligible.every((id) => this.waveSubmissions.has(id));
  }

  getFrozenWaveSubmissions(): WaveSubmission[] {
    const out: WaveSubmission[] = [];
    for (const pid of this.waveOrder) {
      const sub = this.waveSubmissions.get(pid);
      if (sub) out.push(sub);
    }
    return out;
  }

  enterWaveCooking(onTimeout: () => void): void {
    this.phaseTimer.cancel();
    this.phase = 'wave_cooking';
    this.phaseTimer.start(this.timers.cookTimeoutMs, onTimeout, this.paused);
  }

  enterWaveDropped(onTimeout: () => void): void {
    this.phaseTimer.cancel();
    this.phase = 'wave_dropped';
    this.phaseTimer.start(this.timers.waveDropBeatMs, onTimeout, this.paused);
  }

  clampDropBeat(): void {
    if (this.phase === 'dropped' || this.phase === 'wave_dropped') {
      this.phaseTimer.clampTo(this.timers.revealClampMs);
    }
  }

  clearWaveState(): void {
    this.waveEligibleIds.clear();
    this.waveSubmissions.clear();
    this.waveOrder.length = 0;
  }

  dispose(): void {
    this.phaseTimer.cancel();
    this.clearWaveState();
  }

  getTurnState(connectedPlayerIds: string[] = []): TurnState {
    const state: TurnState = {
      turnId: this.turnId,
    };
    if (this.spotlightPlayerId) {
      state.spotlightPlayerId = this.spotlightPlayerId;
    }
    if (this.phaseTimer.deadlineMs !== undefined) {
      state.deadlineMs = this.phaseTimer.deadlineMs;
    }
    if (this.phase === 'wave_plotting' || this.phase === 'wave_cooking') {
      const total = new Set<string>([...this.waveEligibleIds, ...connectedPlayerIds]).size;
      state.readyCount = this.waveSubmissions.size;
      state.totalCount = Math.max(total, this.waveSubmissions.size);
      state.submittedPlayerIds = [...this.waveSubmissions.keys()];
    }
    if (this.phase === 'cap_reached' && this.returnPhase) {
      state.returnPhase = this.returnPhase;
    }
    return state;
  }
}
