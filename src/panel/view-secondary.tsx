// Pure function renderers for Tab 2 (Status & Diagnostics) and Tab 3 (Guide & Simulator).
// Never defines custom JSX tags; strictly imports only 'orca', '../types', and sibling panel modules.
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  KeyValue,
  RelativeTime,
  Row,
  Select,
  Separator,
  Stack,
  Text,
  type OrcaNode
} from 'orca'
import {
  STAGE_ORDER,
  anyStageUsesHermes,
  computeSyncSectionSummary,
  formatFamilyLabel,
  formatQuotaPercent,
  formatQuotaResetText,
  formatQuotaWindowLabel,
  formatRelativeCountdown,
  getEffortLabel,
  getProviderQuotaStatusLabel,
  getStageTitle,
  pickText,
  providerQuotaStatusTone,
  quotaRemainingTone,
  resolveStageRoute,
  type ModelOption,
  type ProviderQuotaInfo,
  type ProviderQuotaWindow,
  type ResolvedTarget,
  type RiskLevel,
  type RouteResolution,
  type RouterSnapshot,
  type RoutingConfig,
  type StageId,
  type UiLocale
} from '../types'
import {
  formatModelOptionLabel,
  handleRefreshDiagnostics,
  handleSimulatorAuthorChange,
  handleSimulatorParallelTasksChange,
  handleSimulatorRiskChange,
  handleSimulatorStageChange,
  handleSyncNow
} from './actions-helpers'
import {
  accountBadgeTone,
  accountStatusLabel,
  getSyncTargetBadge,
  hermesPoolBadgeTone,
  sanitizeUserMessage,
  type ConfirmRemoveBlocksTarget,
  type FeedbackNotice
} from './state'
import { renderFeedbackCallouts, renderRemoveManagedBlocksControls } from './view-stages'

function getRiskOptions(locale: UiLocale): { value: RiskLevel; label: string }[] {
  return [
    { value: 'L0', label: pickText(locale, 'L0 Q&A / Script', 'L0 问答脚本') },
    { value: 'L1', label: pickText(locale, 'L1 Small Change', 'L1 小改动') },
    { value: 'L2', label: pickText(locale, 'L2 Feature / Fix', 'L2 常规开发') },
    { value: 'L3', label: pickText(locale, 'L3 Core / Release', 'L3 核心发版') }
  ]
}

function getParallelTaskOptions(locale: UiLocale): { value: string; label: string }[] {
  return [
    { value: '1', label: pickText(locale, '1 task (single)', '1 路单任务') },
    { value: '2', label: pickText(locale, '2 parallel tasks', '2 路并行') },
    { value: '3', label: pickText(locale, '3 parallel tasks', '3 路并行') }
  ]
}

function formatResolvedRole(role: ResolvedTarget['role'], locale: UiLocale): string {
  switch (role) {
    case 'primary':
      return pickText(locale, 'Primary', '主用执行')
    case 'parallel':
      return pickText(locale, 'Parallel', '并行分流')
    case 'fallback':
      return pickText(locale, 'Fallback', '顺延兜底')
    case 'reviewer':
      return pickText(locale, 'Cross-Family Review', '跨家族审核')
    case 'arch_reviewer':
      return pickText(locale, 'Arch Blind Review', '架构盲审')
  }
}

function formatSkipReason(
  reason: RouteResolution['skipped'][number]['reason'],
  locale: UiLocale
): string {
  switch (reason) {
    case 'same_family':
      return pickText(locale, 'same family as author', '与作者同家族')
    case 'unavailable':
      return pickText(locale, 'provider unavailable', '渠道不可用')
    case 'diagnosed_by':
      return pickText(locale, 'already diagnosed root cause', '已参与根因定因')
  }
}

function buildAuthorOptions(draft: RoutingConfig): { value: string; label: string }[] {
  const seen = new Set<string>()
  const options: { value: string; label: string }[] = []
  for (const stageId of ['build', 'plan'] as const) {
    for (const entry of draft.stages[stageId].models) {
      if (entry.model && !seen.has(entry.model)) {
        seen.add(entry.model)
        options.push({
          value: entry.model,
          label: formatModelOptionLabel({ value: entry.model, label: entry.model })
        })
      }
    }
  }
  return options
}

