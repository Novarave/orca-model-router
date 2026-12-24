// Live route monitor background service, event subscriptions, adaptive polling, and status bar sync (v2.4.7).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import '../protocol'
import {
  clearLiveCollectorCache,
  collectLiveMonitorSnapshot,
  type LiveCommandRunner
} from '../live/collector'
import { formatLiveStatusBar } from '../live/status-bar'
import type {
  LiveFocusTargetInput,
  LiveFocusTargetResult,
  LiveMonitorSnapshot
} from '../live/types'
import {
  findOrcaCliBinary,
  isIsolatedCheckOrTestHost,
  readFromDisk,
  resolvePaths
} from '../storage-sync'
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

const execFileAsync = promisify(execFile)

export const LIVE_STATUS_BAR_ID = 'live-route'

const ACTIVE_POLL_INTERVAL_MS = 4_000
const IDLE_POLL_INTERVAL_MS = 10_000
const MIN_CACHE_AGE_MS = 1_500
const TRANSIENT_CLI_FALLBACK_MAX_AGE_MS = 15_000
const WORKSPACE_EVENT_DEBOUNCE_MS = 150
const AGENT_EVENT_DEBOUNCE_MS = 300
const LIFECYCLE_EVENT_DEBOUNCE_MS = 400
const OPEN_LIVE_INTENT_TTL_MS = 15_000
const MAX_LIVE_GET_FOCUS_RETRIES = 3
const FOCUS_TERMINAL_CLI_TIMEOUT_MS = 3_000
const FOCUS_WORKTREE_CLI_TIMEOUT_MS = 4_000

export type LiveFocusCliRunner = (
  bin: string,
  args: readonly string[],
  options: { timeout: number }
) => Promise<{ stdout: string; stderr?: string }>

type CachedStagesAndLocale = {
  path: string
  mtimeMs: number
  size: number
  stages: Record<StageId, StageConfig>
  locale: UiLocale
}

let customLiveRunnerForTest: LiveCommandRunner | null = null
let customFocusCliRunnerForTest: LiveFocusCliRunner | null = null
let customNowForTest: (() => number) | null = null
let cachedStagesAndLocale: CachedStagesAndLocale | null = null
let stagesDiskReadCountForTest = 0

function currentNowMs(): number {
  return customNowForTest ? customNowForTest() : Date.now()
}

export function setLiveNowForTest(clock: (() => number) | null): void {
  customNowForTest = clock
}

export function setLiveCommandRunnerForTest(runner: LiveCommandRunner | null): void {
  customLiveRunnerForTest = runner
  cachedStagesAndLocale = null
  clearLiveCollectorCache()
}

export function setLiveFocusCliRunnerForTest(runner: LiveFocusCliRunner | null): void {
  customFocusCliRunnerForTest = runner
}

export function resetLiveStagesCacheForTest(): void {
  cachedStagesAndLocale = null
  stagesDiskReadCountForTest = 0
}

export function getLiveStagesDiskReadCountForTest(): number {
  return stagesDiskReadCountForTest
}

export function canRunLiveFocusCli(): boolean {
  if (customFocusCliRunnerForTest !== null) return true
  const skipEnv = process.env.ORCA_MODEL_ROUTER_SKIP_CLI?.trim().toLowerCase()
  if (skipEnv === '1' || skipEnv === 'true') return false
  if (process.env.ORCA_MODEL_ROUTER_DISABLE_LIVE?.trim() === '1') return false
  if (isAutomatedTestOrCheckRuntime() || isIsolatedCheckOrTestHost()) return false
  return true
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
    pinnedWorkspaceId?: string | null
    includeAll?: boolean
    forceRefresh?: boolean
  }) => Promise<LiveMonitorSnapshot>
  handleLiveFocusTarget: (input: LiveFocusTargetInput) => Promise<LiveFocusTargetResult>
  markOpenLiveIntent: (nowMs?: number) => void
  consumeOpenLiveIntent: (nowMs?: number) => boolean
  start: () => Disposable[]
  triggerRefresh: (force?: boolean) => void
  dispose: () => void
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function normalizeComparePathSimple(p: string | null | undefined): string {
  if (!p) return ''
  const trimmed = p.trim()
  if (!trimmed) return ''
  const normalized = trimmed.replace(/\\/g, '/')
  if (/^\/+$/.test(normalized)) return '/'
  if (/^[a-zA-Z]:\/+$/.test(normalized)) return `${normalized.slice(0, 2)}/`
  return normalized.replace(/\/+$/, '')
}

