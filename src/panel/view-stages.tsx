// Pure function renderers for panel chrome, loading/error states, blank onboarding, and Tab 1 (Stages).
// Never defines custom JSX tags; strictly imports only 'orca', '../types', './state', './actions-helpers'.
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  Heading,
  Input,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type OrcaNode
} from 'orca'
import {
  CUSTOM_MODEL_SENTINEL,
  MAX_MODELS_PER_STAGE,
  PLUGIN_VERSION,
  STAGE_META,
  STAGE_ORDER,
  coerceEffortForModel,
  computeHeaderQuotaSummary,
  evaluateConfiguredModelQuota,
  evaluateCrossFamilyWarnings,
  evaluateModelQuota,
  generateStageNote,
  getAutoNoteHint,
  getEffortOptionsForModel,
  getStageTitle,
  getStrategyMeta,
  isConfigAllEmpty,
  pickText,
  type ModelOption,
  type ProviderQuotaInfo,
  type QuotaTone,
  type RouterSnapshot,
  type RoutingConfig,
  type StageId,
  type SyncTargetStatus,
  type UiLocale
} from '../types'
import {
  buildRowModelOptions,
  customRowKey,
  formatModelOptionLabel,
  formatStageFamilySummary,
  handleAddModel,
  handleAutoFillFromDiscovered,
  handleCancelCustomAdd,
  handleCancelCustomModel,
  handleClearAll,
  handleConfirmCustomAdd,
  handleConfirmCustomModel,
  handleCustomAddDraftChange,
  handleCustomInputDraftChange,
  handleDiscardChanges,
  handleEffortChange,
  handleModelSelect,
  handleMoveModelUp,
  handleRefreshDiagnostics,
  handleRemoveManagedBlocks,
  handleRemoveModel,
  handleSave,
  handleStrategyChange,
  handleSyncNow,
  handleSyncToggle,
  handleTabChange,
  handleToggleLocale,
  loadSnapshot,
  validateCustomRowValue
} from './actions-helpers'
import {
  confirmCorruptTargetAtom,
  confirmRemoveBlocksAtom,
  getSyncStatusBadge,
  resolveDraftBaseKind,
  sanitizeUserMessage,
  type ConfirmRemoveBlocksTarget,
  type FeedbackNotice
} from './state'

type MergedRiskItem = {
  severity: 'danger' | 'warning'
  source: 'cross_family' | 'route_alert'
  message: string
}

const MAX_RISK_CALLOUT_ITEMS = 3
const STAGE_STRATEGY_COL_WIDTH = 132
const MODEL_RANK_COL_WIDTH = 34
const MODEL_ACTION_COL_WIDTH = 24

function getStageAddBtnColWidth(locale: UiLocale): number {
  return locale === 'zh' ? 62 : 92
}

function getModelEffortColWidth(locale: UiLocale): number {
  return locale === 'zh' ? 80 : 84
}

function extractGlobalRuleTargetNames(syncTargets: readonly SyncTargetStatus[]): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const target of syncTargets) {
    const label = target.label.trim()
    const targetPath = target.path.toLowerCase()
    if (
      targetPath.endsWith('model-routing.json') ||
      targetPath.endsWith('model-routing.md') ||
      label.startsWith('Orca 路由') ||
      /^orca routing\b/i.test(label)
    ) {
      continue
    }
    let shortName = ''
    if (/antigravity/i.test(label) || targetPath.includes('.gemini')) {
      shortName = 'Antigravity'
    } else if (/codex/i.test(label) || targetPath.includes('.codex')) {
      shortName = 'Codex'
    } else if (/opencode/i.test(label) || targetPath.includes('opencode')) {
      shortName = 'OpenCode'
    } else if (/hermes/i.test(label) || targetPath.includes('.hermes')) {
      shortName = 'Hermes'
    } else {
      shortName =
        label
          .replace(/全局(?:人设)?规则$/, '')
          .replace(/\s+global\s+rules?$/i, '')
          .trim() || label
    }
    if (shortName && !seen.has(shortName)) {
      seen.add(shortName)
      names.push(shortName)
    }
  }
  return names
}

export function formatSyncGlobalRulesSwitchLabel(
  syncTargets: readonly SyncTargetStatus[],
  locale: UiLocale = 'en'
): string {
  const names = extractGlobalRuleTargetNames(syncTargets)
  if (names.length === 0) {
    return pickText(locale, 'Sync global rule blocks', '同步全局规则')
  }
  const joined = names.join(' / ')
  return pickText(
    locale,
    `Sync global rule blocks (${joined})`,
    `同步全局规则（${joined}）`
  )
}

