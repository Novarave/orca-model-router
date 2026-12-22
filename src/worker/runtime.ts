// Worker runtime state machine for novarave.model-router (v1.0.0).
// Owns hybrid-clock monotonic revisions, unique workerInstanceId, per-epoch isolated writeQueue,
// triple assertActiveEpoch gates, dual (updatedAt + sha256) optimistic locking, statusBar rollback
// protection, danger alert transition notifications, and graceful 1500ms deactivate() drain.
import { randomUUID } from 'node:crypto'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import '../protocol'
import {
  ModelRouterError,
  capUtf8Preview,
  clearCliModelsCache,
  collectDiagnostics,
  discoverCliModelsSnapshot,
  enforceSnapshotByteBudget,
  isIsolatedCheckOrTestHost,
  readFromDisk,
  renderRoutingJson,
  renderRoutingMarkdown,
  serializeRoutingConfig,
  sha256Hex,
  syncToDisk,
  validateStoredConfig,
  type ProbeMode,
  type ReadDiskResult
} from '../storage-sync'
import {
  createEmptyConfig,
  pickText,
  shortModelLabel,
  type ConfigSource,
  type GlobalSyncState,
  type ModelOption,
  type RouteAlertId,
  type RouterSnapshot,
  type RoutingConfig,
  type SnapshotTrigger,
  type SyncTargetStatus,
  type UiLocale
} from '../types'
import { isAutomatedTestOrCheckRuntime, type ExternalFileWatcher } from './watcher'

export const STORAGE_KEY = 'routingConfig'
export const STATUS_BAR_ID = 'active-route'
export const PLUGIN_KEY = 'novarave.model-router'
export const PANEL_ID = 'model-router'
export const OPEN_PANEL_TIMEOUT_MS = 4000

const DEACTIVATE_DRAIN_TIMEOUT_MS = 1500
const DANGER_NOTIFY_COOLDOWN_MS = 30 * 60 * 1000

export const OPEN_PANEL_SUCCESS_MSG = 'Opened Multi-Model Dynamic Router panel'
export const OPEN_PANEL_SKIPPED_MSG = 'Skipped external UI launch in isolated test environment'
export const OPEN_PANEL_FAILED_MSG =
  'Could not open panel automatically; click "Model Router" in the sidebar'
export const STORAGE_CACHE_WRITE_WARNING = 'Internal cache write failed, but disk config was updated'
export const EXTERNAL_UPDATE_AFTER_WRITE_WARNING =
  'External update detected after write; refreshed to latest disk state'
export const CONFLICT_ERROR_MSG =
  'Config file was modified externally or by another panel; refresh before saving'
export const CONFLICT_CREATED_ERROR_MSG =
  'Config file was created externally or by another panel; refresh before saving'
export const CONFLICT_REMOVED_ERROR_MSG =
  'Config file was removed or changed externally; refresh before saving'
export const CONFLICT_STATE_CHANGED_ERROR_MSG =
  'Config file state changed externally; refresh before continuing'
export const STALE_EPOCH_ERROR_MSG =
  'Plugin worker instance restarted; operation aborted, please retry'

export type DiagnosticsCollector = typeof collectDiagnostics

export interface LoadedState {
  config: RoutingConfig
  diskResult: ReadDiskResult
  source: 'disk' | 'storage' | 'default'
  configSource: ConfigSource
  rawUpdatedAt: number | null
  rawSha256: string | null
  cliModels: readonly ModelOption[]
  isolatedStale?: boolean
}

export interface MutationContext<P = void> {
  state: LoadedState
  cliModels: readonly ModelOption[]
  prepared: P
}

export interface MutationPlan {
  nextConfig: RoutingConfig
  allowUnverifiedEffort?: boolean
  actionLabel?: string
  notify?: boolean
}

let activeDisposables: Disposable[] = []
let activeWatcher: ExternalFileWatcher | null = null
let activeLiveController: Disposable | null = null
let activationEpoch = 0
let workerInstanceId = ''
let snapshotRevision = 0
let lastCommittedStatusBarRevision = 0
let inFlightStatusBarRevision = 0
let latestStatusBarSnapshot: RouterSnapshot | null = null
let lastPublishedPanelRevision = 0
let lastPublishedSemanticDigest: string | null = null
let swrInFlightEpoch: number | null = null

