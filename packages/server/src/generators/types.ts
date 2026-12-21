import type { SeedType } from '@patchwork/shared';

export interface GenerationContext {
  seedType: SeedType;
  playerCount: number;
  activeLayers: Array<{ id: string; title: string; summary: string; source?: string }>;
  prompt: string;
}

export type GenerationOutcome =
  | { status: 'ok'; source: string }
  | { status: 'rejected'; reason: string };

export interface LayerGenerator {
  readonly name: string;
  /** Optional startup self-check; the server awaits it before listening and aborts boot on rejection. */
  probe?(): Promise<void>;
  generate(ctx: GenerationContext, signal: AbortSignal): Promise<GenerationOutcome>;
  repair(
    ctx: GenerationContext,
    failedSource: string,
    error: string,
    signal: AbortSignal,
  ): Promise<GenerationOutcome>;
}
