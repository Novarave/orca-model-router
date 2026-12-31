// RPC handlers, command registrations, on-demand Hermes SWR background refresh,
// external file change handling, and desktop startup sync for novarave.model-router (v1.0.0).
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import '../protocol'
import type { RemoveManagedBlocksOutcome } from '../protocol'
import {
  AUTO_QUOTA_SYNC_INTERVAL_MS
} from '../storage/probes-accounts'
import {
  ModelRouterError,
  findOrcaCliBinary,
  hasHermesEnvironment,
  isIsolatedCheckOrTestHost,
  mergeKnownModelsWithCli,
  normalizeRoutingInput,
  peekAccountQuotasCache,
  peekCliModelsCache,
  peekProbeFreshness,
  readFromDisk,
  refreshAccountQuotas,
  refreshHermesHealth,
  removeManagedBlocksFromDisk,
  resolvePaths,
  syncToDisk
} from '../storage-sync'
import {
  createEmptyConfig,
  pickText,
  type RouterSnapshot,
  type RoutingConfig,
  type UiLocale
} from '../types'
import { collectUsageSnapshot } from '../usage/collector'
import { USAGE_RANGE_ORDER, type UsageRangeId } from '../usage/types'
import {
  CONFLICT_CREATED_ERROR_MSG,
  CONFLICT_ERROR_MSG,
  CONFLICT_REMOVED_ERROR_MSG,
  CONFLICT_STATE_CHANGED_ERROR_MSG,
  OPEN_PANEL_FAILED_MSG,
  OPEN_PANEL_SKIPPED_MSG,
  OPEN_PANEL_SUCCESS_MSG,
  OPEN_PANEL_TIMEOUT_MS,
  PANEL_ID,
  PLUGIN_KEY,
  STORAGE_CACHE_WRITE_WARNING,
  STORAGE_KEY,
  assertActiveEpoch,
  buildSnapshot,
  computeSnapshotSemanticDigest,
  enqueueWrite,
  getLastPublishedSemanticDigest,
  getSwrInFlightEpoch,
  isEpochActive,
  loadAndVerifyState,
  loadCurrentState,
  markWatcherKnownWrite,
  maybeNotifyDangerAlerts,
  nextRevision,
  nextUpdatedAt,
  publishPanelUpdate,
  pushStatusBar,
  runMutation,
  setSwrInFlightEpoch,
  showNotification,
  type LoadedState
} from './runtime'
import type { LiveMonitorController } from './live-service'
import { isAutomatedTestOrCheckRuntime } from './watcher'

const execFileAsync = promisify(execFile)

export const QUOTA_AUTO_SYNC_INTERVAL_MS = AUTO_QUOTA_SYNC_INTERVAL_MS
const QUOTA_WARMUP_DELAY_MS = 1_500

export type OpenPanelRunner = (
  bin: string,
  args: readonly string[],
  options: { timeout: number }
) => Promise<unknown>

let customOpenPanelRunner: OpenPanelRunner | null = null

export function setOpenPanelRunner(runner: OpenPanelRunner | null): void {
  customOpenPanelRunner = runner
}

function shouldSkipOpenPanelCli(): boolean {
  const skipEnv = process.env.ORCA_MODEL_ROUTER_SKIP_CLI?.trim().toLowerCase()
  return skipEnv === '1' || skipEnv === 'true' || isAutomatedTestOrCheckRuntime()
}

export async function openRouterPanel(orca: OrcaWorkerApi): Promise<string> {
  if (customOpenPanelRunner === null && shouldSkipOpenPanelCli()) {
    return OPEN_PANEL_SKIPPED_MSG
  }

  const orcaBin = findOrcaCliBinary()
  const runner: OpenPanelRunner =
    customOpenPanelRunner ??
    ((bin, args, opts) => execFileAsync(bin, [...args], { timeout: opts.timeout }))

  try {
    await runner(orcaBin, ['plugin', 'open', PLUGIN_KEY, '--panel', PANEL_ID], {
      timeout: OPEN_PANEL_TIMEOUT_MS
    })
    return OPEN_PANEL_SUCCESS_MSG
  } catch {
    orca.log('model-router: open_panel_failed')
    return OPEN_PANEL_FAILED_MSG
  }
}

