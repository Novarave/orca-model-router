// Panel reactive atoms, instance-guarded monotonic snapshot state, live monitor state, and bilingual helpers.
// Strictly imports only 'orca', '../types', and pure '../live/types' (zero node:* or storage-sync imports).
import { atom, derived, read, set, update, type IconName, type Tone } from 'orca'
import type { LiveAgentSession, LiveMonitorSnapshot, LiveWorkspaceView } from '../live/types'
import type { UsageRangeId, UsageSnapshot } from '../usage/types'
import {
  DEFAULT_LOCALE,
  cloneStages,
  configsEqual,
  pickText,
  withAutoStageNotes,
  type GlobalSyncState,
  type HermesAccountHealth,
  type RiskLevel,
  type RouterSnapshot,
  type RoutingConfig,
  type StageId,
  type SyncTargetStatus,
  type UiLocale
} from '../types'

export type TabValue = 'stages' | 'live' | 'status' | 'usage' | 'memory'
export type LiveScope = 'current' | 'all'

export type QueuedLiveLoadOptions = {
  forceRefresh?: boolean
  silentUnknown?: boolean
  pinnedWorkspaceId?: string | null
}

export type FeedbackNotice = {
  tone: Tone
  title: string
  message: string
  icon: IconName
}

const RAW_TECHNICAL_ERROR_RE =
  /(?:\bat\s+\S+\s*\(|TypeError:|ReferenceError:|SyntaxError:|RangeError:|URIError:|EvalError:|ENOENT|EACCES|EPERM|EISDIR|EBUSY|ETIMEDOUT|ECONNREFUSED|Error:)/

export type DraftBaseKind = 'disk' | 'uninitialized' | 'corrupted' | 'isolated'

const MAX_RETIRED_INSTANCES = 16
const retiredInstanceIds = new Set<string>()
let rpcRequestSeq = 0
let lastAppliedRpcSeq = 0
let instanceEpochRpcFloor = 0
let tabChangeSeq = 0
let liveRequestSeq = 0
let liveFocusRequestSeq = 0
let queuedLiveLoadOptions: QueuedLiveLoadOptions | null = null

export function beginLiveRequest(): number {
  liveRequestSeq += 1
  return liveRequestSeq
}

export function getLiveRequestSeq(): number {
  return liveRequestSeq
}

export function beginLiveFocusRequest(): number {
  liveFocusRequestSeq += 1
  return liveFocusRequestSeq
}

export function getLiveFocusRequestSeq(): number {
  return liveFocusRequestSeq
}

export function enqueueLiveLoadOptions(options?: QueuedLiveLoadOptions): void {
  const prev = queuedLiveLoadOptions
  const hasPinned = options !== undefined && options.pinnedWorkspaceId !== undefined
  const prevHasPinned = prev !== null && prev.pinnedWorkspaceId !== undefined
  queuedLiveLoadOptions = {
    forceRefresh: Boolean(prev?.forceRefresh || options?.forceRefresh),
    silentUnknown: Boolean(
      prev ? prev.silentUnknown && options?.silentUnknown : options?.silentUnknown
    ),
    ...(hasPinned
      ? { pinnedWorkspaceId: options.pinnedWorkspaceId }
      : prevHasPinned
        ? { pinnedWorkspaceId: prev.pinnedWorkspaceId }
        : {})
  }
}

export function dequeueLiveLoadOptions(): QueuedLiveLoadOptions | null {
  const next = queuedLiveLoadOptions
  queuedLiveLoadOptions = null
  return next
}

export function getTabChangeSeq(): number {
  return tabChangeSeq
}

export function bumpTabChangeSeq(): number {
  tabChangeSeq += 1
  return tabChangeSeq
}

export const snapshotAtom = atom<RouterSnapshot | null>(null)
export const draftAtom = atom<RoutingConfig | null>(null)
export const draftBaseUpdatedAtAtom = atom<number | null>(null)
export const draftBaseSha256Atom = atom<string | null>(null)
export const draftBaseKindAtom = atom<DraftBaseKind>('uninitialized')
export const lastAppliedRevisionAtom = atom<number>(-1)
export const lastInstanceIdAtom = atom<string | null>(null)
export const loadingAtom = atom<boolean>(false)
export const savingAtom = atom<boolean>(false)
export const loadingErrorAtom = atom<string | null>(null)
export const errorMessageAtom = atom<string | null>(null)
export const conflictErrorAtom = atom<boolean>(false)
export const feedbackNoticeAtom = atom<FeedbackNotice | null>(null)
export const externalChangeNoticeAtom = atom<boolean>(false)
export const activeTabAtom = atom<TabValue>('stages')
export const customInputMapAtom = atom<Record<string, string>>({})
export const customAddMapAtom = atom<Partial<Record<StageId, string>>>({})
export type ConfirmRemoveBlocksTarget = {
  baseKind: DraftBaseKind
  corruptFingerprint: string | null
}

export const confirmCorruptTargetAtom = atom<{ fingerprint: string | null } | null>(null)
export const confirmRemoveBlocksAtom = atom<ConfirmRemoveBlocksTarget | null>(null)

export const simulatorStageAtom = atom<StageId>('review')
export const simulatorRiskAtom = atom<RiskLevel>('L2')
export const simulatorAuthorAtom = atom<string>('')
export const simulatorParallelTasksAtom = atom<number>(2)

export const liveSnapshotAtom = atom<LiveMonitorSnapshot | null>(null)
export const liveScopeAtom = atom<LiveScope>('current')
export const liveInspectingAllProjectAtom = atom<boolean>(false)
export const liveSelectedPaneKeyAtom = atom<string | null>(null)
export const liveChatPinnedAtom = atom<boolean>(false)
export const liveSelectedWorkspaceIdAtom = atom<string | null>(null)
export const liveLoadingAtom = atom<boolean>(false)
export const liveErrorAtom = atom<string | null>(null)
export const liveFocusNoticeAtom = atom<string | null>(null)
export const liveExplicitAgentSelectionAtom = atom<{ workspaceId: string; paneKey: string } | null>(
  null
)
export const usageSnapshotAtom = atom<UsageSnapshot | null>(null)
export const usageRangeAtom = atom<UsageRangeId>('7d')
export const usageLoadingAtom = atom(false)
export const usageErrorAtom = atom<string | null>(null)

export function getActiveLocale(): UiLocale {
  return read(draftAtom)?.locale ?? read(snapshotAtom)?.config.locale ?? DEFAULT_LOCALE
}

export const dirtyAtom = derived<boolean>(() => {
  const snapshot = read(snapshotAtom)
  const draft = read(draftAtom)
  const baseUpdatedAt = read(draftBaseUpdatedAtAtom)
  const baseSha256 = read(draftBaseSha256Atom)
  const baseKind = read(draftBaseKindAtom)
  if (!snapshot || !draft) return false
  if (Object.keys(read(customInputMapAtom)).length > 0) {
    return true
  }
  if (Object.keys(read(customAddMapAtom)).length > 0) {
    return true
  }
  if (baseKind === 'corrupted' && snapshot.diagnostics.syncState !== 'corrupted') {
    return true
  }
  if (
    baseUpdatedAt === null &&
    snapshot.diagnostics.syncState !== 'uninitialized' &&
    snapshot.diagnostics.syncState !== 'corrupted'
  ) {
    return true
  }
  if (baseUpdatedAt !== null && baseUpdatedAt !== snapshot.config.updatedAt) {
    return true
  }
  const currentSha256 = snapshot.diagnostics.configSha256 ?? null
  if (baseSha256 !== null && currentSha256 !== null && baseSha256 !== currentSha256) {
    return true
  }
  return !configsEqual(snapshot.config, draft)
})

export function resolveDraftBaseKind(snapshot: RouterSnapshot): DraftBaseKind {
  if (
    snapshot.diagnostics.syncState === 'corrupted' ||
    Boolean(
      snapshot.diagnostics.configBlockedReason &&
        snapshot.diagnostics.configBlockedReason.trim().length > 0
    )
  ) {
    return 'corrupted'
  }
  if (snapshot.diagnostics.configSource === 'isolated_storage') {
    return 'isolated'
  }
  if (snapshot.diagnostics.syncState === 'uninitialized') {
    return 'uninitialized'
  }
  return 'disk'
}

export function beginRpcRequest(): number {
  rpcRequestSeq += 1
  return rpcRequestSeq
}

let activeSignal: AbortSignal | null = null

export function getActiveSignal(): AbortSignal | null {
  return activeSignal
}

export function setActiveSignal(signal: AbortSignal | null): void {
  activeSignal = signal
}

export function isCurrentMount(signal: AbortSignal | null): boolean {
  return signal === activeSignal && !(signal?.aborted ?? false)
}

export function cloneConfig(config: RoutingConfig): RoutingConfig {
  const locale: UiLocale = config.locale === 'zh' ? 'zh' : 'en'
  return {
    schemaVersion: config.schemaVersion,
    locale,
    syncGlobalRules: config.syncGlobalRules,
    updatedAt: config.updatedAt,
    stages: withAutoStageNotes(cloneStages(config.stages), locale)
  }
}

export function readPanelState() {
  return {
    snapshot: read(snapshotAtom),
    draft: read(draftAtom),
    loading: read(loadingAtom),
    saving: read(savingAtom),
    dirty: read(dirtyAtom),
    loadingError: read(loadingErrorAtom),
    errorMessage: read(errorMessageAtom),
    isConflictError: read(conflictErrorAtom),
    feedbackNotice: read(feedbackNoticeAtom),
    externalChangeNotice: read(externalChangeNoticeAtom),
    activeTab: read(activeTabAtom),
    customInputMap: read(customInputMapAtom),
    customAddMap: read(customAddMapAtom),
    confirmCorruptTarget: read(confirmCorruptTargetAtom),
    confirmRemoveBlocks: read(confirmRemoveBlocksAtom),
    simulatorStage: read(simulatorStageAtom),
    simulatorRisk: read(simulatorRiskAtom),
    simulatorAuthor: read(simulatorAuthorAtom),
    simulatorParallelTasks: read(simulatorParallelTasksAtom),
    liveSnapshot: read(liveSnapshotAtom),
    liveScope: read(liveScopeAtom),
    liveInspectingAllProject: read(liveInspectingAllProjectAtom),
    liveSelectedPaneKey: read(liveSelectedPaneKeyAtom),
    liveChatPinned: read(liveChatPinnedAtom),
    liveSelectedWorkspaceId: read(liveSelectedWorkspaceIdAtom),
    liveLoading: read(liveLoadingAtom),
    liveError: read(liveErrorAtom),
    liveFocusNotice: read(liveFocusNoticeAtom),
    liveExplicitAgentSelection: read(liveExplicitAgentSelectionAtom),
    usageSnapshot: read(usageSnapshotAtom),
    usageRange: read(usageRangeAtom),
    usageLoading: read(usageLoadingAtom),
    usageError: read(usageErrorAtom)
  }
}

export function resetPanelState(signal: AbortSignal): void {
  activeSignal = signal
  retiredInstanceIds.clear()
  rpcRequestSeq = 0
  lastAppliedRpcSeq = 0
  instanceEpochRpcFloor = 0
  tabChangeSeq = 0
  liveRequestSeq = 0
  liveFocusRequestSeq = 0
  queuedLiveLoadOptions = null
  set(snapshotAtom, null)
  set(draftAtom, null)
  set(draftBaseUpdatedAtAtom, null)
  set(draftBaseSha256Atom, null)
  set(draftBaseKindAtom, 'uninitialized')
  set(customInputMapAtom, {})
  set(customAddMapAtom, {})
  set(confirmCorruptTargetAtom, null)
  set(confirmRemoveBlocksAtom, null)
  set(lastAppliedRevisionAtom, -1)
  set(lastInstanceIdAtom, null)
  set(loadingAtom, false)
  set(savingAtom, false)
  set(loadingErrorAtom, null)
  set(errorMessageAtom, null)
  set(conflictErrorAtom, false)
  set(feedbackNoticeAtom, null)
  set(externalChangeNoticeAtom, false)
  set(activeTabAtom, 'stages')
  set(simulatorStageAtom, 'review')
  set(simulatorRiskAtom, 'L2')
  set(simulatorAuthorAtom, '')
  set(simulatorParallelTasksAtom, 2)
  set(liveSnapshotAtom, null)
  set(liveScopeAtom, 'current')
  set(liveInspectingAllProjectAtom, false)
  set(liveSelectedPaneKeyAtom, null)
  set(liveChatPinnedAtom, false)
  set(liveSelectedWorkspaceIdAtom, null)
  set(liveLoadingAtom, false)
  set(liveErrorAtom, null)
  set(liveFocusNoticeAtom, null)
  set(liveExplicitAgentSelectionAtom, null)
  set(usageSnapshotAtom, null)
  set(usageRangeAtom, '7d')
  set(usageLoadingAtom, false)
  set(usageErrorAtom, null)
}

export function resolveVisibleWorkspaceAgents(
  workspace: LiveWorkspaceView | null,
  explicitSelection: { workspaceId: string; paneKey: string } | null = null
): LiveAgentSession[] {
  if (!workspace || workspace.agents.length === 0) return []
  const nonChild = workspace.agents.filter((a) => !a.isChild)
  const base = nonChild.length > 0 ? nonChild : workspace.agents
  if (
    explicitSelection &&
    explicitSelection.workspaceId === workspace.worktreeId &&
    !base.some((a) => a.paneKey === explicitSelection.paneKey)
  ) {
    const explicitAgent = workspace.agents.find((a) => a.paneKey === explicitSelection.paneKey)
    if (explicitAgent) {
      return [...base, explicitAgent]
    }
  }
  return base
}

export function pickMostRecentActiveAgent(
  agents: readonly LiveAgentSession[]
): LiveAgentSession | null {
  if (agents.length === 0) return null
  const active = agents.filter(
    (a) => a.state === 'working' || a.state === 'blocked' || a.state === 'waiting'
  )
  if (active.length > 0) {
    let best = active[0]!
    let bestStarted = best.stateStartedAt ?? 0
    let bestUpdated = best.updatedAt ?? 0
    for (let i = 1; i < active.length; i += 1) {
      const candidate = active[i]!
      const started = candidate.stateStartedAt ?? 0
      const updated = candidate.updatedAt ?? 0
      if (started > bestStarted || (started === bestStarted && updated > bestUpdated)) {
        best = candidate
        bestStarted = started
        bestUpdated = updated
      }
    }
    return best
  }

  let latest = agents[0]!
  let latestUpdated = latest.updatedAt ?? 0
  let latestStarted = latest.stateStartedAt ?? 0
  for (let i = 1; i < agents.length; i += 1) {
    const candidate = agents[i]!
    const updated = candidate.updatedAt ?? 0
    const started = candidate.stateStartedAt ?? 0
    if (updated > latestUpdated || (updated === latestUpdated && started > latestStarted)) {
      latest = candidate
      latestUpdated = updated
      latestStarted = started
    }
  }
  return latest
}

export function applyLiveSnapshot(incoming: LiveMonitorSnapshot): void {
  const prevFocusedId = read(liveSnapshotAtom)?.focusedWorkspaceId ?? null
  const scope = read(liveScopeAtom)
  const inspectingAll = read(liveInspectingAllProjectAtom)
  const explicitSel = read(liveExplicitAgentSelectionAtom)
  set(liveSnapshotAtom, incoming)
  set(liveErrorAtom, null)

  if (incoming.focusedWorkspaceId !== prevFocusedId) {
    if (scope === 'all' && inspectingAll) {
      const selectedWsId = read(liveSelectedWorkspaceIdAtom)
      const targetWs = selectedWsId
        ? (incoming.workspaces.find((w) => w.worktreeId === selectedWsId) ?? null)
        : null
      if (
        explicitSel &&
        targetWs &&
        targetWs.worktreeId === explicitSel.workspaceId &&
        targetWs.agents.some((a) => a.paneKey === explicitSel.paneKey)
      ) {
        set(liveChatPinnedAtom, true)
        set(liveSelectedPaneKeyAtom, explicitSel.paneKey)
        return
      }
      if (explicitSel) {
        set(liveExplicitAgentSelectionAtom, null)
      }
      const visible = resolveVisibleWorkspaceAgents(targetWs)
      const pinned = read(liveChatPinnedAtom)
      const currentPaneKey = read(liveSelectedPaneKeyAtom)
      if (pinned && currentPaneKey && visible.some((a) => a.paneKey === currentPaneKey)) {
        return
      }
      if (pinned) {
        set(liveChatPinnedAtom, false)
      }
      const autoPicked = pickMostRecentActiveAgent(visible)
      set(liveSelectedPaneKeyAtom, autoPicked?.paneKey ?? null)
      return
    }
    set(liveScopeAtom, 'current')
    set(liveInspectingAllProjectAtom, false)
    set(liveSelectedWorkspaceIdAtom, incoming.focusedWorkspaceId)
    const focusedWs = incoming.workspaces.find((w) => w.isFocused) ?? null
    if (
      explicitSel &&
      explicitSel.workspaceId === incoming.focusedWorkspaceId &&
      focusedWs?.agents.some((a) => a.paneKey === explicitSel.paneKey)
    ) {
      set(liveChatPinnedAtom, true)
      set(liveSelectedPaneKeyAtom, explicitSel.paneKey)
      return
    }
    set(liveExplicitAgentSelectionAtom, null)
    set(liveFocusNoticeAtom, null)
    set(liveChatPinnedAtom, false)
    const autoPicked = pickMostRecentActiveAgent(resolveVisibleWorkspaceAgents(focusedWs))
    set(liveSelectedPaneKeyAtom, autoPicked?.paneKey ?? null)
    return
  }

  const selectedWsId =
    scope === 'all'
      ? inspectingAll
        ? read(liveSelectedWorkspaceIdAtom)
        : (read(liveSelectedWorkspaceIdAtom) ?? incoming.focusedWorkspaceId)
      : incoming.focusedWorkspaceId
  const targetWs =
    scope === 'all'
      ? inspectingAll
        ? selectedWsId
          ? (incoming.workspaces.find((w) => w.worktreeId === selectedWsId) ?? null)
          : null
        : (incoming.workspaces.find((w) => w.worktreeId === selectedWsId) ??
          incoming.workspaces.find((w) => w.isFocused) ??
          incoming.workspaces[0] ??
          null)
      : (incoming.workspaces.find((w) => w.isFocused) ?? null)

  if (explicitSel !== null) {
    if (
      targetWs !== null &&
      targetWs.worktreeId === explicitSel.workspaceId &&
      targetWs.agents.some((a) => a.paneKey === explicitSel.paneKey)
    ) {
      set(liveChatPinnedAtom, true)
      set(liveSelectedPaneKeyAtom, explicitSel.paneKey)
      return
    }
    set(liveExplicitAgentSelectionAtom, null)
  }

  const visible = resolveVisibleWorkspaceAgents(targetWs)
  const pinned = read(liveChatPinnedAtom)
  const currentPaneKey = read(liveSelectedPaneKeyAtom)

  if (pinned && currentPaneKey && visible.some((a) => a.paneKey === currentPaneKey)) {
    return
  }

  if (pinned) {
    set(liveChatPinnedAtom, false)
  }
  const autoPicked = pickMostRecentActiveAgent(visible)
  set(liveSelectedPaneKeyAtom, autoPicked?.paneKey ?? null)
}

export function clearCustomInputsForStage(stageId: StageId): void {
  const prefix = `${stageId}:`
  update(customInputMapAtom, (prev) => {
    let changed = false
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(prev)) {
      if (k.startsWith(prefix)) {
        changed = true
      } else {
        next[k] = v
      }
    }
    return changed ? next : prev
  })
  update(customAddMapAtom, (prev) => {
    if (!(stageId in prev)) return prev
    const next = { ...prev }
    delete next[stageId]
    return next
  })
}