function renderClosedLoopWorkflowStrip(locale: UiLocale): OrcaNode {
  return (
    <Box background="muted" border={true} radius="md" padding="sm" gap="xs">
      <Row gap="xs" align="center" wrap={true}>
        <Text size="xs" weight="semibold">
          {pickText(locale, '1. Plan', '① 需求')}
        </Text>
        <Text size="xs" muted={true}>
          →
        </Text>
        <Text size="xs" weight="semibold" tone="accent">
          {pickText(locale, '3. Arch Review', '③ 审方案')}
        </Text>
        <Text size="xs" muted={true}>
          →
        </Text>
        <Text size="xs" weight="semibold">
          {pickText(locale, '2. Build (≥2∥)', '② 开发(≥2路)')}
        </Text>
        <Text size="xs" muted={true}>
          ⇄
        </Text>
        <Text size="xs" weight="semibold" tone="accent">
          {pickText(locale, '3. Gate', '③ 终审')}
        </Text>
        <Text size="xs" muted={true}>
          →
        </Text>
        <Text size="xs" weight="semibold">
          {pickText(locale, '4. Ops', '④ 部署')}
        </Text>
      </Row>
      <Text size="xs" muted={true}>
        {pickText(
          locale,
          'Gate: Zero real P0/P1 · P2 & below ignored · Parallel Build ≥2 agents when splittable',
          '放行门禁：清零 P0/P1 · P2 及以下可忽略 · 可拆分开发最低并发 ≥2 路'
        )}
      </Text>
    </Box>
  )
}

export function renderLoadingFallback(
  loadingError: string | null,
  loading: boolean,
  locale: UiLocale = 'en'
): OrcaNode {
  if (loadingError) {
    return (
      <Stack gap="sm">
        <Heading level={3}>{pickText(locale, 'Model Router', '多模型动态路由')}</Heading>
        <Callout tone="danger" title={pickText(locale, 'Load Failed', '加载失败')} icon="error">
          {loadingError}
        </Callout>
        <Row gap="xs">
          <Button
            size="sm"
            variant="solid"
            tone="accent"
            icon="refresh"
            disabled={loading}
            onPress={() => void loadSnapshot({ silent: true, forceSyncDraft: false })}
          >
            {pickText(locale, 'Retry', '重试')}
          </Button>
        </Row>
      </Stack>
    )
  }

  return (
    <Stack gap="sm" align="center">
      <Spinner label={pickText(locale, 'Loading model routing configuration…', '正在加载全局模型路由配置…')} />
    </Stack>
  )
}

export function renderPanelHeader(
  snapshot: RouterSnapshot,
  locale: UiLocale,
  saving: boolean,
  dirty: boolean
): OrcaNode {
  const statusBadge = getSyncStatusBadge(saving, dirty, snapshot.diagnostics.syncState, locale)
  const quotaSummary = computeHeaderQuotaSummary(
    snapshot.diagnostics,
    locale,
    snapshot.diagnostics.checkedAt
  )
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Box grow={true} minWidth={0}>
          <Heading level={3}>{pickText(locale, 'Model Router', '多模型动态路由')}</Heading>
        </Box>
        <Box shrink={false} align="end">
          <Badge tone="neutral">{`v${PLUGIN_VERSION}`}</Badge>
        </Box>
      </Row>
      <Row gap="xs" align="center" wrap={true}>
        <Text muted={true} size="xs">
          {pickText(
            locale,
            'Global 4-stage multi-model pools ·',
            '全局 4 阶段多模型池 · 跨项目通用 ·'
          )}
        </Text>
        <RelativeTime at={snapshot.config.updatedAt} format="short" muted={true} />
      </Row>
      <Row justify="between" align="center" gap="xs" wrap={true}>
        <Row gap="xs" align="center" wrap={true}>
          {quotaSummary ? (
            <Button
              size="xs"
              variant="outline"
              tone={quotaSummary.tone}
              tooltip={quotaSummary.tooltip}
              onPress={() => handleTabChange('status')}
            >
              {quotaSummary.label}
            </Button>
          ) : null}
          <Badge tone={statusBadge.tone}>{statusBadge.text}</Badge>
        </Row>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant="outline"
            disabled={saving}
            tooltip={pickText(locale, 'Switch UI & rule docs to Chinese', '切换界面与规则文档为英文')}
            onPress={handleToggleLocale}
          >
            {locale === 'en' ? '中文' : 'EN'}
          </Button>
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={saving}
            onPress={() => void handleRefreshDiagnostics()}
          >
            {pickText(locale, 'Refresh', '刷新')}
          </Button>
        </Row>
      </Row>
    </Stack>
  )
}