export function formatSyncCommandResult(snapshot: RouterSnapshot): string {
  const locale = snapshot.config.locale ?? 'en'
  const requiredTargets = snapshot.diagnostics.syncTargets.filter((item) => item.required)
  const syncedRequired = requiredTargets.filter((item) => item.synced).length
  const totalRequired = requiredTargets.length

  switch (snapshot.diagnostics.syncState) {
    case 'synced_global':
      return pickText(
        locale,
        `Synced global rules (${syncedRequired}/${totalRequired} required targets synced; active in new sessions).`,
        `已同步全局规则（${syncedRequired}/${totalRequired} 项必需目标已同步，新会话立即生效）。`
      )
    case 'stale_rules':
      return pickText(
        locale,
        `Global rule blocks are outdated (${syncedRequired}/${totalRequired} required targets synced).`,
        `检测到全局规则区块已过期（${syncedRequired}/${totalRequired} 项必需目标已同步）。`
      )
    case 'local_only':
      return pickText(
        locale,
        `Synced local routing config only (${syncedRequired}/${totalRequired} required targets synced; global sync disabled).`,
        `已同步本地路由配置（未开启全局规则同步，${syncedRequired}/${totalRequired} 项必需目标已同步）。`
      )
    case 'partial_failure':
      return pickText(
        locale,
        `Some sync targets failed (${syncedRequired}/${totalRequired} required targets synced); open panel for details.`,
        `部分目标同步失败（${syncedRequired}/${totalRequired} 项必需目标已同步），请打开面板查看详情。`
      )
    case 'corrupted':
      return pickText(
        locale,
        'Disk config file is corrupted; automatic overwrite blocked.',
        '检测到磁盘配置文件异常，已阻止自动覆盖。'
      )
    case 'uninitialized':
      return pickText(
        locale,
        'Read-only or isolated environment; no disk files written.',
        '当前为只读或隔离环境，未写入磁盘文件。'
      )
  }
}

export function formatRemoveManagedBlocksMessage(
  readOnly: boolean,
  outcome: RemoveManagedBlocksOutcome,
  locale: UiLocale = 'en'
): string {
  if (readOnly) {
    return pickText(
      locale,
      'Read-only or isolated environment; global rule files were not modified.',
      '当前为只读或隔离环境，未修改全局规则文件'
    )
  }
  if (!outcome.ok || outcome.failedTargets.length > 0) {
    const failedSummary = outcome.failedTargets
      .map((t) => `${t.label} (${t.detail})`)
      .join('; ')
    if (outcome.removedCount > 0) {
      return pickText(
        locale,
        `Removed managed blocks from ${outcome.removedCount} file(s), but ${outcome.failedTargets.length} target(s) failed: ${failedSummary}`,
        `已从 ${outcome.removedCount} 个全局规则文件中移除受管区块，但有 ${outcome.failedTargets.length} 个目标失败：${failedSummary}`
      )
    }
    return pickText(
      locale,
      `Failed to remove managed blocks: ${failedSummary}`,
      `未能移除全局规则文件中的受管区块：${failedSummary}`
    )
  }
  if (outcome.removedCount > 0) {
    return pickText(
      locale,
      `Safely removed managed blocks from ${outcome.removedCount} global rule file(s) (existing custom rules preserved).`,
      `已从 ${outcome.removedCount} 个全局规则文件中安全移除受管区块（原有个人规则已完整保留）`
    )
  }
  return pickText(
    locale,
    'No managed blocks found in global rule files.',
    '未在全局规则文件中发现受管区块'
  )
}

/**
 * On-demand background SWR refresh for optional Hermes health and Orca account quotas.
 */
function scheduleBackgroundSwrRefresh(
  orca: OrcaWorkerApi,
  epoch: number,
  config: RoutingConfig
): void {
  if (!isEpochActive(epoch) || getSwrInFlightEpoch() === epoch) {
    return
  }
  const hasHermes = hasHermesEnvironment(resolvePaths(), config)
  setSwrInFlightEpoch(epoch)
  void (async () => {
    try {
      const [hermesChanged, accountQuotasChanged] = await Promise.all([
        hasHermes ? refreshHermesHealth({ config }) : Promise.resolve(false),
        refreshAccountQuotas()
      ])
      if (!isEpochActive(epoch) || (!hermesChanged && !accountQuotasChanged)) {
        return
      }
      await enqueueWrite(epoch, async () => {
        if (!isEpochActive(epoch)) {
          return
        }
        const freshState = await loadAndVerifyState(orca)
        if (!isEpochActive(epoch)) {
          return
        }
        const swrRevision = nextRevision()
        const swrSnapshot = await buildSnapshot(freshState.config, {
          epoch,
          revision: swrRevision,
          trigger: 'refresh',
          configSource: freshState.configSource,
          probeMode: 'hermes_cached_only',
          cliModelsOverride: freshState.cliModels,
          diskReadResult: freshState.diskResult,
          isolatedSeeded: freshState.source === 'storage',
          isolatedStale: freshState.isolatedStale
        })
        if (!isEpochActive(epoch)) {
          return
        }
        await pushStatusBar(orca, swrSnapshot, epoch)
        publishPanelUpdate(orca, swrSnapshot, epoch)
        await maybeNotifyDangerAlerts(orca, swrSnapshot, epoch)
      })
    } catch {
      // Swallow background SWR errors
    } finally {
      if (getSwrInFlightEpoch() === epoch) {
        setSwrInFlightEpoch(null)
      }
    }
  })()
}