export function acceptSnapshotRevision(
  next: RouterSnapshot,
  options?: { directResponse?: boolean; rpcSeq?: number; onUnverifiedInstance?: () => void }
): boolean {
  const incomingRevision =
    typeof next.revision === 'number' && Number.isFinite(next.revision) ? next.revision : 0
  const incomingInstanceId =
    typeof next.workerInstanceId === 'string' && next.workerInstanceId.trim().length > 0
      ? next.workerInstanceId.trim()
      : null

  if (options?.rpcSeq !== undefined && options.rpcSeq < lastAppliedRpcSeq) {
    return false
  }
  const effectiveDirectResponse =
    options?.directResponse === true &&
    (options.rpcSeq === undefined ||
      (options.rpcSeq >= rpcRequestSeq && options.rpcSeq > instanceEpochRpcFloor))

  if (incomingInstanceId !== null) {
    if (retiredInstanceIds.has(incomingInstanceId)) {
      return false
    }
    const currentInstanceId = read(lastInstanceIdAtom)
    const lastRevision = read(lastAppliedRevisionAtom)
    if (currentInstanceId !== null && currentInstanceId !== incomingInstanceId) {
      const allowSwitch = effectiveDirectResponse || incomingRevision > lastRevision
      if (!allowSwitch) {
        options?.onUnverifiedInstance?.()
        return false
      }
      retiredInstanceIds.add(currentInstanceId)
      if (retiredInstanceIds.size > MAX_RETIRED_INSTANCES) {
        const oldest = retiredInstanceIds.values().next().value
        if (oldest !== undefined) {
          retiredInstanceIds.delete(oldest)
        }
      }
      set(lastInstanceIdAtom, incomingInstanceId)
      set(lastAppliedRevisionAtom, incomingRevision)
      if (options?.rpcSeq !== undefined) {
        lastAppliedRpcSeq = Math.max(lastAppliedRpcSeq, options.rpcSeq)
      } else if (next.trigger === 'startup') {
        instanceEpochRpcFloor = Math.max(instanceEpochRpcFloor, rpcRequestSeq)
      }
      return true
    }
    if (incomingRevision < lastRevision) {
      return false
    }
    if (currentInstanceId === null) {
      set(lastInstanceIdAtom, incomingInstanceId)
      if (options?.rpcSeq === undefined && next.trigger === 'startup') {
        instanceEpochRpcFloor = Math.max(instanceEpochRpcFloor, rpcRequestSeq)
      }
    }
    set(lastAppliedRevisionAtom, incomingRevision)
    if (options?.rpcSeq !== undefined) {
      lastAppliedRpcSeq = Math.max(lastAppliedRpcSeq, options.rpcSeq)
    }
    return true
  }

  const lastRevision = read(lastAppliedRevisionAtom)
  if (incomingRevision < lastRevision) {
    return false
  }
  set(lastAppliedRevisionAtom, incomingRevision)
  if (options?.rpcSeq !== undefined) {
    lastAppliedRpcSeq = Math.max(lastAppliedRpcSeq, options.rpcSeq)
  }
  return true
}

