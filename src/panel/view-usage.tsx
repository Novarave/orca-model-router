// Bilingual EN/ZH Token Usage & Official API Cost analytics tab (v2.5.0).
// Pure Orca declarative components — theme-adaptive (zero hardcoded colors), zero node:* imports.
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  type OrcaNode,
  RelativeTime,
  Row,
  Separator,
  Stack,
  Text
} from 'orca'
import { pickText, type UiLocale } from '../types'
import { formatTokenCount, formatUsd } from '../usage/pricing'
import {
  USAGE_RANGE_ORDER,
  type ModelPricePerM,
  type UsageModelBreakdown,
  type UsageProjectSummary,
  type UsageRangeId,
  type UsageSnapshot
} from '../usage/types'
import { handleUsageRangeChange, loadUsageSnapshot } from './actions-helpers'

const USAGE_RANGE_LABELS: Record<UiLocale, Record<UsageRangeId, string>> = {
  en: { '1d': '1D', '3d': '3D', '7d': '7D', '30d': '1M', '365d': '1Y' },
  zh: { '1d': '1天', '3d': '3天', '7d': '1周', '30d': '1月', '365d': '1年' }
}

function formatPercent(pct: number | null | undefined): string {
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0) return '0%'
  if (pct < 0.1) return '<0.1%'
  if (pct >= 10) return `${Math.round(pct)}%`
  return `${pct.toFixed(1)}%`
}

function formatUnitPrice(price: ModelPricePerM | null, locale: UiLocale): string {
  if (!price) return pickText(locale, 'Unpriced', '未定价')
  const fmt = (v: number): string => (v < 0.1 ? v.toFixed(3) : v < 1 ? v.toFixed(2) : String(v))
  return pickText(
    locale,
    `$${fmt(price.input)}/$${fmt(price.output)} per 1M`,
    `单价 $${fmt(price.input)}/$${fmt(price.output)} /百万`
  )
}

function renderShareBar(pct: number): string {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0))
  const filled = Math.max(clamped > 0 ? 1 : 0, Math.round(clamped / 12.5))
  return `${'█'.repeat(filled)}${'░'.repeat(8 - filled)}`
}

function renderModelLine(
  item: UsageModelBreakdown,
  locale: UiLocale,
  keyPrefix: string
): OrcaNode {
  const shareText = formatPercent(item.sharePercent)
  const costText = item.estimatedCostUsd !== null ? formatUsd(item.estimatedCostUsd) : pickText(locale, 'Unpriced', '未定价')
  const detailLine = pickText(
    locale,
    `In ${formatTokenCount(item.inputTokens)} · Out ${formatTokenCount(item.outputTokens)} · Cache ${formatTokenCount(item.cacheReadTokens)} (${formatPercent(item.cacheHitRate)}) · ${formatUnitPrice(item.unitPrice, locale)}`,
    `输入 ${formatTokenCount(item.inputTokens)} · 输出 ${formatTokenCount(item.outputTokens)} · 缓存 ${formatTokenCount(item.cacheReadTokens)}（命中 ${formatPercent(item.cacheHitRate)}）· ${formatUnitPrice(item.unitPrice, locale)}`
  )
  return (
    <Stack key={`${keyPrefix}-${item.model}-${item.unitPrice ? 'p' : 'u'}`} gap="none">
      <Row justify="between" align="center" gap="xs">
        <Box grow={true} minWidth={0}>
          <Text size="xs" weight="medium">
            {`${item.model} · ${shareText}`}
          </Text>
        </Box>
        <Box shrink={false} align="end">
          <Text size="xs" weight="semibold">
            {`${formatTokenCount(item.totalTokens)} · ${costText}`}
          </Text>
        </Box>
      </Row>
      <Row justify="between" align="center" gap="xs">
        <Box grow={true} minWidth={0}>
          <Text size="xs" muted={true}>
            {detailLine}
          </Text>
        </Box>
        <Box shrink={false} align="end">
          <Text size="xs" muted={true}>
            {renderShareBar(item.sharePercent)}
          </Text>
        </Box>
      </Row>
    </Stack>
  )
}

