// Panel <-> worker typed RPC & event contract for novarave.model-router (v2.3.3).
import type {
  LiveFocusTargetInput,
  LiveFocusTargetResult,
  LiveMonitorSnapshot
} from './live/types'
import type { RouterSnapshot, RoutingConfig, StageConfig, StageId, UiLocale } from './types'
import type { UsageRangeId, UsageSnapshot } from './usage/types'

export {}

export interface RemoveManagedBlocksOutcome {
  ok: boolean
  removedCount: number
  unchangedCount: number
  failedTargets: { label: string; detail: string }[]
}

export interface RemoveManagedBlocksResponse {
  snapshot: RouterSnapshot
  outcome: RemoveManagedBlocksOutcome
}

declare module 'orca' {
  interface PluginRequests {
    /** Load current global routing config, environment diagnostics, and rendered previews (read-only). */
    'routing.get': { output: RouterSnapshot }
    /** Save full 4-stage multi-model routing config with optimistic baseline concurrency check. */
    'routing.save': {
      input: {
        locale: UiLocale
        syncGlobalRules: boolean
        stages: Record<StageId, StageConfig>
        /** Baseline updatedAt from last loaded snapshot (rejects on external/other-panel conflict unless forceOverwrite). */
        expectedUpdatedAt?: number | null
        /** Raw SHA-256 fingerprint of baseline model-routing.json (catches external edits preserving updatedAt). */
        expectedSha256?: string | null
        /** Explicit override for recovering a corrupted disk file after user confirmation. */
        forceOverwrite?: boolean
        /** Raw SHA-256 fingerprint of the corrupted file being recovered (prevents overwriting if file became valid). */
        expectedCorruptFingerprint?: string | null
      }
      output: RouterSnapshot
    }
    /** Re-scan local installed models, account quotas, sync targets, and optional Hermes health without modifying config. */
    'routing.refreshDiagnostics': { output: RouterSnapshot }
    /** Re-write ~/.orca/model-routing.{json,md} and managed global rule blocks from current persisted config. */
    'routing.syncNow': {
      input?: {
        expectedUpdatedAt?: number | null
        expectedSha256?: string | null
        forceOverwrite?: boolean
        expectedCorruptFingerprint?: string | null
      }
      output: RouterSnapshot
    }
    /** Reset config to a clean blank state, preserving locale and syncGlobalRules unless explicitly specified. */
    'routing.reset': {
      input?: {
        locale?: UiLocale
        syncGlobalRules?: boolean
        expectedUpdatedAt?: number | null
        expectedSha256?: string | null
        forceOverwrite?: boolean
        expectedCorruptFingerprint?: string | null
      }
      output: RouterSnapshot
    }
    /** Cleanly remove managed ORCA-MODEL-ROUTER blocks from global rule files (e.g. before uninstall). */
    'routing.removeManagedBlocks': {
      input?: {
        /** When true, also sets syncGlobalRules=false on valid disk config AFTER removing blocks so next save won't re-inject. */
        disableSync?: boolean
        expectedUpdatedAt?: number | null
        expectedSha256?: string | null
      }
      output: RemoveManagedBlocksResponse
    }
    /** Read live workspace / agent / worker / external Hermes process status (strictly read-only). */
    'live.get': {
      input?: {
        workspaceId?: string
        pinnedWorkspaceId?: string | null
        includeAll?: boolean
        forceRefresh?: boolean
      }
      output: LiveMonitorSnapshot
    }
    /** Consume one-shot intent to open the live monitor tab after model-router.openLive. */
    'live.consumeOpenIntent': {
      output: { openLive: boolean }
    }
    /** Focus/open a workspace or terminal pane in Orca when clicking a Live Monitor card or tag. */
    'live.focusTarget': {
      input: LiveFocusTargetInput
      output: LiveFocusTargetResult
    }
    /** Read-only local token usage & official API cost analytics across projects and models. */
    'usage.get': {
      input: { range?: UsageRangeId; forceRefresh?: boolean } | null | undefined
      output: UsageSnapshot
    }
  }

  interface PluginPanelEvents {
    /** Broadcast to every open panel whenever routing config or diagnostics change. */
    'routing.updated': RouterSnapshot
    /** Broadcast to open panels whenever focused workspace or live agent/worker status updates. */
    'live.updated': LiveMonitorSnapshot
    /** Hint asking open panels to switch directly to the live monitor tab. */
    'live.openTab': { requestedAt: number }
  }
}

export type RoutingSaveInput = {
  locale: UiLocale
  syncGlobalRules: boolean
  stages: Record<StageId, StageConfig>
  expectedUpdatedAt?: number | null
  expectedSha256?: string | null
  forceOverwrite?: boolean
  expectedCorruptFingerprint?: string | null
}

export type RoutingConfigJson = RoutingConfig