export function renderCorruptRecoveryCallout(
  snapshot: RouterSnapshot,
  locale: UiLocale,
  saving: boolean,
  confirmCorruptTarget: { fingerprint: string | null } | null
): OrcaNode {
  const diagnostics = snapshot.diagnostics
  const isConfigCorrupted =
    diagnostics.syncState === 'corrupted' ||
    Boolean(diagnostics.configBlockedReason && diagnostics.configBlockedReason.trim().length > 0)
  if (!isConfigCorrupted) {
    return null
  }
  const defaultReason = pickText(
    locale,
    'Local routing config file is corrupted or malformed. Automatic writes are paused to protect your original file.',
    '检测到本地配置文件损坏或结构异常，已暂停自动写入以防覆盖原有内容。'
  )
  const blockedReasonText = sanitizeUserMessage(diagnostics.configBlockedReason, defaultReason)

  return (
    <Callout
      tone="danger"
      title={pickText(locale, 'Config Error — Auto-Write Paused', '配置文件异常，已暂停自动写入')}
      icon="error"
    >
      <Stack gap="xs">
        <Text size="xs">{blockedReasonText}</Text>
        {confirmCorruptTarget !== null &&
        confirmCorruptTarget.fingerprint === diagnostics.corruptFingerprint ? (
          <Stack gap="xs">
            <Text tone="danger" size="xs">
              {pickText(
                locale,
                'Confirm: the original corrupted file will be backed up first before writing the current panel config.',
                '二次确认：将先备份原损坏文件，再用当前界面配置覆盖写入。'
              )}
            </Text>
            <Row gap="xs" wrap={true}>
              <Button
                size="xs"
                variant="solid"
                tone="danger"
                icon="warning"
                disabled={saving}
                onPress={() => void handleSave({ forceOverwrite: true })}
              >
                {pickText(locale, 'Confirm Backup & Overwrite', '确认备份并覆盖')}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                onPress={() => set(confirmCorruptTargetAtom, null)}
              >
                {pickText(locale, 'Cancel', '取消')}
              </Button>
            </Row>
          </Stack>
        ) : (
          <Row gap="xs" wrap={true}>
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={saving}
              onPress={() => void loadSnapshot({ silent: false, forceSyncDraft: true })}
            >
              {pickText(locale, 'Reload File', '刷新重读')}
            </Button>
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              icon="warning"
              disabled={saving}
              onPress={() =>
                set(confirmCorruptTargetAtom, {
                  fingerprint: diagnostics.corruptFingerprint
                })
              }
            >
              {pickText(locale, 'Backup & Recover', '备份原文件并覆盖恢复')}
            </Button>
          </Row>
        )}
      </Stack>
    </Callout>
  )
}