export function applySnapshot(
  next: RouterSnapshot,
  options: {
    preserveDirty: boolean
    notice?: FeedbackNotice | null
    clearFeedback?: boolean
    directResponse?: boolean
    rpcSeq?: number
    onUnverifiedInstance?: () => void
  }
): boolean {
  if (
    !acceptSnapshotRevision(next, {
      directResponse: options.directResponse,
      rpcSeq: options.rpcSeq,
      onUnverifiedInstance: options.onUnverifiedInstance
    })
  ) {
    return false
  }
  const prevSnapshot = read(snapshotAtom)
  const wasDirty = prevSnapshot !== null && read(dirtyAtom)
  const shouldSyncDraft = !options.preserveDirty || !wasDirty || read(draftAtom) === null

  set(snapshotAtom, next)
  set(loadingErrorAtom, null)

  if (shouldSyncDraft) {
    const cloned = cloneConfig(next.config)
    const nextBaseKind = resolveDraftBaseKind(next)
    const nextBaseline =
      nextBaseKind === 'uninitialized' || nextBaseKind === 'corrupted'
        ? null
        : next.config.updatedAt
    set(draftAtom, cloned)
    set(draftBaseUpdatedAtAtom, nextBaseline)
    set(draftBaseSha256Atom, next.diagnostics.configSha256 ?? null)
    set(draftBaseKindAtom, nextBaseKind)
    set(customInputMapAtom, {})
    set(customAddMapAtom, {})
    set(externalChangeNoticeAtom, false)
  } else if (next.trigger === 'external_change') {
    set(externalChangeNoticeAtom, true)
  }

  const isNextCorrupted =
    next.diagnostics.syncState === 'corrupted' ||
    Boolean(
      next.diagnostics.configBlockedReason && next.diagnostics.configBlockedReason.trim().length > 0
    )
  const confirmTarget = read(confirmCorruptTargetAtom)
  if (
    confirmTarget !== null &&
    (!isNextCorrupted || next.diagnostics.corruptFingerprint !== confirmTarget.fingerprint)
  ) {
    set(confirmCorruptTargetAtom, null)
  }
  const confirmRemoveTarget = read(confirmRemoveBlocksAtom)
  if (confirmRemoveTarget !== null) {
    const nextBaseKind = resolveDraftBaseKind(next)
    const corruptFpChanged =
      confirmRemoveTarget.baseKind === 'corrupted' &&
      next.diagnostics.corruptFingerprint !== confirmRemoveTarget.corruptFingerprint
    if (nextBaseKind !== confirmRemoveTarget.baseKind || corruptFpChanged) {
      set(confirmRemoveBlocksAtom, null)
    }
  }

  if (options.clearFeedback) {
    set(errorMessageAtom, null)
    set(conflictErrorAtom, false)
    set(feedbackNoticeAtom, options.notice ?? null)
  } else if (options.notice !== undefined) {
    set(feedbackNoticeAtom, options.notice)
  }

  return true
}

