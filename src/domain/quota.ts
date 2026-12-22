// Pure bilingual multi-provider quota formatting, header summary, and collapsible sync status helpers.
// Zero node:* or storage imports — shared identically by worker, panel, and unit tests.
import { DEFAULT_LOCALE, pickText, type UiLocale } from '../i18n'
import type {
  EnvironmentDiagnostics,
  ProviderQuotaBucket,
  ProviderQuotaInfo,
  ProviderQuotaStatus,
  ProviderQuotaWindow
} from './schema-catalog'

export type QuotaTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type QuotaLocale = UiLocale | 'zh-CN'

export interface HeaderQuotaSummary {
  label: string
  tone: QuotaTone
  totalActive: number
  exhaustedCount: number
  partialExhaustedCount?: number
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

export type AntigravityModelGroupKind = 'claude_gpt' | 'gemini'

export interface ProviderQuotaExhaustionSummary {
  state: 'healthy' | 'partial_exhausted' | 'all_exhausted'
  exhaustedBuckets: ProviderQuotaBucket[]
  healthyBuckets: ProviderQuotaBucket[]
  exhaustedGroupNames: string[]
  /** Exact display target label, e.g. "Antigravity (Claude and GPT models)" or "Codex". */
  targetLabel: string
}

export interface ModelQuotaEvaluation {
  matchedBuckets: ProviderQuotaBucket[]
  remainingPercent: number | null
  usedPercent: number | null
  isExhausted: boolean
  isLow: boolean
  tone: QuotaTone
  bucketScoped: boolean
}

export interface ConfiguredModelQuotaBadge {
  label: string
  tone: QuotaTone
  isExhausted: boolean
  remainingPercent: number | null
}

const EN_MONTH_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
] as const

const EN_MONTH_MAP: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6
}