/**
 * Single periodic 3-minute quota auto-sync tick.
 * Refreshes account quotas (and optional Hermes health) and always broadcasts an updated
 * snapshot when quota fetch succeeded so open panels keep fresh checkedAt/updatedAt timestamps.
 */
export async function runPeriodicQuotaSyncTick(
  orca: OrcaWorkerApi,
  epoch: number
): Promise<boolean> {
  if (!isEpochActive(epoch) || isIsolatedCheckOrTestHost() || getSwrInFlightEpoch() === epoch) {
    return false
  }
  setSwrInFlightEpoch(epoch)
  try {
    const currentState = await loadCurrentState(orca)
    if (!isEpochActive(epoch)) {
      return false
    }
    const hasHermes = hasHermesEnvironment(resolvePaths(), currentState.config)
    const [hermesChanged, accountQuotasChanged] = await Promise.all([
      hasHermes
        ? refreshHermesHealth({ config: currentState.config, forceRefresh: true })
        : Promise.resolve(false),
      refreshAccountQuotas({ forceRefresh: true })
    ])
    if (!isEpochActive(epoch)) {
      return false
    }
    const quotaFetchOk = peekAccountQuotasCache()?.value.fetchState === 'ok'
    if (!quotaFetchOk && !hermesChanged && !accountQuotasChanged) {
      return false
    }
    let published = false
    await enqueueWrite(epoch, async () => {
      if (!isEpochActive(epoch)) {
        return
      }
      const freshState = await loadAndVerifyState(orca)
      if (!isEpochActive(epoch)) {
        return
      }
      const syncRevision = nextRevision()
      const syncSnapshot = await buildSnapshot(freshState.config, {
        epoch,
        revision: syncRevision,
        trigger: 'refresh',
        configSource: freshState.configSource,
        probeMode: 'hermes_cached_only',
        cliModelsOverride: freshState.cliModels,
        diskReadResult: freshState.diskResult,
        isolatedSeeded: freshState.source === 'storage',
        isolatedStale: freshState.isolatedStale
      })
      if (!isEpochActive(epoch)) {
        return
      }
      await pushStatusBar(orca, syncSnapshot, epoch)
      publishPanelUpdate(orca, syncSnapshot, epoch)
      await maybeNotifyDangerAlerts(orca, syncSnapshot, epoch)
      published = true
    })
    return published
  } catch {
    return false
  } finally {
    if (getSwrInFlightEpoch() === epoch) {
      setSwrInFlightEpoch(null)
    }
  }
}

/**
 * Starts the 3-minute periodic background quota auto-sync timer plus a 1.5s non-blocking warm-up
 * after desktop startup. Disabled in automated tests, plugin check, or when opt-out env var is set.
 */
export function startPeriodicQuotaSync(orca: OrcaWorkerApi, epoch: number): Disposable {
  if (
    isAutomatedTestOrCheckRuntime() ||
    process.env.ORCA_MODEL_ROUTER_DISABLE_AUTO_QUOTA_SYNC?.trim() === '1'
  ) {
    return { dispose() {} }
  }

  let warmupTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    warmupTimer = null
    if (!isEpochActive(epoch)) {
      return
    }
    void runPeriodicQuotaSyncTick(orca, epoch)
  }, QUOTA_WARMUP_DELAY_MS)
  warmupTimer.unref?.()

  let intervalTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    if (!isEpochActive(epoch)) {
      if (intervalTimer !== null) {
        clearInterval(intervalTimer)
        intervalTimer = null
      }
      return
    }
    void runPeriodicQuotaSyncTick(orca, epoch)
  }, QUOTA_AUTO_SYNC_INTERVAL_MS)
  intervalTimer.unref?.()

  return {
    dispose() {
      if (warmupTimer !== null) {
        clearTimeout(warmupTimer)
        warmupTimer = null
      }
      if (intervalTimer !== null) {
        clearInterval(intervalTimer)
        intervalTimer = null
      }
    }
  }
}

