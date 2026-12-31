// Panel user actions, RPC orchestration, bilingual toggle, auto-fill, and model catalog builders.
// Strictly imports only 'orca', '../protocol', '../live/types', '../types', and './state'.
import { plugin, read, set, update } from 'orca'
import type {
  LiveFocusTargetInput,
  LiveFocusTargetResult,
  LiveMonitorSnapshot,
  LiveWorkspaceView
} from '../live/types'
import type { RoutingSaveInput } from '../protocol'
import type { UsageRangeId } from '../usage/types'
import {
  ALLOWED_STRATEGIES_BY_STAGE,
  BUILTIN_MODEL_OPTIONS,
  CUSTOM_MODEL_SENTINEL,
  MAX_MODELS_PER_STAGE,
  STAGE_META,
  STAGE_ORDER,
  VALID_EFFORT_SET,
  VALID_STRATEGY_SET,
  autoFillDraftFromDiscoveredModels,
  coerceEffortForModel,
  createEmptyStages,
  formatFamilyLabel,
  formatModelOptionLabel,
  generateStageNote,
  getEffortLabel,
  getStageTitle,
  inferModelFamily,
  pickText,
  validateModelId,
  withAutoStageNote,
  withAutoStageNotes,
  type EffortLevel,
  type ModelOption,
  type RiskLevel,
  type RouterSnapshot,
  type StageConfig,
  type StageId,
  type StageModelEntry,
  type StageStrategy,
  type UiLocale
} from '../types'
import {
  activeTabAtom,
  applyError,
  applyLiveSnapshot,
  applySnapshot,
  beginLiveFocusRequest,
  beginLiveRequest,
  beginRpcRequest,
  buildMutationFeedback,
  bumpTabChangeSeq,
  clearCustomInputsForStage,
  clearTransientNotices,
  cloneConfig,
  confirmCorruptTargetAtom,
  confirmRemoveBlocksAtom,
  conflictErrorAtom,
  customAddMapAtom,
  customInputMapAtom,
  dequeueLiveLoadOptions,
  dirtyAtom,
  draftAtom,
  draftBaseKindAtom,
  draftBaseSha256Atom,
  draftBaseUpdatedAtAtom,
  enqueueLiveLoadOptions,
  errorMessageAtom,
  externalChangeNoticeAtom,
  feedbackNoticeAtom,
  getActiveLocale,
  getActiveSignal,
  getErrorCode,
  getLiveFocusRequestSeq,
  getLiveRequestSeq,
  getTabChangeSeq,
  isCurrentMount,
  liveChatPinnedAtom,
  liveErrorAtom,
  liveExplicitAgentSelectionAtom,
  liveFocusNoticeAtom,
  liveInspectingAllProjectAtom,
  liveLoadingAtom,
  liveScopeAtom,
  liveSelectedPaneKeyAtom,
  liveSelectedWorkspaceIdAtom,
  liveSnapshotAtom,
  loadingAtom,
  loadingErrorAtom,
  localizeErrorMessage,
  pickMostRecentActiveAgent,
  resolveDraftBaseKind,
  resolveVisibleWorkspaceAgents,
  sanitizeUserMessage,
  savingAtom,
  simulatorAuthorAtom,
  simulatorParallelTasksAtom,
  simulatorRiskAtom,
  simulatorStageAtom,
  snapshotAtom,
  usageErrorAtom,
  usageLoadingAtom,
  usageRangeAtom,
  usageSnapshotAtom,
  type FeedbackNotice,
  type LiveScope,
  type QueuedLiveLoadOptions
} from './state'

export { formatModelOptionLabel }

export function isEffortLevel(value: string): value is EffortLevel {
  return VALID_EFFORT_SET.has(value)
}

export function isStageStrategy(value: string): value is StageStrategy {
  return VALID_STRATEGY_SET.has(value)
}

export function customRowKey(stageId: StageId, index: number): string {
  return `${stageId}:${index}`
}

export function getKnownModelOptions(snapshot: RouterSnapshot | null): readonly ModelOption[] {
  if (snapshot && snapshot.diagnostics.discoveredModels.length > 0) {
    return snapshot.diagnostics.discoveredModels
  }
  return BUILTIN_MODEL_OPTIONS
}

export function getModelSortGroup(value: string): number {
  const lower = value.toLowerCase()
  if (lower.startsWith('antigravity/')) return 0
  if (lower.startsWith('codex/')) return 1
  if (lower.startsWith('claude/')) return 2
  if (lower.startsWith('opencode/') || lower.startsWith('opencode2/')) return 3
  if (lower.startsWith('hermes/')) return 4
  return 5
}

export function buildSortedModelCatalog(snapshot: RouterSnapshot): {
  sortedOptions: { value: string; label: string }[]
  knownValues: Set<string>
} {
  const source = getKnownModelOptions(snapshot)
  const knownValues = new Set<string>()
  const deduped: ModelOption[] = []
  for (const item of source) {
    if (!item.value || item.value === CUSTOM_MODEL_SENTINEL || knownValues.has(item.value)) {
      continue
    }
    knownValues.add(item.value)
    deduped.push(item)
  }

  deduped.sort((a, b) => {
    const groupDiff = getModelSortGroup(a.value) - getModelSortGroup(b.value)
    if (groupDiff !== 0) return groupDiff
    return a.value.localeCompare(b.value, 'en')
  })

  const sortedOptions = deduped.map((item) => ({
    value: item.value,
    label: formatModelOptionLabel(item)
  }))
  return { sortedOptions, knownValues }
}

export function buildRowModelOptions(
  sortedOptions: readonly { value: string; label: string }[],
  knownValues: ReadonlySet<string>,
  stageModels: readonly StageModelEntry[],
  rowIndex: number,
  locale: UiLocale = getActiveLocale()
): { value: string; label: string }[] {
  const currentModel = stageModels[rowIndex]?.model ?? ''
  const usedByOthers = new Set<string>()
  for (let i = 0; i < stageModels.length; i += 1) {
    if (i !== rowIndex && stageModels[i]?.model) {
      usedByOthers.add(stageModels[i]!.model)
    }
  }

  const options = sortedOptions.filter((opt) => !usedByOthers.has(opt.value))
  if (currentModel && !knownValues.has(currentModel) && !usedByOthers.has(currentModel)) {
    options.push({
      value: currentModel,
      label: formatModelOptionLabel({ value: currentModel, label: currentModel })
    })
  }
  options.push({
    value: CUSTOM_MODEL_SENTINEL,
    label: pickText(locale, 'Custom model ID…', '自定义模型标识…')
  })
  return options
}

export function pickNextModelToAdd(
  existingModels: readonly StageModelEntry[],
  sortedOptions: readonly { value: string; label: string }[]
): string | null {
  const existing = new Set(existingModels.map((entry) => entry.model))
  for (const opt of sortedOptions) {
    if (!existing.has(opt.value)) {
      return opt.value
    }
  }
  return null
}