function renderProjectSection(project: UsageProjectSummary, locale: UiLocale, idx: number): OrcaNode {
  const projCost =
    project.estimatedCostUsd !== null
      ? formatUsd(project.estimatedCostUsd)
      : pickText(locale, 'Unpriced', '未定价')
  const projSummary = pickText(
    locale,
    `${project.models.length} model(s) · ${formatTokenCount(project.totalTokens)} tokens (${formatPercent(project.sharePercent)}) · Cache ${formatPercent(project.cacheHitRate)}`,
    `${project.models.length} 个模型 · ${formatTokenCount(project.totalTokens)} Token（占 ${formatPercent(project.sharePercent)}）· 缓存命中 ${formatPercent(project.cacheHitRate)}`
  )

  return (
    <Stack key={`proj-${project.projectKey}`} gap="xs">
      {idx > 0 ? <Separator /> : null}
      <Row justify="between" align="center" gap="xs">
        <Box grow={true} minWidth={0}>
          <Text size="sm" weight="semibold">
            {project.projectName}
          </Text>
        </Box>
        <Box shrink={false} align="end">
          <Badge tone={project.estimatedCostUsd !== null ? 'accent' : 'neutral'}>
            {projCost}
          </Badge>
        </Box>
      </Row>
      <Text size="xs" muted={true}>
        {projSummary}
      </Text>
      <Stack gap="xs">
        {project.models.map((m) => renderModelLine(m, locale, `proj-${project.projectKey}`))}
      </Stack>
    </Stack>
  )
}