function isChineseQuotaLocale(locale: QuotaLocale | string | undefined): boolean {
  if (!locale) return false
  const normalized = String(locale).trim().toLowerCase()
  return normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function isBucketExhausted(bucket: ProviderQuotaBucket): boolean {
  return bucket.usedPercent >= 100 || bucket.remainingPercent <= 0
}

function isWindowExhausted(win: ProviderQuotaWindow | null): boolean {
  return win !== null && (win.usedPercent >= 100 || win.remainingPercent <= 0)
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

/**
 * Formats an epoch-ms timestamp in the local timezone using a concrete 24-hour date+time:
 * - ZH same year: `12月28日 07:36`
 * - ZH cross year: `2027年1月2日 07:36`
 * - EN same year: `Dec 28, 07:36`
 * - EN cross year: `2027-01-02 07:36`
 */
export function formatAbsoluteDateTime(
  targetMs: number,
  nowMs: number = Date.now(),
  locale: QuotaLocale = DEFAULT_LOCALE
): string | null {
  if (typeof targetMs !== 'number' || !Number.isFinite(targetMs) || targetMs <= 0) {
    return null
  }
  const refMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now()
  const target = new Date(targetMs)
  const ref = new Date(refMs)
  if (Number.isNaN(target.getTime()) || Number.isNaN(ref.getTime())) {
    return null
  }

  const year = target.getFullYear()
  const month = target.getMonth() + 1
  const day = target.getDate()
  const hh = pad2(target.getHours())
  const mm = pad2(target.getMinutes())
  const sameYear = year === ref.getFullYear()

  if (isChineseQuotaLocale(locale)) {
    return sameYear
      ? `${month}月${day}日 ${hh}:${mm}`
      : `${year}年${month}月${day}日 ${hh}:${mm}`
  }

  if (sameYear) {
    const mmm = EN_MONTH_ABBR[target.getMonth()] ?? String(month)
    return `${mmm} ${day}, ${hh}:${mm}`
  }
  return `${year}-${pad2(month)}-${pad2(day)} ${hh}:${mm}`
}

/**
 * Parses upstream English/ISO reset descriptions into a concrete epoch-ms timestamp when `resetsAt` is missing:
 * (a) Standard ISO / 4-digit-year date strings (via `Date.parse`)
 * (b) English relative countdowns (`"in 4d 22h"`, `"4 days, 23 hours"`, `"5h 12m"`, `"45m"`, `"~6d"`)
 * (c) English weekday/time or month/day strings (`"9:10 PM"`, `"Sun 7:36 AM"`, `"Monday 14:00"`, `"Dec 28, 07:36"`)
 */
export function parseFallbackResetTimestamp(
  resetDescription: string,
  nowMs: number = Date.now()
): number | null {
  if (typeof resetDescription !== 'string') {
    return null
  }
  const raw = resetDescription.replace(/\s+/g, ' ').trim()
  if (!raw) {
    return null
  }
  const refMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now()

  const body = raw
    .replace(
      /^(?:resets?|reset|expires?|expire|recovers?|recover|重置|过期|恢复)(?:\s*[:：]\s*|\s+(?:at|on|in)\s+|\s+)/i,
      ''
    )
    .trim()
  if (!body) {
    return null
  }

  // (a) Standard ISO / year-bearing date string (contains a 4-digit year)
  if (/\b\d{4}\b/.test(body) || /^\d{4}年/.test(body)) {
    const zhYearMatch =
      /^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s+(\d{1,2}):(\d{2}))?$/.exec(body)
    if (zhYearMatch) {
      const y = Number(zhYearMatch[1])
      const m = Number(zhYearMatch[2])
      const d = Number(zhYearMatch[3])
      const hh = zhYearMatch[4] !== undefined ? Number(zhYearMatch[4]) : 0
      const mm = zhYearMatch[5] !== undefined ? Number(zhYearMatch[5]) : 0
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        const dt = new Date(y, m - 1, d, hh, mm, 0, 0)
        if (dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d) {
          return dt.getTime()
        }
      }
      return null
    }
    const parsed = Date.parse(body)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }

  // (b) English relative countdown ("in 4d 22h", "4 days, 23 hours", "5h 12m", "45m", "~6d")
  const countdownCandidate = body
    .replace(/^(?:in\s+|about\s+|approx\.?\s+|~)+/i, '')
    .replace(/\s+(?:left|remaining|from\s+now)$/i, '')
    .trim()
  if (countdownCandidate.length > 0 && !countdownCandidate.includes(':')) {
    const tokenRe =
      /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b/gi
    let match: RegExpExecArray | null
    let deltaMs = 0
    let matchedCount = 0
    while ((match = tokenRe.exec(countdownCandidate)) !== null) {
      const amount = Number.parseFloat(match[1] ?? '')
      const unit = (match[2] ?? '').toLowerCase()
      if (!Number.isFinite(amount) || amount < 0) {
        matchedCount = 0
        break
      }
      matchedCount += 1
      if (unit.startsWith('d')) {
        deltaMs += amount * 86_400_000
      } else if (unit.startsWith('h')) {
        deltaMs += amount * 3_600_000
      } else if (unit.startsWith('m')) {
        deltaMs += amount * 60_000
      } else if (unit.startsWith('s')) {
        deltaMs += amount * 1_000
      }
    }
    if (matchedCount > 0) {
      const leftover = countdownCandidate
        .replace(tokenRe, ' ')
        .replace(/\band\b/gi, ' ')
        .replace(/[\s,·~]+/g, '')
      if (leftover.length === 0 && Number.isFinite(deltaMs) && deltaMs >= 0) {
        return Math.round(refMs + deltaMs)
      }
    }
  }

  // (c) English weekday/time or bare time or month+day (+ optional time)
  const timeCandidate = body.replace(/^(?:at|on)\s+/i, '').trim()
  const now = new Date(refMs)

  // (c1) Optional weekday + 12/24h time ("9:10 PM", "Sun 7:36 AM", "Monday 14:00")
  const weekdayTimeRe =
    /^(?:(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?|r)?|fri(?:day)?|sat(?:urday)?)(?:[,\s]+(?:at\s+)?)?)?(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?$/i
  const wtMatch = weekdayTimeRe.exec(timeCandidate)
  if (wtMatch) {
    const weekdayToken = wtMatch[1]?.toLowerCase()
    const rawHour = Number(wtMatch[2])
    const hasMinutes = wtMatch[3] !== undefined
    const minute = hasMinutes ? Number(wtMatch[3]) : 0
    const ampm = wtMatch[4]?.toLowerCase()

    if ((ampm || hasMinutes) && minute >= 0 && minute <= 59) {
      let hour24: number | null = null
      if (ampm) {
        if (rawHour >= 1 && rawHour <= 12) {
          hour24 = ampm === 'am' ? (rawHour === 12 ? 0 : rawHour) : rawHour === 12 ? 12 : rawHour + 12
        }
      } else if (rawHour >= 0 && rawHour <= 23) {
        hour24 = rawHour
      }

      if (hour24 !== null) {
        if (weekdayToken) {
          const targetDow = WEEKDAY_MAP[weekdayToken]
          if (targetDow !== undefined) {
            const dayOffset = (targetDow - now.getDay() + 7) % 7
            let candidate = new Date(
              now.getFullYear(),
              now.getMonth(),
              now.getDate() + dayOffset,
              hour24,
              minute,
              0,
              0
            )
            if (dayOffset === 0 && candidate.getTime() <= refMs) {
              candidate = new Date(
                now.getFullYear(),
                now.getMonth(),
                now.getDate() + 7,
                hour24,
                minute,
                0,
                0
              )
            }
            return candidate.getTime()
          }
        } else {
          let candidate = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate(),
            hour24,
            minute,
            0,
            0
          )
          if (candidate.getTime() <= refMs) {
            candidate = new Date(
              now.getFullYear(),
              now.getMonth(),
              now.getDate() + 1,
              hour24,
              minute,
              0,
              0
            )
          }
          return candidate.getTime()
        }
      }
    }
  }

  // (c2) Month + day without year (+ optional 12/24h time), e.g. "Dec 28, 07:36" or "Jan 2 7:36 AM"
  const monthDayRe =
    /^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:[,\s]+(?:at\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?)?$/i
  const mdMatch = monthDayRe.exec(timeCandidate)
  if (mdMatch) {
    const monthIdx = EN_MONTH_MAP[mdMatch[1]!.toLowerCase()]
    const day = Number(mdMatch[2])
    const hasHour = mdMatch[3] !== undefined
    const hasMinutes = mdMatch[4] !== undefined
    const ampm = mdMatch[5]?.toLowerCase()

    let hour24 = 0
    let minute = 0
    let validTime = true
    if (hasHour) {
      const rawHour = Number(mdMatch[3])
      minute = hasMinutes ? Number(mdMatch[4]) : 0
      if ((!ampm && !hasMinutes) || minute < 0 || minute > 59) {
        validTime = false
      } else if (ampm) {
        if (rawHour < 1 || rawHour > 12) {
          validTime = false
        } else {
          hour24 = ampm === 'am' ? (rawHour === 12 ? 0 : rawHour) : rawHour === 12 ? 12 : rawHour + 12
        }
      } else if (rawHour < 0 || rawHour > 23) {
        validTime = false
      } else {
        hour24 = rawHour
      }
    }

    if (validTime && monthIdx !== undefined && day >= 1 && day <= 31) {
      let year = now.getFullYear()
      let candidate = new Date(year, monthIdx, day, hour24, minute, 0, 0)
      if (candidate.getMonth() === monthIdx && candidate.getDate() === day) {
        if (candidate.getTime() <= refMs) {
          year += 1
          candidate = new Date(year, monthIdx, day, hour24, minute, 0, 0)
          if (candidate.getMonth() !== monthIdx || candidate.getDate() !== day) {
            return null
          }
        }
        return candidate.getTime()
      }
    }
  }

  return null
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