export function validateCustomRowValue(
  rawValue: string,
  stageModels: readonly StageModelEntry[],
  rowIndex: number,
  locale: UiLocale = getActiveLocale()
): string | null {
  const validation = validateModelId(rawValue, locale)
  if (!validation.ok) {
    return validation.message
  }
  for (let i = 0; i < stageModels.length; i += 1) {
    if (i !== rowIndex && stageModels[i]?.model === validation.value) {
      return pickText(
        locale,
        'This model is already in this stage',
        '当前阶段已包含该模型，请勿重复添加'
      )
    }
  }
  return null
}

export function formatStageFamilySummary(
  models: readonly StageModelEntry[],
  locale: UiLocale = getActiveLocale()
): string {
  if (models.length === 0) {
    return pickText(locale, 'Unassigned', '未分配')
  }
  const labels: string[] = []
  const seen = new Set<string>()
  for (const entry of models) {
    const label = formatFamilyLabel(inferModelFamily(entry.model), locale)
    if (!seen.has(label)) {
      seen.add(label)
      labels.push(label)
    }
  }
  return labels.join(' / ')
}

export async function loadSnapshot(options?: {
  silent?: boolean
  forceSyncDraft?: boolean
}): Promise<void> {
  const silent = options?.silent ?? true
  const forceSyncDraft = options?.forceSyncDraft ?? false
  const signal = getActiveSignal()

  if (silent) {
    if (read(loadingAtom)) return
    set(loadingAtom, true)
    set(loadingErrorAtom, null)
  } else {
    if (read(savingAtom)) return
    set(savingAtom, true)
    clearTransientNotices()
  }

  const rpcSeq = beginRpcRequest()
  try {
    const next = signal
      ? await plugin.request('routing.get', undefined, { signal })
      : await plugin.request('routing.get')
    if (!isCurrentMount(signal)) return
    const nextLocale = next.config.locale
    applySnapshot(next, {
      preserveDirty: !forceSyncDraft,
      directResponse: true,
      rpcSeq,
      clearFeedback: !silent,
      notice: silent
        ? undefined
        : {
            tone: 'neutral',
            title: pickText(nextLocale, 'Reloaded', '已载入最新配置'),
            icon: 'info',
            message: pickText(nextLocale, 'Loaded latest configuration.', '已载入最新配置')
          }
    })
  } catch (err) {
    if (!isCurrentMount(signal)) return
    const locale = getActiveLocale()
    if (read(snapshotAtom) === null) {
      set(
        loadingErrorAtom,
        localizeErrorMessage(
          err,
          pickText(
            locale,
            'Failed to load model routing configuration. Retry or check logs.',
            '无法读取全局模型路由配置，请重试或查看插件日志'
          ),
          locale
        )
      )
    } else if (!silent) {
      applyError(
        err,
        pickText(locale, 'Failed to reload configuration.', '载入最新配置失败，请重试或查看插件日志')
      )
    }
  } finally {
    if (isCurrentMount(signal)) {
      if (silent) {
        set(loadingAtom, false)
      } else {
        set(savingAtom, false)
      }
    }
  }
}

function mutateDraftStage(
  stageId: StageId,
  updater: (stage: StageConfig) => StageConfig
): void {
  update(draftAtom, (prev) => {
    if (!prev) return prev
    const nextStages: Record<StageId, StageConfig> = {
      ...prev.stages,
      [stageId]: withAutoStageNote(updater(prev.stages[stageId]), prev.locale, stageId)
    }
    return {
      ...prev,
      stages: nextStages
    }
  })
  clearTransientNotices()
}

/** Toggle EN <-> ZH immediately in local draft (zero disk write until user saves). */
export function handleToggleLocale(): void {
  if (read(savingAtom)) return
  update(draftAtom, (prev) => {
    if (!prev) return prev
    const nextLocale: UiLocale = prev.locale === 'zh' ? 'en' : 'zh'
    return {
      ...prev,
      locale: nextLocale,
      stages: withAutoStageNotes(prev.stages, nextLocale)
    }
  })
  clearTransientNotices()
}

/** Dynamically populates a cross-family starter draft from locally detected models (zero disk write). */
export function handleAutoFillFromDiscovered(): void {
  if (read(savingAtom)) return
  const snapshot = read(snapshotAtom)
  const draft = read(draftAtom)
  if (!snapshot || !draft) return
  const detectedOnly = snapshot.diagnostics.discoveredModels.filter(
    (item) => item.fromConfigFallback !== true
  )
  if (detectedOnly.length === 0) return

  const filledStages = withAutoStageNotes(
    autoFillDraftFromDiscoveredModels(detectedOnly),
    draft.locale
  )
  set(draftAtom, {
    ...draft,
    stages: filledStages
  })
  set(customInputMapAtom, {})
  set(customAddMapAtom, {})
  set(errorMessageAtom, null)
  set(conflictErrorAtom, false)
  const locale = draft.locale
  set(feedbackNoticeAtom, {
    tone: 'neutral',
    title: pickText(locale, 'Starter Draft Filled', '已按本机模型填充草稿'),
    icon: 'info',
    message: pickText(
      locale,
      'Populated draft from locally detected models (prioritizing cross-family Build/Review). Review and click "Save & Apply" to write to disk.',
      '已基于本机检测到的模型生成参考草稿（优先确保开发与审核跨家族），核对后请点击「保存并全局生效」。'
    )
  })
}

/** Clears all 4 stages in local draft back to blank (zero disk write until user saves). */
export function handleClearAll(): void {
  if (read(savingAtom)) return
  const draft = read(draftAtom)
  if (!draft) return
  set(draftAtom, {
    ...draft,
    stages: createEmptyStages()
  })
  set(customInputMapAtom, {})
  set(customAddMapAtom, {})
  set(errorMessageAtom, null)
  set(conflictErrorAtom, false)
  const locale = draft.locale
  set(feedbackNoticeAtom, {
    tone: 'neutral',
    title: pickText(locale, 'Draft Cleared', '已清空全部阶段'),
    icon: 'info',
    message: pickText(
      locale,
      'All 4 stages cleared in draft. Click "Save & Apply" to persist or "Discard" to undo.',
      '已清空 4 个阶段的本地草稿；点击「保存并全局生效」写入磁盘，或点「放弃更改」撤销。'
    )
  })
}

export function handleStrategyChange(stageId: StageId, nextValue: string): void {
  if (!isStageStrategy(nextValue)) return
  if (!ALLOWED_STRATEGIES_BY_STAGE[stageId].includes(nextValue)) return
  mutateDraftStage(stageId, (stage) => ({
    ...stage,
    strategy: nextValue
  }))
}

