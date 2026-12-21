// Live route monitor background service, event subscriptions, adaptive polling, and status bar sync (v2.3.3).
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import '../protocol'
import {
  clearLiveCollectorCache,
  collectLiveMonitorSnapshot,
  type LiveCommandRunner
} from '../live/collector'
import { formatLiveStatusBar } from '../live/status-bar'
import type { LiveMonitorSnapshot } from '../live/types'
import { isIsolatedCheckOrTestHost, readFromDisk } from '../storage-sync'
import {
  DEFAULT_LOCALE,
  createEmptyConfig,
  pickText,
  type StageConfig,
  type StageId,
  type UiLocale
} from '../types'
import { isEpochActive } from './runtime'
import { isAutomatedTestOrCheckRuntime } from './watcher'

export const LIVE_STATUS_BAR_ID = 'live-route'

const ACTIVE_POLL_INTERVAL_MS = 4_000
const IDLE_POLL_INTERVAL_MS = 10_000
const MIN_CACHE_AGE_MS = 1_500
const WORKSPACE_EVENT_DEBOUNCE_MS = 150
const AGENT_EVENT_DEBOUNCE_MS = 300
const LIFECYCLE_EVENT_DEBOUNCE_MS = 400
const OPEN_LIVE_INTENT_TTL_MS = 15_000

let customLiveRunnerForTest: LiveCommandRunner | null = null

export function setLiveCommandRunnerForTest(runner: LiveCommandRunner | null): void {
  customLiveRunnerForTest = runner
  clearLiveCollectorCache()
}

export function shouldStartLiveMonitor(): boolean {
  if (customLiveRunnerForTest !== null) {
    return true
  }
  if (isAutomatedTestOrCheckRuntime()) {
    return false
  }
  return process.env.ORCA_MODEL_ROUTER_DISABLE_LIVE?.trim() !== '1'
}

export interface LiveMonitorController {
  handleLiveGet: (input?: {
    workspaceId?: string
    includeAll?: boolean
    forceRefresh?: boolean
  }) => Promise<LiveMonitorSnapshot>
  markOpenLiveIntent: (nowMs?: number) => void
  consumeOpenLiveIntent: (nowMs?: number) => boolean
  start: () => Disposable[]
  triggerRefresh: (force?: boolean) => void
  dispose: () => void
}

function readCurrentStagesAndLocale(): {
  stages: Record<StageId, StageConfig>
  locale: UiLocale
} {
  if (isIsolatedCheckOrTestHost() && customLiveRunnerForTest === null) {
    const empty = createEmptyConfig(DEFAULT_LOCALE)
    return { stages: empty.stages, locale: empty.locale }
  }
  try {
    const disk = readFromDisk()
    if (disk.kind === 'ok') {
      return { stages: disk.config.stages, locale: disk.config.locale }
    }
  } catch {
    // Fall back cleanly to empty config
  }
  const empty = createEmptyConfig(DEFAULT_LOCALE)
  return { stages: empty.stages, locale: empty.locale }
}

function snapshotHasActiveWork(snapshot: LiveMonitorSnapshot): boolean {
  if (snapshot.hermesProcesses.length > 0) return true
  return snapshot.workspaces.some(
    (w) => w.activeAgentCount > 0 || w.waitingCount > 0 || w.stalledCount > 0
  )
}

function computeIdleSnapshotKey(snapshot: LiveMonitorSnapshot): string {
  return JSON.stringify({
    cliAvailable: snapshot.cliAvailable,
    unavailableReason: snapshot.unavailableReason,
    focusedWorkspaceId: snapshot.focusedWorkspaceId,
    statusBarText: snapshot.statusBarText,
    statusBarTone: snapshot.statusBarTone,
    hermesPids: snapshot.hermesProcesses.map((p) => p.pid),
    workspaces: snapshot.workspaces.map((w) => ({
      id: w.worktreeId,
      focused: w.isFocused,
      active: w.activeAgentCount,
      waiting: w.waitingCount,
      stalled: w.stalledCount,
      verdict: w.latestVerdict,
      agentCount: w.agents.length,
      latestAgentUpdated: w.agents[0]?.updatedAt ?? null,
      dispatches: w.dispatches.map((d) => ({
        id: d.dispatchId,
        state: d.state,
        liveness: d.liveness,
        waitingOnHuman: d.waitingOnHuman,
        verdict: d.verdict
      }))
    }))
  })
}