/**
 * Read-only serialized handler invoked by ExternalFileWatcher:
 * zero disk writes, zero orca.storage.set, zero CLI spawns, semantic digest deduped.
 */
export async function handleExternalFileChange(orca: OrcaWorkerApi, epoch: number): Promise<void> {
  await enqueueWrite(epoch, async () => {
    if (!isEpochActive(epoch)) {
      return
    }
    const cachedCli = peekCliModelsCache()
    const cliModels = cachedCli?.fresh ? cachedCli.value : []
    const state = await loadCurrentState(orca, cliModels)
    if (!isEpochActive(epoch)) {
      return
    }
    const revision = nextRevision()
    const snapshot = await buildSnapshot(state.config, {
      epoch,
      revision,
      trigger: 'external_change',
      configSource: state.configSource,
      probeMode: 'cached_only',
      skipCliDiscovery: true,
      cliModelsOverride: cliModels,
      diskReadResult: state.diskResult,
      isolatedSeeded: state.source === 'storage',
      isolatedStale: state.isolatedStale
    })
    if (!isEpochActive(epoch)) {
      return
    }
    const digest = computeSnapshotSemanticDigest(snapshot)
    if (digest === getLastPublishedSemanticDigest()) {
      return
    }
    await pushStatusBar(orca, snapshot, epoch)
    publishPanelUpdate(orca, snapshot, epoch)
    await maybeNotifyDangerAlerts(orca, snapshot, epoch)
  }).catch(() => undefined)
}

/**
 * Async read-only desktop startup sync:
 * zero subprocess spawns and zero disk writes; broadcasts both status bar and routing.updated.
 */
export function startDesktopStartupSync(orca: OrcaWorkerApi, epoch: number): void {
  if (isAutomatedTestOrCheckRuntime()) {
    return
  }
  void (async () => {
    try {
      const revision = nextRevision()
      const state = await loadCurrentState(orca)
      if (!isEpochActive(epoch)) return
      const snapshot = await buildSnapshot(state.config, {
        epoch,
        revision,
        trigger: 'startup',
        configSource: state.configSource,
        probeMode: 'cached_only',
        skipCliDiscovery: true,
        diskReadResult: state.diskResult,
        isolatedSeeded: state.source === 'storage',
        isolatedStale: state.isolatedStale
      })
      if (!isEpochActive(epoch)) return
      await pushStatusBar(orca, snapshot, epoch)
      publishPanelUpdate(orca, snapshot, epoch)
      await maybeNotifyDangerAlerts(orca, snapshot, epoch)
    } catch {
      // Best-effort startup sync
    }
  })()
}

function assertRemoveDisableSyncNotConflicted(
  preState: LoadedState,
  expectedUpdatedAt?: number | null,
  expectedSha256?: string | null
): void {
  const hasShaCheck = typeof expectedSha256 === 'string' && expectedSha256.length > 0
  const hasExplicitNullSha = expectedSha256 === null
  if (expectedUpdatedAt === undefined && !hasShaCheck && !hasExplicitNullSha) {
    return
  }
  if (isIsolatedCheckOrTestHost()) {
    if (expectedUpdatedAt === undefined) {
      return
    }
    if (expectedUpdatedAt === null) {
      if (preState.source === 'storage') {
        throw new ModelRouterError('conflict', CONFLICT_CREATED_ERROR_MSG)
      }
      return
    }
    if (preState.source !== 'storage') {
      throw new ModelRouterError('conflict', CONFLICT_REMOVED_ERROR_MSG)
    }
    if (preState.config.updatedAt !== expectedUpdatedAt) {
      throw new ModelRouterError('conflict', CONFLICT_ERROR_MSG)
    }
    return
  }

  if (preState.diskResult.kind === 'error') {
    if (typeof expectedUpdatedAt === 'number' || hasShaCheck) {
      throw new ModelRouterError('conflict', CONFLICT_STATE_CHANGED_ERROR_MSG)
    }
    return
  }

  if (preState.diskResult.kind === 'ok') {
    if (expectedUpdatedAt === null) {
      throw new ModelRouterError('conflict', CONFLICT_CREATED_ERROR_MSG)
    }
    if (hasExplicitNullSha) {
      throw new ModelRouterError('conflict', CONFLICT_STATE_CHANGED_ERROR_MSG)
    }
    if (typeof expectedUpdatedAt === 'number' && preState.diskResult.rawUpdatedAt !== expectedUpdatedAt) {
      throw new ModelRouterError('conflict', CONFLICT_ERROR_MSG)
    }
    if (hasShaCheck && preState.diskResult.rawSha256 !== expectedSha256) {
      throw new ModelRouterError('conflict', CONFLICT_ERROR_MSG)
    }
    return
  }

  if (
    preState.diskResult.kind === 'missing' &&
    (typeof expectedUpdatedAt === 'number' || hasShaCheck)
  ) {
    throw new ModelRouterError('conflict', CONFLICT_REMOVED_ERROR_MSG)
  }
}