export function handleAddModel(stageId: StageId): void {
  if (read(savingAtom)) return
  const snapshot = read(snapshotAtom)
  const draft = read(draftAtom)
  if (!snapshot || !draft) return
  const stage = draft.stages[stageId]
  if (stage.models.length >= MAX_MODELS_PER_STAGE) return

  const { sortedOptions } = buildSortedModelCatalog(snapshot)
  const nextModel = pickNextModelToAdd(stage.models, sortedOptions)
  if (!nextModel) {
    // Open inline custom model entry when no unused local models exist
    update(customAddMapAtom, (prev) => ({
      ...prev,
      [stageId]: prev[stageId] ?? ''
    }))
    clearTransientNotices()
    return
  }

  const knownModels = getKnownModelOptions(snapshot)
  const defaultEffort = coerceEffortForModel(
    stageId === 'ops' ? 'default' : 'high',
    nextModel,
    knownModels
  )

  clearCustomInputsForStage(stageId)
  mutateDraftStage(stageId, (current) => ({
    ...current,
    models: [...current.models, { model: nextModel, effort: defaultEffort }]
  }))
}

export function handleCustomAddDraftChange(stageId: StageId, value: string): void {
  update(customAddMapAtom, (prev) => ({ ...prev, [stageId]: value }))
  clearTransientNotices()
}

export function handleConfirmCustomAdd(stageId: StageId): void {
  const draft = read(draftAtom)
  if (!draft) return
  const stage = draft.stages[stageId]
  if (stage.models.length >= MAX_MODELS_PER_STAGE) return
  const locale = draft.locale
  const rawValue = read(customAddMapAtom)[stageId] ?? ''
  const error = validateCustomRowValue(rawValue, stage.models, -1, locale)
  if (error) {
    set(errorMessageAtom, `${getStageTitle(stageId, locale)}: ${error}`)
    set(conflictErrorAtom, false)
    set(feedbackNoticeAtom, null)
    return
  }

  const knownModels = getKnownModelOptions(read(snapshotAtom))
  const effort = coerceEffortForModel(stageId === 'ops' ? 'default' : 'high', rawValue, knownModels)

  update(customAddMapAtom, (prev) => {
    if (!(stageId in prev)) return prev
    const next = { ...prev }
    delete next[stageId]
    return next
  })

  mutateDraftStage(stageId, (current) => ({
    ...current,
    models: [...current.models, { model: rawValue, effort }]
  }))
}

export function handleCancelCustomAdd(stageId: StageId): void {
  update(customAddMapAtom, (prev) => {
    if (!(stageId in prev)) return prev
    const next = { ...prev }
    delete next[stageId]
    return next
  })
  clearTransientNotices()
}

export function handleMoveModelUp(stageId: StageId, index: number): void {
  if (read(savingAtom) || index <= 0) return
  clearCustomInputsForStage(stageId)
  mutateDraftStage(stageId, (current) => {
    if (index >= current.models.length) return current
    const nextModels = [...current.models]
    const prevItem = nextModels[index - 1]!
    nextModels[index - 1] = nextModels[index]!
    nextModels[index] = prevItem
    return {
      ...current,
      models: nextModels
    }
  })
}

export function handleRemoveModel(stageId: StageId, index: number): void {
  if (read(savingAtom)) return
  clearCustomInputsForStage(stageId)
  mutateDraftStage(stageId, (current) => {
    if (index < 0 || index >= current.models.length) {
      return current
    }
    return {
      ...current,
      models: current.models.filter((_, i) => i !== index)
    }
  })
}

function notifyIfEffortCoerced(
  index: number,
  prevEffort: EffortLevel,
  nextEffort: EffortLevel
): void {
  if (nextEffort === prevEffort) return
  const locale = getActiveLocale()
  set(feedbackNoticeAtom, {
    tone: 'neutral',
    title: pickText(locale, 'Effort Adjusted', '推理强度已自动调整'),
    icon: 'info',
    message: pickText(
      locale,
      `#${index + 1} effort adjusted from ${getEffortLabel(prevEffort, locale)} to ${getEffortLabel(nextEffort, locale)} to match model native support.`,
      `#${index + 1} 推理强度已由 ${getEffortLabel(prevEffort, locale)} 自动调整为 ${getEffortLabel(nextEffort, locale)}`
    )
  })
}

export function handleModelSelect(stageId: StageId, index: number, nextValue: string): void {
  const draft = read(draftAtom)
  if (!draft) return
  const stage = draft.stages[stageId]
  if (index < 0 || index >= stage.models.length) return
  const locale = draft.locale
  const key = customRowKey(stageId, index)

  if (nextValue === CUSTOM_MODEL_SENTINEL) {
    update(customInputMapAtom, (prev) => ({
      ...prev,
      [key]: stage.models[index]!.model
    }))
    clearTransientNotices()
    return
  }

  if (stage.models.some((entry, i) => i !== index && entry.model === nextValue)) {
    set(
      errorMessageAtom,
      pickText(
        locale,
        `"${getStageTitle(stageId, locale)}" already includes this model.`,
        `「${getStageTitle(stageId, locale)}」已包含该模型，请勿重复添加`
      )
    )
    set(conflictErrorAtom, false)
    set(feedbackNoticeAtom, null)
    return
  }

  update(customInputMapAtom, (prev) => {
    if (!(key in prev)) return prev
    const next = { ...prev }
    delete next[key]
    return next
  })

  const knownModels = getKnownModelOptions(read(snapshotAtom))
  const prevEffort = stage.models[index]!.effort
  const coercedEffort = coerceEffortForModel(prevEffort, nextValue, knownModels)

  mutateDraftStage(stageId, (current) => {
    const nextModels = current.models.map((entry, i) =>
      i === index ? { model: nextValue, effort: coercedEffort } : entry
    )
    return { ...current, models: nextModels }
  })
  notifyIfEffortCoerced(index, prevEffort, coercedEffort)
}

export function handleCustomInputDraftChange(stageId: StageId, index: number, value: string): void {
  const key = customRowKey(stageId, index)
  update(customInputMapAtom, (prev) => ({ ...prev, [key]: value }))
  clearTransientNotices()
}

