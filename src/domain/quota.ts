// Pure bilingual multi-provider quota formatting, header summary, and collapsible sync status helpers.
// Zero node:* or storage imports — shared identically by worker, panel, and unit tests.
import { DEFAULT_LOCALE, pickText, type UiLocale } from '../i18n'
import type {
  EnvironmentDiagnostics,
  ProviderQuotaInfo,
  ProviderQuotaStatus,
  ProviderQuotaWindow
} from './schema-catalog'

export type QuotaTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface HeaderQuotaSummary {
  label: string
  tone: QuotaTone
  totalActive: number
  exhaustedCount: number
  lowCount: number
  healthyCount: number
  tooltip: string
}

export interface SyncSectionSummary {
  title: string
  defaultOpen: boolean
  hasIssue: boolean
  syncedCount: number
  totalCount: number
}

/**
 * Remaining quota tone rule:
 * - green (success): >= 30% remaining
 * - amber (warning): 10%..29.9% remaining
 * - red (danger): < 10% remaining (including 0% / 100% used)
 */
export function quotaRemainingTone(remainingPercent: number): 'success' | 'warning' | 'danger' {
  if (!Number.isFinite(remainingPercent) || remainingPercent < 10) {
    return 'danger'
  }
  if (remainingPercent < 30) {
    return 'warning'
  }
  return 'success'
}

export function providerQuotaStatusTone(status: ProviderQuotaStatus): QuotaTone {
  switch (status) {
    case 'ok':
      return 'success'
    case 'rate_limited':
      return 'danger'
    case 'error':
      return 'warning'
    case 'unavailable':
    case 'unconfigured':
      return 'neutral'
  }
}

export function getProviderQuotaStatusLabel(
  status: ProviderQuotaStatus,
  locale: UiLocale = DEFAULT_LOCALE
): string {
  switch (status) {
    case 'ok':
      return pickText(locale, 'OK', '正常')
    case 'rate_limited':
      return pickText(locale, 'Rate Limited', '限流')
    case 'error':
    case 'unavailable':
      return pickText(locale, 'Unavailable', '不可用')
    case 'unconfigured':
      return pickText(locale, 'Not Configured', '未配置')
  }
}

export function formatQuotaPercent(value: number): string {
  if (!Number.isFinite(value)) return '0%'
  const clamped = Math.min(100, Math.max(0, Math.round(value * 10) / 10))
  return Number.isInteger(clamped) ? `${clamped}%` : `${clamped.toFixed(1)}%`
}

export function formatQuotaWindowLabel(
  kind: 'session' | 'weekly' | 'monthly',
  windowMinutes: number | null,
  locale: UiLocale = DEFAULT_LOCALE
): string {
  if (kind === 'session') {
    if (windowMinutes === 300) return pickText(locale, '5h window', '5h 窗口')
    if (windowMinutes && windowMinutes >= 60 && windowMinutes % 60 === 0 && windowMinutes < 1440) {
      const hours = windowMinutes / 60
      return pickText(locale, `${hours}h window`, `${hours}h 窗口`)
    }
    return pickText(locale, 'Short window', '短期窗口')
  }
  if (kind === 'weekly') {
    if (windowMinutes === 10080 || windowMinutes === null) {
      return pickText(locale, 'Weekly (7d)', '周窗口（7d）')
    }
    if (windowMinutes >= 1440 && windowMinutes % 1440 === 0) {
      const days = windowMinutes / 1440
      return pickText(locale, `${days}d window`, `${days}d 窗口`)
    }
    return pickText(locale, 'Weekly window', '周窗口')
  }
  return pickText(locale, 'Monthly window', '月窗口')
}

