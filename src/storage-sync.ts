// Unified storage barrel for novarave.model-router (v2.3.3).
import type { RoutingSaveInput } from './protocol'
import type { ModelOption, RoutingConfig } from './types'
import { clearAccountQuotaCache } from './storage/probes-accounts'
import {
  clearCliModelsOnlyCache,
  getKnownModelsSnapshot,
  peekCliModelsCache
} from './storage/probes-cli'
import { clearHermesHealthCache } from './storage/probes-hermes'
import {
  normalizeRoutingInput as normalizeRoutingInputCore,
  parseStoredConfig as parseStoredConfigCore,
  validateStoredConfig as validateStoredConfigCore,
  type CapabilityContext,
  type ValidatedStoredConfigResult
} from './storage/validation'

export {
  CUSTOM_MODEL_SENTINEL,
  MAX_MODEL_ID_LENGTH,
  MAX_MODELS_PER_STAGE,
  MAX_NOTE_LENGTH,
  ModelRouterError,
  validateModelId
} from './types'

export * from './storage/fs-safe'
export * from './storage/render'
export * from './storage/probes-cli'
export * from './storage/probes-accounts'
export * from './storage/probes-hermes'
export * from './storage/disk-sync'

export {
  AMBIGUOUS_MARKER_DETAIL,
  MALFORMED_MARKER_DETAIL,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_KNOWN_HEADERS,
  MANAGED_BLOCK_KNOWN_HEADER_EN,
  MANAGED_BLOCK_KNOWN_HEADER_ZH,
  MANAGED_BLOCK_SIGNATURE,
  MANAGED_BLOCK_START,
  STALE_DISPATCH_DETAIL,
  UNCLOSED_FENCE_DETAIL,
  dispatchMapsMatch,
  getManagedBlockHeader,
  hasStrictSignedBlock,
  inspectMarkers,
  isValidModelId,
  localizeMarkerDetail,
  markerFailureDetail,
  removeManagedBlockFromText,
  resolveExplicitDiskEfforts,
  sanitizeNote,
  serializeRoutingConfig,
  upsertManagedBlock,
  type CapabilityContext,
  type MarkerState,
  type ValidatedStoredConfigResult
} from './storage/validation'

export function clearCliModelsCache(): void {
  clearCliModelsOnlyCache()
  clearHermesHealthCache()
  clearAccountQuotaCache()
}

export function normalizeRoutingInput(
  input: RoutingSaveInput | RoutingConfig,
  now = Date.now(),
  knownModels: readonly ModelOption[] = getKnownModelsSnapshot(now),
  options?: { allowUnverifiedEffort?: boolean; authoritativeModels?: readonly ModelOption[] }
): RoutingConfig {
  return normalizeRoutingInputCore(
    input,
    now,
    {
      knownModels,
      authoritativeModels: options?.authoritativeModels ?? null
    },
    { allowUnverifiedEffort: options?.allowUnverifiedEffort }
  )
}

export function validateStoredConfig(
  raw: unknown,
  knownModels?: readonly ModelOption[]
): ValidatedStoredConfigResult {
  const freshCli = peekCliModelsCache()
  const capability: CapabilityContext = {
    knownModels: knownModels ?? getKnownModelsSnapshot(),
    authoritativeModels:
      knownModels !== undefined ? knownModels : freshCli?.fresh ? freshCli.value : null
  }
  return validateStoredConfigCore(raw, capability)
}

export function parseStoredConfig(
  raw: unknown,
  knownModels?: readonly ModelOption[]
): RoutingConfig | null {
  const freshCli = peekCliModelsCache()
  const capability: CapabilityContext = {
    knownModels: knownModels ?? getKnownModelsSnapshot(),
    authoritativeModels:
      knownModels !== undefined ? knownModels : freshCli?.fresh ? freshCli.value : null
  }
  return parseStoredConfigCore(raw, capability)
}