const epochWriteQueues = new Map<number, Promise<void>>()
const epochInstanceIds = new Map<number, string>()
const activeDangerAlerts = new Set<RouteAlertId>()
const lastDangerNotifiedAt = new Map<RouteAlertId, number>()

let customDiagnosticsCollector: DiagnosticsCollector | null = null

export function setDiagnosticsCollectorForTest(collector: DiagnosticsCollector | null): void {
  customDiagnosticsCollector = collector
}

export function isEpochActive(epoch: number): boolean {
  return epoch === activationEpoch
}

export function assertActiveEpoch(epoch: number): void {
  if (!isEpochActive(epoch)) {
    throw new ModelRouterError('action_failed', STALE_EPOCH_ERROR_MSG)
  }
}

export function getWorkerInstanceIdForEpoch(epoch?: number): string {
  if (epoch !== undefined) {
    return epochInstanceIds.get(epoch) ?? workerInstanceId
  }
  return workerInstanceId
}

export function getSwrInFlightEpoch(): number | null {
  return swrInFlightEpoch
}

export function setSwrInFlightEpoch(epoch: number | null): void {
  swrInFlightEpoch = epoch
}

export function getLastPublishedSemanticDigest(): string | null {
  return lastPublishedSemanticDigest
}

function cleanupRuntimeSync(): void {
  activationEpoch += 1
  swrInFlightEpoch = null
  lastCommittedStatusBarRevision = 0
  inFlightStatusBarRevision = 0
  latestStatusBarSnapshot = null

  if (activeWatcher !== null) {
    try {
      activeWatcher.dispose()
    } catch {
      // ignore watcher teardown errors
    }
    activeWatcher = null
  }

  if (activeLiveController !== null) {
    try {
      activeLiveController.dispose()
    } catch {
      // ignore live monitor teardown errors
    }
    activeLiveController = null
  }

  for (const disposable of activeDisposables) {
    try {
      disposable.dispose()
    } catch {
      // ignore teardown errors
    }
  }
  activeDisposables = []

  clearCliModelsCache()
  activeDangerAlerts.clear()
  lastDangerNotifiedAt.clear()
  lastPublishedSemanticDigest = null
}

export function beginActivation(): { epoch: number; workerInstanceId: string } {
  cleanupRuntimeSync()
  const nextInstanceId = `${randomUUID()}#${activationEpoch}`
  workerInstanceId = nextInstanceId
  epochInstanceIds.set(activationEpoch, nextInstanceId)
  if (epochInstanceIds.size > 16) {
    const oldest = epochInstanceIds.keys().next().value
    if (oldest !== undefined) {
      epochInstanceIds.delete(oldest)
    }
  }
  epochWriteQueues.set(activationEpoch, Promise.resolve())
  lastCommittedStatusBarRevision = 0
  inFlightStatusBarRevision = 0
  latestStatusBarSnapshot = null
  lastPublishedPanelRevision = 0
  lastPublishedSemanticDigest = null
  return { epoch: activationEpoch, workerInstanceId }
}

export function setActiveDisposables(disposables: Disposable[]): void {
  activeDisposables = disposables
}

export function setActiveWatcher(watcher: ExternalFileWatcher | null): void {
  activeWatcher = watcher
}

export function setActiveLiveController(controller: Disposable | null): void {
  activeLiveController = controller
}

export function markWatcherKnownWrite(realPath: string, sha256: string): void {
  activeWatcher?.markKnown(realPath, sha256)
}