export function formatRelativeCountdown(
  targetMs: number,
  nowMs: number,
  locale: UiLocale = DEFAULT_LOCALE,
  verb: 'reset' | 'expire' = 'reset'
): string {
  const deltaMs = targetMs - nowMs
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
    return verb === 'expire'
      ? pickText(locale, 'Expiring soon', '即将过期')
      : pickText(locale, 'Resetting soon', '即将重置')
  }
  const MINUTE_MS = 60_000
  const HOUR_MS = 60 * MINUTE_MS
  const DAY_MS = 24 * HOUR_MS
  let span: string
  if (deltaMs >= DAY_MS) {
    const days = Math.floor(deltaMs / DAY_MS)
    const hours = Math.floor((deltaMs % DAY_MS) / HOUR_MS)
    span = hours > 0 ? `${days}d ${hours}h` : `${days}d`
  } else if (deltaMs >= HOUR_MS) {
    const hours = Math.floor(deltaMs / HOUR_MS)
    const mins = Math.floor((deltaMs % HOUR_MS) / MINUTE_MS)
    span = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  } else {
    const mins = Math.max(1, Math.ceil(deltaMs / MINUTE_MS))
    span = `${mins}m`
  }
  if (verb === 'expire') {
    return pickText(locale, `Expires in ${span}`, `${span} 后过期`)
  }
  return pickText(locale, `Resets in ${span}`, `${span} 后重置`)
}

export function formatQuotaResetText(
  resetsAt: number | null,
  resetDescription: string | null,
  nowMs: number,
  locale: UiLocale = DEFAULT_LOCALE
): string | null {
  if (resetDescription && resetDescription.trim().length > 0) {
    return pickText(
      locale,
      `Reset: ${resetDescription.trim()}`,
      `重置：${resetDescription.trim()}`
    )
  }
  if (typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0) {
    return formatRelativeCountdown(resetsAt, nowMs, locale, 'reset')
  }
  return null
}

export function parseHermesQuotaRemainingPercent(summary: string | null | undefined): number | null {
  if (!summary) return null
  const match = /(\d+(?:\.\d+)?)\s*%/.exec(summary)
  if (!match?.[1]) return null
  const num = Number.parseFloat(match[1])
  if (!Number.isFinite(num)) return null
  return Math.min(100, Math.max(0, Math.round(num * 10) / 10))
}

function collectProviderRemainingPercents(provider: ProviderQuotaInfo): number[] {
  const out: number[] = []
  const pushWindow = (w: ProviderQuotaWindow | null) => {
    if (w && Number.isFinite(w.remainingPercent)) {
      out.push(w.remainingPercent)
    }
  }
  pushWindow(provider.session)
  pushWindow(provider.weekly)
  pushWindow(provider.monthly)
  for (const bucket of provider.buckets) {
    if (Number.isFinite(bucket.remainingPercent)) {
      out.push(bucket.remainingPercent)
    }
  }
  return out
}

function isProviderActiveForHeader(provider: ProviderQuotaInfo): boolean {
  if (provider.status === 'ok' || provider.status === 'rate_limited') {
    return true
  }
  return Boolean(
    provider.session ||
      provider.weekly ||
      provider.monthly ||
      provider.buckets.length > 0 ||
      provider.prepaidBalance ||
      provider.planType
  )
}

function formatProviderTooltipLine(provider: ProviderQuotaInfo, locale: UiLocale): string {
  const heading = provider.planType
    ? `${provider.displayName} (${provider.planType})`
    : provider.displayName
  const parts: string[] = []
  if (provider.session) {
    const tag =
      provider.session.windowMinutes === 300
        ? '5h'
        : provider.session.windowMinutes &&
            provider.session.windowMinutes >= 60 &&
            provider.session.windowMinutes % 60 === 0
          ? `${provider.session.windowMinutes / 60}h`
          : pickText(locale, 'Short', '短期')
    parts.push(
      pickText(
        locale,
        `${tag} ${formatQuotaPercent(provider.session.remainingPercent)} left`,
        `${tag} 剩 ${formatQuotaPercent(provider.session.remainingPercent)}`
      )
    )
  }
  if (provider.weekly) {
    parts.push(
      pickText(
        locale,
        `7d ${formatQuotaPercent(provider.weekly.remainingPercent)} left`,
        `7d 剩 ${formatQuotaPercent(provider.weekly.remainingPercent)}`
      )
    )
  }
  if (provider.monthly) {
    parts.push(
      pickText(
        locale,
        `Monthly ${formatQuotaPercent(provider.monthly.remainingPercent)} left`,
        `月 剩 ${formatQuotaPercent(provider.monthly.remainingPercent)}`
      )
    )
  }
  if (parts.length === 0 && provider.buckets.length > 0) {
    for (const bucket of provider.buckets.slice(0, 2)) {
      parts.push(
        pickText(
          locale,
          `${bucket.label} ${formatQuotaPercent(bucket.remainingPercent)} left`,
          `${bucket.label} 剩 ${formatQuotaPercent(bucket.remainingPercent)}`
        )
      )
    }
  }
  if (provider.prepaidBalance) {
    parts.push(pickText(locale, `Balance ${provider.prepaidBalance}`, `余额 ${provider.prepaidBalance}`))
  }
  if (parts.length === 0) {
    parts.push(getProviderQuotaStatusLabel(provider.status, locale))
  }
  const sep = locale === 'zh' ? '：' : ': '
  return `• ${heading}${sep}${parts.join(' · ')}`
}

