import {
  CAPS,
  stripProtoKeys,
  type MonsterSnapshot,
  type MonsterSnapshotLayer,
  type PromptMode,
  type RevealMode,
  type RoomSettings,
  type SeedType,
} from '@patchwork/shared';
import { compileLayerSource, type CompiledLayer } from '../compiler/index.js';
import { createSeedWorld } from '../physics/index.js';
import type { PreFlightPool } from '../preflight/index.js';

const VALID_SEEDS = new Set<SeedType>(['arena', 'platformer', 'toybox']);
const VALID_MODES = new Set<PromptMode>(['exquisite_corpse', 'chaos_code']);
const VALID_REVEAL = new Set<RevealMode>(['secret', 'open']);

export interface CompiledImportLayer extends MonsterSnapshotLayer {
  compiled: CompiledLayer;
}

export function isValidSeed(v: unknown): v is SeedType {
  return typeof v === 'string' && VALID_SEEDS.has(v as SeedType);
}

export function isValidMode(v: unknown): v is PromptMode {
  return typeof v === 'string' && VALID_MODES.has(v as PromptMode);
}

export function isValidRevealMode(v: unknown): v is RevealMode {
  return typeof v === 'string' && VALID_REVEAL.has(v as RevealMode);
}

export function buildMonsterSnapshot(
  seed: SeedType,
  settings: RoomSettings,
  layers: Array<{
    title: string;
    summary: string;
    prompt: string;
    source: string;
    enabled: boolean;
  }>,
): MonsterSnapshot {
  return {
    schemaVersion: 1,
    seed,
    settings: {
      seed: settings.seed,
      mode: settings.mode,
      revealMode: settings.revealMode,
    },
    layers: layers.map((l) => ({
      title: l.title,
      summary: l.summary,
      prompt: l.prompt,
      source: l.source,
      enabled: l.enabled,
    })),
  };
}

export function measureExportEnvelopeBytes(snapshot: MonsterSnapshot): number {
  const exportedBytes = Buffer.byteLength(
    JSON.stringify({ type: 'room:monster_exported', snapshot }),
    'utf8',
  );
  const importedBytes = Buffer.byteLength(
    JSON.stringify({ type: 'room:import_monster', snapshot }),
    'utf8',
  );
  return Math.max(exportedBytes, importedBytes);
}

export function validateMonsterSnapshotSchema(
  raw: unknown,
): { ok: true; snapshot: MonsterSnapshot } | { ok: false; error: string } {
  let clean: unknown;
  try {
    clean = stripProtoKeys(raw);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid snapshot structure.',
    };
  }

  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) {
    return { ok: false, error: 'Monster snapshot must be an object.' };
  }

  const obj = clean as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return { ok: false, error: 'Unsupported monster schemaVersion (expected 1).' };
  }
  if (!isValidSeed(obj.seed)) {
    return { ok: false, error: 'Invalid seed in monster snapshot.' };
  }

  const settingsObj = obj.settings;
  if (!settingsObj || typeof settingsObj !== 'object' || Array.isArray(settingsObj)) {
    return { ok: false, error: 'Missing settings in monster snapshot.' };
  }
  const s = settingsObj as Record<string, unknown>;
  const settingsSeed = s.seed ?? obj.seed;
  if (!isValidSeed(settingsSeed) || !isValidMode(s.mode) || !isValidRevealMode(s.revealMode)) {
    return { ok: false, error: 'Invalid settings in monster snapshot.' };
  }

  if (!Array.isArray(obj.layers)) {
    return { ok: false, error: 'Monster snapshot layers must be an array.' };
  }
  if (obj.layers.length > CAPS.MAX_STORED_LAYERS) {
    return {
      ok: false,
      error: `Monster snapshot exceeds maximum ${CAPS.MAX_STORED_LAYERS} layers.`,
    };
  }

  const layers: MonsterSnapshotLayer[] = [];
  for (let i = 0; i < obj.layers.length; i++) {
    const item = obj.layers[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `Invalid layer entry at index ${i}.` };
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.title !== 'string' ||
      typeof rec.summary !== 'string' ||
      typeof rec.prompt !== 'string' ||
      typeof rec.source !== 'string' ||
      typeof rec.enabled !== 'boolean'
    ) {
      return { ok: false, error: `Malformed layer fields at index ${i}.` };
    }
    if (rec.prompt.length > CAPS.MAX_PROMPT_CHARS) {
      return {
        ok: false,
        error: `Layer ${i} prompt exceeds ${CAPS.MAX_PROMPT_CHARS} characters.`,
      };
    }
    const srcBytes = Buffer.byteLength(rec.source, 'utf8');
    if (srcBytes > CAPS.MAX_LAYER_SOURCE_BYTES) {
      return {
        ok: false,
        error: `Layer ${i} source exceeds ${CAPS.MAX_LAYER_SOURCE_BYTES} bytes.`,
      };
    }
    layers.push({
      title: rec.title.trim().slice(0, 60) || `Mutation #${i + 1}`,
      summary: rec.summary.trim().slice(0, 160),
      prompt: rec.prompt.trim().slice(0, CAPS.MAX_PROMPT_CHARS),
      source: rec.source,
      enabled: rec.enabled,
    });
  }

  const snapshot: MonsterSnapshot = {
    schemaVersion: 1,
    seed: obj.seed,
    settings: {
      seed: obj.seed,
      mode: s.mode,
      revealMode: s.revealMode,
    },
    layers,
  };

  if (measureExportEnvelopeBytes(snapshot) > CAPS.MAX_WS_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `Monster snapshot exceeds ${CAPS.MAX_WS_PAYLOAD_BYTES} byte limit.`,
    };
  }

  return { ok: true, snapshot };
}