/**
 * Formats a provider/window/bucket reset or expiry timestamp as a localized concrete date+time.
 * Strictly prefers `resetsAt` epoch ms; falls back to parsing `resetDescription` into a timestamp.
 */
export function formatQuotaResetText(
  resetsAt: number | null,
  resetDescription: string | null,
  nowMs: number = Date.now(),
  locale: QuotaLocale = DEFAULT_LOCALE,
  verb: 'reset' | 'expire' = 'reset'
): string | null {
  const zh = isChineseQuotaLocale(locale)
  let targetMs: number | null = null
  if (typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0) {
    targetMs = resetsAt
  } else if (resetDescription && resetDescription.trim().length > 0) {
    targetMs = parseFallbackResetTimestamp(resetDescription, nowMs)
  }

  if (targetMs !== null) {
    const formatted = formatAbsoluteDateTime(targetMs, nowMs, locale)
    if (formatted) {
      if (verb === 'expire') {
        return zh ? `${formatted} 过期` : `Expires ${formatted}`
      }
      return zh ? `${formatted} 重置` : `Resets ${formatted}`
    }
  }

  if (resetDescription && resetDescription.trim().length > 0) {
    const trimmed = resetDescription.trim()
    if (verb === 'expire') {
      return zh ? `过期：${trimmed}` : `Expires: ${trimmed}`
    }
    return zh ? `重置：${trimmed}` : `Reset: ${trimmed}`
  }

  return null
}

