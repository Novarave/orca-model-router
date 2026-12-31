// Bilingual EN/ZH Multi-Model Dynamic Router sidebar panel entrypoint (v2.4.1).
// Pure Orca declarative components only — zero custom JSX tags, zero node:* or storage imports.
import { plugin, Stack, Tab, Tabs, type PanelContext } from 'orca'
import {
  buildSortedModelCatalog,
  consumePendingOpenLiveIntent,
  getKnownModelOptions,
  handleOpenLiveTabEvent,
  handleTabChange,
  loadLiveSnapshot,
  loadSnapshot
} from './panel/actions-helpers'
import {
  applyLiveSnapshot,
  applySnapshot,
  getActiveSignal,
  isCurrentMount,
  readPanelState,
  resetPanelState,
  setActiveSignal
} from './panel/state'
import { renderLiveTab } from './panel/view-live'
import { renderMemoryTab, renderStatusTab } from './panel/view-secondary'
import { renderUsageTab } from './panel/view-usage'
import {
  renderCorruptRecoveryCallout,
  renderLoadingFallback,
  renderPanelHeader,
  renderStagesTab
} from './panel/view-stages'
import { pickText } from './types'

export function setup(ctx: PanelContext): void {
  resetPanelState(ctx.signal)
  ctx.subscriptions.push(
    plugin.on('routing.updated', (incoming) => {
      if (!isCurrentMount(ctx.signal)) return
      applySnapshot(incoming, {
        preserveDirty: true,
        directResponse: false,
        onUnverifiedInstance: () => {
          void loadSnapshot({ silent: true, forceSyncDraft: false })
        }
      })
    }),
    plugin.on('live.updated', (incoming) => {
      if (!isCurrentMount(ctx.signal)) return
      applyLiveSnapshot(incoming)
    }),
    plugin.on('live.openTab', () => {
      if (!isCurrentMount(ctx.signal)) return
      handleOpenLiveTabEvent()
    }),
    {
      dispose() {
        if (getActiveSignal() === ctx.signal) setActiveSignal(null)
      }
    }
  )
  void loadSnapshot({ silent: true, forceSyncDraft: false })
  void loadLiveSnapshot({ forceRefresh: false, silentUnknown: true })
  void consumePendingOpenLiveIntent()
}

export default function Panel() {
  const s = readPanelState()
  if (!s.snapshot || !s.draft) {
    return renderLoadingFallback(s.loadingError, s.loading)
  }

  const locale = s.draft.locale
  const knownModels = getKnownModelOptions(s.snapshot)
  const { sortedOptions, knownValues } = buildSortedModelCatalog(s.snapshot)
  const isConfigCorrupted =
    s.snapshot.diagnostics.syncState === 'corrupted' ||
    Boolean(s.snapshot.diagnostics.configBlockedReason?.trim())
  const shared = {
    snapshot: s.snapshot,
    draft: s.draft,
    locale,
    saving: s.saving,
    dirty: s.dirty,
    isConfigCorrupted,
    confirmRemoveBlocks: s.confirmRemoveBlocks,
    errorMessage: s.errorMessage,
    isConflictError: s.isConflictError,
    feedbackNotice: s.feedbackNotice
  }

  return (
    <Stack gap="sm">
      {renderPanelHeader(s.snapshot, locale, s.saving, s.dirty)}
      {renderCorruptRecoveryCallout(s.snapshot, locale, s.saving, s.confirmCorruptTarget)}
      <Tabs
        label={pickText(locale, 'Navigation', '导航标签')}
        value={s.activeTab}
        onChange={handleTabChange}
      >
        <Tab value="stages" label={pickText(locale, 'Stages', '阶段分配')} icon="layers">
          {renderStagesTab({
            ...shared,
            knownModels,
            sortedOptions,
            knownValues,
            customInputMap: s.customInputMap,
            customAddMap: s.customAddMap,
            externalChangeNotice: s.externalChangeNotice
          })}
        </Tab>
        <Tab value="live" label={pickText(locale, 'Live', '实时')} icon="gauge">
          {renderLiveTab({
            snapshot: s.liveSnapshot,
            locale,
            scope: s.liveScope,
            selectedPaneKey: s.liveSelectedPaneKey,
            chatPinned: s.liveChatPinned,
            selectedWorkspaceId: s.liveSelectedWorkspaceId,
            inspectingAllProject: s.liveInspectingAllProject,
            loading: s.liveLoading,
            error: s.liveError
          })}
        </Tab>
        <Tab value="status" label={pickText(locale, 'Status', '状态')} icon="activity">
          {renderStatusTab(shared)}
        </Tab>
        <Tab value="usage" label={pickText(locale, 'Usage', '用量')} icon="bar-chart-3">
          {renderUsageTab({
            snapshot: s.usageSnapshot,
            range: s.usageRange,
            loading: s.usageLoading,
            error: s.usageError,
            locale
          })}
        </Tab>
        <Tab value="memory" label={pickText(locale, 'Guide', '规则')} icon="book">
          {renderMemoryTab({
            snapshot: s.snapshot,
            draft: s.draft,
            locale,
            knownModels,
            simulatorStage: s.simulatorStage,
            simulatorRisk: s.simulatorRisk,
            simulatorAuthor: s.simulatorAuthor,
            simulatorParallelTasks: s.simulatorParallelTasks
          })}
        </Tab>
      </Tabs>
    </Stack>
  )
}