export function getErrorCode(err: unknown): string | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' && code.trim().length > 0 ? code.trim() : null
  }
  return null
}

export function sanitizeUserMessage(value: string | null | undefined, fallback: string): string {
  const firstLine = value?.split(/\r?\n/)[0]?.trim() ?? ''
  if (firstLine.length > 0 && !RAW_TECHNICAL_ERROR_RE.test(firstLine)) {
    return firstLine
  }
  return fallback
}

export function localizeErrorMessage(
  err: unknown,
  fallback?: string,
  locale: UiLocale = getActiveLocale()
): string {
  const defaultFallback =
    fallback ??
    pickText(locale, 'Action failed. Please retry or check plugin logs.', '操作未能完成，请重试或查看插件日志')
  const code = getErrorCode(err)
  if (code === 'conflict') {
    return pickText(
      locale,
      'Config was modified externally or by another panel. Refresh before saving.',
      '配置已被其他窗口或外部修改，请先点击刷新后再保存'
    )
  }
  if (code === 'timeout') {
    return pickText(locale, 'Background worker timed out. Please retry.', '后台响应超时，请稍后重试')
  }
  if (code === 'unavailable' || code === 'unknown_method') {
    return pickText(
      locale,
      'Plugin worker is unavailable. Reload the plugin and retry.',
      '后台服务暂不可用，请重新加载插件后重试'
    )
  }
  if (code === 'capability_denied' || code === 'not_permitted') {
    return pickText(
      locale,
      'Required plugin permission is missing. Check plugin settings.',
      '当前缺少所需插件权限，请检查插件配置'
    )
  }

  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : typeof err === 'object' &&
            err !== null &&
            'message' in err &&
            typeof (err as { message?: unknown }).message === 'string'
          ? (err as { message: string }).message
          : ''

  return sanitizeUserMessage(rawMessage, defaultFallback)
}