/**
 * Infers which Antigravity model bucket family a target model ID belongs to:
 * - claude / opus / sonnet / haiku / gpt -> 'claude_gpt'
 * - gemini / neon / carbon / helium / hydrogen / orchestrator -> 'gemini'
 */
export function inferAntigravityModelGroupKind(modelId: string): AntigravityModelGroupKind | null {
  const trimmed = modelId.trim().toLowerCase()
  if (!trimmed) return null
  const leaf = trimmed.split('/').pop() ?? trimmed

  const matchSegment = (seg: string): AntigravityModelGroupKind | null => {
    if (/(?:claude|opus|sonnet|haiku|gpt)/i.test(seg)) {
      return 'claude_gpt'
    }
    if (/(?:gemini|neon|carbon|helium|hydrogen|orchestrator)/i.test(seg)) {
      return 'gemini'
    }
    return null
  }

  return matchSegment(leaf) ?? matchSegment(trimmed)
}

/**
 * Filters Antigravity quota buckets strictly to the group matching the target `modelId`.
 */
export function matchAntigravityModelBuckets(
  buckets: readonly ProviderQuotaBucket[],
  modelId: string
): ProviderQuotaBucket[] {
  const kind = inferAntigravityModelGroupKind(modelId)
  if (!kind) {
    return []
  }
  return buckets.filter((bucket) => {
    const haystack = `${bucket.group ?? ''} ${bucket.label}`.toLowerCase()
    if (kind === 'claude_gpt') {
      return /(?:claude|gpt)/i.test(haystack)
    }
    return /gemini/i.test(haystack)
  })
}

/**
 * Summarizes channel-level exhaustion, distinguishing partial model-group exhaustion
 * (e.g. Claude/GPT 100% while Gemini still has 66% left) from full channel exhaustion.
 */