function parseCliOkFlag(stdout: string): boolean | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as { ok?: unknown } | null
    if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
      return parsed.ok
    }
  } catch {
    // Non-JSON output; rely on exit code
  }
  return null
}

function isWorkspaceNotFoundText(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('not_found') ||
    lower.includes('no worktree') ||
    lower.includes('does not exist')
  )
}

export function readCurrentStagesAndLocale(): {
  stages: Record<StageId, StageConfig>
  locale: UiLocale
} {
  if (isIsolatedCheckOrTestHost() && customLiveRunnerForTest === null) {
    cachedStagesAndLocale = null
    const empty = createEmptyConfig(DEFAULT_LOCALE)
    return { stages: empty.stages, locale: empty.locale }
  }
  const routingPath = resolvePaths().routingJsonPath
  let stat: fs.Stats | null = null
  try {
    const candidate = fs.statSync(routingPath)
    if (candidate.isFile()) {
      stat = candidate
      if (
        cachedStagesAndLocale !== null &&
        cachedStagesAndLocale.path === routingPath &&
        cachedStagesAndLocale.mtimeMs === candidate.mtimeMs &&
        cachedStagesAndLocale.size === candidate.size
      ) {
        return {
          stages: cachedStagesAndLocale.stages,
          locale: cachedStagesAndLocale.locale
        }
      }
    } else {
      cachedStagesAndLocale = null
    }
  } catch {
    cachedStagesAndLocale = null
  }
  try {
    stagesDiskReadCountForTest += 1
    const disk = readFromDisk()
    if (disk.kind === 'ok') {
      if (stat !== null) {
        cachedStagesAndLocale = {
          path: routingPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          stages: disk.config.stages,
          locale: disk.config.locale
        }
      } else {
        cachedStagesAndLocale = null
      }
      return { stages: disk.config.stages, locale: disk.config.locale }
    }
    cachedStagesAndLocale = null
  } catch {
    cachedStagesAndLocale = null
    // Fall back cleanly to empty config
  }
  const empty = createEmptyConfig(DEFAULT_LOCALE)
  return { stages: empty.stages, locale: empty.locale }
}

export function snapshotHasActiveWork(snapshot: LiveMonitorSnapshot): boolean {
  if (snapshot.hermesProcesses.length > 0) return true
  return snapshot.workspaces.some(
    (w) =>
      w.activeAgentCount > 0 ||
      (w.childActiveCount ?? 0) > 0 ||
      w.hasActiveStageDispatch === true ||
      w.activeStageAssessment?.stageDispatch === true ||
      w.waitingCount > 0 ||
      w.stalledCount > 0
  )
}