export async function validateAndCompileMonsterImport(
  snapshot: MonsterSnapshot,
  preFlightPool: PreFlightPool,
): Promise<
  | { ok: true; compiledLayers: CompiledImportLayer[] }
  | { ok: false; error: string }
> {
  // Gate 1: compile every layer (enabled and disabled)
  const compiledLayers: CompiledImportLayer[] = [];
  for (let i = 0; i < snapshot.layers.length; i++) {
    const layer = snapshot.layers[i];
    try {
      const compiled = await compileLayerSource(layer.source);
      compiledLayers.push({ ...layer, compiled });
    } catch (err) {
      return {
        ok: false,
        error: `Import layer #${i + 1} (${layer.title}) failed Gate 1: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  if (compiledLayers.length === 0) {
    return { ok: true, compiledLayers };
  }

  const syntheticRoster = [
    { id: 'imp-p1', name: 'Import1', color: '#f43f5e' },
    { id: 'imp-p2', name: 'Import2', color: '#38bdf8' },
  ];

  // Gate 2: sequential stacking of all enabled layers on a fresh seed world
  const enabledCandidates = compiledLayers
    .map((l, idx) => ({ idx, layerId: `import_${idx}`, compiled: l.compiled, enabled: l.enabled }))
    .filter((x) => x.enabled);

  if (enabledCandidates.length > 0) {
    const fresh = createSeedWorld(snapshot.seed, syntheticRoster);
    const batchRes = await preFlightPool.validateBatch({
      baseWorld: fresh.world,
      baseShellState: fresh.shellState,
      activeLayers: [],
      candidates: enabledCandidates.map((c) => ({
        layerId: c.layerId,
        compiled: c.compiled,
      })),
    });
    const failed = batchRes.results.find((r) => !r.ok);
    if (failed) {
      return {
        ok: false,
        error: `Import layer ${failed.layerId} failed Gate 2: ${failed.error ?? 'pre-flight rejected'}`,
      };
    }
  }

  // Gate 2: validate each disabled layer individually against a fresh seed world so enabling it later is safe
  const disabledCandidates = compiledLayers
    .map((l, idx) => ({ idx, layerId: `import_dis_${idx}`, compiled: l.compiled, enabled: l.enabled }))
    .filter((x) => !x.enabled);

  for (const cand of disabledCandidates) {
    const fresh = createSeedWorld(snapshot.seed, syntheticRoster);
    const res = await preFlightPool.validateBatch({
      baseWorld: fresh.world,
      baseShellState: fresh.shellState,
      activeLayers: [],
      candidates: [{ layerId: cand.layerId, compiled: cand.compiled }],
    });
    const r = res.results[0];
    if (!r || !r.ok) {
      return {
        ok: false,
        error: `Import disabled layer #${cand.idx + 1} failed Gate 2: ${
          r?.error ?? 'pre-flight rejected'
        }`,
      };
    }
  }

  return { ok: true, compiledLayers };
}