function summarizeDetectedModels(
  models: readonly ModelOption[],
  locale: UiLocale
): { label: string; value: string }[] {
  if (models.length === 0) {
    return []
  }
  const byFamily = new Map<string, number>()
  for (const item of models) {
    const label = formatFamilyLabel(item.family, locale)
    byFamily.set(label, (byFamily.get(label) ?? 0) + 1)
  }
  return Array.from(byFamily.entries()).map(([familyLabel, count]) => ({
    label: familyLabel,
    value: pickText(locale, `${count} model(s)`, `${count} 个模型`)
  }))
}

function renderQuotaWindowRow(
  key: string,
  kind: 'session' | 'weekly' | 'monthly',
  win: ProviderQuotaWindow,
  nowMs: number,
  locale: UiLocale
): OrcaNode {
  const windowLabel = formatQuotaWindowLabel(kind, win.windowMinutes, locale)
  const resetText = formatQuotaResetText(win.resetsAt, win.resetDescription, nowMs, locale)
  return (
    <Stack key={key} gap="none">
      <Row justify="between" align="center" gap="xs" wrap={true}>
        <Text size="xs" muted={true}>
          {windowLabel}
        </Text>
        <Badge tone={quotaRemainingTone(win.remainingPercent)}>
          {pickText(
            locale,
            `${formatQuotaPercent(win.remainingPercent)} left · ${formatQuotaPercent(win.usedPercent)} used`,
            `余 ${formatQuotaPercent(win.remainingPercent)} · 已用 ${formatQuotaPercent(win.usedPercent)}`
          )}
        </Badge>
      </Row>
      {resetText ? (
        <Text size="xs" muted={true}>
          {resetText}
        </Text>
      ) : null}
    </Stack>
  )
}

function renderOrcaProviderQuotaCard(
  provider: ProviderQuotaInfo,
  nowMs: number,
  locale: UiLocale
): OrcaNode {
  const windows: Array<{ kind: 'session' | 'weekly' | 'monthly'; win: ProviderQuotaWindow }> = []
  if (provider.session) windows.push({ kind: 'session', win: provider.session })
  if (provider.weekly) windows.push({ kind: 'weekly', win: provider.weekly })
  if (provider.monthly) windows.push({ kind: 'monthly', win: provider.monthly })

  const statusText = getProviderQuotaStatusLabel(provider.status, locale)
  const creditExpiry =
    provider.resetCreditsNextExpiresAt !== null
      ? formatRelativeCountdown(provider.resetCreditsNextExpiresAt, nowMs, locale, 'expire')
      : null

  return (
    <Box
      key={`provider-${provider.providerKey}`}
      border={true}
      radius="md"
      padding="xs"
      gap="xs"
    >
      <Row justify="between" align="center" gap="xs" wrap={true}>
        <Text size="sm" weight="semibold">
          {provider.displayName}
        </Text>
        <Row gap="xs" align="center" wrap={true}>
          {provider.planType ? <Badge tone="accent">{provider.planType}</Badge> : null}
          <Badge tone={providerQuotaStatusTone(provider.status)}>{statusText}</Badge>
        </Row>
      </Row>

      {windows.length > 0 ? (
        <Stack gap="xs">
          {windows.map(({ kind, win }) =>
            renderQuotaWindowRow(`${provider.providerKey}-${kind}`, kind, win, nowMs, locale)
          )}
        </Stack>
      ) : null}

      {provider.resetCreditsAvailable !== null && provider.resetCreditsAvailable > 0 ? (
        <Text size="xs" muted={true}>
          {creditExpiry
            ? pickText(
                locale,
                `Reset credits: ${provider.resetCreditsAvailable} available (${creditExpiry})`,
                `重置券：${provider.resetCreditsAvailable} 张可用（${creditExpiry}）`
              )
            : pickText(
                locale,
                `Reset credits: ${provider.resetCreditsAvailable} available`,
                `重置券：${provider.resetCreditsAvailable} 张可用`
              )}
        </Text>
      ) : null}

      {provider.prepaidBalance ? (
        <Text size="xs" muted={true}>
          {pickText(
            locale,
            `Prepaid balance: ${provider.prepaidBalance}`,
            `预付余额：${provider.prepaidBalance}`
          )}
        </Text>
      ) : null}

      {provider.buckets.length > 0 ? (
        <Stack gap="xs">
          <Separator />
          <Text size="xs" weight="medium" muted={true}>
            {pickText(locale, 'Model Pool Quotas', '分模型池额度')}
          </Text>
          {provider.buckets.map((bucket, idx) => {
            const bucketReset = formatQuotaResetText(
              bucket.resetsAt,
              bucket.resetDescription,
              nowMs,
              locale
            )
            return (
              <Stack key={`${provider.providerKey}-bucket-${idx}`} gap="none">
                <Row justify="between" align="center" gap="xs" wrap={true}>
                  <Text size="xs">{bucket.label}</Text>
                  <Badge tone={quotaRemainingTone(bucket.remainingPercent)}>
                    {pickText(
                      locale,
                      `${formatQuotaPercent(bucket.remainingPercent)} left`,
                      `余 ${formatQuotaPercent(bucket.remainingPercent)}`
                    )}
                  </Badge>
                </Row>
                {bucketReset ? (
                  <Text size="xs" muted={true}>
                    {bucketReset}
                  </Text>
                ) : null}
              </Stack>
            )
          })}
        </Stack>
      ) : null}

      {windows.length === 0 &&
      provider.buckets.length === 0 &&
      !provider.prepaidBalance &&
      provider.resetCreditsAvailable === null ? (
        <Text size="xs" muted={true}>
          {provider.status === 'ok'
            ? pickText(
                locale,
                'Signed in; no per-window usage breakdown available.',
                '已登录，暂无细粒度窗口数据'
              )
            : pickText(locale, `Status: ${statusText}`, `当前状态：${statusText}`)}
        </Text>
      ) : null}
    </Box>
  )
}