export function applyError(err: unknown, fallback: string): void {
  const code = getErrorCode(err)
  set(conflictErrorAtom, code === 'conflict')
  set(errorMessageAtom, localizeErrorMessage(err, fallback, getActiveLocale()))
  set(feedbackNoticeAtom, null)
}

export function clearTransientNotices(): void {
  set(errorMessageAtom, null)
  set(conflictErrorAtom, false)
  set(feedbackNoticeAtom, null)
  set(liveFocusNoticeAtom, null)
}

export function accountStatusLabel(
  status: HermesAccountHealth['status'],
  locale: UiLocale = getActiveLocale()
): string {
  switch (status) {
    case 'ok':
      return pickText(locale, 'OK', '正常')
    case 'rate_limited':
      return pickText(locale, 'Rate Limited', '额度受限')
    case 'expired':
      return pickText(locale, 'Expired', '登录已过期')
    case 'unknown':
      return pickText(locale, 'Unknown', '未知状态')
  }
}

export function accountBadgeTone(status: HermesAccountHealth['status']): Tone {
  switch (status) {
    case 'ok':
      return 'success'
    case 'rate_limited':
      return 'warning'
    case 'expired':
      return 'danger'
    case 'unknown':
      return 'neutral'
  }
}

export function hermesPoolBadgeTone(
  summary: string,
  accounts: readonly HermesAccountHealth[]
): Tone {
  const okCount = accounts.filter((item) => item.status === 'ok').length
  if (accounts.length > 0 && okCount === 0) {
    return 'danger'
  }
  if (
    summary.includes('Degraded') ||
    summary.includes('降级') ||
    accounts.some((item) => item.status === 'rate_limited' || item.status === 'expired')
  ) {
    return 'warning'
  }
  if (okCount > 0) {
    return 'success'
  }
  return 'neutral'
}