export function registerWorkerHandlers(
  orca: OrcaWorkerApi,
  epoch: number,
  liveController?: LiveMonitorController
): Disposable[] {
  return [
    // 1. Read-only load: fast CLI model discovery + background SWR (ZERO disk writes)
    orca.panels.handle('routing.get', async () => {
      const revision = nextRevision()
      const state = await loadAndVerifyState(orca)
      const isolated = isIsolatedCheckOrTestHost()
      const needsHermesSwr =
        !isolated &&
        !peekProbeFreshness().hermesFresh &&
        hasHermesEnvironment(resolvePaths(), state.config)
      const needsQuotaSwr = !isolated && peekAccountQuotasCache()?.fresh !== true
      const snapshot = await buildSnapshot(state.config, {
        epoch,
        revision,
        trigger: 'request',
        configSource: state.configSource,
        probeMode: 'hermes_cached_only',
        cliModelsOverride: state.cliModels,
        diskReadResult: state.diskResult,
        isolatedSeeded: state.source === 'storage',
        isolatedStale: state.isolatedStale
      })
      await pushStatusBar(orca, snapshot, epoch)
      await maybeNotifyDangerAlerts(orca, snapshot, epoch)
      if (needsHermesSwr || needsQuotaSwr) {
        scheduleBackgroundSwrRefresh(orca, epoch, state.config)
      }
      return snapshot
    }),

    // 2. Validate, enforce corruption & dual optimistic concurrency guards, persist, and broadcast
    orca.panels.handle('routing.save', async (input) => {
      return runMutation(orca, epoch, {
        expectedUpdatedAt: input?.expectedUpdatedAt,
        expectedSha256: input?.expectedSha256,
        forceOverwrite: input?.forceOverwrite,
        expectedCorruptFingerprint: input?.expectedCorruptFingerprint,
        prepare: (cliModels) =>
          normalizeRoutingInput(input, Date.now(), mergeKnownModelsWithCli(cliModels), {
            authoritativeModels: cliModels
          }),
        buildNext: ({ state, prepared: normalized }) => {
          const nextConfig: RoutingConfig = {
            ...normalized,
            updatedAt: nextUpdatedAt(state.rawUpdatedAt ?? state.config.updatedAt)
          }
          const locale = nextConfig.locale
          return {
            nextConfig,
            actionLabel: pickText(locale, 'Saved model routing config', '已保存模型路由配置'),
            notify: true
          }
        }
      })
    }),

    // 3. Re-scan local diagnostics (bypassing caches) without mutating config or disk
    orca.panels.handle('routing.refreshDiagnostics', async () => {
      const revision = nextRevision()
      const state = await loadAndVerifyState(orca, { forceRefresh: true })
      const snapshot = await buildSnapshot(state.config, {
        epoch,
        revision,
        trigger: 'refresh',
        configSource: state.configSource,
        probeMode: 'full',
        forceRefresh: true,
        cliModelsOverride: state.cliModels,
        diskReadResult: state.diskResult,
        isolatedSeeded: state.source === 'storage',
        isolatedStale: state.isolatedStale
      })
      await pushStatusBar(orca, snapshot, epoch)
      publishPanelUpdate(orca, snapshot, epoch)
      await maybeNotifyDangerAlerts(orca, snapshot, epoch)
      return snapshot
    }),

    // 4. Re-write disk files & managed global blocks from current persisted config
    orca.panels.handle('routing.syncNow', async (input) => {
      return runMutation(orca, epoch, {
        expectedUpdatedAt: input?.expectedUpdatedAt,
        expectedSha256: input?.expectedSha256,
        forceOverwrite: input?.forceOverwrite === true,
        expectedCorruptFingerprint: input?.expectedCorruptFingerprint,
        buildNext: ({ state }) => ({
          nextConfig: {
            ...state.config,
            updatedAt: nextUpdatedAt(state.rawUpdatedAt ?? state.config.updatedAt)
          },
          allowUnverifiedEffort:
            state.diskResult.kind === 'ok' && state.diskResult.capabilityUnverified === true,
          actionLabel: pickText(
            state.config.locale,
            'Synced global routing files',
            '已完成路由配置同步'
          ),
          notify: true
        })
      })
    }),

    // 5. Reset to clean blank config (0 models in all 4 stages), preserving locale & syncGlobalRules
    orca.panels.handle('routing.reset', async (input) => {
      return runMutation(orca, epoch, {
        expectedUpdatedAt: input?.expectedUpdatedAt,
        expectedSha256: input?.expectedSha256,
        forceOverwrite: input?.forceOverwrite === true,
        expectedCorruptFingerprint: input?.expectedCorruptFingerprint,
        buildNext: ({ state }) => {
          const locale: UiLocale =
            input?.locale === 'zh' || input?.locale === 'en' ? input.locale : state.config.locale
          const syncGlobalRules =
            typeof input?.syncGlobalRules === 'boolean'
              ? input.syncGlobalRules
              : state.config.syncGlobalRules
          const base = createEmptyConfig(
            locale,
            nextUpdatedAt(state.rawUpdatedAt ?? state.config.updatedAt)
          )
          return {
            nextConfig: {
              ...base,
              syncGlobalRules
            },
            actionLabel: pickText(locale, 'Reset routing config to blank', '已重置为空白配置'),
            notify: true
          }
        }
      })
    }),

    // 6. Cleanly remove managed ORCA-MODEL-ROUTER blocks (with strict preState authorization)
    orca.panels.handle('routing.removeManagedBlocks', async (input) => {
      return enqueueWrite(epoch, async () => {
        // Gate A
        assertActiveEpoch(epoch)
        const disableSync = input?.disableSync === true

        if (!disableSync) {
          // Gate A
          assertActiveEpoch(epoch)
          const preState = await loadAndVerifyState(orca)
          // Gate B/C: verify epoch immediately after await and right before disk mutation
          assertActiveEpoch(epoch)
          const locale = preState.config.locale
          const removal = removeManagedBlocksFromDisk({
            locale,
            onAtomicFileWritten: markWatcherKnownWrite
          })
          const revision = nextRevision()
          const state = await loadCurrentState(orca, preState.cliModels)
          assertActiveEpoch(epoch)
          const snapshot = await buildSnapshot(state.config, {
            epoch,
            revision,
            trigger: 'mutation',
            configSource: state.configSource,
            probeMode: 'hermes_cached_only',
            cliModelsOverride: state.cliModels,
            diskReadResult: state.diskResult,
            isolatedSeeded: state.source === 'storage',
            isolatedStale: state.isolatedStale,
            extraWarnings: removal.warnings
          })
          if (isEpochActive(epoch)) {
            await pushStatusBar(orca, snapshot, epoch)
            publishPanelUpdate(orca, snapshot, epoch)
            if (!removal.readOnly && isEpochActive(epoch)) {
              await showNotification(
                orca,
                pickText(locale, 'Multi-Model Router', '多模型动态路由'),
                formatRemoveManagedBlocksMessage(removal.readOnly, removal.outcome, locale)
              )
            }
          }
          return { snapshot, outcome: removal.outcome }
        }

        // Step 0: optimistic concurrency guard BEFORE modifying a single byte on disk
        const preState = await loadAndVerifyState(orca)
        const locale = preState.config.locale
        // Gate B
        assertActiveEpoch(epoch)
        assertRemoveDisableSyncNotConflicted(
          preState,
          input?.expectedUpdatedAt,
          input?.expectedSha256
        )

        // Step 1: remove managed blocks from global rule files FIRST
        // Gate C
        assertActiveEpoch(epoch)
        const removal = removeManagedBlocksFromDisk({
          locale,
          onAtomicFileWritten: markWatcherKnownWrite
        })
        const extraWarnings: string[] = [...removal.warnings]

        // Step 2: ONLY disable syncGlobalRules on the EXACT preState valid disk config
        if (!removal.readOnly) {
          const midDisk = readFromDisk({
            locale,
            knownModels: preState.cliModels,
            cliModelsOverride: preState.cliModels
          })
          if (preState.diskResult.kind === 'ok') {
            if (preState.diskResult.config.syncGlobalRules === true) {
              if (
                midDisk.kind === 'ok' &&
                midDisk.rawUpdatedAt === preState.diskResult.rawUpdatedAt &&
                midDisk.rawSha256 === preState.diskResult.rawSha256
              ) {
                const updatedConfig: RoutingConfig = {
                  ...preState.diskResult.config,
                  syncGlobalRules: false,
                  updatedAt: nextUpdatedAt(preState.diskResult.rawUpdatedAt)
                }
                try {
                  assertActiveEpoch(epoch)
                  const syncRes = syncToDisk(updatedConfig, {
                    expectedUpdatedAt: preState.diskResult.rawUpdatedAt,
                    expectedSha256: preState.diskResult.rawSha256,
                    allowUnverifiedEffort: preState.diskResult.capabilityUnverified === true,
                    cliModelsOverride: preState.cliModels,
                    onAtomicFileWritten: markWatcherKnownWrite
                  })
                  extraWarnings.push(...syncRes.warnings)
                  assertActiveEpoch(epoch)
                  try {
                    await orca.storage.set(STORAGE_KEY, updatedConfig as unknown as JsonValue)
                  } catch {
                    orca.log('model-router: storage_set_failed')
                    extraWarnings.push(
                      pickText(locale, STORAGE_CACHE_WRITE_WARNING, '插件内部缓存写入失败，但磁盘配置已更新')
                    )
                  }
                } catch (error) {
                  if (error instanceof ModelRouterError && error.code === 'action_failed') {
                    throw error
                  }
                  if (error instanceof ModelRouterError && error.code === 'conflict') {
                    extraWarnings.push(
                      pickText(
                        locale,
                        'Managed blocks were cleaned, but the config file changed externally so auto-sync could not be disabled automatically.',
                        '已尝试清理全局规则区块，但配置文件同时被外部修改，未能自动关闭同步开关，请先刷新后手动关闭'
                      )
                    )
                  } else {
                    extraWarnings.push(
                      pickText(
                        locale,
                        'Managed blocks were cleaned, but disabling auto-sync failed to write back to disk.',
                        '已尝试清理全局规则区块，但关闭同步开关写回磁盘失败，请稍后手动关闭同步开关'
                      )
                    )
                  }
                }
              } else if (midDisk.kind === 'error') {
                extraWarnings.push(
                  pickText(
                    locale,
                    'Managed blocks were cleaned, but disk config is corrupted so auto-sync was not disabled automatically.',
                    '已尝试清理全局规则区块，但磁盘配置文件存在异常，未自动关闭同步开关，请先修复或恢复配置文件'
                  )
                )
              } else {
                extraWarnings.push(
                  pickText(
                    locale,
                    'Managed blocks were cleaned, but the config file changed externally so auto-sync could not be disabled automatically.',
                    '已尝试清理全局规则区块，但配置文件同时被外部修改，未能自动关闭同步开关，请先刷新后手动关闭'
                  )
                )
              }
            }
          } else if (preState.diskResult.kind === 'missing') {
            if (midDisk.kind === 'ok') {
              extraWarnings.push(
                pickText(
                  locale,
                  'Managed blocks were cleaned, but an external config file appeared during cleanup; auto-sync was not modified.',
                  '已尝试清理全局规则区块，但清理期间检测到外部新建配置文件，未自动修改其同步开关，请先刷新后核对'
                )
              )
            } else if (midDisk.kind === 'error') {
              extraWarnings.push(
                pickText(
                  locale,
                  'Managed blocks were cleaned, but disk config is corrupted so auto-sync was not disabled automatically.',
                  '已尝试清理全局规则区块，但磁盘配置文件存在异常，未自动关闭同步开关，请先修复或恢复配置文件'
                )
              )
            }
          } else {
            if (midDisk.kind === 'error') {
              extraWarnings.push(
                pickText(
                  locale,
                  'Managed blocks were cleaned, but disk config is corrupted so auto-sync was not disabled automatically.',
                  '已尝试清理全局规则区块，但磁盘配置文件存在异常，未自动关闭同步开关，请先修复或恢复配置文件'
                )
              )
            } else if (midDisk.kind === 'ok') {
              extraWarnings.push(
                pickText(
                  locale,
                  'Managed blocks were cleaned, but the config file changed externally so auto-sync could not be disabled automatically.',
                  '已尝试清理全局规则区块，但配置文件同时被外部修改，未能自动关闭同步开关，请先刷新后手动关闭'
                )
              )
            }
          }
        } else if (preState.source === 'storage' && preState.config.syncGlobalRules === true) {
          const updatedConfig: RoutingConfig = {
            ...preState.config,
            syncGlobalRules: false,
            updatedAt: nextUpdatedAt(preState.rawUpdatedAt ?? preState.config.updatedAt)
          }
          assertActiveEpoch(epoch)
          try {
            await orca.storage.set(STORAGE_KEY, updatedConfig as unknown as JsonValue)
          } catch {
            orca.log('model-router: storage_set_failed')
          }
        }

        // Step 3: rebuild snapshot & preserve removal.outcome
        const revision = nextRevision()
        const postState = await loadCurrentState(orca, preState.cliModels)
        const snapshot = await buildSnapshot(postState.config, {
          epoch,
          revision,
          trigger: 'mutation',
          configSource: postState.configSource,
          probeMode: 'hermes_cached_only',
          cliModelsOverride: postState.cliModels,
          diskReadResult: postState.diskResult,
          isolatedSeeded: postState.source === 'storage',
          isolatedStale: postState.isolatedStale,
          extraWarnings
        })
        if (isEpochActive(epoch)) {
          await pushStatusBar(orca, snapshot, epoch)
          publishPanelUpdate(orca, snapshot, epoch)
          if (!removal.readOnly && isEpochActive(epoch)) {
            await showNotification(
              orca,
              pickText(locale, 'Multi-Model Router', '多模型动态路由'),
              formatRemoveManagedBlocksMessage(removal.readOnly, removal.outcome, locale)
            )
          }
        }
        return { snapshot, outcome: removal.outcome }
      })
    }),

    // 7. Live route monitor snapshot, one-shot open-tab intent, and click-to-jump focus target
    ...(liveController
      ? [
          orca.panels.handle('live.get', async (input) => {
            return liveController.handleLiveGet(input)
          }),
          orca.panels.handle('live.consumeOpenIntent', async () => {
            return { openLive: liveController.consumeOpenLiveIntent() }
          }),
          orca.panels.handle('live.focusTarget', async (input) => {
            return liveController.handleLiveFocusTarget(input)
          })
        ]
      : []),

    // 8. Read-only local token usage & official API cost analytics
    orca.panels.handle('usage.get', async (input) => {
      assertActiveEpoch(epoch)
      const rawRange = typeof input?.range === 'string' ? input.range : '7d'
      const range: UsageRangeId = USAGE_RANGE_ORDER.includes(rawRange as UsageRangeId)
        ? (rawRange as UsageRangeId)
        : '7d'
      return collectUsageSnapshot({
        range,
        forceRefresh: input?.forceRefresh === true
      })
    }),

    // Command 1: Open sidebar panel
    orca.commands.register('model-router.openPanel', async () => {
      return openRouterPanel(orca)
    }),

    // Command 1b: Open sidebar panel and switch directly to live monitor tab
    orca.commands.register('model-router.openLive', async () => {
      liveController?.markOpenLiveIntent()
      const result = await openRouterPanel(orca)
      try {
        orca.panels.post('live.openTab', { requestedAt: Date.now() })
      } catch {
        // Ignore if no panel is open yet
      }
      liveController?.triggerRefresh(true)
      return result
    }),

    // Command 2: Sync global routing files now
    orca.commands.register('model-router.syncNow', async () => {
      const snapshot = await runMutation(orca, epoch, {
        buildNext: ({ state }) => ({
          nextConfig: {
            ...state.config,
            updatedAt: nextUpdatedAt(state.rawUpdatedAt ?? state.config.updatedAt)
          },
          allowUnverifiedEffort:
            state.diskResult.kind === 'ok' && state.diskResult.capabilityUnverified === true,
          notify: false
        })
      })
      return formatSyncCommandResult(snapshot)
    }),

    // Command 3: Cleanly remove managed blocks from global rule files before uninstall
    orca.commands.register('model-router.removeManagedBlocks', async () => {
      return enqueueWrite(epoch, async () => {
        // Gate A
        assertActiveEpoch(epoch)
        const preState = await loadAndVerifyState(orca)
        // Gate B/C: verify epoch after await and immediately before touching disk
        assertActiveEpoch(epoch)
        const locale = preState.config.locale
        const removal = removeManagedBlocksFromDisk({
          locale,
          onAtomicFileWritten: markWatcherKnownWrite
        })
        const revision = nextRevision()
        const state = await loadCurrentState(orca, preState.cliModels)
        assertActiveEpoch(epoch)
        const snapshot = await buildSnapshot(state.config, {
          epoch,
          revision,
          trigger: 'mutation',
          configSource: state.configSource,
          probeMode: 'hermes_cached_only',
          cliModelsOverride: state.cliModels,
          diskReadResult: state.diskResult,
          isolatedSeeded: state.source === 'storage',
          isolatedStale: state.isolatedStale,
          extraWarnings: removal.warnings
        })
        if (isEpochActive(epoch)) {
          await pushStatusBar(orca, snapshot, epoch)
          publishPanelUpdate(orca, snapshot, epoch)
        }
        return formatRemoveManagedBlocksMessage(removal.readOnly, removal.outcome, locale)
      })
    })
  ]
}