export function renderStatusTab(params: {
  snapshot: RouterSnapshot
  draft: RoutingConfig
  locale: UiLocale
  saving: boolean
  dirty: boolean
  isConfigCorrupted: boolean
  confirmRemoveBlocks: ConfirmRemoveBlocksTarget | null
  errorMessage: string | null
  isConflictError: boolean
  feedbackNotice: FeedbackNotice | null
}): OrcaNode {
  const {
    snapshot,
    draft,
    locale,
    saving,
    dirty,
    isConfigCorrupted,
    confirmRemoveBlocks,
    errorMessage,
    isConflictError,
    feedbackNotice
  } = params
  const diagnostics = snapshot.diagnostics
  const accountQuotas = diagnostics.accountQuotas
  const showQuotaCard =
    accountQuotas?.fetchState === 'unavailable' ||
    (accountQuotas?.providers.length ?? 0) > 0
  const showHermesCard =
    diagnostics.hermesDetected ||
    diagnostics.hermesAccounts.length > 0 ||
    anyStageUsesHermes(draft.stages)
  const trulyDetectedModels = diagnostics.discoveredModels.filter(
    (item) => item.fromConfigFallback !== true
  )
  const detectedItems = summarizeDetectedModels(trulyDetectedModels, locale)
  const syncSection = computeSyncSectionSummary(diagnostics, locale)
  const nowMs = diagnostics.checkedAt

  return (
    <Stack gap="sm">
      {diagnostics.warnings.length > 0 ? (
        <Callout
          tone="warning"
          title={pickText(locale, 'Environment Notices', '环境提醒')}
          icon="warning"
        >
          <Stack gap="xs">
            {diagnostics.warnings.map((item, index) => (
              <Text key={`warn-${index}`} size="xs">
                {`• ${sanitizeUserMessage(
                  item,
                  pickText(
                    locale,
                    'Environment notice detected; check sync status or plugin logs.',
                    '检测到环境配置提醒，请检查同步状态或查看插件日志'
                  )
                )}`}
              </Text>
            ))}
          </Stack>
        </Callout>
      ) : null}

      {renderFeedbackCallouts({ locale, errorMessage, isConflictError, feedbackNotice, saving })}

      {showQuotaCard ? (
        <Card
          title={pickText(locale, 'Provider Quotas Overview', '全渠道额度总览')}
          description={pickText(
            locale,
            'Read-only sanitized quota percentages from local Orca accounts (zero emails, keys, or tokens)',
            '读取本地 Orca 渠道只读额度状态，仅展示脱敏百分比，绝不输出任何邮箱、密钥或令牌'
          )}
        >
          <Stack gap="xs">
            {accountQuotas?.fetchState === 'unavailable' ? (
              <Box border={true} radius="md" padding="xs" gap="none">
                <Row justify="between" align="center" gap="xs" wrap={true}>
                  <Text size="sm" weight="medium">
                    {pickText(locale, 'Orca Provider Quotas', 'Orca 渠道额度')}
                  </Text>
                  <Badge tone="neutral">{pickText(locale, 'Unavailable', '未获取到')}</Badge>
                </Row>
                <Text size="xs" muted={true}>
                  {pickText(
                    locale,
                    'CLI unavailable or returned no quota data; click "Refresh Status" below to retry.',
                    'CLI 不可用或未返回有效额度数据，可点击下方「刷新环境状态」重试'
                  )}
                </Text>
              </Box>
            ) : accountQuotas && accountQuotas.providers.length > 0 ? (
              <Stack gap="xs">
                {accountQuotas.providers.map((provider) =>
                  renderOrcaProviderQuotaCard(provider, nowMs, locale)
                )}
              </Stack>
            ) : null}

            {accountQuotas && accountQuotas.hiddenUnconfiguredCount > 0 ? (
              <Text size="xs" muted={true}>
                {pickText(
                  locale,
                  `Automatically hid ${accountQuotas.hiddenUnconfiguredCount} signed-out or unconfigured provider(s)`,
                  `已自动隐藏 ${accountQuotas.hiddenUnconfiguredCount} 个未登录或未配置渠道`
                )}
              </Text>
            ) : null}
          </Stack>
        </Card>
      ) : null}

      <Card
        title={pickText(locale, 'Detected Local Models', '本机已发现模型')}
        description={pickText(
          locale,
          'Discovered automatically via Orca CLI and optional local Hermes config',
          '自动探测自 Orca 本机已装 Agent 模型及可选的本地 Hermes 配置'
        )}
      >
        <Stack gap="xs">
          <Row justify="between" align="center" gap="xs" wrap={true}>
            <Text size="xs" weight="medium">
              {pickText(locale, 'Total Available', '可用模型总数')}
            </Text>
            <Badge tone={trulyDetectedModels.length > 0 ? 'success' : 'neutral'}>
              {pickText(
                locale,
                `${trulyDetectedModels.length} detected`,
                `${trulyDetectedModels.length} 个`
              )}
            </Badge>
          </Row>
          {detectedItems.length > 0 ? (
            <KeyValue
              label={pickText(locale, 'By Model Family', '按模型家族分布')}
              items={detectedItems}
            />
          ) : (
            <Text muted={true} size="xs">
              {pickText(
                locale,
                'No local models detected automatically. You can still enter any custom model ID in the Stages tab.',
                '暂未自动检测到本机模型，仍可在「阶段分配」中手动输入自定义模型 ID。'
              )}
            </Text>
          )}
        </Stack>
      </Card>

      {showHermesCard ? (
        <Card
          title={pickText(locale, 'Hermes Credential Pool', 'Hermes 账号池状态')}
          description={pickText(
            locale,
            'Read-only health check showing redacted indices and status codes only (zero emails or tokens)',
            '只读检测本地认证状态，仅展示脱敏序号与固定状态，绝不输出任何邮箱、密钥或令牌'
          )}
        >
          <Stack gap="xs">
            {diagnostics.hermesPoolSummary ? (
              <Row justify="between" align="center" gap="xs" wrap={true}>
                <Text size="xs" weight="medium">
                  {pickText(locale, 'Pool Summary', '账号池概况')}
                </Text>
                <Badge
                  tone={hermesPoolBadgeTone(
                    diagnostics.hermesPoolSummary,
                    diagnostics.hermesAccounts
                  )}
                >
                  {diagnostics.hermesPoolSummary}
                </Badge>
              </Row>
            ) : null}

            {diagnostics.hermesQuotaSummary ? (
              <Text size="xs" muted={true}>
                {pickText(
                  locale,
                  `Allowance: ${diagnostics.hermesQuotaSummary}`,
                  `当前余量：${diagnostics.hermesQuotaSummary}`
                )}
              </Text>
            ) : null}

            {diagnostics.hermesAccounts.length === 0 ? (
              <Text muted={true} size="xs">
                {pickText(
                  locale,
                  'Hermes config detected, but no pooled credential entries found.',
                  '已检测到 Hermes 配置，暂未发现多账号池条目。'
                )}
              </Text>
            ) : (
              <Stack gap="xs">
                {diagnostics.hermesAccounts.map((account, index) => {
                  const accountTitle = account.provider
                    ? `${account.provider} ${account.label}`
                    : account.label
                  const hints: string[] = []
                  if (account.active) hints.push(pickText(locale, 'Active', '当前活跃'))
                  if (account.reSignInHint) {
                    hints.push(
                      pickText(
                        locale,
                        `Re-sign in: ${account.reSignInHint}`,
                        `预计重登：${account.reSignInHint}`
                      )
                    )
                  }
                  if (account.recoverHint) {
                    hints.push(
                      pickText(
                        locale,
                        `Recovers in ${account.recoverHint}`,
                        `预计 ${account.recoverHint} 后恢复`
                      )
                    )
                  }

                  return (
                    <Stack key={`${accountTitle}-${index}`} gap="none">
                      <Row justify="between" align="center" gap="xs" wrap={true}>
                        <Text size="sm" weight="medium">
                          {accountTitle}
                        </Text>
                        <Badge tone={accountBadgeTone(account.status)}>
                          {accountStatusLabel(account.status, locale)}
                        </Badge>
                      </Row>
                      {hints.length > 0 ? (
                        <Text
                          muted={account.status === 'ok'}
                          tone={
                            account.status === 'rate_limited'
                              ? 'warning'
                              : account.status === 'expired'
                                ? 'danger'
                                : undefined
                          }
                          size="xs"
                        >
                          {hints.join(' · ')}
                        </Text>
                      ) : null}
                    </Stack>
                  )
                })}
              </Stack>
            )}
          </Stack>
        </Card>
      ) : null}

      <Collapsible
        key={syncSection.hasIssue ? 'sync-status-alert' : 'sync-status-ok'}
        title={syncSection.title}
        defaultOpen={syncSection.defaultOpen}
      >
        <Stack gap="xs">
          <Row gap="xs" align="center" wrap={true}>
            <Text muted={true} size="xs">
              {pickText(locale, 'Last checked:', '最近检测：')}
            </Text>
            <RelativeTime at={diagnostics.checkedAt} format="short" muted={true} />
          </Row>

          <KeyValue
            label={pickText(locale, 'Canonical Files', '核心配置文件')}
            items={[
              {
                label: pickText(locale, 'JSON Config', 'JSON 配置'),
                value: diagnostics.routingJsonPath,
                code: true
              },
              {
                label: pickText(locale, 'Markdown Handbook', 'Markdown 手册'),
                value: diagnostics.routingMdPath,
                code: true
              }
            ]}
          />

          <Separator />

          {diagnostics.syncTargets.length === 0 ? (
            <Text muted={true} size="sm">
              {pickText(locale, 'No sync targets recorded.', '暂无全局同步目标记录')}
            </Text>
          ) : (
            <Stack gap="xs">
              {diagnostics.syncTargets.map((target) => {
                const targetBadge = getSyncTargetBadge(target, locale)
                return (
                  <Stack key={target.path} gap="none">
                    <Row justify="between" align="center" gap="xs" wrap={true}>
                      <Text size="sm" weight="medium">
                        {target.label}
                      </Text>
                      <Badge tone={targetBadge.tone}>{targetBadge.text}</Badge>
                    </Row>
                    <Text muted={true} size="xs">
                      {target.path}
                    </Text>
                    {target.detail ? (
                      <Text muted={true} size="xs">
                        {sanitizeUserMessage(
                          target.detail,
                          pickText(locale, 'Status unavailable', '状态详情不可用')
                        )}
                      </Text>
                    ) : null}
                  </Stack>
                )
              })}
            </Stack>
          )}
        </Stack>
      </Collapsible>

      <Stack gap="xs">
        <Row gap="xs" wrap={true}>
          <Button
            size="sm"
            variant="outline"
            icon="refresh"
            disabled={saving}
            onPress={() => void handleRefreshDiagnostics()}
          >
            {pickText(locale, 'Refresh Status', '刷新环境状态')}
          </Button>
          <Button
            size="sm"
            variant="solid"
            tone="accent"
            icon="upload"
            disabled={saving || dirty || isConfigCorrupted}
            onPress={() => void handleSyncNow()}
          >
            {pickText(locale, 'Sync Now', '立即重新同步')}
          </Button>
        </Row>
        {dirty ? (
          <Text muted={true} size="xs">
            {pickText(
              locale,
              'You have unsaved changes. Save in the Stages tab before syncing.',
              '当前有未保存修改，请先在「阶段分配」中保存。'
            )}
          </Text>
        ) : null}
      </Stack>

      <Collapsible
        title={pickText(
          locale,
          'Pre-Uninstall Cleanup: Remove Managed Blocks',
          '卸载前清理：移除全局受管区块'
        )}
        defaultOpen={false}
      >
        {renderRemoveManagedBlocksControls(snapshot, locale, confirmRemoveBlocks, saving)}
      </Collapsible>
    </Stack>
  )
}