export function handleConfirmCustomModel(stageId: StageId, index: number): void {
  const draft = read(draftAtom)
  if (!draft) return
  const stage = draft.stages[stageId]
  if (index < 0 || index >= stage.models.length) return
  const locale = draft.locale
  const key = customRowKey(stageId, index)
  const rawValue = read(customInputMapAtom)[key] ?? ''

  const error = validateCustomRowValue(rawValue, stage.models, index, locale)
  if (error) {
    set(errorMessageAtom, `${getStageTitle(stageId, locale)} #${index + 1}: ${error}`)
    set(conflictErrorAtom, false)
    set(feedbackNoticeAtom, null)
    return
  }

  const knownModels = getKnownModelOptions(read(snapshotAtom))
  const prevEffort = stage.models[index]!.effort
  const coercedEffort = coerceEffortForModel(prevEffort, rawValue, knownModels)

  update(customInputMapAtom, (prev) => {
    if (!(key in prev)) return prev
    const next = { ...prev }
    delete next[key]
    return next
  })

  mutateDraftStage(stageId, (current) => {
    const nextModels = current.models.map((entry, i) =>
      i === index ? { model: rawValue, effort: coercedEffort } : entry
    )
    return { ...current, models: nextModels }
  })
  notifyIfEffortCoerced(index, prevEffort, coercedEffort)
}

export function handleCancelCustomModel(stageId: StageId, index: number): void {
  const key = customRowKey(stageId, index)
  update(customInputMapAtom, (prev) => {
    if (!(key in prev)) return prev
    const next = { ...prev }
    delete next[key]
    return next
  })
  clearTransientNotices()
}

export function handleEffortChange(stageId: StageId, index: number, value: string): void {
  if (!isEffortLevel(value)) return
  const knownModels = getKnownModelOptions(read(snapshotAtom))
  mutateDraftStage(stageId, (current) => {
    if (index < 0 || index >= current.models.length) return current
    const nextModels = current.models.map((entry, i) =>
      i === index
        ? {
            ...entry,
            effort: coerceEffortForModel(value, entry.model, knownModels)
          }
        : entry
    )
    return { ...current, models: nextModels }
  })
}

export function handleSyncToggle(checked: boolean): void {
  update(draftAtom, (prev) => (prev ? { ...prev, syncGlobalRules: checked } : prev))
  clearTransientNotices()
}

export async function loadLiveSnapshot(options?: QueuedLiveLoadOptions): Promise<void> {
  const signal = getActiveSignal()
  if (options?.forceRefresh === true) {
    set(liveFocusNoticeAtom, null)
  }
  if (read(liveLoadingAtom)) {
    enqueueLiveLoadOptions(options)
    return
  }
  const myLiveSeq = beginLiveRequest()
  const startTabSeq = getTabChangeSeq()
  set(liveLoadingAtom, true)
  set(liveErrorAtom, null)
  try {
    const scope = read(liveScopeAtom)
    const pinnedWorkspaceId =
      options?.pinnedWorkspaceId !== undefined
        ? options.pinnedWorkspaceId
        : scope === 'all'
          ? read(liveSelectedWorkspaceIdAtom)
          : null
    const input = {
      includeAll: scope === 'all',
      forceRefresh: options?.forceRefresh === true,
      pinnedWorkspaceId
    }
    const next = signal
      ? await plugin.request('live.get', input, { signal })
      : await plugin.request('live.get', input)
    if (!isCurrentMount(signal)) return
    if (myLiveSeq === getLiveRequestSeq()) {
      applyLiveSnapshot(next)
      if (
        next.pendingOpenLiveTab === true &&
        getTabChangeSeq() === startTabSeq &&
        read(activeTabAtom) !== 'live'
      ) {
        bumpTabChangeSeq()
        set(activeTabAtom, 'live')
        set(confirmRemoveBlocksAtom, null)
        clearTransientNotices()
      }
    }
  } catch (err) {
    if (!isCurrentMount(signal)) return
    if (myLiveSeq !== getLiveRequestSeq()) return
    if (options?.silentUnknown && getErrorCode(err) === 'unknown_method') {
      return
    }
    if (getErrorCode(err) === 'focus_superseded') {
      return
    }
    const locale = getActiveLocale()
    set(
      liveErrorAtom,
      localizeErrorMessage(
        err,
        pickText(
          locale,
          'Could not fetch live monitor data. Please retry.',
          '未能获取实时监控数据，请稍后重试'
        ),
        locale
      )
    )
  } finally {
    if (isCurrentMount(signal)) {
      set(liveLoadingAtom, false)
      const dequeued = dequeueLiveLoadOptions()
      if (dequeued !== null) {
        void loadLiveSnapshot(dequeued)
      }
    }
  }
}

export async function consumePendingOpenLiveIntent(options?: {
  switchTab?: boolean
}): Promise<void> {
  const signal = getActiveSignal()
  const switchTab = options?.switchTab !== false
  const startTabSeq = getTabChangeSeq()
  try {
    const result = signal
      ? await plugin.request('live.consumeOpenIntent', undefined, { signal })
      : await plugin.request('live.consumeOpenIntent')
    if (!isCurrentMount(signal)) return
    if (switchTab && result?.openLive === true && getTabChangeSeq() === startTabSeq) {
      handleTabChange('live')
    }
  } catch {
    // Gracefully ignore when host/test mock does not implement live.consumeOpenIntent
  }
}

export function handleOpenLiveTabEvent(): void {
  if (read(activeTabAtom) !== 'live') {
    handleTabChange('live')
  } else {
    void consumePendingOpenLiveIntent({ switchTab: false })
  }
}

function resolveLiveTargetWorkspace(
  snap: LiveMonitorSnapshot | null,
  explicitWorkspaceId?: string
): LiveWorkspaceView | null {
  if (!snap) return null
  if (explicitWorkspaceId) {
    return snap.workspaces.find((w) => w.worktreeId === explicitWorkspaceId) ?? null
  }
  const scope = read(liveScopeAtom)
  const inspectingAll = read(liveInspectingAllProjectAtom)
  const selectedWsId =
    scope === 'all'
      ? inspectingAll
        ? read(liveSelectedWorkspaceIdAtom)
        : (read(liveSelectedWorkspaceIdAtom) ?? snap.focusedWorkspaceId)
      : snap.focusedWorkspaceId
  return scope === 'all'
    ? inspectingAll
      ? selectedWsId
        ? (snap.workspaces.find((w) => w.worktreeId === selectedWsId) ?? null)
        : null
      : (snap.workspaces.find((w) => w.worktreeId === selectedWsId) ??
        snap.workspaces.find((w) => w.isFocused) ??
        snap.workspaces[0] ??
        null)
    : (snap.workspaces.find((w) => w.isFocused) ?? null)
}

export async function focusLiveTarget(
  input: LiveFocusTargetInput
): Promise<LiveFocusTargetResult | null> {
  const signal = getActiveSignal()
  const mySeq = beginLiveFocusRequest()
  set(liveFocusNoticeAtom, null)
  try {
    const res = signal
      ? await plugin.request('live.focusTarget', input, { signal })
      : await plugin.request('live.focusTarget', input)
    if (!isCurrentMount(signal) || mySeq !== getLiveFocusRequestSeq()) {
      return null
    }
    if (res.ok === false && res.reason === 'workspace_closed') {
      const locale = getActiveLocale()
      set(
        liveFocusNoticeAtom,
        pickText(
          locale,
          'This subtask worktree has already been cleaned up or closed.',
          '该子任务工作区已清理或已关闭。'
        )
      )
    }
    return res
  } catch {
    return null
  }
}