export function renderFeedbackCallouts(params: {
  locale: UiLocale
  errorMessage: string | null
  isConflictError: boolean
  feedbackNotice: FeedbackNotice | null
  saving: boolean
}): OrcaNode {
  const { locale, errorMessage, isConflictError, feedbackNotice, saving } = params
  if (!errorMessage && !feedbackNotice) {
    return null
  }
  return (
    <Stack gap="xs">
      {errorMessage ? (
        <Callout
          tone="danger"
          title={
            isConflictError
              ? pickText(locale, 'Configuration Conflict', '检测到配置冲突')
              : pickText(locale, 'Action Failed', '操作失败')
          }
          icon="error"
        >
          <Stack gap="xs">
            <Text size="xs">{errorMessage}</Text>
            {isConflictError ? (
              <Row gap="xs" wrap={true}>
                <Button
                  size="xs"
                  variant="outline"
                  icon="refresh"
                  disabled={saving}
                  onPress={() => void loadSnapshot({ silent: false, forceSyncDraft: true })}
                >
                  {pickText(locale, 'Load Latest Config', '载入最新配置')}
                </Button>
              </Row>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      {feedbackNotice ? (
        <Callout
          tone={feedbackNotice.tone}
          title={feedbackNotice.title}
          icon={feedbackNotice.icon}
        >
          {feedbackNotice.message}
        </Callout>
      ) : null}
    </Stack>
  )
}

export function renderRemoveManagedBlocksControls(
  snapshot: RouterSnapshot,
  locale: UiLocale,
  confirmRemoveBlocks: ConfirmRemoveBlocksTarget | null,
  saving: boolean,
  syncTargets?: readonly SyncTargetStatus[]
): OrcaNode {
  const currentBaseKind = resolveDraftBaseKind(snapshot)
  const currentCorruptFp = snapshot.diagnostics.corruptFingerprint
  const isConfirmActive =
    confirmRemoveBlocks !== null &&
    confirmRemoveBlocks.baseKind === currentBaseKind &&
    (currentBaseKind !== 'corrupted' ||
      confirmRemoveBlocks.corruptFingerprint === currentCorruptFp)
  const targetNames = extractGlobalRuleTargetNames(
    syncTargets ?? snapshot.diagnostics.syncTargets
  )
  const targetScopeEn =
    targetNames.length > 0
      ? `global rule files (${targetNames.join(' / ')})`
      : 'enabled global rule files'
  const targetScopeZh =
    targetNames.length > 0
      ? `全局规则文件（${targetNames.join(' / ')}）`
      : '已启用的全局规则文件'

  return (
    <Stack gap="xs">
      <Text size="xs" muted={true}>
        {pickText(
          locale,
          `Before uninstalling or disabling this plugin, cleanly remove managed routing blocks from your ${targetScopeEn} (preserving all custom rules) and turn off global auto-sync.`,
          `卸载或停用插件前可安全移除${targetScopeZh}中的受管路由区块（保留原有手写规则），并同步关闭全局自动同步。`
        )}
      </Text>
      {isConfirmActive ? (
        <Row gap="xs" wrap={true}>
          <Button
            size="xs"
            variant="solid"
            tone="danger"
            icon="delete"
            disabled={saving}
            onPress={() => void handleRemoveManagedBlocks()}
          >
            {pickText(locale, 'Confirm Remove Blocks', '确认移除受管区块')}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={saving}
            onPress={() => set(confirmRemoveBlocksAtom, null)}
          >
            {pickText(locale, 'Cancel', '取消')}
          </Button>
        </Row>
      ) : (
        <Row gap="xs" wrap={true}>
          <Button
            size="xs"
            variant="outline"
            tone="danger"
            icon="delete"
            disabled={saving}
            onPress={() =>
              set(confirmRemoveBlocksAtom, {
                baseKind: currentBaseKind,
                corruptFingerprint: currentCorruptFp
              })
            }
          >
            {pickText(locale, 'Remove Managed Blocks', '移除全局受管区块')}
          </Button>
        </Row>
      )}
    </Stack>
  )
}

function renderBlankOnboardingCallout(
  discoveredCount: number,
  locale: UiLocale,
  saving: boolean
): OrcaNode {
  return (
    <Callout
      tone="accent"
      title={pickText(locale, 'Welcome — Blank-Guided Setup', '欢迎使用 — 空白引导配置')}
      icon="info"
    >
      <Stack gap="xs">
        <Text size="xs">
          {pickText(
            locale,
            'Configure only the stages you need (0–4 models each): 1. Plan & Architect → 2. Build & Fix → 3. Review & Gate (cross-family blind review) → 4. Ops & Deploy.',
            '按需自由配置 4 个阶段（每阶段 0–4 个模型，留空即未分配）：① 需求与架构 → ② 开发与修复 → ③ 审核与终审（跨家族盲审）→ ④ 杂活与部署。'
          )}
        </Text>
        <Text size="xs" muted={true}>
          {pickText(
            locale,
            '3 Steps: 1) Add models or auto-fill below → 2) Pick stage strategy & native effort → 3) Click "Save & Apply". Nothing is written to disk until you save.',
            '3 步上手：1）添加或一键填充本机模型 → 2）选择协作策略与原生推理强度 → 3）点击「保存并全局生效」。保存前不会写入任何磁盘文件。'
          )}
        </Text>
        {discoveredCount > 0 ? (
          <Row gap="xs" wrap={true}>
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              disabled={saving}
              onPress={handleAutoFillFromDiscovered}
            >
              {pickText(
                locale,
                `Auto-Fill from Detected Models (${discoveredCount})`,
                `按本机已装模型自动填充参考（${discoveredCount} 个）`
              )}
            </Button>
          </Row>
        ) : (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              'No local models detected automatically. Click "+ Add Model" on any stage to enter a custom model ID (e.g. codex/gpt-5, claude/claude-sonnet, opencode/provider/model, hermes/provider/model).',
              '暂未自动探测到本机模型。点击任意阶段右上角「+ 模型」即可手动输入自定义模型 ID（如 codex/gpt-5、claude/claude-sonnet、opencode/provider/model、hermes/provider/model）。'
            )}
          </Text>
        )}
      </Stack>
    </Callout>
  )
}

function findQuotaProviderForModel(
  providers: readonly ProviderQuotaInfo[],
  modelId: string
): ProviderQuotaInfo | null {
  const parts = modelId.trim().toLowerCase().split('/').filter(Boolean)
  if (parts.length < 2) return null
  const prefix = parts[0]!
  const normalizedPrefix = prefix.replace(/[-_]/g, '')
  for (const provider of providers) {
    const key = provider.providerKey.trim().toLowerCase()
    const normalizedKey = key.replace(/[-_]/g, '')
    if (key === prefix || normalizedKey === normalizedPrefix) {
      return provider
    }
  }
  return null
}

function renderMergedRiskCallout(
  snapshot: RouterSnapshot,
  draft: RoutingConfig,
  locale: UiLocale
): OrcaNode {
  const crossFamilyWarnings = evaluateCrossFamilyWarnings(draft.stages, locale)
  const hasPlanCrossFamilyWarning = crossFamilyWarnings.some(
    (item) => item.code === 'plan_model_no_reviewer'
  )
  const routeAlerts = snapshot.diagnostics.routeAlerts ?? []

  const merged: MergedRiskItem[] = []
  for (const item of crossFamilyWarnings) {
    merged.push({
      severity: item.severity === 'error' ? 'danger' : 'warning',
      source: 'cross_family',
      message: item.message
    })
  }
  for (const alert of routeAlerts) {
    if (alert.id === 'plan_l3_same_family' && hasPlanCrossFamilyWarning) {
      continue
    }
    merged.push({
      severity: alert.severity,
      source: 'route_alert',
      message: alert.message
    })
  }

  const quotaProviders = snapshot.diagnostics.accountQuotas?.providers ?? []
  if (quotaProviders.length > 0) {
    const seenQuotaAlerts = new Set<string>()
    for (const stageId of STAGE_ORDER) {
      for (const entry of draft.stages[stageId].models) {
        const provider = findQuotaProviderForModel(quotaProviders, entry.model)
        if (!provider) continue
        const evalRes = evaluateModelQuota(provider, entry.model)
        if (!evalRes.isExhausted) continue
        const groupNames = Array.from(
          new Set(
            evalRes.matchedBuckets
              .filter((bucket) => bucket.usedPercent >= 100 || bucket.remainingPercent <= 0)
              .map((bucket) => (bucket.group?.trim() || bucket.label.trim()).trim())
              .filter(Boolean)
          )
        )
        const targetLabel =
          groupNames.length > 0
            ? `${provider.displayName} (${groupNames.join(', ')})`
            : provider.displayName
        if (seenQuotaAlerts.has(targetLabel)) continue
        seenQuotaAlerts.add(targetLabel)
        merged.push({
          severity: 'warning',
          source: 'route_alert',
          message: pickText(
            locale,
            `${targetLabel} quota exhausted; configured models in this group will fail over in pool.`,
            `${targetLabel} 额度已耗尽，该分组已配模型将自动顺延兜底。`
          )
        })
      }
    }
  }

  if (merged.length === 0) {
    return null
  }

  merged.sort((a, b) => {
    if (a.severity === b.severity) return 0
    return a.severity === 'danger' ? -1 : 1
  })
  const visibleItems = merged.slice(0, MAX_RISK_CALLOUT_ITEMS)

  const hasCrossFamilyError = visibleItems.some(
    (item) => item.source === 'cross_family' && item.severity === 'danger'
  )
  const hasAnyDanger = visibleItems.some((item) => item.severity === 'danger')
  const hasCrossFamilyWarn = visibleItems.some((item) => item.source === 'cross_family')

  const title = hasCrossFamilyError
    ? pickText(locale, 'Cross-Family Blind Review Blocked', '跨家族盲审受阻')
    : hasAnyDanger
      ? pickText(locale, 'Route Availability Alert', '路由可用性受阻')
      : hasCrossFamilyWarn
        ? pickText(locale, 'Same-Family Review Notice', '编审同源提醒')
        : pickText(locale, 'Routing Health Notice', '路由健康提醒')

  return (
    <Callout
      tone={hasAnyDanger ? 'danger' : 'warning'}
      title={title}
      icon={hasAnyDanger ? 'error' : 'warning'}
    >
      <Stack gap="none">
        {visibleItems.map((item, idx) => (
          <Text key={`risk-${idx}`} size="xs">
            {`• ${item.message}`}
          </Text>
        ))}
      </Stack>
    </Callout>
  )
}

export function renderStagesTab(params: {
  snapshot: RouterSnapshot
  draft: RoutingConfig
  locale: UiLocale
  knownModels: readonly ModelOption[]
  sortedOptions: readonly { value: string; label: string }[]
  knownValues: ReadonlySet<string>
  saving: boolean
  dirty: boolean
  isConfigCorrupted: boolean
  customInputMap: Record<string, string>
  customAddMap: Partial<Record<StageId, string>>
  confirmRemoveBlocks: ConfirmRemoveBlocksTarget | null
  externalChangeNotice: boolean
  errorMessage: string | null
  isConflictError: boolean
  feedbackNotice: FeedbackNotice | null
}): OrcaNode {
  const {
    snapshot,
    draft,
    locale,
    knownModels,
    sortedOptions,
    knownValues,
    saving,
    dirty,
    isConfigCorrupted,
    customInputMap,
    customAddMap,
    confirmRemoveBlocks,
    externalChangeNotice,
    errorMessage,
    isConflictError,
    feedbackNotice
  } = params

  const diagnostics = snapshot.diagnostics
  const trulyDetectedCount = diagnostics.discoveredModels.filter(
    (item) => item.fromConfigFallback !== true
  ).length
  const allEmpty = isConfigAllEmpty(draft.stages)
  const showSyncNowButton =
    (diagnostics.syncState === 'stale_rules' || diagnostics.syncState === 'partial_failure') &&
    !dirty &&
    !isConfigCorrupted

  return (
    <Stack gap="sm">
      {allEmpty ? renderBlankOnboardingCallout(trulyDetectedCount, locale, saving) : null}

      {diagnostics.configSource === 'storage_cache' ? (
        <Callout
          tone="neutral"
          title={pickText(locale, 'Showing Cached Config', '当前显示缓存配置')}
          icon="info"
        >
          {pickText(
            locale,
            'Disk config file is missing; showing last cached plugin config. Save or sync to recreate disk files.',
            '磁盘配置缺失，当前显示插件缓存的上次配置；保存或同步后将重建磁盘文件。'
          )}
        </Callout>
      ) : null}

      {externalChangeNotice && dirty ? (
        <Callout
          tone="neutral"
          title={pickText(locale, 'External Change Detected', '检测到外部修改')}
          icon="info"
        >
          <Stack gap="xs">
            <Text size="xs">
              {pickText(
                locale,
                'External changes detected on disk. Load the latest config before saving.',
                '检测到外部修改，保存前请先载入最新配置。'
              )}
            </Text>
            <Row gap="xs" wrap={true}>
              <Button
                size="xs"
                variant="outline"
                icon="refresh"
                disabled={saving}
                onPress={() => void loadSnapshot({ silent: false, forceSyncDraft: true })}
              >
                {pickText(locale, 'Load Latest Config', '载入最新配置')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {renderMergedRiskCallout(snapshot, draft, locale)}

      {renderClosedLoopWorkflowStrip(locale)}

      {STAGE_ORDER.map((stageId) => {
        const meta = STAGE_META[stageId]
        const stageTitle = getStageTitle(stageId, locale)
        const stage = draft.stages[stageId]
        const canAddMore = stage.models.length < MAX_MODELS_PER_STAGE
        const isAddingCustom = stageId in customAddMap
        const customAddValue = isAddingCustom ? (customAddMap[stageId] ?? '') : ''
        const customAddError =
          isAddingCustom && customAddValue.length > 0
            ? validateCustomRowValue(customAddValue, stage.models, -1, locale)
            : null
        const addBtnColWidth = getStageAddBtnColWidth(locale)
        const effortColWidth = getModelEffortColWidth(locale)
        const modelQuotaBadges = stage.models
          .map((entry, index) => {
            const quota = evaluateConfiguredModelQuota(entry.model, diagnostics, locale)
            if (!quota) return null
            const shortLabel = formatModelOptionLabel({ value: entry.model, label: entry.model })
            return {
              key: `${stageId}-quota-${index}`,
              text: `#${index + 1} ${shortLabel} · ${quota.label}`,
              tone: quota.tone
            }
          })
          .filter(
            (item): item is { key: string; text: string; tone: QuotaTone } => item !== null
          )

        return (
          <Card key={stageId}>
            <Stack gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow={true} minWidth={0}>
                  <Row gap="xs" align="center">
                    <Text weight="semibold" size="sm">
                      {stageTitle}
                    </Text>
                    {meta.allowedStrategies.length <= 1 ? (
                      <Badge tone="neutral">
                        {getStrategyMeta(stage.strategy, locale).shortLabel}
                      </Badge>
                    ) : null}
                  </Row>
                </Box>

                <Box direction="row" gap="xs" align="center" shrink={false}>
                  {meta.allowedStrategies.length > 1 ? (
                    <Box width={STAGE_STRATEGY_COL_WIDTH} shrink={false}>
                      <Select
                        label={pickText(locale, `${stageTitle} strategy`, `${stageTitle}策略`)}
                        labelHidden={true}
                        value={stage.strategy}
                        options={meta.allowedStrategies.map((strategyId) => ({
                          value: strategyId,
                          label: getStrategyMeta(strategyId, locale).shortLabel
                        }))}
                        disabled={saving}
                        onChange={(value) => handleStrategyChange(stageId, value)}
                      />
                    </Box>
                  ) : null}
                  <Box width={addBtnColWidth} shrink={false} align="stretch">
                    <Button
                      size="xs"
                      variant="outline"
                      tone="neutral"
                      tooltip={pickText(
                        locale,
                        `Add model to "${stageTitle}" (up to ${MAX_MODELS_PER_STAGE})`,
                        `向「${stageTitle}」追加模型（最多 ${MAX_MODELS_PER_STAGE} 个）`
                      )}
                      disabled={saving || !canAddMore}
                      onPress={() => handleAddModel(stageId)}
                    >
                      {pickText(locale, '+ Add Model', '+ 模型')}
                    </Button>
                  </Box>
                </Box>
              </Row>

              {stage.models.length === 0 && !isAddingCustom ? (
                <Text muted={true} size="xs">
                  {pickText(
                    locale,
                    'Unassigned — click "+ Add Model" to configure.',
                    '未分配 — 点击右上角「+ 模型」配置。'
                  )}
                </Text>
              ) : stage.models.length > 0 ? (
                <Text size="xs" muted={true}>
                  {generateStageNote(stage.models, locale, { stageId, strategy: stage.strategy })}
                </Text>
              ) : null}

              {modelQuotaBadges.length > 0 ? (
                <Row gap="xs" align="center" wrap={true}>
                  {modelQuotaBadges.map((item) => (
                    <Badge key={item.key} tone={item.tone}>
                      {item.text}
                    </Badge>
                  ))}
                </Row>
              ) : null}

              {stage.models.map((entry, index) => {
                const key = customRowKey(stageId, index)
                const isEditingCustom = key in customInputMap
                const customDraftValue = isEditingCustom ? (customInputMap[key] ?? '') : ''
                const customRowError = isEditingCustom
                  ? validateCustomRowValue(customDraftValue, stage.models, index, locale)
                  : null
                const rowModelOptions = buildRowModelOptions(
                  sortedOptions,
                  knownValues,
                  stage.models,
                  index,
                  locale
                )
                const effortOptions = getEffortOptionsForModel(entry.model, knownModels, locale)
                const effectiveEffort = coerceEffortForModel(
                  entry.effort,
                  entry.model,
                  knownModels
                )
                const formattedLabel = formatModelOptionLabel({
                  value: entry.model,
                  label: entry.model
                })
                const showFullCustomModelId =
                  !isEditingCustom &&
                  entry.model.length > 28 &&
                  (!knownValues.has(entry.model) || formattedLabel.length > 28)

                return (
                  <Stack key={`${stageId}-row-${index}`} gap="xs">
                    <Row gap="xs" align="center">
                      <Box width={MODEL_RANK_COL_WIDTH} shrink={false} align="center">
                        <Badge tone={index === 0 ? 'accent' : 'neutral'}>{`#${index + 1}`}</Badge>
                      </Box>
                      <Box grow={true} minWidth={0}>
                        <Select
                          label={pickText(
                            locale,
                            `${stageTitle} #${index + 1} model`,
                            `${stageTitle} #${index + 1} 模型`
                          )}
                          labelHidden={true}
                          value={isEditingCustom ? CUSTOM_MODEL_SENTINEL : entry.model}
                          options={rowModelOptions}
                          disabled={saving}
                          onChange={(value) => handleModelSelect(stageId, index, value)}
                        />
                      </Box>
                      <Box width={effortColWidth} shrink={false}>
                        <Select
                          label={pickText(
                            locale,
                            `${stageTitle} #${index + 1} effort`,
                            `${stageTitle} #${index + 1} 推理强度`
                          )}
                          labelHidden={true}
                          value={effectiveEffort}
                          options={effortOptions}
                          disabled={saving}
                          onChange={(value) => handleEffortChange(stageId, index, value)}
                        />
                      </Box>
                      <Box width={MODEL_ACTION_COL_WIDTH} shrink={false} align="center">
                        <Button
                          size="xs"
                          variant="ghost"
                          tooltip={pickText(
                            locale,
                            `Move "${stageTitle}" #${index + 1} up`,
                            `上移「${stageTitle}」#${index + 1}`
                          )}
                          disabled={saving || index === 0}
                          onPress={() => handleMoveModelUp(stageId, index)}
                        >
                          ↑
                        </Button>
                      </Box>
                      <Box width={MODEL_ACTION_COL_WIDTH} shrink={false} align="center">
                        <Button
                          size="xs"
                          variant="ghost"
                          tone="danger"
                          tooltip={pickText(
                            locale,
                            `Remove "${stageTitle}" #${index + 1}`,
                            `移除「${stageTitle}」#${index + 1}`
                          )}
                          disabled={saving}
                          onPress={() => handleRemoveModel(stageId, index)}
                        >
                          ×
                        </Button>
                      </Box>
                    </Row>

                    {showFullCustomModelId ? (
                      <Text muted={true} size="xs">
                        {entry.model}
                      </Text>
                    ) : null}

                    {isEditingCustom ? (
                      <Stack gap="xs">
                        <Row gap="xs" align="center">
                          <Box grow={true} minWidth={0}>
                            <Input
                              label={pickText(
                                locale,
                                `${stageTitle} #${index + 1} custom model`,
                                `${stageTitle} #${index + 1} 自定义模型`
                              )}
                              labelHidden={true}
                              placeholder={pickText(
                                locale,
                                'e.g. codex/gpt-5, opencode/provider/model, hermes/provider/model',
                                '例如: codex/gpt-5、opencode/provider/model、hermes/provider/model'
                              )}
                              value={customDraftValue}
                              invalid={customRowError !== null}
                              disabled={saving}
                              onChange={(value) =>
                                handleCustomInputDraftChange(stageId, index, value)
                              }
                              onSubmit={() => handleConfirmCustomModel(stageId, index)}
                            />
                          </Box>
                          <Box shrink={false}>
                            <Button
                              size="xs"
                              variant="solid"
                              tone="accent"
                              disabled={saving || customRowError !== null}
                              onPress={() => handleConfirmCustomModel(stageId, index)}
                            >
                              {pickText(locale, 'Confirm', '确认')}
                            </Button>
                          </Box>
                          <Box shrink={false}>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={saving}
                              onPress={() => handleCancelCustomModel(stageId, index)}
                            >
                              {pickText(locale, 'Cancel', '取消')}
                            </Button>
                          </Box>
                        </Row>
                        {customRowError ? (
                          <Text tone="danger" size="xs">
                            {customRowError}
                          </Text>
                        ) : null}
                      </Stack>
                    ) : null}
                  </Stack>
                )
              })}

              {isAddingCustom ? (
                <Stack gap="xs">
                  <Row gap="xs" align="center">
                    <Box grow={true} minWidth={0}>
                      <Input
                        label={pickText(
                          locale,
                          `${stageTitle} add custom model`,
                          `${stageTitle} 添加自定义模型`
                        )}
                        labelHidden={true}
                        placeholder={pickText(
                          locale,
                          'e.g. codex/gpt-5, opencode/provider/model, hermes/provider/model',
                          '例如: codex/gpt-5、opencode/provider/model、hermes/provider/model'
                        )}
                        value={customAddValue}
                        invalid={customAddError !== null}
                        disabled={saving}
                        onChange={(value) => handleCustomAddDraftChange(stageId, value)}
                        onSubmit={() => handleConfirmCustomAdd(stageId)}
                      />
                    </Box>
                    <Box shrink={false}>
                      <Button
                        size="xs"
                        variant="solid"
                        tone="accent"
                        disabled={saving || !customAddValue || customAddError !== null}
                        onPress={() => handleConfirmCustomAdd(stageId)}
                      >
                        {pickText(locale, 'Confirm', '确认')}
                      </Button>
                    </Box>
                    <Box shrink={false}>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={saving}
                        onPress={() => handleCancelCustomAdd(stageId)}
                      >
                        {pickText(locale, 'Cancel', '取消')}
                      </Button>
                    </Box>
                  </Row>
                  {customAddError ? (
                    <Text tone="danger" size="xs">
                      {customAddError}
                    </Text>
                  ) : null}
                </Stack>
              ) : null}
            </Stack>
          </Card>
        )
      })}

      <Stack gap="xs">
        <Row gap="xs" wrap={true}>
          <Button
            size="sm"
            variant="solid"
            tone="accent"
            icon="check"
            disabled={saving}
            onPress={() => void handleSave()}
          >
            {pickText(locale, 'Save & Apply', '保存并全局生效')}
          </Button>
          {showSyncNowButton ? (
            <Button
              size="sm"
              variant="outline"
              icon="upload"
              disabled={saving}
              onPress={() => void handleSyncNow()}
            >
              {pickText(locale, 'Sync Now', '立即同步')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            icon="delete"
            disabled={saving || allEmpty}
            onPress={handleClearAll}
          >
            {pickText(locale, 'Clear All', '清空全部')}
          </Button>
          {dirty ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              onPress={handleDiscardChanges}
            >
              {pickText(locale, 'Discard', '放弃更改')}
            </Button>
          ) : null}
        </Row>
        {dirty ? (
          <Text muted={true} size="xs">
            {pickText(
              locale,
              'Unsaved changes in draft. Click "Save & Apply" to write to disk.',
              '当前有未保存修改，点击「保存并全局生效」后将写入磁盘。'
            )}
          </Text>
        ) : null}
        {renderFeedbackCallouts({ locale, errorMessage, isConflictError, feedbackNotice, saving })}
      </Stack>

      <Collapsible
        title={pickText(
          locale,
          'Advanced: Stage Notes, Global Sync & Pre-Uninstall Cleanup',
          '高级设置：阶段备注、全局同步开关与卸载清理'
        )}
        defaultOpen={false}
      >
        <Stack gap="sm">
          <Stack gap="xs">
            <Switch
              label={formatSyncGlobalRulesSwitchLabel(diagnostics.syncTargets, locale)}
              checked={draft.syncGlobalRules}
              disabled={saving}
              onChange={handleSyncToggle}
            />
            {!draft.syncGlobalRules ? (
              <Text muted={true} size="xs">
                {pickText(
                  locale,
                  'Global rule sync is off; saving updates only ~/.orca/model-routing.{json,md}.',
                  '当前已关闭全局规则同步，保存后仅更新本地配置文件。'
                )}
              </Text>
            ) : null}
          </Stack>

          <Separator />

          <Stack gap="xs">
            {STAGE_ORDER.map((stageId, idx) => {
              const stageTitle = getStageTitle(stageId, locale)
              const stage = draft.stages[stageId]
              const autoNote = generateStageNote(stage.models, locale, {
                stageId,
                strategy: stage.strategy
              })
              return (
                <Stack key={`note-${stageId}`} gap="xs">
                  {idx > 0 ? <Separator /> : null}
                  <Row justify="between" align="center" gap="xs">
                    <Box grow={true} minWidth={0}>
                      <Text size="xs" weight="semibold">
                        {stageTitle}
                      </Text>
                    </Box>
                    <Box shrink={false} align="end">
                      <Text muted={true} size="xs">
                        {formatStageFamilySummary(stage.models, locale)}
                      </Text>
                    </Box>
                  </Row>
                  <Text size="xs">
                    {autoNote || pickText(locale, 'Unassigned', '未分配')}
                  </Text>
                  <Text muted={true} size="xs">
                    {getAutoNoteHint(locale)}
                  </Text>
                </Stack>
              )
            })}
          </Stack>

          <Separator />

          {renderRemoveManagedBlocksControls(
            snapshot,
            locale,
            confirmRemoveBlocks,
            saving,
            diagnostics.syncTargets
          )}
        </Stack>
      </Collapsible>
    </Stack>
  )
}