function makeIsolatedUnavailableSnapshot(
  focusedWorkspaceId: string | null,
  focusedDisplayName: string | null,
  locale: UiLocale
): LiveMonitorSnapshot {
  const base: LiveMonitorSnapshot = {
    generatedAt: Date.now(),
    focusedWorkspaceId,
    focusedDisplayName,
    cliAvailable: false,
    unavailableReason: pickText(
      locale,
      'Live CLI scan skipped in isolated test/check environment.',
      '当前为测试隔离环境，已跳过实时命令行采集'
    ),
    workspaces: [],
    hermesProcesses: [],
    statusBarText: pickText(locale, 'Live: Unavailable', '实时: 不可用'),
    statusBarTone: 'warning',
    statusBarTooltip: pickText(
      locale,
      'Multi-Model Dynamic Router — Live Monitor inactive',
      '多模型动态路由 — 实时监控未启用'
    )
  }
  const bar = formatLiveStatusBar(base, locale)
  return {
    ...base,
    statusBarText: bar.text,
    statusBarTone: bar.tone,
    statusBarTooltip: bar.tooltip
  }
}

export function createLiveMonitorController(
  orca: OrcaWorkerApi,
  epoch: number
): LiveMonitorController {
  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let inFlightCollect: Promise<LiveMonitorSnapshot> | null = null
  let latestSnapshot: LiveMonitorSnapshot | null = null
  let lastCollectedAt = 0
  let lastStatusBarKey: string | null = null
  let lastBroadcastIdleKey: string | null = null
  let cachedFocusedWorkspaceId: string | null = null
  let cachedFocusedDisplayName: string | null = null
  let pendingLiveTabAt: number | null = null
  let pendingFollowUpRefresh = false
  let pendingFollowUpForceBroadcast = false
  const eventDisposables: Disposable[] = []

  const isAlive = (): boolean => !disposed && isEpochActive(epoch)

  const consumeOpenLiveIntentInternal = (nowMs = Date.now()): boolean => {
    if (pendingLiveTabAt === null) {
      return false
    }
    const age = nowMs - pendingLiveTabAt
    pendingLiveTabAt = null
    return age >= 0 && age <= OPEN_LIVE_INTENT_TTL_MS
  }

  const clearTimers = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  }

  const readFocusedContext = async (): Promise<{
    workspaceId: string | null
    displayName: string | null
  }> => {
    const canReadWorkspace =
      orca.host.has('workspace.readContext') &&
      (!Array.isArray(orca.grantedCapabilities) ||
        orca.grantedCapabilities.includes('workspace:read'))

    if (!canReadWorkspace) {
      return {
        workspaceId: cachedFocusedWorkspaceId,
        displayName: cachedFocusedDisplayName
      }
    }

    try {
      const ctx = await orca.host.call('workspace.readContext')
      if (ctx) {
        if (!ctx.workspaceId) {
          orca.log(
            'model-router: live focus context has no workspaceId (displayName=' +
              String(ctx.displayName) +
              ')'
          )
        }
        cachedFocusedWorkspaceId = ctx.workspaceId ?? null
        cachedFocusedDisplayName = ctx.displayName || null
      } else {
        cachedFocusedWorkspaceId = null
        cachedFocusedDisplayName = null
      }
    } catch {
      // Preserve last known focused workspace if host call fails transiently
    }

    return {
      workspaceId: cachedFocusedWorkspaceId,
      displayName: cachedFocusedDisplayName
    }
  }

  const maybePushLiveStatusBar = async (
    snapshot: LiveMonitorSnapshot,
    locale: UiLocale
  ): Promise<void> => {
    if (!isAlive() || !orca.host.has('statusBar.update')) {
      return
    }

    const payload = snapshot.cliAvailable
      ? {
          id: LIVE_STATUS_BAR_ID,
          text: snapshot.statusBarText,
          icon: 'gauge' as const,
          tone: snapshot.statusBarTone,
          tooltip: snapshot.statusBarTooltip
        }
      : {
          id: LIVE_STATUS_BAR_ID,
          text: pickText(locale, 'Live: Unavailable', '实时: 不可用'),
          icon: 'gauge' as const,
          tone: 'warning' as const,
          tooltip:
            snapshot.unavailableReason ??
            snapshot.statusBarTooltip ??
            pickText(
              locale,
              'Multi-Model Dynamic Router — Live Monitor unavailable (click to open)',
              '多模型动态路由 — 实时监控暂不可用（点击打开实时监控）'
            )
        }
    const key = JSON.stringify({
      text: payload.text,
      tone: payload.tone,
      tooltip: payload.tooltip
    })
    if (key === lastStatusBarKey) {
      return
    }

    try {
      await orca.host.call('statusBar.update', payload)
      if (isAlive()) {
        lastStatusBarKey = key
      }
    } catch {
      // Do not update lastStatusBarKey on failure so next cycle can retry cleanly
    }
  }

  const maybeBroadcastLiveSnapshot = (
    snapshot: LiveMonitorSnapshot,
    forceBroadcast: boolean
  ): void => {
    if (!isAlive()) return
    const active = snapshotHasActiveWork(snapshot)
    const idleKey = computeIdleSnapshotKey(snapshot)
    if (!forceBroadcast && !active && idleKey === lastBroadcastIdleKey) {
      return
    }
    lastBroadcastIdleKey = idleKey
    try {
      orca.panels.post('live.updated', snapshot)
    } catch {
      // Ignore panel post errors if no panel is open
    }
  }

  const scheduleNextPoll = (snapshot: LiveMonitorSnapshot | null): void => {
    if (!isAlive() || !shouldStartLiveMonitor()) {
      return
    }
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    const delayMs =
      snapshot && snapshotHasActiveWork(snapshot)
        ? ACTIVE_POLL_INTERVAL_MS
        : IDLE_POLL_INTERVAL_MS
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (!isAlive()) return
      void collectNow({
        forceRefresh: true,
        broadcast: true,
        forceBroadcast: false,
        updateStatusBar: true
      }).then(
        () => scheduleNextPoll(latestSnapshot),
        () => scheduleNextPoll(latestSnapshot)
      )
    }, delayMs)
    pollTimer.unref?.()
  }

  const collectNow = async (opts: {
    workspaceIdOverride?: string
    forceRefresh?: boolean
    broadcast?: boolean
    forceBroadcast?: boolean
    updateStatusBar?: boolean
  }): Promise<LiveMonitorSnapshot> => {
    const now = Date.now()
    if (
      !opts.forceRefresh &&
      !opts.workspaceIdOverride &&
      latestSnapshot !== null &&
      now - lastCollectedAt < MIN_CACHE_AGE_MS
    ) {
      return latestSnapshot
    }

    if (inFlightCollect !== null && !opts.workspaceIdOverride) {
      if (opts.forceRefresh || opts.broadcast) {
        pendingFollowUpRefresh = true
        if (opts.forceBroadcast) {
          pendingFollowUpForceBroadcast = true
        }
      }
      return inFlightCollect
    }

    const run = (async (): Promise<LiveMonitorSnapshot> => {
      const ctx = await readFocusedContext()
      const targetWorkspaceId = opts.workspaceIdOverride ?? ctx.workspaceId
      const targetDisplayName = opts.workspaceIdOverride ? null : ctx.displayName
      const { stages, locale } = readCurrentStagesAndLocale()

      if (!shouldStartLiveMonitor()) {
        return makeIsolatedUnavailableSnapshot(targetWorkspaceId, targetDisplayName, locale)
      }

      const snapshot = await collectLiveMonitorSnapshot({
        focusedWorkspaceId: targetWorkspaceId,
        focusedDisplayName: targetDisplayName,
        stages,
        locale,
        runner: customLiveRunnerForTest ?? undefined,
        shouldCommit: isAlive
      })

      if (isAlive() && !opts.workspaceIdOverride) {
        latestSnapshot = snapshot
        lastCollectedAt = Date.now()
        if (opts.updateStatusBar) {
          await maybePushLiveStatusBar(snapshot, locale)
        }
        if (opts.broadcast) {
          maybeBroadcastLiveSnapshot(snapshot, opts.forceBroadcast === true)
        }
      }

      return snapshot
    })()

    if (!opts.workspaceIdOverride) {
      inFlightCollect = run
      const clearInFlight = (): void => {
        if (inFlightCollect === run) {
          inFlightCollect = null
        }
        if (pendingFollowUpRefresh && isAlive() && shouldStartLiveMonitor()) {
          const followUpForceBroadcast = pendingFollowUpForceBroadcast
          pendingFollowUpRefresh = false
          pendingFollowUpForceBroadcast = false
          void collectNow({
            forceRefresh: true,
            broadcast: true,
            forceBroadcast: followUpForceBroadcast,
            updateStatusBar: true
          }).then(
            () => scheduleNextPoll(latestSnapshot),
            () => scheduleNextPoll(latestSnapshot)
          )
        }
      }
      void run.then(clearInFlight, clearInFlight)
    }

    return run
  }

  const scheduleDebouncedRefresh = (delayMs: number): void => {
    if (!isAlive() || !shouldStartLiveMonitor()) {
      return
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!isAlive()) return
      void collectNow({
        forceRefresh: true,
        broadcast: true,
        forceBroadcast: false,
        updateStatusBar: true
      }).then(
        () => scheduleNextPoll(latestSnapshot),
        () => scheduleNextPoll(latestSnapshot)
      )
    }, delayMs)
    debounceTimer.unref?.()
  }

  return {
    async handleLiveGet(input) {
      const pendingOpenLiveTab = consumeOpenLiveIntentInternal()
      const snapshot = await collectNow({
        workspaceIdOverride: input?.workspaceId,
        forceRefresh: input?.forceRefresh === true,
        broadcast: false,
        updateStatusBar: shouldStartLiveMonitor() && !input?.workspaceId
      })
      return pendingOpenLiveTab ? { ...snapshot, pendingOpenLiveTab: true } : snapshot
    },

    markOpenLiveIntent(nowMs = Date.now()) {
      if (!isAlive()) return
      pendingLiveTabAt = nowMs
    },

    consumeOpenLiveIntent(nowMs = Date.now()) {
      if (!isAlive()) return false
      return consumeOpenLiveIntentInternal(nowMs)
    },

    triggerRefresh(force = true) {
      if (!isAlive() || !shouldStartLiveMonitor()) return
      void collectNow({
        forceRefresh: force,
        broadcast: true,
        forceBroadcast: force,
        updateStatusBar: true
      }).then(
        () => scheduleNextPoll(latestSnapshot),
        () => scheduleNextPoll(latestSnapshot)
      )
    },

    start(): Disposable[] {
      if (!isAlive() || !shouldStartLiveMonitor()) {
        return []
      }

      const safeSubscribe = <
        E extends
          | 'workspace.changed'
          | 'agent.status.changed'
          | 'workspace.created'
          | 'workspace.removed'
      >(
        event: E,
        handler: (payload: unknown) => void
      ): void => {
        try {
          const disposable = orca.events.on(event, (payload) => {
            if (!isAlive()) return
            handler(payload)
          })
          eventDisposables.push(disposable)
        } catch {
          // Gracefully degrade if host/manifest omits an event subscription
        }
      }

      safeSubscribe('workspace.changed', (raw) => {
        const payload = raw as {
          context?: { workspaceId?: string; displayName?: string } | null
        } | null
        if (payload && 'context' in payload) {
          cachedFocusedWorkspaceId = payload.context?.workspaceId ?? null
          cachedFocusedDisplayName = payload.context?.displayName ?? null
        }
        scheduleDebouncedRefresh(WORKSPACE_EVENT_DEBOUNCE_MS)
      })

      safeSubscribe('agent.status.changed', () => {
        scheduleDebouncedRefresh(AGENT_EVENT_DEBOUNCE_MS)
      })

      safeSubscribe('workspace.created', () => {
        scheduleDebouncedRefresh(LIFECYCLE_EVENT_DEBOUNCE_MS)
      })

      safeSubscribe('workspace.removed', () => {
        scheduleDebouncedRefresh(LIFECYCLE_EVENT_DEBOUNCE_MS)
      })

      void collectNow({
        forceRefresh: true,
        broadcast: true,
        forceBroadcast: false,
        updateStatusBar: true
      }).then(
        () => scheduleNextPoll(latestSnapshot),
        () => scheduleNextPoll(latestSnapshot)
      )

      return [...eventDisposables]
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      clearTimers()
      inFlightCollect = null
      latestSnapshot = null
      lastStatusBarKey = null
      lastBroadcastIdleKey = null
      pendingLiveTabAt = null
      pendingFollowUpRefresh = false
      pendingFollowUpForceBroadcast = false
      for (const disposable of eventDisposables) {
        try {
          disposable.dispose()
        } catch {
          // ignore teardown errors
        }
      }
      eventDisposables.length = 0
      clearLiveCollectorCache()
    }
  }
}