export function handleLiveScopeChange(nextScope: LiveScope): void {
  set(liveFocusNoticeAtom, null)
  set(liveExplicitAgentSelectionAtom, null)
  if (nextScope === 'current') {
    set(liveScopeAtom, 'current')
    set(liveInspectingAllProjectAtom, false)
    set(liveChatPinnedAtom, false)
    set(liveSelectedPaneKeyAtom, null)
    set(liveSelectedWorkspaceIdAtom, read(liveSnapshotAtom)?.focusedWorkspaceId ?? null)
    void loadLiveSnapshot({ forceRefresh: true, pinnedWorkspaceId: null })
    return
  }

  if (read(liveScopeAtom) !== 'all') {
    set(liveScopeAtom, 'all')
    set(liveInspectingAllProjectAtom, false)
    set(liveChatPinnedAtom, false)
    set(liveSelectedPaneKeyAtom, null)
    void loadLiveSnapshot({
      forceRefresh: false,
      pinnedWorkspaceId: read(liveSelectedWorkspaceIdAtom)
    })
  } else if (read(liveInspectingAllProjectAtom)) {
    set(liveInspectingAllProjectAtom, false)
  }
}

export function handleLiveSelectWorkspace(worktreeId: string): void {
  set(liveFocusNoticeAtom, null)
  set(liveExplicitAgentSelectionAtom, null)
  set(liveSelectedWorkspaceIdAtom, worktreeId)
  set(liveInspectingAllProjectAtom, true)
  set(liveChatPinnedAtom, false)
  const snap = read(liveSnapshotAtom)
  const targetWs = snap?.workspaces.find((w) => w.worktreeId === worktreeId) ?? null
  const autoPicked = pickMostRecentActiveAgent(resolveVisibleWorkspaceAgents(targetWs))
  set(liveSelectedPaneKeyAtom, autoPicked?.paneKey ?? null)
  void loadLiveSnapshot({ forceRefresh: false, pinnedWorkspaceId: worktreeId })
  void focusLiveTarget({
    kind: 'workspace',
    workspaceId: worktreeId,
    workspacePath: targetWs?.path ?? null,
    paneKey: autoPicked?.paneKey ?? null,
    orcaSessionId: autoPicked?.orcaSessionId ?? null,
    terminalId: autoPicked?.terminalId ?? null
  })
}

export function handleLiveBackToAllProjects(): void {
  set(liveFocusNoticeAtom, null)
  set(liveExplicitAgentSelectionAtom, null)
  set(liveInspectingAllProjectAtom, false)
}

export function handleLiveSelectPane(paneKey: string, workspaceId?: string): void {
  set(liveFocusNoticeAtom, null)
  const targetWs = resolveLiveTargetWorkspace(read(liveSnapshotAtom), workspaceId)
  const clickedAgent = targetWs?.agents.find((a) => a.paneKey === paneKey) ?? null
  set(liveSelectedPaneKeyAtom, paneKey)
  if (clickedAgent?.isChild) {
    set(
      liveExplicitAgentSelectionAtom,
      targetWs ? { workspaceId: targetWs.worktreeId, paneKey } : null
    )
    set(liveChatPinnedAtom, true)
  } else {
    set(liveExplicitAgentSelectionAtom, null)
    const defaultVisibleCount = resolveVisibleWorkspaceAgents(targetWs, null).length
    set(liveChatPinnedAtom, defaultVisibleCount > 1)
  }
  if (targetWs) {
    void focusLiveTarget({
      kind: 'chat',
      workspaceId: targetWs.worktreeId,
      workspacePath: targetWs.path,
      paneKey,
      orcaSessionId: clickedAgent?.orcaSessionId ?? null,
      terminalId: clickedAgent?.terminalId ?? null
    })
  }
}

export function handleLiveSelectDispatch(dispatchId: string, parentWorktreeId: string): void {
  const snapshot = read(liveSnapshotAtom)
  const parentWs = snapshot?.workspaces.find((w) => w.worktreeId === parentWorktreeId) ?? null
  const item = parentWs?.dispatches.find((d) => d.dispatchId === dispatchId) ?? null
  if (!parentWs || !item) return

  const rawTargetWsId = item.workspace?.trim() || parentWs.worktreeId

  if (rawTargetWsId === parentWs.worktreeId) {
    const linkedAgent = parentWs.agents.find((a) => a.linkedDispatchId === item.dispatchId) ?? null
    if (linkedAgent) {
      set(
        liveExplicitAgentSelectionAtom,
        linkedAgent.isChild
          ? { workspaceId: parentWs.worktreeId, paneKey: linkedAgent.paneKey }
          : null
      )
      set(liveSelectedPaneKeyAtom, linkedAgent.paneKey)
      set(
        liveChatPinnedAtom,
        linkedAgent.isChild || resolveVisibleWorkspaceAgents(parentWs, null).length > 1
      )
    }
    void focusLiveTarget({
      kind: 'dispatch',
      workspaceId: parentWs.worktreeId,
      workspacePath: parentWs.path,
      paneKey: linkedAgent?.paneKey ?? null,
      orcaSessionId: linkedAgent?.orcaSessionId ?? null,
      terminalId: linkedAgent?.terminalId ?? null,
      dispatchId: item.dispatchId
    })
    return
  }

  const targetWs = snapshot?.workspaces.find((w) => w.worktreeId === rawTargetWsId) ?? null
  const targetAgent = targetWs
    ? (targetWs.agents.find((a) => a.linkedDispatchId === item.dispatchId) ??
      pickMostRecentActiveAgent(resolveVisibleWorkspaceAgents(targetWs, null)))
    : null

  if (targetWs !== null && read(liveScopeAtom) === 'all') {
    set(liveSelectedWorkspaceIdAtom, targetWs.worktreeId)
    set(liveInspectingAllProjectAtom, true)
    set(
      liveExplicitAgentSelectionAtom,
      targetAgent?.isChild
        ? { workspaceId: targetWs.worktreeId, paneKey: targetAgent.paneKey }
        : null
    )
    set(liveChatPinnedAtom, Boolean(targetAgent?.isChild))
    set(liveSelectedPaneKeyAtom, targetAgent?.paneKey ?? null)
    void loadLiveSnapshot({ forceRefresh: false, pinnedWorkspaceId: targetWs.worktreeId })
  }

  void focusLiveTarget({
    kind: 'dispatch',
    workspaceId: rawTargetWsId,
    workspacePath: targetWs?.path ?? null,
    paneKey: targetAgent?.paneKey ?? null,
    orcaSessionId: targetAgent?.orcaSessionId ?? null,
    terminalId: targetAgent?.terminalId ?? null,
    dispatchId: item.dispatchId
  }).then((res) => {
    if (targetWs === null && res?.ok === true && read(liveScopeAtom) === 'all') {
      set(liveExplicitAgentSelectionAtom, null)
      set(liveSelectedWorkspaceIdAtom, rawTargetWsId)
      set(liveInspectingAllProjectAtom, true)
      set(liveChatPinnedAtom, false)
      set(liveSelectedPaneKeyAtom, null)
      void loadLiveSnapshot({ forceRefresh: true, pinnedWorkspaceId: rawTargetWsId })
    }
  })
}