export function renderUsageTab(params: {
  snapshot: UsageSnapshot | null
  range: UsageRangeId
  loading: boolean
  error: string | null
  locale: UiLocale
}): OrcaNode {
  const { snapshot, range, loading, error, locale } = params

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap={true}>
        <Row gap="xs" align="center" wrap={true}>
          {USAGE_RANGE_ORDER.map((r) => (
            <Button
              key={`usage-range-${r}`}
              size="xs"
              variant={range === r ? 'solid' : 'ghost'}
              tone={range === r ? 'accent' : 'neutral'}
              disabled={loading}
              onPress={() => handleUsageRangeChange(r)}
            >
              {USAGE_RANGE_LABELS[locale][r]}
            </Button>
          ))}
        </Row>
        <Row gap="xs" align="center">
          {snapshot ? <RelativeTime at={snapshot.generatedAt} format="short" muted={true} /> : null}
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={loading}
            tooltip={pickText(locale, 'Refresh token usage', '刷新用量统计')}
            onPress={() => void loadUsageSnapshot({ range, forceRefresh: true })}
          >
            {pickText(locale, 'Refresh', '刷新')}
          </Button>
        </Row>
      </Row>

      {error ? (
        <Callout tone="danger" title={pickText(locale, 'Failed to read usage logs', '读取用量日志失败')}>
          <Text size="xs">{error}</Text>
        </Callout>
      ) : null}

      {!snapshot ? (
        <Callout tone="neutral" title={pickText(locale, 'Scanning local token logs…', '正在读取本地 Token 日志…')}>
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              'Read-only scan across Antigravity, Codex, OpenCode, Grok, and Claude Code.',
              '仅只读统计 Antigravity、Codex、OpenCode、Grok 与 Claude Code 的本地 Token 与缓存数据。'
            )}
          </Text>
        </Callout>
      ) : (
        <Stack gap="sm">
          <Card
            title={pickText(locale, 'Estimated API Cost', '官方 API 估算总花费')}
            description={pickText(
              locale,
              `${USAGE_RANGE_LABELS.en[snapshot.range]} · ${snapshot.totals.projectCount} project(s) · ${snapshot.totals.modelCount} model(s)`,
              `近 ${USAGE_RANGE_LABELS.zh[snapshot.range]} · ${snapshot.totals.projectCount} 个项目 · ${snapshot.totals.modelCount} 个模型`
            )}
          >
            <Stack gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Text size="md" weight="semibold">
                  {snapshot.totals.estimatedCostUsd !== null
                    ? formatUsd(snapshot.totals.estimatedCostUsd)
                    : pickText(locale, 'No priced usage', '暂无可计价用量')}
                </Text>
                <Badge tone="neutral">
                  {`${formatTokenCount(snapshot.totals.totalTokens)} tok`}
                </Badge>
              </Row>
              <Text size="xs" muted={true}>
                {pickText(
                  locale,
                  `In ${formatTokenCount(snapshot.totals.inputTokens)} · Out ${formatTokenCount(snapshot.totals.outputTokens)} · Cache read ${formatTokenCount(snapshot.totals.cacheReadTokens)} (${formatPercent(snapshot.totals.cacheHitRate)} hit) · Cache write ${formatTokenCount(snapshot.totals.cacheWriteTokens)}`,
                  `输入 ${formatTokenCount(snapshot.totals.inputTokens)} · 输出 ${formatTokenCount(snapshot.totals.outputTokens)} · 缓存读取 ${formatTokenCount(snapshot.totals.cacheReadTokens)}（命中率 ${formatPercent(snapshot.totals.cacheHitRate)}）· 缓存写入 ${formatTokenCount(snapshot.totals.cacheWriteTokens)}`
                )}
              </Text>
              {snapshot.totals.unpricedTokens > 0 ? (
                <Text size="xs" muted={true}>
                  {pickText(
                    locale,
                    `Note: ${formatTokenCount(snapshot.totals.unpricedTokens)} token(s) from unpriced/local models excluded from USD total.`,
                    `说明：有 ${formatTokenCount(snapshot.totals.unpricedTokens)} Token 来自未定价/本地模型，未计入美元总价。`
                  )}
                </Text>
              ) : null}
            </Stack>
          </Card>

          {snapshot.models.length === 0 ? (
            <Text size="xs" muted={true}>
              {pickText(
                locale,
                'No token usage recorded in this time range.',
                '当前时间范围内没有记录到 Token 用量。'
              )}
            </Text>
          ) : (
            <Stack gap="sm">
              <Stack gap="xs">
                <Separator />
                <Text size="xs" weight="semibold" muted={true}>
                  {pickText(
                    locale,
                    `By Model (${snapshot.models.length})`,
                    `按模型汇总（${snapshot.models.length}）`
                  )}
                </Text>
                <Stack gap="xs">
                  {snapshot.models.slice(0, 12).map((m) => renderModelLine(m, locale, 'overall'))}
                </Stack>
              </Stack>

              <Stack gap="xs">
                <Separator />
                <Text size="xs" weight="semibold" muted={true}>
                  {pickText(
                    locale,
                    `By Project (${snapshot.projects.length})`,
                    `按项目明细（${snapshot.projects.length}）`
                  )}
                </Text>
                <Stack gap="sm">
                  {snapshot.projects.slice(0, 8).map((p, idx) => renderProjectSection(p, locale, idx))}
                </Stack>
                {snapshot.projects.length > 8 ? (
                  <Collapsible
                    title={pickText(
                      locale,
                      `More projects (${snapshot.projects.length - 8})`,
                      `更多项目（${snapshot.projects.length - 8}）`
                    )}
                    defaultOpen={false}
                  >
                    <Stack gap="sm">
                      {snapshot.projects.slice(8).map((p, idx) => renderProjectSection(p, locale, idx))}
                    </Stack>
                  </Collapsible>
                ) : null}
              </Stack>

              <Text size="xs" muted={true}>
                {pickText(
                  locale,
                  `Sources: ${snapshot.sourcesScanned.join(', ') || 'none'} · Estimates use official public API list prices (USD/1M tokens); only timestamps, model IDs, project names, and token counts are retained.`,
                  `数据来源：${snapshot.sourcesScanned.join('、') || '无'} · 按各厂商官方公开 API 单价估算（美元/百万 Token）；仅提取时间、项目名、模型与 Token 数值，不保存或外发任何正文。`
                )}
              </Text>
            </Stack>
          )}
        </Stack>
      )}
    </Stack>
  )
}