export function summarizeProviderQuotaExhaustion(
  provider: ProviderQuotaInfo
): ProviderQuotaExhaustionSummary {
  if (provider.buckets.length > 0) {
    const exhaustedBuckets = provider.buckets.filter(isBucketExhausted)
    const healthyBuckets = provider.buckets.filter((bucket) => !isBucketExhausted(bucket))
    const exhaustedGroupNames: string[] = []
    const seen = new Set<string>()
    for (const bucket of exhaustedBuckets) {
      const name = (bucket.group?.trim() || bucket.label.trim()).trim()
      if (name && !seen.has(name)) {
        seen.add(name)
        exhaustedGroupNames.push(name)
      }
    }

    if (exhaustedBuckets.length > 0 && healthyBuckets.length > 0) {
      return {
        state: 'partial_exhausted',
        exhaustedBuckets,
        healthyBuckets,
        exhaustedGroupNames,
        targetLabel:
          exhaustedGroupNames.length > 0
            ? `${provider.displayName} (${exhaustedGroupNames.join(', ')})`
            : provider.displayName
      }
    }

    if (exhaustedBuckets.length > 0) {
      return {
        state: 'all_exhausted',
        exhaustedBuckets,
        healthyBuckets: [],
        exhaustedGroupNames,
        targetLabel:
          exhaustedGroupNames.length > 0
            ? `${provider.displayName} (${exhaustedGroupNames.join(', ')})`
            : provider.displayName
      }
    }

    if (provider.status === 'rate_limited') {
      return {
        state: 'all_exhausted',
        exhaustedBuckets: [],
        healthyBuckets,
        exhaustedGroupNames: [],
        targetLabel: provider.displayName
      }
    }

    if (
      provider.providerKey.toLowerCase() !== 'antigravity' &&
      (isWindowExhausted(provider.session) ||
        isWindowExhausted(provider.weekly) ||
        isWindowExhausted(provider.monthly))
    ) {
      return {
        state: 'all_exhausted',
        exhaustedBuckets: [],
        healthyBuckets,
        exhaustedGroupNames: [],
        targetLabel: provider.displayName
      }
    }

    return {
      state: 'healthy',
      exhaustedBuckets: [],
      healthyBuckets,
      exhaustedGroupNames: [],
      targetLabel: provider.displayName
    }
  }

  const windowExhausted =
    isWindowExhausted(provider.session) ||
    isWindowExhausted(provider.weekly) ||
    isWindowExhausted(provider.monthly)
  if (provider.status === 'rate_limited' || windowExhausted) {
    return {
      state: 'all_exhausted',
      exhaustedBuckets: [],
      healthyBuckets: [],
      exhaustedGroupNames: [],
      targetLabel: provider.displayName
    }
  }

  return {
    state: 'healthy',
    exhaustedBuckets: [],
    healthyBuckets: [],
    exhaustedGroupNames: [],
    targetLabel: provider.displayName
  }
}

/**
 * Evaluates quota health for a specific model on a provider.
 * For Antigravity with buckets and a known `modelId`, strictly evaluates ONLY the matching
 * family bucket(s) so one exhausted model group or top-level window never contaminates another.
 */
export function evaluateModelQuota(
  provider: ProviderQuotaInfo,
  modelId?: string | null
): ModelQuotaEvaluation {
  const providerKey = provider.providerKey.trim().toLowerCase()
  if (
    providerKey === 'antigravity' &&
    provider.buckets.length > 0 &&
    typeof modelId === 'string' &&
    modelId.trim().length > 0
  ) {
    const matchedBuckets = matchAntigravityModelBuckets(provider.buckets, modelId)
    if (matchedBuckets.length > 0) {
      const remainingValues = matchedBuckets
        .map((bucket) => bucket.remainingPercent)
        .filter((val) => Number.isFinite(val))
      const usedValues = matchedBuckets
        .map((bucket) => bucket.usedPercent)
        .filter((val) => Number.isFinite(val))
      const remainingPercent = remainingValues.length > 0 ? Math.min(...remainingValues) : null
      const usedPercent = usedValues.length > 0 ? Math.max(...usedValues) : null
      const isExhausted = matchedBuckets.some(isBucketExhausted)
      const isLow = !isExhausted && remainingPercent !== null && remainingPercent < 20
      const tone: QuotaTone = isExhausted
        ? 'danger'
        : remainingPercent !== null
          ? quotaRemainingTone(remainingPercent)
          : 'neutral'
      return {
        matchedBuckets,
        remainingPercent,
        usedPercent,
        isExhausted,
        isLow,
        tone,
        bucketScoped: true
      }
    }
  }

  const remainingValues = collectProviderRemainingPercents(provider)
  const usedValues = collectProviderUsedPercents(provider)
  const remainingPercent = remainingValues.length > 0 ? Math.min(...remainingValues) : null
  const usedPercent = usedValues.length > 0 ? Math.max(...usedValues) : null
  const exhaustion = summarizeProviderQuotaExhaustion(provider)
  const isExhausted = exhaustion.state === 'all_exhausted'
  const isLow =
    !isExhausted &&
    (exhaustion.state === 'partial_exhausted' ||
      (remainingPercent !== null && remainingPercent < 20))
  const tone: QuotaTone = isExhausted
    ? 'danger'
    : exhaustion.state === 'partial_exhausted'
      ? 'warning'
      : remainingPercent !== null
        ? quotaRemainingTone(remainingPercent)
        : providerQuotaStatusTone(provider.status)

  return {
    matchedBuckets: [...provider.buckets],
    remainingPercent,
    usedPercent,
    isExhausted,
    isLow,
    tone,
    bucketScoped: false
  }
}