export function handleLiveUnpinChat(): void {
  set(liveFocusNoticeAtom, null)
  set(liveExplicitAgentSelectionAtom, null)
  set(liveChatPinnedAtom, false)
  const snap = read(liveSnapshotAtom)
  if (!snap) {
    set(liveSelectedPaneKeyAtom, null)
    return
  }
  const targetWs = resolveLiveTargetWorkspace(snap)
  const autoPicked = pickMostRecentActiveAgent(resolveVisibleWorkspaceAgents(targetWs, null))
  set(liveSelectedPaneKeyAtom, autoPicked?.paneKey ?? null)
}

let usageRequestSeq = 0

export async function loadUsageSnapshot(opts: {
  range?: UsageRangeId
  forceRefresh?: boolean
} = {}): Promise<void> {
  const signal = getActiveSignal()
  const range = opts.range ?? read(usageRangeAtom)
  const reqSeq = ++usageRequestSeq
  set(usageLoadingAtom, true)
  set(usageErrorAtom, null)
  try {
    const snap = await plugin.request('usage.get', {
      range,
      forceRefresh: opts.forceRefresh === true
    })
    if (!isCurrentMount(signal) || reqSeq !== usageRequestSeq) return
    set(usageSnapshotAtom, snap)
  } catch (err) {
    if (!isCurrentMount(signal) || reqSeq !== usageRequestSeq) return
    if (read(usageSnapshotAtom)?.range !== range) {
      set(usageSnapshotAtom, null)
    }
    const msg = err instanceof Error ? err.message : String(err ?? 'Unknown error')
    set(usageErrorAtom, msg)
  } finally {
    if (isCurrentMount(signal) && reqSeq === usageRequestSeq) {
      set(usageLoadingAtom, false)
    }
  }
}

export function handleUsageRangeChange(nextRange: UsageRangeId): void {
  if (read(usageRangeAtom) === nextRange && read(usageSnapshotAtom) !== null) return
  set(usageRangeAtom, nextRange)
  void loadUsageSnapshot({ range: nextRange, forceRefresh: false })
}

export function handleTabChange(nextTab: string): void {
  if (
    nextTab !== 'stages' &&
    nextTab !== 'live' &&
    nextTab !== 'status' &&
    nextTab !== 'usage' &&
    nextTab !== 'memory'
  ) {
    return
  }
  if (read(activeTabAtom) !== nextTab) {
    bumpTabChangeSeq()
    set(activeTabAtom, nextTab)
    set(confirmRemoveBlocksAtom, null)
    clearTransientNotices()
    if (nextTab === 'live') {
      void loadLiveSnapshot({ forceRefresh: false })
    } else if (nextTab === 'usage') {
      void loadUsageSnapshot({ forceRefresh: false })
    }
  }
}

export function handleSimulatorStageChange(value: string): void {
  if (value === 'plan' || value === 'build' || value === 'review' || value === 'ops') {
    set(simulatorStageAtom, value)
  }
}

export function handleSimulatorRiskChange(value: string): void {
  if (value === 'L0' || value === 'L1' || value === 'L2' || value === 'L3') {
    set(simulatorRiskAtom, value as RiskLevel)
  }
}

export function handleSimulatorAuthorChange(value: string): void {
  set(simulatorAuthorAtom, value)
}

export function handleSimulatorParallelTasksChange(value: string): void {
  const trimmed = value.trim()
  if (!/^[1-7]$/.test(trimmed)) return
  set(simulatorParallelTasksAtom, Number.parseInt(trimmed, 10))
}

export function handleDiscardChanges(): void {
  const snapshot = read(snapshotAtom)
  if (!snapshot || read(savingAtom)) return
  const cloned = cloneConfig(snapshot.config)
  const nextBaseKind = resolveDraftBaseKind(snapshot)
  const nextBaseline =
    nextBaseKind === 'uninitialized' || nextBaseKind === 'corrupted'
      ? null
      : snapshot.config.updatedAt
  set(draftAtom, cloned)
  set(draftBaseUpdatedAtAtom, nextBaseline)
  set(draftBaseSha256Atom, snapshot.diagnostics.configSha256 ?? null)
  set(draftBaseKindAtom, nextBaseKind)
  set(customInputMapAtom, {})
  set(customAddMapAtom, {})
  set(confirmCorruptTargetAtom, null)
  set(confirmRemoveBlocksAtom, null)
  set(externalChangeNoticeAtom, false)
  clearTransientNotices()
}

function isCorruptBaselineRecovered(snapshot: RouterSnapshot): boolean {
  return (
    read(draftBaseKindAtom) === 'corrupted' &&
    snapshot.diagnostics.syncState !== 'corrupted' &&
    !snapshot.diagnostics.configBlockedReason?.trim()
  )
}

function corruptRecoveredMessage(locale: UiLocale): string {
  return pickText(
    locale,
    'Disk config recovered externally from a corrupted state. Reload latest config before saving to avoid overwriting external fixes.',
    '磁盘配置文件已从异常状态恢复，请先点击「载入最新配置」后再保存，以防覆盖外部修复内容'
  )
}