/**
 * Computes the compact header quota pill summarizing ALL active discovered providers
 * (auto-discovered Orca providers + optional local Hermes pool).
 */
export function computeHeaderQuotaSummary(
  diagnostics: Pick<
    EnvironmentDiagnostics,
    'accountQuotas' | 'hermesAccounts' | 'hermesPoolSummary' | 'hermesQuotaSummary'
  >,
  locale: UiLocale = DEFAULT_LOCALE
): HeaderQuotaSummary | null {
  let totalActive = 0
  let exhaustedCount = 0
  let lowCount = 0
  let healthyCount = 0
  const tooltipLines: string[] = []

  const orcaProviders = diagnostics.accountQuotas?.providers ?? []
  for (const provider of orcaProviders) {
    if (!isProviderActiveForHeader(provider)) {
      continue
    }
    totalActive += 1
    const percents = collectProviderRemainingPercents(provider)
    const minRemaining = percents.length > 0 ? Math.min(...percents) : null
    const isExhausted =
      (minRemaining !== null && minRemaining <= 0) || provider.status === 'rate_limited'
    const isLow = !isExhausted && minRemaining !== null && minRemaining < 20

    if (isExhausted) {
      exhaustedCount += 1
    } else if (isLow) {
      lowCount += 1
    } else {
      healthyCount += 1
    }
    tooltipLines.push(formatProviderTooltipLine(provider, locale))
  }

  const hasHermes =
    diagnostics.hermesAccounts.length > 0 || Boolean(diagnostics.hermesQuotaSummary?.trim())
  if (hasHermes) {
    totalActive += 1
    const okAccounts = diagnostics.hermesAccounts.filter((item) => item.status === 'ok').length
    const parsedRemaining = parseHermesQuotaRemainingPercent(diagnostics.hermesQuotaSummary)
    const isExhausted =
      (diagnostics.hermesAccounts.length > 0 && okAccounts === 0) ||
      (parsedRemaining !== null && parsedRemaining <= 0)
    const isLow =
      !isExhausted &&
      ((parsedRemaining !== null && parsedRemaining < 20) ||
        diagnostics.hermesAccounts.some((item) => item.status === 'rate_limited'))

    if (isExhausted) {
      exhaustedCount += 1
    } else if (isLow) {
      lowCount += 1
    } else {
      healthyCount += 1
    }

    const hermesParts: string[] = []
    if (diagnostics.hermesPoolSummary) {
      hermesParts.push(diagnostics.hermesPoolSummary)
    }
    if (parsedRemaining !== null) {
      hermesParts.push(
        pickText(
          locale,
          `${formatQuotaPercent(parsedRemaining)} left`,
          `当月剩 ${formatQuotaPercent(parsedRemaining)}`
        )
      )
    } else if (diagnostics.hermesQuotaSummary) {
      hermesParts.push(diagnostics.hermesQuotaSummary)
    }
    tooltipLines.push(
      pickText(
        locale,
        `• Hermes: ${hermesParts.join(' · ') || 'Configured'}`,
        `• Hermes：${hermesParts.join(' · ') || '已配置'}`
      )
    )
  }

  if (totalActive === 0) {
    if (diagnostics.accountQuotas?.fetchState === 'unavailable') {
      return {
        label: pickText(locale, '● Quota N/A', '● 额度未获取'),
        tone: 'neutral',
        totalActive: 0,
        exhaustedCount: 0,
        lowCount: 0,
        healthyCount: 0,
        tooltip: pickText(
          locale,
          'Could not read local provider quotas — click to open Status tab',
          '未获取到本地渠道额度，点击前往「状态与检测」查看'
        )
      }
    }
    return null
  }

  let tone: QuotaTone
  let label: string
  if (exhaustedCount > 0) {
    tone = 'danger'
    label = pickText(locale, `● ${exhaustedCount} Exhausted`, `● ${exhaustedCount} 项耗尽`)
  } else if (lowCount > 0) {
    tone = 'warning'
    label = pickText(locale, `● ${lowCount} Low`, `● ${lowCount} 项低额`)
  } else {
    tone = 'success'
    label = pickText(locale, `● ${totalActive} Quotas OK`, `● 额度 ${totalActive} 正常`)
  }

  const headerLine = pickText(
    locale,
    'Provider Quotas Overview (click for details)',
    '全渠道额度总览（点击查看详情）'
  )
  return {
    label,
    tone,
    totalActive,
    exhaustedCount,
    lowCount,
    healthyCount,
    tooltip: [headerLine, ...tooltipLines].join('\n')
  }
}