export function parseHermesQuotaRemainingPercent(summary: string | null | undefined): number | null {
  if (!summary) return null
  const match = /(\d+(?:\.\d+)?)\s*%/.exec(summary)
  if (!match?.[1]) return null
  const num = Number.parseFloat(match[1])
  if (!Number.isFinite(num)) return null
  return Math.min(100, Math.max(0, Math.round(num * 10) / 10))
}

/**
 * Evaluates a compact per-model quota badge strictly for `modelId` with ZERO cross-provider
 * or cross-bucket contagion (e.g. Codex exhaustion never leaks into Antigravity Gemini or OpenCode relays).
 */
export function evaluateConfiguredModelQuota(
  modelId: string,
  diagnostics: Pick<
    EnvironmentDiagnostics,
    'accountQuotas' | 'hermesAccounts' | 'hermesQuotaSummary'
  >,
  locale: UiLocale = DEFAULT_LOCALE
): ConfiguredModelQuotaBadge | null {
  const normalized = modelId.trim().toLowerCase()
  if (!normalized) return null
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length < 2) return null

  const prefix = parts[0]!
  const secondSegment = parts[1]!

  if (prefix === 'hermes') {
    if (secondSegment !== 'google-ai-ultra' || parts.length < 3) {
      return null
    }
    const hasHermesData =
      diagnostics.hermesAccounts.length > 0 || Boolean(diagnostics.hermesQuotaSummary?.trim())
    if (!hasHermesData) {
      return null
    }
    const okAccounts = diagnostics.hermesAccounts.filter((item) => item.status === 'ok').length
    const parsedRemaining = parseHermesQuotaRemainingPercent(diagnostics.hermesQuotaSummary)
    const isExhausted =
      (diagnostics.hermesAccounts.length > 0 && okAccounts === 0) ||
      (parsedRemaining !== null && parsedRemaining <= 0)
    if (isExhausted) {
      return {
        label: pickText(locale, 'Exhausted', '已耗尽'),
        tone: 'danger',
        isExhausted: true,
        remainingPercent: 0
      }
    }
    const hasRateLimited = diagnostics.hermesAccounts.some((item) => item.status === 'rate_limited')
    if (parsedRemaining !== null) {
      const tone: QuotaTone = parsedRemaining < 20 || hasRateLimited ? 'warning' : 'success'
      return {
        label: pickText(
          locale,
          `${formatQuotaPercent(parsedRemaining)} left`,
          `余 ${formatQuotaPercent(parsedRemaining)}`
        ),
        tone,
        isExhausted: false,
        remainingPercent: parsedRemaining
      }
    }
    return {
      label: pickText(locale, 'OK', '可用'),
      tone: hasRateLimited ? 'warning' : 'success',
      isExhausted: false,
      remainingPercent: null
    }
  }

  const providers = diagnostics.accountQuotas?.providers ?? []
  if (providers.length === 0) {
    return null
  }

  let matchedProvider: ProviderQuotaInfo | null = null
  if (prefix === 'opencode' || prefix === 'opencode2') {
    if (secondSegment !== 'opencode-go' && secondSegment !== 'opencodego') {
      return null
    }
    matchedProvider =
      providers.find(
        (provider) =>
          provider.providerKey.trim().toLowerCase().replace(/[-_]/g, '') === 'opencodego'
      ) ?? null
  } else {
    matchedProvider =
      providers.find((provider) => provider.providerKey.trim().toLowerCase() === prefix) ?? null
  }

  if (!matchedProvider) {
    return null
  }
  if (matchedProvider.status === 'unavailable' || matchedProvider.status === 'unconfigured') {
    return null
  }

  const evalRes = evaluateModelQuota(matchedProvider, modelId)
  if (evalRes.isExhausted) {
    return {
      label: pickText(locale, 'Exhausted', '已耗尽'),
      tone: 'danger',
      isExhausted: true,
      remainingPercent: 0
    }
  }
  if (evalRes.remainingPercent !== null) {
    return {
      label: pickText(
        locale,
        `${formatQuotaPercent(evalRes.remainingPercent)} left`,
        `余 ${formatQuotaPercent(evalRes.remainingPercent)}`
      ),
      tone: quotaRemainingTone(evalRes.remainingPercent),
      isExhausted: false,
      remainingPercent: evalRes.remainingPercent
    }
  }
  if (matchedProvider.status === 'ok') {
    return {
      label: pickText(locale, 'Available', '可用'),
      tone: 'success',
      isExhausted: false,
      remainingPercent: null
    }
  }
  return null
}