export async function handleSave(options?: { forceOverwrite?: boolean }): Promise<void> {
  if (read(savingAtom)) return
  const snapshot = read(snapshotAtom)
  const draft = read(draftAtom)
  if (!snapshot || !draft) return
  const locale = draft.locale

  if (!options?.forceOverwrite && isCorruptBaselineRecovered(snapshot)) {
    set(conflictErrorAtom, true)
    set(errorMessageAtom, corruptRecoveredMessage(locale))
    set(feedbackNoticeAtom, null)
    return
  }

  if (
    Object.keys(read(customInputMapAtom)).length > 0 ||
    Object.keys(read(customAddMapAtom)).length > 0
  ) {
    set(
      errorMessageAtom,
      pickText(
        locale,
        'You have an unconfirmed custom model input. Click Confirm or Cancel first.',
        '存在尚未确认的自定义模型输入，请先点击「确认」或「取消」'
      )
    )
    set(conflictErrorAtom, false)
    set(feedbackNoticeAtom, null)
    return
  }

  const knownModels = getKnownModelOptions(snapshot)
  const normalizedStages = {} as Record<StageId, StageConfig>
  for (const stageId of STAGE_ORDER) {
    const stage = draft.stages[stageId]
    if (stage.models.length > MAX_MODELS_PER_STAGE) {
      set(
        errorMessageAtom,
        pickText(
          locale,
          `"${getStageTitle(stageId, locale)}" supports at most ${MAX_MODELS_PER_STAGE} models.`,
          `「${getStageTitle(stageId, locale)}」最多支持配置 ${MAX_MODELS_PER_STAGE} 个模型`
        )
      )
      set(conflictErrorAtom, false)
      set(feedbackNoticeAtom, null)
      return
    }

    const seen = new Set<string>()
    const normalizedModels: StageModelEntry[] = []
    for (let i = 0; i < stage.models.length; i += 1) {
      const entry = stage.models[i]!
      const validation = validateModelId(entry.model, locale)
      if (!validation.ok) {
        set(errorMessageAtom, `${getStageTitle(stageId, locale)} #${i + 1}: ${validation.message}`)
        set(conflictErrorAtom, false)
        set(feedbackNoticeAtom, null)
        return
      }
      if (seen.has(validation.value)) {
        set(
          errorMessageAtom,
          pickText(
            locale,
            `"${getStageTitle(stageId, locale)}" has duplicate models.`,
            `「${getStageTitle(stageId, locale)}」存在重复模型，请移除重复项后再保存`
          )
        )
        set(conflictErrorAtom, false)
        set(feedbackNoticeAtom, null)
        return
      }
      seen.add(validation.value)
      normalizedModels.push({
        model: validation.value,
        effort: coerceEffortForModel(entry.effort, validation.value, knownModels)
      })
    }

    const strategy = ALLOWED_STRATEGIES_BY_STAGE[stageId].includes(stage.strategy)
      ? stage.strategy
      : STAGE_META[stageId].defaultStrategy

    normalizedStages[stageId] = {
      strategy,
      models: normalizedModels,
      note: generateStageNote(normalizedModels, locale, { stageId, strategy })
    }
  }

  let expectedCorruptFingerprint: string | null | undefined
  if (options?.forceOverwrite) {
    const confirmTarget = read(confirmCorruptTargetAtom)
    const isStillCorrupted =
      snapshot.diagnostics.syncState === 'corrupted' ||
      Boolean(snapshot.diagnostics.configBlockedReason?.trim())
    if (
      !isStillCorrupted ||
      confirmTarget === null ||
      confirmTarget.fingerprint !== snapshot.diagnostics.corruptFingerprint
    ) {
      set(confirmCorruptTargetAtom, null)
      set(
        errorMessageAtom,
        pickText(
          locale,
          'Corrupted file state changed; overwrite confirmation cancelled. Please re-verify.',
          '损坏文件状态已发生变化，已自动取消本次覆盖确认，请重新核对后再操作'
        )
      )
      set(conflictErrorAtom, false)
      set(feedbackNoticeAtom, null)
      return
    }
    expectedCorruptFingerprint = confirmTarget.fingerprint
  }

  const expectedSha256 = read(draftBaseSha256Atom)
  const isCorruptedBaseline = read(draftBaseKindAtom) === 'corrupted'
  const payload: RoutingSaveInput = {
    locale: draft.locale,
    syncGlobalRules: draft.syncGlobalRules,
    stages: normalizedStages,
    expectedUpdatedAt: read(draftBaseUpdatedAtAtom),
    ...(options?.forceOverwrite
      ? {
          forceOverwrite: true,
          expectedCorruptFingerprint
        }
      : expectedSha256 !== null
        ? { expectedSha256 }
        : isCorruptedBaseline
          ? { expectedSha256: null }
          : {})
  }

  const signal = getActiveSignal()
  const rpcSeq = beginRpcRequest()
  set(savingAtom, true)
  clearTransientNotices()
  try {
    const next = await plugin.request('routing.save', payload)
    if (!isCurrentMount(signal)) return
    set(confirmCorruptTargetAtom, null)
    applySnapshot(next, {
      preserveDirty: false,
      directResponse: true,
      rpcSeq,
      clearFeedback: true,
      notice: buildMutationFeedback('save', next.diagnostics.syncState, next.config.locale)
    })
  } catch (err) {
    if (!isCurrentMount(signal)) return
    applyError(
      err,
      pickText(locale, 'Failed to save routing configuration.', '保存模型路由配置失败，请重试或查看插件日志')
    )
  } finally {
    if (isCurrentMount(signal)) {
      set(savingAtom, false)
    }
  }
}

export async function handleRefreshDiagnostics(): Promise<void> {
  if (read(savingAtom)) return
  const locale = getActiveLocale()
  const signal = getActiveSignal()
  const rpcSeq = beginRpcRequest()
  set(savingAtom, true)
  clearTransientNotices()
  try {
    const next = signal
      ? await plugin.request('routing.refreshDiagnostics', undefined, { signal })
      : await plugin.request('routing.refreshDiagnostics')
    if (!isCurrentMount(signal)) return
    const syncState = next.diagnostics.syncState
    const effectiveLocale = read(dirtyAtom) ? locale : next.config.locale
    const notice: FeedbackNotice =
      syncState === 'partial_failure'
        ? {
            tone: 'warning',
            title: pickText(effectiveLocale, 'Refreshed', '刷新完成'),
            icon: 'warning',
            message: pickText(
              effectiveLocale,
              'Environment refreshed; some global rule files failed to sync.',
              '已刷新环境状态，部分全局规则文件同步失败'
            )
          }
        : syncState === 'stale_rules'
          ? {
              tone: 'warning',
              title: pickText(effectiveLocale, 'Refreshed', '刷新完成'),
              icon: 'warning',
              message: pickText(
                effectiveLocale,
                'Environment refreshed; some global rule blocks need syncing.',
                '已刷新环境状态，部分全局规则区块待同步'
              )
            }
          : {
              tone: 'success',
              title: pickText(effectiveLocale, 'Refreshed', '刷新完成'),
              icon: 'check',
              message: pickText(effectiveLocale, 'Environment diagnostics refreshed.', '已刷新环境状态')
            }
    applySnapshot(next, {
      preserveDirty: true,
      directResponse: true,
      rpcSeq,
      clearFeedback: true,
      notice
    })
  } catch (err) {
    if (!isCurrentMount(signal)) return
    applyError(
      err,
      pickText(locale, 'Failed to refresh diagnostics.', '刷新环境状态失败，请重试或查看插件日志')
    )
  } finally {
    if (isCurrentMount(signal)) {
      set(savingAtom, false)
    }
  }
}