function renderDispatchSimulatorCard(params: {
  snapshot: RouterSnapshot
  draft: RoutingConfig
  locale: UiLocale
  knownModels: readonly ModelOption[]
  simulatorStage: StageId
  simulatorRisk: RiskLevel
  simulatorAuthor: string
  simulatorParallelTasks: number
}): OrcaNode {
  const {
    snapshot,
    draft,
    locale,
    knownModels,
    simulatorStage,
    simulatorRisk,
    simulatorAuthor,
    simulatorParallelTasks
  } = params

  const authorOptions = buildAuthorOptions(draft)
  const effectiveAuthor =
    authorOptions.find((opt) => opt.value === simulatorAuthor)?.value ??
    authorOptions[0]?.value ??
    ''
  const showAuthorSelect = simulatorStage === 'review' && authorOptions.length > 0
  const showParallelSelect =
    (simulatorStage === 'build' || simulatorStage === 'ops') &&
    draft.stages[simulatorStage].strategy === 'parallel_split'

  const resolution = resolveStageRoute(
    draft,
    {
      stage: simulatorStage,
      risk: simulatorRisk,
      locale,
      ...(simulatorStage === 'review' && effectiveAuthor ? { authorModel: effectiveAuthor } : {}),
      ...(showParallelSelect ? { parallelTasks: simulatorParallelTasks } : { parallelTasks: 1 }),
      unavailablePrefixes: snapshot.diagnostics.unavailablePrefixes
    },
    knownModels
  )

  const commands = resolution.dispatchNow
    .map((target) => target.dispatch.commandTemplate)
    .filter((cmd): cmd is string => typeof cmd === 'string' && cmd.length > 0)

  return (
    <Card
      title={pickText(locale, 'Dispatch Simulator', '派发模拟')}
      description={pickText(
        locale,
        'Preview deterministic dispatch targets & commands live from your draft (read-only, zero disk writes)',
        '按当前草稿实时推演实际派发目标与命令，纯本地计算不写盘'
      )}
    >
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap={true}>
          <Box grow={true} minWidth={120}>
            <Select
              label={pickText(locale, 'Stage', '模拟阶段')}
              labelHidden={true}
              value={simulatorStage}
              options={STAGE_ORDER.map((stageId) => ({
                value: stageId,
                label: getStageTitle(stageId, locale)
              }))}
              onChange={handleSimulatorStageChange}
            />
          </Box>
          <Box width={128} shrink={false}>
            <Select
              label={pickText(locale, 'Risk Tier', '风险等级')}
              labelHidden={true}
              value={simulatorRisk}
              options={getRiskOptions(locale)}
              onChange={handleSimulatorRiskChange}
            />
          </Box>
        </Row>

        {showAuthorSelect ? (
          <Row gap="xs" align="center">
            <Text size="xs" muted={true}>
              {pickText(locale, 'Author', '作者模型')}
            </Text>
            <Box grow={true} minWidth={0}>
              <Select
                label={pickText(locale, 'Author model', '作者模型')}
                labelHidden={true}
                value={effectiveAuthor}
                options={authorOptions}
                onChange={handleSimulatorAuthorChange}
              />
            </Box>
          </Row>
        ) : null}

        {showParallelSelect ? (
          <Row gap="xs" align="center">
            <Text size="xs" muted={true}>
              {pickText(locale, 'Subtasks', '并行任务数')}
            </Text>
            <Box grow={true} minWidth={0}>
              <Select
                label={pickText(locale, 'Parallel subtasks', '并行任务数')}
                labelHidden={true}
                value={String(simulatorParallelTasks)}
                options={getParallelTaskOptions(locale)}
                onChange={handleSimulatorParallelTasksChange}
              />
            </Box>
          </Row>
        ) : null}

        <Separator />

        {resolution.blocked ? (
          <Callout
            tone="danger"
            title={pickText(locale, 'Dispatch Blocked', '派发受阻')}
            icon="error"
          >
            {resolution.blocked}
          </Callout>
        ) : null}

        <Stack gap="none">
          <Text size="xs" weight="semibold">
            {pickText(locale, 'Dispatch Now', '立即派发')}
          </Text>
          {resolution.dispatchNow.length === 0 ? (
            <Text size="xs" muted={true}>
              {resolution.blocked
                ? pickText(locale, 'No executable targets.', '暂无可派发目标')
                : pickText(
                    locale,
                    'No dispatch needed (skipped for this risk tier).',
                    '无需派发（当前风险等级跳过此阶段）'
                  )}
            </Text>
          ) : (
            resolution.dispatchNow.map((target, idx) => {
              const roleText = formatResolvedRole(target.role, locale)
              const effortSuffix =
                target.effort !== 'default'
                  ? pickText(
                      locale,
                      ` · Effort: ${getEffortLabel(target.effort, locale)}`,
                      ` · 推理：${getEffortLabel(target.effort, locale)}`
                    )
                  : ''
              return (
                <Text key={`sim-now-${idx}`} size="xs">
                  {`#${idx + 1} ${target.model} (${roleText}${effortSuffix})`}
                </Text>
              )
            })
          )}
        </Stack>

        {resolution.fallbacks.length > 0 ? (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              `Fallbacks: ${resolution.fallbacks.map((item) => item.model).join(' → ')}`,
              `备选顺位：${resolution.fallbacks.map((item) => item.model).join(' → ')}`
            )}
          </Text>
        ) : null}

        {resolution.skipped.length > 0 ? (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              `Skipped: ${resolution.skipped
                .map((item) => `${item.model} (${formatSkipReason(item.reason, locale)})`)
                .join('; ')}`,
              `已跳过：${resolution.skipped
                .map((item) => `${item.model}（${formatSkipReason(item.reason, locale)}）`)
                .join('；')}`
            )}
          </Text>
        ) : null}

        {resolution.notes.length > 0 ? (
          <Stack gap="none">
            {resolution.notes.map((note, idx) => (
              <Text key={`sim-note-${idx}`} size="xs" muted={true}>
                {`• ${note}`}
              </Text>
            ))}
          </Stack>
        ) : null}

        {commands.length > 0 ? (
          <CodeView
            code={commands.join('\n')}
            language="bash"
            label={pickText(locale, 'Simulated Dispatch Command', '模拟派发命令')}
            wrap={true}
            maxHeight="sm"
          />
        ) : null}
      </Stack>
    </Card>
  )
}