/**
 * Computes title and defaultOpen state for the collapsible Global Sync Files section:
 * - defaultOpen = false when all targets are cleanly synced (or clean local_only)
 * - defaultOpen = true automatically whenever any target is out-of-sync, missing, corrupted, or failed
 */
export function computeSyncSectionSummary(
  diagnostics: Pick<EnvironmentDiagnostics, 'syncState' | 'configBlockedReason' | 'syncTargets'>,
  locale: UiLocale = DEFAULT_LOCALE
): SyncSectionSummary {
  const targets = diagnostics.syncTargets
  const totalCount = targets.length
  const syncedCount = targets.filter((target) => target.synced).length
  const isCorrupted =
    diagnostics.syncState === 'corrupted' ||
    Boolean(diagnostics.configBlockedReason && diagnostics.configBlockedReason.trim().length > 0)

  const requiredTargets = targets.filter((target) => target.required)
  const isLocalOnlyClean =
    diagnostics.syncState === 'local_only' &&
    !isCorrupted &&
    requiredTargets.length > 0 &&
    requiredTargets.every((target) => target.synced)

  if (isLocalOnlyClean) {
    return {
      title: pickText(
        locale,
        `Global Sync Files (Local Only · ${requiredTargets.length}/${requiredTargets.length} synced)`,
        `全局同步文件状态（仅本地 · ${requiredTargets.length}/${requiredTargets.length} 已同步）`
      ),
      defaultOpen: false,
      hasIssue: false,
      syncedCount: requiredTargets.length,
      totalCount: requiredTargets.length
    }
  }

  const hasIssue =
    isCorrupted ||
    diagnostics.syncState === 'partial_failure' ||
    diagnostics.syncState === 'stale_rules' ||
    diagnostics.syncState === 'uninitialized' ||
    totalCount === 0 ||
    syncedCount < totalCount

  if (!hasIssue) {
    return {
      title: pickText(
        locale,
        `Global Sync Files (${syncedCount}/${totalCount} synced)`,
        `全局同步文件状态（${syncedCount}/${totalCount} 已同步）`
      ),
      defaultOpen: false,
      hasIssue: false,
      syncedCount,
      totalCount
    }
  }

  return {
    title:
      totalCount > 0
        ? pickText(
            locale,
            `Global Sync Files (Attention Needed · ${syncedCount}/${totalCount})`,
            `全局同步文件状态（存在异常 · ${syncedCount}/${totalCount}）`
          )
        : pickText(
            locale,
            'Global Sync Files (Attention Needed)',
            '全局同步文件状态（存在异常）'
          ),
    defaultOpen: true,
    hasIssue: true,
    syncedCount,
    totalCount
  }
}