export async function handleSyncNow(): Promise<void> {
  if (read(savingAtom)) return
  const snapshot = read(snapshotAtom)
  if (!snapshot) return
  const locale = getActiveLocale()
  if (isCorruptBaselineRecovered(snapshot)) {
    set(conflictErrorAtom, true)
    set(errorMessageAtom, corruptRecoveredMessage(locale))
    set(feedbackNoticeAtom, null)
    return
  }
  if (read(dirtyAtom)) return
  if (snapshot.diagnostics.syncState === 'corrupted' || snapshot.diagnostics.configBlockedReason) {
    return
  }

  const signal = getActiveSignal()
  const rpcSeq = beginRpcRequest()
  const expectedSha256 = read(draftBaseSha256Atom)
  const isCorruptedBaseline = read(draftBaseKindAtom) === 'corrupted'
  set(savingAtom, true)
  clearTransientNotices()
  try {
    const next = await plugin.request('routing.syncNow', {
      expectedUpdatedAt: read(draftBaseUpdatedAtAtom),
      ...(expectedSha256 !== null
        ? { expectedSha256 }
        : isCorruptedBaseline
          ? { expectedSha256: null }
          : {})
    })
    if (!isCurrentMount(signal)) return
    applySnapshot(next, {
      preserveDirty: true,
      directResponse: true,
      rpcSeq,
      clearFeedback: true,
      notice: buildMutationFeedback('syncNow', next.diagnostics.syncState, next.config.locale)
    })
  } catch (err) {
    if (!isCurrentMount(signal)) return
    applyError(
      err,
      pickText(locale, 'Failed to sync global rule files.', '重新同步全局规则文件失败，请重试或查看插件日志')
    )
  } finally {
    if (isCurrentMount(signal)) {
      set(savingAtom, false)
    }
  }
}

export async function handleRemoveManagedBlocks(): Promise<void> {
  if (read(savingAtom)) return
  const snapshot = read(snapshotAtom)
  const locale = getActiveLocale()
  const baseKind = read(draftBaseKindAtom)
  const confirmTarget = read(confirmRemoveBlocksAtom)

  if (snapshot && isCorruptBaselineRecovered(snapshot)) {
    set(confirmRemoveBlocksAtom, null)
    set(conflictErrorAtom, true)
    set(errorMessageAtom, corruptRecoveredMessage(locale))
    set(feedbackNoticeAtom, null)
    return
  }
  if (
    confirmTarget !== null &&
    snapshot !== null &&
    (confirmTarget.baseKind !== resolveDraftBaseKind(snapshot) ||
      (confirmTarget.baseKind === 'corrupted' &&
        confirmTarget.corruptFingerprint !== snapshot.diagnostics.corruptFingerprint))
  ) {
    set(confirmRemoveBlocksAtom, null)
    set(conflictErrorAtom, true)
    set(errorMessageAtom, corruptRecoveredMessage(locale))
    set(feedbackNoticeAtom, null)
    return
  }

  const signal = getActiveSignal()
  const rpcSeq = beginRpcRequest()
  const expectedSha256 = read(draftBaseSha256Atom)
  const isCorruptedBaseline = baseKind === 'corrupted'
  set(savingAtom, true)
  clearTransientNotices()
  try {
    const { snapshot: nextSnap, outcome } = await plugin.request('routing.removeManagedBlocks', {
      disableSync: true,
      ...(isCorruptedBaseline
        ? { expectedSha256: null }
        : {
            expectedUpdatedAt: read(draftBaseUpdatedAtAtom),
            ...(expectedSha256 !== null ? { expectedSha256 } : {})
          })
    })
    if (!isCurrentMount(signal)) return
    set(confirmRemoveBlocksAtom, null)
    applySnapshot(nextSnap, { preserveDirty: true, directResponse: true, rpcSeq })
    const effectiveLocale = getActiveLocale()
    if (!outcome.ok || outcome.failedTargets.length > 0) {
      const failedSummary = outcome.failedTargets
        .map((item) => {
          const detail = sanitizeUserMessage(
            item.detail,
            pickText(effectiveLocale, 'write or check failed', '写入或校验失败')
          )
          return `${item.label} (${detail})`
        })
        .join('; ')
      set(
        errorMessageAtom,
        failedSummary
          ? pickText(
              effectiveLocale,
              `Failed to remove some managed blocks: ${failedSummary}`,
              `移除部分受管区块失败：${failedSummary}`
            )
          : pickText(
              effectiveLocale,
              'Failed to remove some managed blocks; see targets below.',
              '移除部分受管区块失败，请查看下方目标详情。'
            )
      )
      set(conflictErrorAtom, false)
      set(feedbackNoticeAtom, null)
    } else if (outcome.removedCount > 0) {
      set(errorMessageAtom, null)
      set(conflictErrorAtom, false)
      const syncActuallyDisabled =
        nextSnap.config.syncGlobalRules === false &&
        !nextSnap.diagnostics.warnings.some(
          (w) =>
            w.includes('auto-sync') ||
            w.includes('未自动关闭同步开关') ||
            w.includes('未能自动关闭同步开关') ||
            w.includes('未自动修改其同步开关')
        )
      if (syncActuallyDisabled) {
        set(feedbackNoticeAtom, {
          tone: 'success',
          title: pickText(effectiveLocale, 'Managed Blocks Removed', '受管区块已移除'),
          icon: 'check',
          message: pickText(
            effectiveLocale,
            `Safely removed managed blocks from ${outcome.removedCount} file(s) (custom rules preserved) and disabled global auto-sync.`,
            `已安全移除 ${outcome.removedCount} 份全局规则文件中的受管区块（原有手写规则已完整保留），并已关闭全局自动同步。`
          )
        })
      } else {
        set(feedbackNoticeAtom, {
          tone: 'warning',
          title: pickText(effectiveLocale, 'Managed Blocks Removed', '受管区块已移除'),
          icon: 'warning',
          message: pickText(
            effectiveLocale,
            'Managed blocks were removed, but global auto-sync could not be disabled automatically. Check config and turn it off manually.',
            '已移除受管区块，但全局自动同步开关未能自动关闭，请检查配置状态后手动关闭。'
          )
        })
      }
    } else {
      set(errorMessageAtom, null)
      set(conflictErrorAtom, false)
      set(feedbackNoticeAtom, {
        tone: 'success',
        title: pickText(effectiveLocale, 'Nothing to Clean', '无需清理'),
        icon: 'check',
        message: pickText(
          effectiveLocale,
          'No managed rule blocks were found in global rule files.',
          '当前全局规则文件中未发现受管区块，无需清理。'
        )
      })
    }
  } catch (err) {
    if (!isCurrentMount(signal)) return
    set(confirmRemoveBlocksAtom, null)
    applyError(
      err,
      pickText(locale, 'Failed to remove managed rule blocks.', '移除全局受管区块失败，请重试或查看插件日志')
    )
  } finally {
    if (isCurrentMount(signal)) {
      set(savingAtom, false)
    }
  }
}