export function renderMemoryTab(params: {
  snapshot: RouterSnapshot
  draft: RoutingConfig
  locale: UiLocale
  knownModels: readonly ModelOption[]
  simulatorStage: StageId
  simulatorRisk: RiskLevel
  simulatorAuthor: string
  simulatorParallelTasks: number
}): OrcaNode {
  const {
    snapshot,
    draft,
    locale,
    knownModels,
    simulatorStage,
    simulatorRisk,
    simulatorAuthor,
    simulatorParallelTasks
  } = params

  return (
    <Stack gap="sm">
      <Card title={pickText(locale, '4-Stage Workflow Quick Guide', '选模型速查：4 个阶段如何配合')}>
        <Stack gap="xs">
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              '1. Plan & Architect: Clarify scope, assign L0-L3 risk, freeze interfaces; L3 plans get a pre-code cross-family blind review in Stage 3.',
              '① 需求与架构：聊清边界、定 L0–L3 分级并冻结接口契约；L3 核心方案编码前先送 ③ 跨家族架构盲审；截图只做一次结构化提取。'
            )}
          </Text>
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              '2. Build & Fix: Split independent modules across isolated worktrees or run #1 with instant 0s quota failover; escalate hard bugs to Review for root-cause first.',
              '② 开发与修复：多模块按独立 worktree 横向并行分流，单任务仅用 #1 遇限流 0 秒秒切；疑难 Bug 1 轮未解先交 ③ 定因防盲猜。'
            )}
          </Text>
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              '3. Review & Gate: Strictly cross-family read-only diff audits; single for L1/L2, parallel dual for L3; reject only on real P0/P1 (downgrade fuzz to P2/known limitations; stop on pass, <=10-round cap, brake after 2 non-converging rounds).',
              '③ 审核与终审：强制跨家族只读查漏洞（含 L3 编码前架构盲审），按风险单审或双审；仅真实可触发 P0/P1 打回（fuzz 降级不阻断；放行即停、按需 ≤10 轮上限、连续 2 轮无收敛硬刹车）。'
            )}
          </Text>
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              '4. Ops & Deploy: Run deployments, long-log compression, and zero-token health scripts; report code defects back to Build without editing core code.',
              '④ 杂活与部署：承接部署、长日志压缩与 0-Token 巡检脚本（升级与重上线走完 ②→③→④，④ 发现缺陷退回 ② 不改核心代码）。'
            )}
          </Text>
        </Stack>
      </Card>

      {renderDispatchSimulatorCard({
        snapshot,
        draft,
        locale,
        knownModels,
        simulatorStage,
        simulatorRisk,
        simulatorAuthor,
        simulatorParallelTasks
      })}

      <Card
        title={pickText(locale, '3 Mandatory Human Gates', '三道人工拍板闸门')}
        description={pickText(
          locale,
          'Regardless of active models, always require explicit user confirmation at these gates',
          '无论切换何种模型，以下节点均需由用户明确确认'
        )}
      >
        <Stack gap="xs">
          <Text size="sm">
            {pickText(locale, '1. Scope & Boundary Sign-Off', '① 需求范围与优先级定界')}
          </Text>
          <Text size="sm">
            {pickText(
              locale,
              '2. Git Push / PR Merge / Production Deploy',
              '② 推送远端 / 发起合并请求 / 变更生产环境'
            )}
          </Text>
          <Text size="sm">
            {pickText(
              locale,
              '3. Real-Device / Real-Environment Final Verification',
              '③ 真机与真实用户体验终验'
            )}
          </Text>
        </Stack>
      </Card>

      <Collapsible
        title={pickText(
          locale,
          'Global Handbook Preview (~/.orca/model-routing.md)',
          '全局规则摘要 (~/.orca/model-routing.md)'
        )}
        defaultOpen={true}
      >
        <CodeView
          code={snapshot.markdownPreview}
          language="markdown"
          label={pickText(locale, 'Global Routing Handbook Markdown', '全局路由规则 Markdown')}
          wrap={true}
          maxHeight="md"
        />
      </Collapsible>

      <Collapsible
        title={pickText(
          locale,
          'Machine Config Preview (~/.orca/model-routing.json)',
          '机器配置文件 (~/.orca/model-routing.json)'
        )}
        defaultOpen={false}
      >
        <CodeView
          code={snapshot.jsonPreview}
          language="json"
          label={pickText(locale, 'Global Routing Config JSON', '全局路由配置 JSON')}
          wrap={true}
          maxHeight="md"
        />
      </Collapsible>
    </Stack>
  )
}