export function computeIdleSnapshotKey(snapshot: LiveMonitorSnapshot): string {
  return JSON.stringify({
    cliAvailable: snapshot.cliAvailable,
    unavailableReason: snapshot.unavailableReason,
    focusedWorkspaceId: snapshot.focusedWorkspaceId,
    pinnedWorkspaceId: snapshot.pinnedWorkspaceId ?? null,
    worktreeTruncated: snapshot.worktreeTruncated ?? false,
    statusBarText: snapshot.statusBarText,
    statusBarTone: snapshot.statusBarTone,
    hermesPids: snapshot.hermesProcesses.map((p) => p.pid),
    workspaces: snapshot.workspaces.map((w) => ({
      id: w.worktreeId,
      focused: w.isFocused,
      active: w.activeAgentCount,
      childActive: w.childActiveCount ?? 0,
      stageDispatch: w.hasActiveStageDispatch ?? false,
      stage: w.activeStageAssessment?.stage ?? null,
      matchedModel: w.activeStageAssessment?.matchedModel ?? null,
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
  locale: UiLocale,
  pinnedWorkspaceId: string | null = null
): LiveMonitorSnapshot {
  const base: LiveMonitorSnapshot = {
    generatedAt: currentNowMs(),
    focusedWorkspaceId,
    focusedDisplayName,
    pinnedWorkspaceId,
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
  type CollectResult = {
    snapshot: LiveMonitorSnapshot
    collectedFocusSeq: number
  }

  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let inFlightCollect: Promise<CollectResult> | null = null
  let inFlightPinnedId: string | null = null
  let inFlightFocusSeq = -1
  let inFlightAllowTransientFallback = false
  let latestSnapshot: LiveMonitorSnapshot | null = null
  let lastCollectedAt = 0
  let lastCollectedPinnedId: string | null = null
  let lastCollectedFocusSeq = -1
  let lastStatusBarKey: string | null = null
  let lastBroadcastIdleKey: string | null = null
  let focusSeq = 0
  let focusTargetSeq = 0
  let lastAuthoritativeFocusSeq = -1
  let cachedFocusedWorkspaceId: string | null = null
  let cachedFocusedDisplayName: string | null = null
  let activePinnedWorkspaceId: string | null = null
  let pendingLiveTabAt: number | null = null
  let pendingFollowUpRefresh = false
  let pendingFollowUpForceBroadcast = false
  let pendingFollowUpDisallowFallback = false
  const eventDisposables: Disposable[] = []

  const isAlive = (): boolean => !disposed && isEpochActive(epoch)

  const consumeOpenLiveIntentInternal = (nowMs = currentNowMs()): boolean => {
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
    resolvedFocusSeq: number
  }> => {
    const canReadWorkspace =
      orca.host.has('workspace.readContext') &&
      (!Array.isArray(orca.grantedCapabilities) ||
        orca.grantedCapabilities.includes('workspace:read'))

    if (!canReadWorkspace) {
      return {
        workspaceId: cachedFocusedWorkspaceId,
        displayName: cachedFocusedDisplayName,
        resolvedFocusSeq: focusSeq
      }
    }

    const reqFocusSeq = focusSeq
    try {
      const ctx = await orca.host.call('workspace.readContext')
      if (!isAlive()) {
        return {
          workspaceId: cachedFocusedWorkspaceId,
          displayName: cachedFocusedDisplayName,
          resolvedFocusSeq: reqFocusSeq
        }
      }
      if (focusSeq !== reqFocusSeq) {
        return {
          workspaceId: cachedFocusedWorkspaceId,
          displayName: cachedFocusedDisplayName,
          resolvedFocusSeq: lastAuthoritativeFocusSeq === focusSeq ? focusSeq : reqFocusSeq
        }
      }
      const nextId =
        ctx && typeof ctx.workspaceId === 'string' ? ctx.workspaceId.trim() : ''
      const nextName =
        ctx && typeof ctx.displayName === 'string' ? ctx.displayName.trim() : ''
      if (nextId.length > 0) {
        cachedFocusedWorkspaceId = nextId
        cachedFocusedDisplayName = nextName || null
      } else {
        if (ctx && !ctx.workspaceId) {
          orca.log(
            'model-router: live focus context has no workspaceId (displayName=' +
              String(ctx.displayName) +
              ')'
          )
        }
        if (cachedFocusedWorkspaceId === null && nextName.length > 0) {
          cachedFocusedDisplayName = nextName
        }
      }
    } catch {
      // Preserve last known focused workspace if host call fails transiently
    }

    return {
      workspaceId: cachedFocusedWorkspaceId,
      displayName: cachedFocusedDisplayName,
      resolvedFocusSeq: reqFocusSeq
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
        updateStatusBar: true,
        allowTransientFallback: true
      }).then(
        () => scheduleNextPoll(latestSnapshot),
        () => scheduleNextPoll(latestSnapshot)
      )
    }, delayMs)
    pollTimer.unref?.()
  }

  const collectNow = async (opts: {
    workspaceIdOverride?: string
    pinnedWorkspaceId?: string | null
    forceRefresh?: boolean
    broadcast?: boolean
    forceBroadcast?: boolean
    updateStatusBar?: boolean
    awaitFollowUpOnPinMismatch?: boolean
    allowTransientFallback?: boolean
  }): Promise<CollectResult> => {
    const now = currentNowMs()
    const effectivePinnedId = normalizeOptionalId(
      opts.pinnedWorkspaceId !== undefined ? opts.pinnedWorkspaceId : activePinnedWorkspaceId
    )
    const focusMatchesCache =
      latestSnapshot !== null &&
      lastCollectedFocusSeq === focusSeq &&
      (cachedFocusedWorkspaceId === null
        ? latestSnapshot.focusedWorkspaceId === null
        : latestSnapshot.focusedWorkspaceId === cachedFocusedWorkspaceId)

    if (
      !opts.forceRefresh &&
      !opts.workspaceIdOverride &&
      latestSnapshot !== null &&
      focusMatchesCache &&
      effectivePinnedId === lastCollectedPinnedId &&
      now - lastCollectedAt < MIN_CACHE_AGE_MS
    ) {
      return { snapshot: latestSnapshot, collectedFocusSeq: focusSeq }
    }

    if (inFlightCollect !== null && !opts.workspaceIdOverride) {
      const pinMismatch = effectivePinnedId !== inFlightPinnedId
      const fallbackMismatch =
        opts.allowTransientFallback === false && inFlightAllowTransientFallback === true
      const focusMismatch = focusSeq !== inFlightFocusSeq
      if (opts.forceRefresh || opts.broadcast || pinMismatch || fallbackMismatch || focusMismatch) {
        pendingFollowUpRefresh = true
        if (opts.forceBroadcast || focusMismatch || (pinMismatch && opts.broadcast)) {
          pendingFollowUpForceBroadcast = true
        }
        if (fallbackMismatch || opts.allowTransientFallback === false) {
          pendingFollowUpDisallowFallback = true
        }
      }
      if ((pinMismatch || fallbackMismatch || focusMismatch) && opts.awaitFollowUpOnPinMismatch) {
        const prior = inFlightCollect
        await prior.catch(() => undefined)
        if (!isAlive()) {
          return {
            snapshot: makeIsolatedUnavailableSnapshot(
              cachedFocusedWorkspaceId,
              cachedFocusedDisplayName,
              readCurrentStagesAndLocale().locale,
              effectivePinnedId
            ),
            collectedFocusSeq: focusSeq
          }
        }
        if (
          inFlightCollect !== null &&
          inFlightPinnedId === effectivePinnedId &&
          inFlightFocusSeq === focusSeq &&
          (opts.allowTransientFallback !== false || inFlightAllowTransientFallback === false)
        ) {
          return inFlightCollect
        }
        return collectNow({
          ...opts,
          forceRefresh: true,
          pinnedWorkspaceId: effectivePinnedId,
          awaitFollowUpOnPinMismatch: false
        })
      }
      return inFlightCollect
    }

    const runPinnedId = effectivePinnedId
    const runAllowTransientFallback = opts.allowTransientFallback === true
    const run = (async (): Promise<CollectResult> => {
      const ctx = await readFocusedContext()
      const targetWorkspaceId = opts.workspaceIdOverride ?? ctx.workspaceId
      const targetDisplayName = opts.workspaceIdOverride ? null : ctx.displayName
      const postReadFocusSeq = opts.workspaceIdOverride ? focusSeq : ctx.resolvedFocusSeq
      if (!opts.workspaceIdOverride && inFlightCollect === run) {
        inFlightFocusSeq = postReadFocusSeq
      }
      const { stages, locale } = readCurrentStagesAndLocale()

      if (!shouldStartLiveMonitor()) {
        return {
          snapshot: makeIsolatedUnavailableSnapshot(
            targetWorkspaceId,
            targetDisplayName,
            locale,
            runPinnedId
          ),
          collectedFocusSeq: focusSeq
        }
      }

      const rawSnapshot = await collectLiveMonitorSnapshot({
        focusedWorkspaceId: targetWorkspaceId,
        focusedDisplayName: targetDisplayName,
        pinnedWorkspaceId: runPinnedId,
        stages,
        locale,
        nowMs: currentNowMs(),
        runner: customLiveRunnerForTest ?? undefined,
        shouldCommit: isAlive
      })

      const snapshot: LiveMonitorSnapshot =
        rawSnapshot.pinnedWorkspaceId === undefined
          ? { ...rawSnapshot, pinnedWorkspaceId: runPinnedId }
          : rawSnapshot

      const markFocusStaleFollowUp = (): void => {
        pendingFollowUpRefresh = true
        pendingFollowUpForceBroadcast = true
        if (opts.allowTransientFallback === false) {
          pendingFollowUpDisallowFallback = true
        }
      }

      if (isAlive() && !opts.workspaceIdOverride) {
        if (focusSeq !== postReadFocusSeq) {
          markFocusStaleFollowUp()
          return { snapshot, collectedFocusSeq: postReadFocusSeq }
        }

        const commitNow = currentNowMs()
        const canFallbackToLatest =
          opts.allowTransientFallback === true &&
          snapshot.cliAvailable === false &&
          latestSnapshot !== null &&
          latestSnapshot.cliAvailable === true &&
          commitNow - lastCollectedAt <= TRANSIENT_CLI_FALLBACK_MAX_AGE_MS &&
          targetWorkspaceId !== null &&
          latestSnapshot.focusedWorkspaceId === targetWorkspaceId &&
          cachedFocusedWorkspaceId === targetWorkspaceId

        if (canFallbackToLatest && latestSnapshot !== null) {
          const fallbackSnapshot = latestSnapshot
          if (opts.updateStatusBar) {
            await maybePushLiveStatusBar(fallbackSnapshot, locale)
          }
          if (!isAlive() || focusSeq !== postReadFocusSeq) {
            if (isAlive()) {
              markFocusStaleFollowUp()
            }
            return { snapshot: fallbackSnapshot, collectedFocusSeq: postReadFocusSeq }
          }
          lastCollectedFocusSeq = postReadFocusSeq
          if (opts.broadcast) {
            maybeBroadcastLiveSnapshot(fallbackSnapshot, opts.forceBroadcast === true)
          }
          return { snapshot: fallbackSnapshot, collectedFocusSeq: postReadFocusSeq }
        }

        if (opts.updateStatusBar) {
          await maybePushLiveStatusBar(snapshot, locale)
        }
        if (!isAlive() || focusSeq !== postReadFocusSeq) {
          if (isAlive()) {
            markFocusStaleFollowUp()
          }
          return { snapshot, collectedFocusSeq: postReadFocusSeq }
        }
        latestSnapshot = snapshot
        lastCollectedAt = currentNowMs()
        lastCollectedPinnedId = runPinnedId
        lastCollectedFocusSeq = postReadFocusSeq
        if (opts.broadcast) {
          maybeBroadcastLiveSnapshot(snapshot, opts.forceBroadcast === true)
        }
      }

      return { snapshot, collectedFocusSeq: postReadFocusSeq }
    })()

    if (!opts.workspaceIdOverride) {
      inFlightCollect = run
      inFlightPinnedId = runPinnedId
      inFlightFocusSeq = focusSeq
      inFlightAllowTransientFallback = runAllowTransientFallback
      const clearInFlight = (): void => {
        if (inFlightCollect === run) {
          inFlightCollect = null
          inFlightPinnedId = null
          inFlightFocusSeq = -1
          inFlightAllowTransientFallback = false
        }
        if (pendingFollowUpRefresh && isAlive() && shouldStartLiveMonitor()) {
          const followUpForceBroadcast = pendingFollowUpForceBroadcast
          const disallowFallback = pendingFollowUpDisallowFallback
          pendingFollowUpRefresh = false
          pendingFollowUpForceBroadcast = false
          pendingFollowUpDisallowFallback = false
          void collectNow({
            forceRefresh: true,
            broadcast: true,
            forceBroadcast: followUpForceBroadcast,
            updateStatusBar: true,
            allowTransientFallback: !disallowFallback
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
        updateStatusBar: true,
        allowTransientFallback: true
      }).then(
        () => scheduleNextPoll(latestSnapshot),
        () => scheduleNextPoll(latestSnapshot)
      )
    }, delayMs)
    debounceTimer.unref?.()
  }

  const runFocusCli = async (
    args: readonly string[],
    timeout: number
  ): Promise<{ stdout: string; stderr?: string }> => {
    const orcaBin = findOrcaCliBinary()
    if (customFocusCliRunnerForTest !== null) {
      return customFocusCliRunnerForTest(orcaBin, args, { timeout })
    }
    const res = await execFileAsync(orcaBin, [...args], {
      timeout,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024
    })
    return {
      stdout: typeof res.stdout === 'string' ? res.stdout : String(res.stdout ?? ''),
      stderr: typeof res.stderr === 'string' ? res.stderr : String(res.stderr ?? '')
    }
  }

  return {
    async handleLiveFocusTarget(input: LiveFocusTargetInput): Promise<LiveFocusTargetResult> {
      if (!isAlive()) {
        return { ok: false, mode: 'none', reason: 'unavailable' }
      }
      const workspaceId = normalizeOptionalId(input?.workspaceId)
      if (!workspaceId) {
        return { ok: false, mode: 'none', reason: 'invalid_target' }
      }

      if (
        !canRunLiveFocusCli() &&
        !orca.host.has('workspace.open') &&
        !orca.host.has('terminal.focus')
      ) {
        return { ok: true, mode: 'skipped_isolated' }
      }

      const mySeq = ++focusTargetSeq
      const isSuperseded = (): boolean => !isAlive() || mySeq !== focusTargetSeq

      // Step A — Terminal Pane Precision Focus
      let resolvedTerminalId = normalizeOptionalId(input?.terminalId)
      if (!resolvedTerminalId) {
        const paneKey = normalizeOptionalId(input?.paneKey)
        const sessionId = normalizeOptionalId(input?.orcaSessionId)
        if (paneKey && paneKey.startsWith('term_')) {
          resolvedTerminalId = paneKey
        } else if (sessionId && orca.host.has('agents.list')) {
          try {
            const listed = await orca.host.call('agents.list', { workspaceId })
            if (isSuperseded()) {
              return { ok: false, mode: 'none', reason: 'superseded' }
            }
            const matchedAgent = listed?.agents?.find(
              (a) =>
                a.sessionId === sessionId &&
                typeof a.terminalId === 'string' &&
                a.terminalId.trim().length > 0
            )
            if (matchedAgent?.terminalId) {
              resolvedTerminalId = matchedAgent.terminalId.trim()
            }
          } catch {
            if (isSuperseded()) {
              return { ok: false, mode: 'none', reason: 'superseded' }
            }
            // Ignore agents.list errors and continue to Step B
          }
        }
      }

      if (resolvedTerminalId) {
        if (isSuperseded()) {
          return { ok: false, mode: 'none', reason: 'superseded' }
        }
        if (orca.host.has('terminal.focus')) {
          try {
            const res = await orca.host.call('terminal.focus', {
              terminalId: resolvedTerminalId
            })
            if (isSuperseded()) {
              return { ok: false, mode: 'none', reason: 'superseded' }
            }
            if (res?.focused === true) {
              scheduleDebouncedRefresh(WORKSPACE_EVENT_DEBOUNCE_MS)
              return { ok: true, mode: 'terminal' }
            }
          } catch {
            if (isSuperseded()) {
              return { ok: false, mode: 'none', reason: 'superseded' }
            }
            // Fall through to CLI or Step B
          }
        }
        if (canRunLiveFocusCli()) {
          if (isSuperseded()) {
            return { ok: false, mode: 'none', reason: 'superseded' }
          }
          try {
            const res = await runFocusCli(
              ['terminal', 'switch', '--terminal', resolvedTerminalId, '--json'],
              FOCUS_TERMINAL_CLI_TIMEOUT_MS
            )
            if (isSuperseded()) {
              return { ok: false, mode: 'none', reason: 'superseded' }
            }
            if (parseCliOkFlag(res.stdout) !== false) {
              scheduleDebouncedRefresh(WORKSPACE_EVENT_DEBOUNCE_MS)
              return { ok: true, mode: 'terminal' }
            }
          } catch {
            if (isSuperseded()) {
              return { ok: false, mode: 'none', reason: 'superseded' }
            }
            // Fall through to Step B
          }
        }
      }

      // Step B — Workspace Open / Activate
      const isRemoteWorkspaceId =
        workspaceId.startsWith('ssh:') ||
        workspaceId.startsWith('runtime:') ||
        workspaceId.startsWith('wsl:')
      let candidatePath = normalizeOptionalId(input?.workspacePath)
      if (!candidatePath && !isRemoteWorkspaceId && workspaceId.includes('::')) {
        candidatePath = normalizeOptionalId(workspaceId.slice(workspaceId.indexOf('::') + 2))
      }
      const localPath =
        !isRemoteWorkspaceId &&
        candidatePath &&
        (candidatePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(candidatePath))
          ? candidatePath
          : null
      const matchPath = candidatePath
      const isLocalPathMissing = (): boolean => Boolean(localPath && !fs.existsSync(localPath))

      if (isSuperseded()) {
        return { ok: false, mode: 'none', reason: 'superseded' }
      }

      if (orca.host.has('workspace.open')) {
        try {
          const opened = await orca.host.call('workspace.open', { workspaceId })
          if (isSuperseded()) {
            return { ok: false, mode: 'none', reason: 'superseded' }
          }
          if (opened?.opened === true) {
            scheduleDebouncedRefresh(WORKSPACE_EVENT_DEBOUNCE_MS)
            return { ok: true, mode: 'workspace' }
          }
        } catch (err) {
          if (isSuperseded()) {
            return { ok: false, mode: 'none', reason: 'superseded' }
          }
          const errCode = (err as { code?: string } | null)?.code
          if (errCode !== 'capability_denied' && errCode !== 'not_permitted') {
            if (orca.host.has('workspace.list')) {
              try {
                const listRes = await orca.host.call('workspace.list')
                if (isSuperseded()) {
                  return { ok: false, mode: 'none', reason: 'superseded' }
                }
                const matched = listRes?.workspaces?.find(
                  (w) =>
                    w.id === workspaceId ||
                    (matchPath !== null &&
                      normalizeComparePathSimple(w.path) ===
                        normalizeComparePathSimple(matchPath))
                )
                if (matched && matched.id !== workspaceId) {
                  try {
                    const openedAlt = await orca.host.call('workspace.open', {
                      workspaceId: matched.id
                    })
                    if (isSuperseded()) {
                      return { ok: false, mode: 'none', reason: 'superseded' }
                    }
                    if (openedAlt?.opened === true) {
                      scheduleDebouncedRefresh(WORKSPACE_EVENT_DEBOUNCE_MS)
                      return { ok: true, mode: 'workspace' }
                    }
                  } catch {
                    if (isSuperseded()) {
                      return { ok: false, mode: 'none', reason: 'superseded' }
                    }
                  }
                } else if (!matched && listRes?.truncated !== true) {
                  return { ok: false, mode: 'none', reason: 'workspace_closed' }
                }
              } catch {
                if (isSuperseded()) {
                  return { ok: false, mode: 'none', reason: 'superseded' }
                }
              }
            }
            if (isLocalPathMissing()) {
              return { ok: false, mode: 'none', reason: 'workspace_closed' }
            }
          }
        }
      }

      if (canRunLiveFocusCli()) {
        if (isSuperseded()) {
          return { ok: false, mode: 'none', reason: 'superseded' }
        }
        if (isLocalPathMissing()) {
          return { ok: false, mode: 'none', reason: 'workspace_closed' }
        }
        const selector = workspaceId.includes('::')
          ? `id:${workspaceId}`
          : localPath
            ? `path:${localPath}`
            : workspaceId
        try {
          const res = await runFocusCli(
            ['worktree', 'activate', '--worktree', selector, '--json'],
            FOCUS_WORKTREE_CLI_TIMEOUT_MS
          )
          if (isSuperseded()) {
            return { ok: false, mode: 'none', reason: 'superseded' }
          }
          if (parseCliOkFlag(res.stdout) !== false) {
            scheduleDebouncedRefresh(WORKSPACE_EVENT_DEBOUNCE_MS)
            return { ok: true, mode: 'workspace' }
          }
          const combined = `${res.stdout}\n${res.stderr ?? ''}`
          if (isWorkspaceNotFoundText(combined) || isLocalPathMissing()) {
            return { ok: false, mode: 'none', reason: 'workspace_closed' }
          }
        } catch (err) {
          if (isSuperseded()) {
            return { ok: false, mode: 'none', reason: 'superseded' }
          }
          const errObj = err as { message?: string; stdout?: string; stderr?: string } | null
          const combined = `${errObj?.message ?? ''}\n${errObj?.stdout ?? ''}\n${errObj?.stderr ?? ''}`
          if (isWorkspaceNotFoundText(combined) || isLocalPathMissing()) {
            return { ok: false, mode: 'none', reason: 'workspace_closed' }
          }
        }
      }

      if (isLocalPathMissing()) {
        return { ok: false, mode: 'none', reason: 'workspace_closed' }
      }
      return { ok: false, mode: 'none', reason: 'unavailable' }
    },

    async handleLiveGet(input) {
      if (input && 'pinnedWorkspaceId' in input) {
        activePinnedWorkspaceId = normalizeOptionalId(input.pinnedWorkspaceId)
      } else if (input?.includeAll === false) {
        activePinnedWorkspaceId = null
      }
      const pendingOpenLiveTab = consumeOpenLiveIntentInternal()
      const collectOpts = {
        workspaceIdOverride: input?.workspaceId,
        pinnedWorkspaceId: activePinnedWorkspaceId,
        forceRefresh: input?.forceRefresh === true,
        broadcast: false,
        updateStatusBar: shouldStartLiveMonitor() && !input?.workspaceId,
        awaitFollowUpOnPinMismatch: true,
        allowTransientFallback: input?.forceRefresh !== true
      }
      let result = await collectNow(collectOpts)
      let retryCount = 0
      while (
        !input?.workspaceId &&
        isAlive() &&
        shouldStartLiveMonitor() &&
        result.collectedFocusSeq !== focusSeq &&
        retryCount < MAX_LIVE_GET_FOCUS_RETRIES
      ) {
        retryCount += 1
        const retryPinnedId = activePinnedWorkspaceId
        if (
          inFlightCollect !== null &&
          inFlightPinnedId === retryPinnedId &&
          inFlightFocusSeq === focusSeq &&
          (collectOpts.allowTransientFallback !== false ||
            inFlightAllowTransientFallback === false)
        ) {
          result = await inFlightCollect
        } else {
          result = await collectNow({
            ...collectOpts,
            pinnedWorkspaceId: retryPinnedId,
            forceRefresh: true
          })
        }
      }
      if (
        !input?.workspaceId &&
        isAlive() &&
        shouldStartLiveMonitor() &&
        result.collectedFocusSeq !== focusSeq
      ) {
        if (pendingOpenLiveTab) {
          pendingLiveTabAt = currentNowMs()
        }
        pendingFollowUpRefresh = true
        pendingFollowUpForceBroadcast = true
        if (collectOpts.allowTransientFallback === false) {
          pendingFollowUpDisallowFallback = true
        }
        if (inFlightCollect === null) {
          scheduleDebouncedRefresh(0)
        }
        throw Object.assign(
          new Error(
            'Focused workspace changed repeatedly during live refresh; stale snapshot rejected.'
          ),
          { code: 'focus_superseded' }
        )
      }
      return pendingOpenLiveTab
        ? { ...result.snapshot, pendingOpenLiveTab: true }
        : result.snapshot
    },

    markOpenLiveIntent(nowMs = currentNowMs()) {
      if (!isAlive()) return
      pendingLiveTabAt = nowMs
    },

    consumeOpenLiveIntent(nowMs = currentNowMs()) {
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
        focusSeq += 1
        const nextId = normalizeOptionalId(payload?.context?.workspaceId)
        const nextName = normalizeOptionalId(payload?.context?.displayName)
        if (nextId !== null) {
          cachedFocusedWorkspaceId = nextId
          cachedFocusedDisplayName = nextName
          lastAuthoritativeFocusSeq = focusSeq
        } else if (cachedFocusedWorkspaceId === null && nextName !== null) {
          cachedFocusedDisplayName = nextName
        }
        scheduleDebouncedRefresh(WORKSPACE_EVENT_DEBOUNCE_MS)
      })

      safeSubscribe('agent.status.changed', () => {
        scheduleDebouncedRefresh(AGENT_EVENT_DEBOUNCE_MS)
      })

      safeSubscribe('workspace.created', () => {
        scheduleDebouncedRefresh(LIFECYCLE_EVENT_DEBOUNCE_MS)
      })

      safeSubscribe('workspace.removed', (raw) => {
        const payload = raw as {
          workspaceId?: string
          worktreeId?: string
          context?: { workspaceId?: string } | null
        } | null
        const removedId =
          normalizeOptionalId(payload?.workspaceId) ??
          normalizeOptionalId(payload?.worktreeId) ??
          normalizeOptionalId(payload?.context?.workspaceId)
        if (
          removedId !== null &&
          cachedFocusedWorkspaceId !== null &&
          removedId === cachedFocusedWorkspaceId
        ) {
          focusSeq += 1
          lastAuthoritativeFocusSeq = focusSeq
          cachedFocusedWorkspaceId = null
          cachedFocusedDisplayName = null
        }
        scheduleDebouncedRefresh(LIFECYCLE_EVENT_DEBOUNCE_MS)
      })

      void collectNow({
        forceRefresh: true,
        broadcast: true,
        forceBroadcast: false,
        updateStatusBar: true,
        allowTransientFallback: true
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
      inFlightPinnedId = null
      inFlightFocusSeq = -1
      inFlightAllowTransientFallback = false
      latestSnapshot = null
      lastCollectedAt = 0
      lastCollectedPinnedId = null
      lastCollectedFocusSeq = -1
      lastStatusBarKey = null
      lastBroadcastIdleKey = null
      focusSeq = 0
      focusTargetSeq = 0
      lastAuthoritativeFocusSeq = -1
      cachedStagesAndLocale = null
      activePinnedWorkspaceId = null
      cachedFocusedWorkspaceId = null
      cachedFocusedDisplayName = null
      pendingLiveTabAt = null
      pendingFollowUpRefresh = false
      pendingFollowUpForceBroadcast = false
      pendingFollowUpDisallowFallback = false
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