function collectProviderRemainingPercents(provider: ProviderQuotaInfo): number[] {
  const out: number[] = []
  if (provider.buckets.length > 0 && provider.providerKey.toLowerCase() === 'antigravity') {
    for (const bucket of provider.buckets) {
      if (Number.isFinite(bucket.remainingPercent)) {
        out.push(bucket.remainingPercent)
      }
    }
    return out
  }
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

function collectProviderUsedPercents(provider: ProviderQuotaInfo): number[] {
  const out: number[] = []
  if (provider.buckets.length > 0 && provider.providerKey.toLowerCase() === 'antigravity') {
    for (const bucket of provider.buckets) {
      if (Number.isFinite(bucket.usedPercent)) {
        out.push(bucket.usedPercent)
      }
    }
    return out
  }
  const pushWindow = (w: ProviderQuotaWindow | null) => {
    if (w && Number.isFinite(w.usedPercent)) {
      out.push(w.usedPercent)
    }
  }
  pushWindow(provider.session)
  pushWindow(provider.weekly)
  pushWindow(provider.monthly)
  for (const bucket of provider.buckets) {
    if (Number.isFinite(bucket.usedPercent)) {
      out.push(bucket.usedPercent)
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

function formatProviderTooltipLine(
  provider: ProviderQuotaInfo,
  locale: UiLocale,
  nowMs: number
): string {
  const exhaustion = summarizeProviderQuotaExhaustion(provider)
  const heading =
    exhaustion.state === 'partial_exhausted' && exhaustion.exhaustedGroupNames.length > 0
      ? exhaustion.targetLabel
      : provider.planType
        ? `${provider.displayName} (${provider.planType})`
        : provider.displayName
  const parts: string[] = []

  if (provider.buckets.length > 0) {
    for (const bucket of provider.buckets) {
      const bucketName = bucket.group?.trim() || bucket.label
      const resetSuffix =
        isBucketExhausted(bucket)
          ? formatQuotaResetText(bucket.resetsAt, bucket.resetDescription, nowMs, locale)
          : null
      const basePart = pickText(
        locale,
        `${bucketName} ${formatQuotaPercent(bucket.remainingPercent)} left`,
        `${bucketName} 剩 ${formatQuotaPercent(bucket.remainingPercent)}`
      )
      parts.push(resetSuffix ? `${basePart} (${resetSuffix})` : basePart)
    }
  } else {
    if (provider.session) {
      const tag =
        provider.session.windowMinutes === 300
          ? '5h'
          : provider.session.windowMinutes &&
              provider.session.windowMinutes >= 60 &&
              provider.session.windowMinutes % 60 === 0
            ? `${provider.session.windowMinutes / 60}h`
            : pickText(locale, 'Short', '短期')
      const resetSuffix = isWindowExhausted(provider.session)
        ? formatQuotaResetText(
            provider.session.resetsAt,
            provider.session.resetDescription,
            nowMs,
            locale
          )
        : null
      const basePart = pickText(
        locale,
        `${tag} ${formatQuotaPercent(provider.session.remainingPercent)} left`,
        `${tag} 剩 ${formatQuotaPercent(provider.session.remainingPercent)}`
      )
      parts.push(resetSuffix ? `${basePart} (${resetSuffix})` : basePart)
    }
    if (provider.weekly) {
      const resetSuffix = isWindowExhausted(provider.weekly)
        ? formatQuotaResetText(
            provider.weekly.resetsAt,
            provider.weekly.resetDescription,
            nowMs,
            locale
          )
        : null
      const basePart = pickText(
        locale,
        `7d ${formatQuotaPercent(provider.weekly.remainingPercent)} left`,
        `7d 剩 ${formatQuotaPercent(provider.weekly.remainingPercent)}`
      )
      parts.push(resetSuffix ? `${basePart} (${resetSuffix})` : basePart)
    }
    if (provider.monthly) {
      const resetSuffix = isWindowExhausted(provider.monthly)
        ? formatQuotaResetText(
            provider.monthly.resetsAt,
            provider.monthly.resetDescription,
            nowMs,
            locale
          )
        : null
      const basePart = pickText(
        locale,
        `Monthly ${formatQuotaPercent(provider.monthly.remainingPercent)} left`,
        `月 剩 ${formatQuotaPercent(provider.monthly.remainingPercent)}`
      )
      parts.push(resetSuffix ? `${basePart} (${resetSuffix})` : basePart)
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
  > & { checkedAt?: number },
  locale: UiLocale = DEFAULT_LOCALE,
  nowMs?: number
): HeaderQuotaSummary | null {
  const effectiveNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0
      ? nowMs
      : typeof diagnostics.checkedAt === 'number' &&
          Number.isFinite(diagnostics.checkedAt) &&
          diagnostics.checkedAt > 0
        ? diagnostics.checkedAt
        : Date.now()

  let totalActive = 0
  let exhaustedCount = 0
  let partialExhaustedCount = 0
  let lowCount = 0
  let healthyCount = 0
  const exhaustedNames: string[] = []
  const tooltipLines: string[] = []

  const orcaProviders = diagnostics.accountQuotas?.providers ?? []
  for (const provider of orcaProviders) {
    if (!isProviderActiveForHeader(provider)) {
      continue
    }
    totalActive += 1
    const exhaustion = summarizeProviderQuotaExhaustion(provider)
    const percents = collectProviderRemainingPercents(provider)
    const minRemaining = percents.length > 0 ? Math.min(...percents) : null

    if (exhaustion.state === 'all_exhausted') {
      exhaustedCount += 1
      const displayName = provider.displayName.trim()
      if (displayName) {
        exhaustedNames.push(displayName)
      }
    } else if (exhaustion.state === 'partial_exhausted') {
      partialExhaustedCount += 1
    } else if (minRemaining !== null && minRemaining < 20) {
      lowCount += 1
    } else {
      healthyCount += 1
    }
    tooltipLines.push(formatProviderTooltipLine(provider, locale, effectiveNowMs))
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
      exhaustedNames.push('Hermes')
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
        partialExhaustedCount: 0,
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
    const availableOtherCount = totalActive - exhaustedCount
    const primaryExhaustedName = exhaustedNames[0]?.trim() || ''
    if (availableOtherCount > 0) {
      if (exhaustedCount === 1) {
        label = primaryExhaustedName
          ? pickText(
              locale,
              `● ${primaryExhaustedName} Exhausted · Others OK`,
              `● ${primaryExhaustedName} 耗尽 · 其余可用`
            )
          : pickText(locale, '● 1 Exhausted · Others OK', '● 1 项耗尽 · 其余可用')
      } else {
        label = pickText(
          locale,
          `● ${exhaustedCount} Exhausted · Others OK`,
          `● ${exhaustedCount} 项耗尽 · 其余可用`
        )
      }
    } else if (exhaustedCount === 1) {
      label = primaryExhaustedName
        ? pickText(locale, `● ${primaryExhaustedName} Exhausted`, `● ${primaryExhaustedName} 已耗尽`)
        : pickText(locale, '● 1 Exhausted', '● 1 项已耗尽')
    } else {
      label = pickText(
        locale,
        `● All ${exhaustedCount} Exhausted`,
        `● ${exhaustedCount} 项全部耗尽`
      )
    }
  } else if (partialExhaustedCount > 0) {
    tone = 'warning'
    label = pickText(
      locale,
      `● ${partialExhaustedCount} Partial Limit`,
      `● ${partialExhaustedCount} 项部分耗尽`
    )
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
    partialExhaustedCount,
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