export function getSyncStatusBadge(
  saving: boolean,
  dirty: boolean,
  syncState: GlobalSyncState,
  locale: UiLocale = getActiveLocale()
): { text: string; tone: Tone } {
  if (saving) {
    return { text: pickText(locale, 'Syncing…', '同步中…'), tone: 'accent' }
  }
  if (dirty) {
    return { text: pickText(locale, 'Unsaved', '有未保存修改'), tone: 'warning' }
  }
  switch (syncState) {
    case 'corrupted':
      return { text: pickText(locale, 'Config Error', '配置异常'), tone: 'danger' }
    case 'uninitialized':
      return { text: pickText(locale, 'Not Saved', '未初始化'), tone: 'neutral' }
    case 'stale_rules':
      return { text: pickText(locale, 'Sync Needed', '区块待同步'), tone: 'warning' }
    case 'partial_failure':
      return { text: pickText(locale, 'Partial Failure', '部分同步失败'), tone: 'danger' }
    case 'local_only':
      return { text: pickText(locale, 'Local Only', '仅本地保存'), tone: 'neutral' }
    case 'synced_global':
      return { text: pickText(locale, 'Synced', '已同步全局'), tone: 'success' }
  }
}

export function getSyncTargetBadge(
  target: SyncTargetStatus,
  locale: UiLocale = getActiveLocale()
): { text: string; tone: Tone } {
  if (target.synced) {
    return { text: pickText(locale, 'Synced', '已同步'), tone: 'success' }
  }
  if (target.stale) {
    return { text: pickText(locale, 'Outdated', '待同步'), tone: 'warning' }
  }
  if (target.required) {
    return { text: pickText(locale, 'Not Synced', '未同步'), tone: 'danger' }
  }
  return { text: pickText(locale, 'Skipped', '已跳过'), tone: 'neutral' }
}