async function drainQueueWithTimeout(pending: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

export async function deactivateRuntime(): Promise<void> {
  const prevEpoch = activationEpoch
  const pendingQueue = epochWriteQueues.get(prevEpoch) ?? Promise.resolve()
  cleanupRuntimeSync()
  await drainQueueWithTimeout(pendingQueue, DEACTIVATE_DRAIN_TIMEOUT_MS)
}

/** Hybrid monotonic clock: strictly increasing even across worker restarts. */
export function nextRevision(): number {
  snapshotRevision = Math.max(snapshotRevision + 1, Date.now() * 1000)
  return snapshotRevision
}

export function nextUpdatedAt(previousUpdatedAt?: number | null): number {
  const now = Date.now()
  if (typeof previousUpdatedAt === 'number' && Number.isFinite(previousUpdatedAt)) {
    return now <= previousUpdatedAt ? previousUpdatedAt + 1 : now
  }
  return now
}

export function enqueueWrite<T>(epoch: number, task: () => Promise<T>): Promise<T> {
  const prevQueue = epochWriteQueues.get(epoch) ?? Promise.resolve()
  const run = prevQueue.then(task, task)
  const settled = run.then(
    () => undefined,
    () => undefined
  )
  epochWriteQueues.set(epoch, settled)
  void settled.then(() => {
    if (epochWriteQueues.get(epoch) === settled) {
      epochWriteQueues.delete(epoch)
    }
  })
  return run
}

export async function loadCurrentState(
  orca: OrcaWorkerApi,
  cliModels: readonly ModelOption[] = []
): Promise<LoadedState> {
  const diskResult = readFromDisk({ knownModels: cliModels, cliModelsOverride: cliModels })
  if (diskResult.kind === 'ok') {
    return {
      config: diskResult.config,
      diskResult,
      source: 'disk',
      configSource: 'disk',
      rawUpdatedAt: diskResult.rawUpdatedAt,
      rawSha256: diskResult.rawSha256 ?? null,
      cliModels
    }
  }

  try {
    const stored = await orca.storage.get(STORAGE_KEY)
    const validated = validateStoredConfig(stored, cliModels)
    if (validated.ok) {
      const isolated = diskResult.kind === 'missing' && isIsolatedCheckOrTestHost()
      return {
        config: validated.config,
        diskResult,
        source: 'storage',
        configSource: isolated ? 'isolated_storage' : 'storage_cache',
        rawUpdatedAt: isolated ? validated.rawUpdatedAt : null,
        rawSha256: null,
        cliModels,
        isolatedStale: isolated ? !validated.diskDispatchValid : false
      }
    }
  } catch {
    // Fall back cleanly to blank defaults if storage is unavailable
  }

  return {
    config: createEmptyConfig('en'),
    diskResult,
    source: 'default',
    configSource: 'default',
    rawUpdatedAt: null,
    rawSha256: null,
    cliModels
  }
}

export async function loadAndVerifyState(
  orca: OrcaWorkerApi,
  options?: { forceRefresh?: boolean; skipCliDiscovery?: boolean }
): Promise<LoadedState> {
  const cliModels = options?.skipCliDiscovery
    ? []
    : await discoverCliModelsSnapshot({ forceRefresh: options?.forceRefresh })
  return loadCurrentState(orca, cliModels)
}

export function resolveEffectiveExpectedUpdatedAt(
  state: LoadedState,
  explicitExpectedUpdatedAt?: number | null
): number | null | undefined {
  if (explicitExpectedUpdatedAt !== undefined) {
    return explicitExpectedUpdatedAt
  }
  if (state.diskResult.kind === 'ok') {
    return state.diskResult.rawUpdatedAt
  }
  if (state.diskResult.kind === 'missing') {
    return null
  }
  return undefined
}

export function resolveEffectiveExpectedSha256(
  state: LoadedState,
  explicitExpectedSha256?: string | null
): string | null | undefined {
  if (explicitExpectedSha256 !== undefined) {
    return explicitExpectedSha256
  }
  if (state.diskResult.kind === 'ok') {
    return state.rawSha256
  }
  return undefined
}

export function assertNotBlockedOrConflicted(
  state: LoadedState,
  options?: {
    expectedUpdatedAt?: number | null
    expectedSha256?: string | null
    forceOverwrite?: boolean
    expectedCorruptFingerprint?: string | null
  }
): void {
  const forceOverwrite = options?.forceOverwrite === true
  const expectedUpdatedAt = options?.expectedUpdatedAt
  const expectedSha256 = options?.expectedSha256
  const expectedCorruptFingerprint = options?.expectedCorruptFingerprint

  if (forceOverwrite) {
    if (state.diskResult.kind === 'error' && state.diskResult.code === 'unsafe_path') {
      throw new ModelRouterError('unsafe_path', state.diskResult.message)
    }
    if (state.diskResult.kind !== 'error') {
      throw new ModelRouterError('conflict', CONFLICT_STATE_CHANGED_ERROR_MSG)
    }
    if (
      state.diskResult.fingerprint !== null &&
      expectedCorruptFingerprint !== state.diskResult.fingerprint
    ) {
      throw new ModelRouterError('conflict', CONFLICT_STATE_CHANGED_ERROR_MSG)
    }
    return
  }

  if (state.diskResult.kind === 'error') {
    if (state.diskResult.code === 'unsafe_path') {
      throw new ModelRouterError('unsafe_path', state.diskResult.message)
    }
    throw new ModelRouterError(
      'config_corrupted',
      `${state.diskResult.message}. Confirm force recovery to back up the original file before overwriting.`
    )
  }

  if (expectedUpdatedAt === null) {
    if (isIsolatedCheckOrTestHost()) {
      if (state.source === 'storage') {
        throw new ModelRouterError('conflict', CONFLICT_CREATED_ERROR_MSG)
      }
      return
    }
    if (state.diskResult.kind === 'ok') {
      throw new ModelRouterError('conflict', CONFLICT_CREATED_ERROR_MSG)
    }
    return
  }

  if (typeof expectedUpdatedAt === 'number') {
    if (isIsolatedCheckOrTestHost()) {
      if (state.source !== 'storage') {
        throw new ModelRouterError('conflict', CONFLICT_REMOVED_ERROR_MSG)
      }
      if (state.config.updatedAt !== expectedUpdatedAt) {
        throw new ModelRouterError('conflict', CONFLICT_ERROR_MSG)
      }
      return
    }
    if (state.diskResult.kind === 'missing') {
      throw new ModelRouterError('conflict', CONFLICT_REMOVED_ERROR_MSG)
    }
    if (state.diskResult.kind === 'ok' && state.diskResult.rawUpdatedAt !== expectedUpdatedAt) {
      throw new ModelRouterError('conflict', CONFLICT_ERROR_MSG)
    }
  }

  if (!isIsolatedCheckOrTestHost()) {
    if (expectedSha256 === null) {
      if (state.diskResult.kind === 'ok') {
        throw new ModelRouterError('conflict', CONFLICT_STATE_CHANGED_ERROR_MSG)
      }
    } else if (typeof expectedSha256 === 'string' && expectedSha256.length > 0) {
      if (
        state.diskResult.kind === 'missing' ||
        (state.diskResult.kind === 'ok' && state.rawSha256 !== expectedSha256)
      ) {
        throw new ModelRouterError('conflict', CONFLICT_ERROR_MSG)
      }
    }
  }
}

export async function buildSnapshot(
  config: RoutingConfig,
  options: {
    epoch?: number
    revision: number
    trigger: SnapshotTrigger
    configSource?: ConfigSource
    probeMode?: ProbeMode
    forceRefresh?: boolean
    skipCliDiscovery?: boolean
    cliModelsOverride?: readonly ModelOption[]
    syncTargetsOverride?: readonly SyncTargetStatus[]
    extraWarnings?: readonly string[]
    diskReadResult?: ReadDiskResult
    isolatedSeeded?: boolean
    isolatedStale?: boolean
  }
): Promise<RouterSnapshot> {
  const collector = customDiagnosticsCollector ?? collectDiagnostics
  const normalizedConfig = serializeRoutingConfig(config)
  const snapshotInstanceId = getWorkerInstanceIdForEpoch(options.epoch)
  const diagnostics = await collector(normalizedConfig, {
    forceRefresh: options.forceRefresh,
    skipCliDiscovery: options.skipCliDiscovery,
    probeMode: options.probeMode,
    configSource: options.configSource,
    cliModelsOverride: options.cliModelsOverride,
    syncTargetsOverride: options.syncTargetsOverride,
    extraWarnings: options.extraWarnings,
    diskReadResult: options.diskReadResult,
    isolatedSeeded: options.isolatedSeeded,
    isolatedStale: options.isolatedStale
  })
  const locale = normalizedConfig.locale
  const snapshot: RouterSnapshot = {
    revision: options.revision,
    workerInstanceId: snapshotInstanceId,
    trigger: options.trigger,
    config: normalizedConfig,
    diagnostics,
    markdownPreview: capUtf8Preview(
      renderRoutingMarkdown(normalizedConfig, {
        knownModels: diagnostics.discoveredModels,
        unavailablePrefixes: diagnostics.unavailablePrefixes
      }),
      undefined,
      locale
    ),
    jsonPreview: capUtf8Preview(renderRoutingJson(normalizedConfig), undefined, locale)
  }
  return enforceSnapshotByteBudget(snapshot)
}

export function computeSnapshotSemanticDigest(snapshot: RouterSnapshot): string {
  return JSON.stringify({
    config: {
      schemaVersion: snapshot.config.schemaVersion,
      locale: snapshot.config.locale,
      syncGlobalRules: snapshot.config.syncGlobalRules,
      updatedAt: snapshot.config.updatedAt,
      stages: snapshot.config.stages,
      dispatch: snapshot.config.dispatch
    },
    diagnostics: {
      syncState: snapshot.diagnostics.syncState,
      configBlockedReason: snapshot.diagnostics.configBlockedReason,
      corruptFingerprint: snapshot.diagnostics.corruptFingerprint,
      configSha256: snapshot.diagnostics.configSha256 ?? null,
      configSource: snapshot.diagnostics.configSource,
      hermesDetected: snapshot.diagnostics.hermesDetected,
      syncTargets: snapshot.diagnostics.syncTargets,
      hermesAccounts: snapshot.diagnostics.hermesAccounts,
      hermesPoolSummary: snapshot.diagnostics.hermesPoolSummary,
      hermesQuotaSummary: snapshot.diagnostics.hermesQuotaSummary,
      openCodeProviders: snapshot.diagnostics.openCodeProviders ?? [],
      accountQuotas: snapshot.diagnostics.accountQuotas
        ? {
            fetchState: snapshot.diagnostics.accountQuotas.fetchState,
            hiddenUnconfiguredCount: snapshot.diagnostics.accountQuotas.hiddenUnconfiguredCount,
            providers: snapshot.diagnostics.accountQuotas.providers.map((provider) => ({
              ...provider,
              updatedAt: null
            }))
          }
        : undefined,
      discoveredModels: snapshot.diagnostics.discoveredModels.map((m) => ({
        value: m.value,
        efforts: m.supportedEfforts,
        fromConfigFallback: Boolean(m.fromConfigFallback)
      })),
      warnings: snapshot.diagnostics.warnings,
      routeAlerts: snapshot.diagnostics.routeAlerts,
      unavailablePrefixes: snapshot.diagnostics.unavailablePrefixes
    }
  })
}

function statusBarSummaryForState(
  syncState: GlobalSyncState,
  warningCount: number,
  locale: UiLocale
): { tone: 'accent' | 'warning' | 'danger'; summary: string } {
  switch (syncState) {
    case 'corrupted':
      return {
        tone: 'danger',
        summary: pickText(locale, 'Config error — original file protected', '配置文件异常，已保护原文件')
      }
    case 'partial_failure':
      return {
        tone: 'warning',
        summary: pickText(locale, 'Some sync targets failed', '部分同步目标失败')
      }
    case 'stale_rules':
      return {
        tone: 'warning',
        summary: pickText(locale, 'Global rules outdated — sync recommended', '全局规则已过期，建议同步')
      }
    case 'local_only':
      return {
        tone: warningCount > 0 ? 'warning' : 'accent',
        summary: pickText(locale, 'Saved locally only', '仅本地配置生效')
      }
    case 'uninitialized':
      return {
        tone: warningCount > 0 ? 'warning' : 'accent',
        summary: pickText(locale, 'Not configured yet — click to set up', '尚未初始化磁盘配置')
      }
    case 'synced_global':
      return {
        tone: warningCount > 0 ? 'warning' : 'accent',
        summary: pickText(
          locale,
          'Synced globally (active in new sessions)',
          '已同步全局规则（新会话立即生效）'
        )
      }
  }
}

function buildStatusBarPayload(snapshot: RouterSnapshot) {
  const locale = snapshot.config.locale ?? 'en'
  const primaryBuildModel = snapshot.config.stages.build.models[0]?.model ?? ''
  const primaryReviewModel = snapshot.config.stages.review.models[0]?.model ?? ''
  const unassigned = pickText(locale, 'Unassigned', '未分配')
  const builderShort = primaryBuildModel ? shortModelLabel(primaryBuildModel) : unassigned
  const reviewerShort = primaryReviewModel ? shortModelLabel(primaryReviewModel) : unassigned
  const warningCount = snapshot.diagnostics.warnings.length
  const { tone, summary } = statusBarSummaryForState(
    snapshot.diagnostics.syncState,
    warningCount,
    locale
  )

  const tooltip =
    locale === 'zh'
      ? `多模型动态路由 | 开发: ${builderShort} | 审核: ${reviewerShort} | ${summary}${
          warningCount > 0 ? ` | ${warningCount} 项提醒` : ''
        }（点击打开面板）`
      : `Model Router | Build: ${builderShort} | Review: ${reviewerShort} | ${summary}${
          warningCount > 0 ? ` | ${warningCount} warning(s)` : ''
        } (click to open)`

  const text = primaryBuildModel
    ? pickText(locale, `Router: ${builderShort}`, `路由: ${builderShort}`)
    : pickText(locale, 'Router', '多模型路由')

  return {
    id: STATUS_BAR_ID,
    text,
    icon: 'layers' as const,
    tone,
    tooltip
  }
}

export async function pushStatusBar(
  orca: OrcaWorkerApi,
  snapshot: RouterSnapshot,
  epoch: number
): Promise<void> {
  if (!orca.host.has('statusBar.update')) {
    return
  }
  if (epoch !== activationEpoch) {
    return
  }

  if (
    latestStatusBarSnapshot === null ||
    snapshot.revision > latestStatusBarSnapshot.revision
  ) {
    latestStatusBarSnapshot = snapshot
  }

  if (inFlightStatusBarRevision > 0) {
    return
  }

  while (
    epoch === activationEpoch &&
    latestStatusBarSnapshot !== null &&
    latestStatusBarSnapshot.revision > lastCommittedStatusBarRevision
  ) {
    const target = latestStatusBarSnapshot
    inFlightStatusBarRevision = target.revision
    try {
      await orca.host.call('statusBar.update', buildStatusBarPayload(target))
      if (epoch === activationEpoch) {
        lastCommittedStatusBarRevision = Math.max(
          lastCommittedStatusBarRevision,
          target.revision
        )
      }
    } catch {
      if (
        epoch !== activationEpoch ||
        latestStatusBarSnapshot === null ||
        latestStatusBarSnapshot.revision <= target.revision
      ) {
        break
      }
    } finally {
      if (inFlightStatusBarRevision === target.revision) {
        inFlightStatusBarRevision = 0
      }
    }
  }
}

export function publishPanelUpdate(
  orca: OrcaWorkerApi,
  snapshot: RouterSnapshot,
  epoch: number
): void {
  if (epoch !== activationEpoch || snapshot.revision <= lastPublishedPanelRevision) {
    return
  }
  lastPublishedPanelRevision = snapshot.revision
  lastPublishedSemanticDigest = computeSnapshotSemanticDigest(snapshot)
  orca.panels.post('routing.updated', snapshot)
}

export async function showNotification(
  orca: OrcaWorkerApi,
  title: string,
  body: string
): Promise<void> {
  if (!orca.host.has('notifications.show')) {
    return
  }
  await orca.host.call('notifications.show', { title, body }).catch(() => undefined)
}

export async function maybeNotifyDangerAlerts(
  orca: OrcaWorkerApi,
  snapshot: RouterSnapshot,
  epoch: number
): Promise<void> {
  if (isAutomatedTestOrCheckRuntime() || epoch !== activationEpoch) {
    return
  }
  const locale = snapshot.config.locale ?? 'en'
  const alerts = snapshot.diagnostics.routeAlerts ?? []
  const currentDangerIds = new Set<RouteAlertId>()
  const toNotify: Array<{ id: RouteAlertId; message: string }> = []
  const now = Date.now()

  for (const alert of alerts) {
    if (alert.severity !== 'danger') continue
    currentDangerIds.add(alert.id)
    if (activeDangerAlerts.has(alert.id)) continue
    const lastNotified = lastDangerNotifiedAt.get(alert.id) ?? 0
    if (now - lastNotified < DANGER_NOTIFY_COOLDOWN_MS) continue
    lastDangerNotifiedAt.set(alert.id, now)
    toNotify.push({ id: alert.id, message: alert.message })
  }

  activeDangerAlerts.clear()
  for (const id of currentDangerIds) {
    activeDangerAlerts.add(id)
  }

  const title = pickText(locale, 'Multi-Model Router', '多模型动态路由')
  for (const item of toNotify) {
    if (epoch !== activationEpoch) break
    await showNotification(orca, title, item.message)
  }
}

export function formatNotificationBody(actionLabel: string, snapshot: RouterSnapshot): string {
  const locale = snapshot.config.locale ?? 'en'
  switch (snapshot.diagnostics.syncState) {
    case 'synced_global':
      return pickText(
        locale,
        `${actionLabel}. Global rules synced (active in new sessions; existing sessions should re-read ~/.orca/model-routing.json).`,
        `${actionLabel}，已同步全局规则（新会话立即生效；运行中旧会话请重读 ~/.orca/model-routing.json）`
      )
    case 'stale_rules':
      return pickText(
        locale,
        `${actionLabel}. Some global rule blocks are outdated; click "Sync Now" to refresh.`,
        `${actionLabel}，检测到全局规则区块已过期，点击「立即同步」即可更新`
      )
    case 'local_only':
      return pickText(
        locale,
        `${actionLabel}. Saved locally (global rule sync disabled).`,
        `${actionLabel}，已写入本地配置（未开启全局规则同步）`
      )
    case 'partial_failure':
      return pickText(
        locale,
        `${actionLabel}, but some sync targets failed. Open Status tab for details.`,
        `${actionLabel}，但部分目标同步失败，请打开状态页查看详情`
      )
    case 'corrupted':
      return pickText(
        locale,
        'Disk config is corrupted; automatic overwrite blocked.',
        '检测到磁盘配置文件异常，已阻止自动覆盖'
      )
    case 'uninitialized':
      return pickText(
        locale,
        `${actionLabel} (isolated environment; no disk writes).`,
        `${actionLabel}（当前为隔离环境，未写入磁盘）`
      )
  }
}

export async function persistSyncAndBroadcast(
  orca: OrcaWorkerApi,
  config: RoutingConfig,
  epoch: number,
  options?: {
    expectedUpdatedAt?: number | null
    expectedSha256?: string | null
    forceOverwrite?: boolean
    expectedCorruptFingerprint?: string | null
    allowUnverifiedEffort?: boolean
    cliModels?: readonly ModelOption[]
    actionLabel?: string
    notify?: boolean
  }
): Promise<RouterSnapshot> {
  const cliModels = options?.cliModels
  const locale = config.locale ?? 'en'

  // Gate C: verify epoch immediately before touching disk
  assertActiveEpoch(epoch)

  const writtenJsonSha256 = sha256Hex(Buffer.from(renderRoutingJson(config), 'utf8'))
  const syncResult = syncToDisk(config, {
    expectedUpdatedAt: options?.expectedUpdatedAt,
    expectedSha256: options?.expectedSha256,
    forceOverwrite: options?.forceOverwrite,
    expectedCorruptFingerprint: options?.expectedCorruptFingerprint,
    allowUnverifiedEffort: options?.allowUnverifiedEffort,
    cliModelsOverride: cliModels,
    onAtomicFileWritten: markWatcherKnownWrite
  })

  const extraWarnings: string[] = [...syncResult.warnings]

  // Gate C: verify epoch immediately before writing plugin storage
  assertActiveEpoch(epoch)
  try {
    await orca.storage.set(STORAGE_KEY, config as unknown as JsonValue)
  } catch {
    orca.log('model-router: storage_set_failed')
    if (syncResult.written) {
      extraWarnings.push(
        pickText(locale, STORAGE_CACHE_WRITE_WARNING, '插件内部缓存写入失败，但磁盘配置已更新')
      )
    } else {
      throw new ModelRouterError(
        'action_failed',
        pickText(locale, 'Failed to write plugin storage; please retry', '写入插件内部存储失败，请稍后重试')
      )
    }
  }

  const revision = nextRevision()
  const postDiskResult = readFromDisk({ knownModels: cliModels, cliModelsOverride: cliModels, locale })
  const effectiveConfig = postDiskResult.kind === 'ok' ? postDiskResult.config : config
  const externallyUpdatedAfterWrite =
    postDiskResult.kind === 'ok' &&
    (postDiskResult.config.updatedAt !== config.updatedAt ||
      (syncResult.written &&
        postDiskResult.rawSha256 !== undefined &&
        postDiskResult.rawSha256 !== writtenJsonSha256))

  if (externallyUpdatedAfterWrite) {
    extraWarnings.push(
      pickText(
        locale,
        EXTERNAL_UPDATE_AFTER_WRITE_WARNING,
        '写入后检测到外部更新，已刷新为最新磁盘状态'
      )
    )
  }

  const configSource: ConfigSource =
    postDiskResult.kind === 'ok'
      ? 'disk'
      : !syncResult.written && isIsolatedCheckOrTestHost()
        ? 'isolated_storage'
        : 'storage_cache'

  const snapshot = await buildSnapshot(effectiveConfig, {
    epoch,
    revision,
    trigger: 'mutation',
    configSource,
    probeMode: 'hermes_cached_only',
    cliModelsOverride: cliModels,
    syncTargetsOverride:
      syncResult.written && !externallyUpdatedAfterWrite ? syncResult.targets : undefined,
    extraWarnings,
    diskReadResult: postDiskResult,
    isolatedSeeded: !syncResult.written
  })

  if (isEpochActive(epoch)) {
    await pushStatusBar(orca, snapshot, epoch)
    publishPanelUpdate(orca, snapshot, epoch)
    await maybeNotifyDangerAlerts(orca, snapshot, epoch)

    if (options?.notify && options.actionLabel && isEpochActive(epoch)) {
      await showNotification(
        orca,
        pickText(locale, 'Multi-Model Router', '多模型动态路由'),
        formatNotificationBody(options.actionLabel, snapshot)
      )
    }
  }

  return snapshot
}

/**
 * Unified serialized write pipeline:
 * per-epoch isolated queue with triple assertActiveEpoch gates, authoritative CLI model discovery,
 * corruption & dual (updatedAt + sha256) optimistic concurrency checks, and atomic persist + broadcast.
 */
export async function runMutation<P = void>(
  orca: OrcaWorkerApi,
  epoch: number,
  options: {
    expectedUpdatedAt?: number | null
    expectedSha256?: string | null
    forceOverwrite?: boolean
    expectedCorruptFingerprint?: string | null
    prepare?: (cliModels: readonly ModelOption[]) => P
    buildNext: (ctx: MutationContext<P>) => MutationPlan
  }
): Promise<RouterSnapshot> {
  return enqueueWrite(epoch, async () => {
    // Gate A: reject immediately if epoch was deactivated while queued
    assertActiveEpoch(epoch)
    const cliModels = await discoverCliModelsSnapshot()
    // Gate B: reject if deactivated during CLI discovery
    assertActiveEpoch(epoch)
    const prepared = options.prepare ? options.prepare(cliModels) : (undefined as P)
    const state = await loadCurrentState(orca, cliModels)
    // Gate B: reject if deactivated during state load
    assertActiveEpoch(epoch)
    assertNotBlockedOrConflicted(state, {
      expectedUpdatedAt: options.expectedUpdatedAt,
      expectedSha256: options.expectedSha256,
      forceOverwrite: options.forceOverwrite,
      expectedCorruptFingerprint: options.expectedCorruptFingerprint
    })

    const plan = options.buildNext({ state, cliModels, prepared })
    return persistSyncAndBroadcast(orca, plan.nextConfig, epoch, {
      expectedUpdatedAt: resolveEffectiveExpectedUpdatedAt(state, options.expectedUpdatedAt),
      expectedSha256: resolveEffectiveExpectedSha256(state, options.expectedSha256),
      forceOverwrite: options.forceOverwrite,
      expectedCorruptFingerprint: options.expectedCorruptFingerprint,
      allowUnverifiedEffort: plan.allowUnverifiedEffort,
      cliModels,
      actionLabel: plan.actionLabel,
      notify: plan.notify
    })
  })
}