export function buildMutationFeedback(
  action: 'save' | 'syncNow' | 'reset',
  syncState: GlobalSyncState,
  locale: UiLocale = getActiveLocale()
): FeedbackNotice {
  const scopeHint = pickText(
    locale,
    'Active immediately in new sessions; existing sessions should re-read ~/.orca/model-routing.json.',
    '新会话立即生效；运行中旧会话请提醒重读 ~/.orca/model-routing.json。'
  )

  switch (syncState) {
    case 'synced_global':
      if (action === 'save') {
        return {
          tone: 'success',
          title: pickText(locale, 'Saved & Synced', '同步完成'),
          icon: 'check',
          message: pickText(
            locale,
            `Configuration saved and global rule blocks synced. ${scopeHint}`,
            `已保存配置并同步全局规则。${scopeHint}`
          )
        }
      }
      if (action === 'syncNow') {
        return {
          tone: 'success',
          title: pickText(locale, 'Sync Complete', '同步完成'),
          icon: 'check',
          message: pickText(
            locale,
            `Global routing files re-synced. ${scopeHint}`,
            `已重新同步全局规则文件。${scopeHint}`
          )
        }
      }
      return {
        tone: 'success',
        title: pickText(locale, 'Reset Complete', '重置完成'),
        icon: 'check',
        message: pickText(
          locale,
          `Reset to blank configuration and synced globally. ${scopeHint}`,
          `已重置为空白配置并同步全局规则。${scopeHint}`
        )
      }
    case 'local_only':
      return {
        tone: 'neutral',
        title: pickText(locale, 'Saved Locally', '仅本地保存'),
        icon: 'info',
        message: pickText(
          locale,
          `Saved to ~/.orca/ only (global rule sync is disabled). ${scopeHint}`,
          `仅已保存本地配置（未开启全局规则同步）。${scopeHint}`
        )
      }
    case 'stale_rules':
      return {
        tone: 'warning',
        title: pickText(locale, 'Sync Needed', '区块待同步'),
        icon: 'warning',
        message: pickText(
          locale,
          'Local config updated, but some global rule blocks are outdated. Click "Sync Now".',
          '本地配置已更新，但部分全局规则区块待同步，请点击「立即同步」更新规则文件。'
        )
      }
    case 'partial_failure':
      return {
        tone: 'warning',
        title: pickText(locale, 'Partial Sync Failure', '部分同步失败'),
        icon: 'warning',
        message: pickText(
          locale,
          'Local config saved, but some global rule files failed to sync. Check the Status tab.',
          '本地配置已保存，但部分全局规则文件同步失败，请前往「状态」查看详情。'
        )
      }
    case 'corrupted':
      return {
        tone: 'danger',
        title: pickText(locale, 'Config Error', '配置异常'),
        icon: 'error',
        message: pickText(
          locale,
          'Config file is corrupted; inspect or confirm backup & overwrite recovery.',
          '配置文件存在异常，未能完成同步，请检查配置文件或选择备份恢复。'
        )
      }
    case 'uninitialized':
      return {
        tone: 'warning',
        title: pickText(locale, 'Not Written', '尚未初始化'),
        icon: 'warning',
        message: pickText(
          locale,
          'Config was not written to disk (read-only or isolated environment).',
          '配置文件尚未写入磁盘，请检查运行环境或稍后重试。'
        )
      }
  }
}
