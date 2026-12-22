// Sanitized read-only multi-provider quota discovery via `orca account list --json`.
// Strictly strips/ignores all emails, account IDs, tokens, API keys, cookies, subjects,
// authProvenance, credential paths, and raw error strings.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  DEFAULT_LOCALE,
  STAGE_ORDER,
  getProviderQuotaStatusLabel,
  pickText,
  type OrcaAccountQuotaFetchState,
  type OrcaAccountQuotaSnapshot,
  type ProviderQuotaBucket,
  type ProviderQuotaInfo,
  type ProviderQuotaStatus,
  type ProviderQuotaWindow,
  type RoutingConfig,
  type UiLocale
} from '../types'
import { isAutomatedTestRuntime, isPluginCheckEnvironment, isRecord } from './fs-safe'
import { createSingleFlightCache, findOrcaCliBinary } from './probes-cli'

const execFileAsync = promisify(execFile)

export const ACCOUNT_QUOTA_CACHE_TTL_MS = 60_000
export const ACCOUNT_QUOTA_TIMEOUT_MS = 7_000
export const MAX_ACCOUNT_QUOTA_PROVIDERS = 24
export const MAX_BUCKETS_PER_PROVIDER = 12

const PROVIDER_KEY_RE = /^[A-Za-z0-9._-]{1,48}$/
const NON_PROVIDER_KEY_SUFFIX_RE = /(?:Target|Accounts|Reads|Configured)$/
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const TOKEN_RE = new RegExp(
  '\\b(?:' +
    ['sk', '[A-Za-z0-9_-]{6,}'].join('-') +
    '|' +
    ['ghp', '[A-Za-z0-9]{8,}'].join('_') +
    '|' +
    ['gho', '[A-Za-z0-9]{8,}'].join('_') +
    '|ya29\\.[A-Za-z0-9._-]+|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}|Bearer\\s+\\S+)\\b',
  'gi'
)
const SECRET_KV_RE =
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|cookie|password|secret|session[_-]?token|account[_-]?id|providerAccountId|subject|authProvenance)\s*[:=]\s*\S+/gi
const FILE_PATH_RE =
  /(?:\/(?:Users|home|var|tmp|opt|etc|Applications|Library)\/[^\s,)]+|[A-Za-z]:\\[^\s,)]+)/g
const SAFE_PLAN_RE = /^[A-Za-z0-9][A-Za-z0-9 +._-]{0,23}$/
const SAFE_RESET_DESC_RE = /^[A-Za-z0-9\u4e00-\u9fff :.,()~+-]{1,40}$/
const SAFE_PREPAID_STR_RE = /^[$¥€£]?\s*\d+(?:\.\d{1,2})?(?:\s*(?:USD|CNY|RMB|EUR|JPY|GBP))?$/i
const SAFE_CURRENCY_RE = /^(?:USD|CNY|RMB|EUR|JPY|GBP|\$|¥|€|£)$/i

const KNOWN_PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude',
  gemini: 'Gemini',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  grok: 'Grok',
  cursor: 'Cursor',
  copilot: 'Copilot',
  zcode: 'ZCode',
  muse: 'Muse',
  deepseek: 'DeepSeek',
  opencodego: 'OpenCode Go',
  'opencode-go': 'OpenCode Go'
}

const PROVIDER_SORT_PRIORITY: Readonly<Record<string, number>> = {
  codex: 0,
  antigravity: 1,
  claude: 2,
  gemini: 3
}

const PLAN_LABELS: Readonly<Record<string, string>> = {
  plus: 'Plus',
  pro: 'Pro',
  max: 'Max',
  ultra: 'Ultra',
  team: 'Team',
  enterprise: 'Enterprise',
  free: 'Free',
  go: 'Go',
  business: 'Business'
}

interface ParsedAccountEntry {
  info: ProviderQuotaInfo
  rawStatus: string
  hasQuotaData: boolean
  normalizedAliases: readonly string[]
}

interface CachedAccountQuotaProbe {
  fetchState: OrcaAccountQuotaFetchState
  entries: ParsedAccountEntry[]
  checkedAt: number | null
}

let customAccountQuotaRunnerForTest: (() => Promise<string>) | null = null

function containsSensitivePattern(text: string): boolean {
  EMAIL_RE.lastIndex = 0
  UUID_RE.lastIndex = 0
  TOKEN_RE.lastIndex = 0
  SECRET_KV_RE.lastIndex = 0
  FILE_PATH_RE.lastIndex = 0
  return (
    EMAIL_RE.test(text) ||
    UUID_RE.test(text) ||
    TOKEN_RE.test(text) ||
    SECRET_KV_RE.test(text) ||
    FILE_PATH_RE.test(text) ||
    text.includes('://')
  )
}

function sanitizeShortLabel(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(UUID_RE, ' ')
    .replace(TOKEN_RE, ' ')
    .replace(SECRET_KV_RE, ' ')
    .replace(FILE_PATH_RE, ' ')
    .replace(/\b(?:id|sub)\s*[:=]\s*[^\s,)]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function sanitizePlanType(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 24) return null
  if (containsSensitivePattern(trimmed)) return null
  if (!SAFE_PLAN_RE.test(trimmed)) return null
  const lower = trimmed.toLowerCase()
  const known = PLAN_LABELS[lower]
  if (known) return known
  return trimmed
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function sanitizeResetDescription(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.replace(/\s+/g, ' ').trim()
  if (!trimmed || trimmed.length > 40) return null
  if (containsSensitivePattern(trimmed)) return null
  if (!SAFE_RESET_DESC_RE.test(trimmed)) return null
  return trimmed
}

function sanitizePrepaidBalance(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return String(Math.round(raw * 100) / 100)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length > 0 && trimmed.length <= 24 && SAFE_PREPAID_STR_RE.test(trimmed)) {
      return trimmed
    }
    return null
  }
  if (isRecord(raw)) {
    const amount =
      typeof raw.amount === 'number'
        ? raw.amount
        : typeof raw.balance === 'number'
          ? raw.balance
          : typeof raw.remaining === 'number'
            ? raw.remaining
            : null
    if (amount === null || !Number.isFinite(amount) || amount < 0) {
      return null
    }
    const formatted = (Math.round(amount * 100) / 100).toFixed(2)
    const currencyRaw = typeof raw.currency === 'string' ? raw.currency.trim() : ''
    if (currencyRaw && SAFE_CURRENCY_RE.test(currencyRaw)) {
      const upper = currencyRaw.toUpperCase()
      if (upper === 'USD' || currencyRaw === '$') return `$${formatted}`
      if (upper === 'CNY' || upper === 'RMB' || currencyRaw === '¥') return `¥${formatted}`
      if (upper === 'EUR' || currencyRaw === '€') return `€${formatted}`
      if (upper === 'GBP' || currencyRaw === '£') return `£${formatted}`
      return `${formatted} ${upper}`
    }
    return formatted
  }
  return null
}

function parsePositiveEpochMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw)
  }
  return null
}

function parseQuotaWindow(raw: unknown): ProviderQuotaWindow | null {
  if (!isRecord(raw)) return null
  if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) {
    return null
  }
  const usedPercent = Math.round(Math.min(100, Math.max(0, raw.usedPercent)) * 10) / 10
  const remainingPercent = Math.round(Math.min(100, Math.max(0, 100 - usedPercent)) * 10) / 10
  const windowMinutes =
    typeof raw.windowMinutes === 'number' &&
    Number.isFinite(raw.windowMinutes) &&
    raw.windowMinutes > 0 &&
    raw.windowMinutes <= 525600
      ? Math.round(raw.windowMinutes)
      : null
  const resetsAt = parsePositiveEpochMs(raw.resetsAt)
  const resetDescription = sanitizeResetDescription(raw.resetDescription)
  return {
    usedPercent,
    remainingPercent,
    windowMinutes,
    resetsAt,
    resetDescription
  }
}

function formatBucketGroup(rawGroup: string, locale: UiLocale): string {
  const lower = rawGroup.toLowerCase()
  if (locale === 'zh') {
    if (lower === 'gemini models') return 'Gemini 模型'
    if (lower === 'claude and gpt models') return 'Claude / GPT 模型'
    if (lower === 'claude models') return 'Claude 模型'
    if (lower === 'gpt models') return 'GPT 模型'
  }
  return rawGroup
}

function inferBucketWindowTag(
  windowMinutes: number | null,
  windowName: string | null,
  locale: UiLocale
): string | null {
  if (windowMinutes === 300 || (windowName && /five\s*hour|5h/i.test(windowName))) {
    return '5h'
  }
  if (windowMinutes === 10080 || (windowName && /weekly|7d/i.test(windowName))) {
    return pickText(locale, '7d', '周限')
  }
  if (
    (windowMinutes !== null && windowMinutes >= 40000) ||
    (windowName && /monthly|30d/i.test(windowName))
  ) {
    return pickText(locale, '30d', '月限')
  }
  if (windowMinutes !== null && windowMinutes >= 60 && windowMinutes % 60 === 0) {
    return `${windowMinutes / 60}h`
  }
  return null
}

function parseQuotaBuckets(raw: unknown, locale: UiLocale): ProviderQuotaBucket[] {
  if (!Array.isArray(raw)) return []
  const out: ProviderQuotaBucket[] = []
  for (const item of raw) {
    if (out.length >= MAX_BUCKETS_PER_PROVIDER) break
    if (!isRecord(item)) continue
    const win = parseQuotaWindow(item)
    if (!win) continue

    const group = sanitizeShortLabel(item.group, 36)
    const windowName = sanitizeShortLabel(item.windowName, 36)
    const name = sanitizeShortLabel(item.name, 48)
    const windowTag = inferBucketWindowTag(win.windowMinutes, windowName, locale)

    let label: string
    if (group) {
      const groupLabel = formatBucketGroup(group, locale)
      label = windowTag && !groupLabel.includes(windowTag) ? `${groupLabel} · ${windowTag}` : groupLabel
    } else if (name) {
      label = windowTag && !name.includes(windowTag) ? `${name} · ${windowTag}` : name
    } else {
      const base = pickText(locale, `Model Pool #${out.length + 1}`, `模型池 #${out.length + 1}`)
      label = windowTag ? `${base} · ${windowTag}` : base
    }

    out.push({
      label,
      group,
      windowName,
      usedPercent: win.usedPercent,
      remainingPercent: win.remainingPercent,
      windowMinutes: win.windowMinutes,
      resetsAt: win.resetsAt,
      resetDescription: win.resetDescription
    })
  }
  return out
}

export function formatProviderDisplayName(providerKey: string, rawProvider?: unknown): string {
  const keyLower = providerKey.trim().toLowerCase()
  if (KNOWN_PROVIDER_DISPLAY_NAMES[keyLower]) {
    return KNOWN_PROVIDER_DISPLAY_NAMES[keyLower]!
  }
  if (typeof rawProvider === 'string') {
    const provLower = rawProvider.trim().toLowerCase()
    if (KNOWN_PROVIDER_DISPLAY_NAMES[provLower]) {
      return KNOWN_PROVIDER_DISPLAY_NAMES[provLower]!
    }
  }
  const spaced = providerKey
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' ')
    .trim()
  const words = spaced
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase()
      if (lower === 'ai' || lower === 'gpt' || lower === 'glm' || lower === 'llm') {
        return lower.toUpperCase()
      }
      return word.charAt(0).toUpperCase() + word.slice(1)
    })
  const formatted = sanitizeShortLabel(words.join(' '), 32)
  return formatted ?? 'Unknown'
}

function isRateLimitProviderRecord(key: string, value: unknown): value is Record<string, unknown> {
  if (!PROVIDER_KEY_RE.test(key) || NON_PROVIDER_KEY_SUFFIX_RE.test(key)) {
    return false
  }
  if (!isRecord(value)) {
    return false
  }
  return (
    typeof value.status === 'string' ||
    typeof value.provider === 'string' ||
    value.session !== undefined ||
    value.weekly !== undefined ||
    value.monthly !== undefined ||
    Array.isArray(value.buckets) ||
    value.prepaidBalance !== undefined ||
    value.planType !== undefined
  )
}

function classifyProviderStatus(
  rawStatus: string,
  hasQuotaData: boolean,
  anyExhausted: boolean
): ProviderQuotaStatus {
  if (rawStatus === 'rate_limited' || rawStatus === 'exhausted') {
    return 'rate_limited'
  }
  if (rawStatus === 'ok') {
    return anyExhausted ? 'rate_limited' : 'ok'
  }
  if (rawStatus === 'error') {
    if (anyExhausted) return 'rate_limited'
    if (hasQuotaData) return 'ok'
    return 'error'
  }
  if (rawStatus === 'unavailable') {
    if (hasQuotaData) {
      return anyExhausted ? 'rate_limited' : 'ok'
    }
    return 'unavailable'
  }
  if (hasQuotaData) {
    return anyExhausted ? 'rate_limited' : 'ok'
  }
  return 'unconfigured'
}

function buildProviderAliases(providerKey: string, rawProvider: unknown): string[] {
  const aliases = new Set<string>()
  const add = (val: string) => {
    const clean = val.trim().toLowerCase()
    if (!clean) return
    aliases.add(clean)
    aliases.add(clean.replace(/[-_]/g, ''))
  }
  add(providerKey)
  if (typeof rawProvider === 'string') {
    add(rawProvider)
  }
  return Array.from(aliases)
}

export function extractReferencedOrcaProviders(config: RoutingConfig): Set<string> {
  const referenced = new Set<string>()
  for (const stageId of STAGE_ORDER) {
    for (const entry of config.stages[stageId].models) {
      const model = entry.model.trim().toLowerCase()
      const parts = model.split('/').filter(Boolean)
      if (parts.length < 2) continue
      const prefix = parts[0]!
      if (!prefix || prefix === 'hermes') continue
      if (prefix === 'opencode' || prefix === 'opencode2') {
        if (parts[1] === 'opencode-go' || parts[1] === 'opencodego') {
          referenced.add('opencode-go')
          referenced.add('opencodego')
        }
        continue
      }
      referenced.add(prefix)
      referenced.add(prefix.replace(/[-_]/g, ''))
    }
  }
  return referenced
}

function sortProviders(providers: ProviderQuotaInfo[]): ProviderQuotaInfo[] {
  return [...providers].sort((a, b) => {
    const prioA = PROVIDER_SORT_PRIORITY[a.providerKey.toLowerCase()] ?? 100
    const prioB = PROVIDER_SORT_PRIORITY[b.providerKey.toLowerCase()] ?? 100
    if (prioA !== prioB) return prioA - prioB
    return a.displayName.localeCompare(b.displayName, 'en')
  })
}

function localizeProviderInfo(info: ProviderQuotaInfo, locale: UiLocale): ProviderQuotaInfo {
  return {
    ...info,
    statusLabel: getProviderQuotaStatusLabel(info.status, locale),
    buckets: info.buckets.map((bucket, idx) => {
      const windowTag = inferBucketWindowTag(bucket.windowMinutes, bucket.windowName, locale)
      let label: string
      if (bucket.group) {
        const groupLabel = formatBucketGroup(bucket.group, locale)
        label = windowTag && !groupLabel.includes(windowTag) ? `${groupLabel} · ${windowTag}` : groupLabel
      } else {
        label = bucket.label || pickText(locale, `Model Pool #${idx + 1}`, `模型池 #${idx + 1}`)
      }
      return { ...bucket, label }
    })
  }
}

function parseRateLimitProviderEntry(
  key: string,
  value: Record<string, unknown>,
  locale: UiLocale
): ParsedAccountEntry {
  const rawStatus = typeof value.status === 'string' ? value.status.trim().toLowerCase() : ''
  const session = parseQuotaWindow(value.session)
  const weekly = parseQuotaWindow(value.weekly)
  const monthly = parseQuotaWindow(value.monthly)
  const buckets = parseQuotaBuckets(value.buckets, locale)
  const planType = sanitizePlanType(value.planType)
  const prepaidBalance = sanitizePrepaidBalance(value.prepaidBalance)
  const updatedAt = parsePositiveEpochMs(value.updatedAt)

  let resetCreditsAvailable: number | null = null
  let resetCreditsNextExpiresAt: number | null = null
  if (isRecord(value.rateLimitResetCredits)) {
    const count = value.rateLimitResetCredits.availableCount
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
      resetCreditsAvailable = Math.floor(count)
      resetCreditsNextExpiresAt = parsePositiveEpochMs(value.rateLimitResetCredits.nextExpiresAt)
    }
  }

  const hasQuotaData = Boolean(
    session ||
      weekly ||
      monthly ||
      buckets.length > 0 ||
      planType ||
      prepaidBalance ||
      resetCreditsAvailable !== null
  )

  const anyExhausted =
    (session !== null && session.usedPercent >= 100) ||
    (weekly !== null && weekly.usedPercent >= 100) ||
    (monthly !== null && monthly.usedPercent >= 100) ||
    buckets.some((bucket) => bucket.usedPercent >= 100)

  const status = classifyProviderStatus(rawStatus, hasQuotaData, anyExhausted)

  return {
    info: {
      providerKey: key,
      displayName: formatProviderDisplayName(key, value.provider),
      status,
      statusLabel: getProviderQuotaStatusLabel(status, locale),
      planType,
      session,
      weekly,
      monthly,
      prepaidBalance,
      resetCreditsAvailable,
      resetCreditsNextExpiresAt,
      buckets,
      updatedAt
    },
    rawStatus,
    hasQuotaData,
    normalizedAliases: buildProviderAliases(key, value.provider)
  }
}

function isUsableManagedAntigravityEntry(entry: ParsedAccountEntry): boolean {
  return (
    entry.hasQuotaData ||
    entry.rawStatus === 'ok' ||
    entry.rawStatus === 'rate_limited' ||
    entry.rawStatus === 'exhausted'
  )
}

function selectManagedAntigravityEntry(
  providerKey: string,
  rawAccounts: unknown,
  locale: UiLocale
): ParsedAccountEntry | null {
  if (!Array.isArray(rawAccounts) || rawAccounts.length === 0) return null

  const candidates: Array<{
    active: boolean
    selected: boolean
    entry: ParsedAccountEntry
  }> = []

  for (const item of rawAccounts) {
    if (!isRecord(item) || !isRateLimitProviderRecord('antigravity', item.rateLimits)) {
      continue
    }
    const entry = parseRateLimitProviderEntry(providerKey, item.rateLimits, locale)
    if (!isUsableManagedAntigravityEntry(entry)) {
      continue
    }
    candidates.push({
      active: item.active === true,
      selected: item.selected === true,
      entry
    })
  }

  if (candidates.length === 0) return null

  const chosen =
    candidates.find((candidate) => candidate.active) ??
    candidates.find((candidate) => candidate.selected) ??
    candidates[0]

  return chosen ? chosen.entry : null
}

function parseAccountListToEntries(
  stdout: string,
  now = Date.now(),
  locale: UiLocale = DEFAULT_LOCALE
): CachedAccountQuotaProbe {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { fetchState: 'unavailable', entries: [], checkedAt: now }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { fetchState: 'unavailable', entries: [], checkedAt: now }
  }

  if (!isRecord(parsed)) {
    return { fetchState: 'unavailable', entries: [], checkedAt: now }
  }

  let rateLimits: Record<string, unknown> | null = null
  if (parsed.ok === false) {
    return { fetchState: 'unavailable', entries: [], checkedAt: now }
  }
  if (isRecord(parsed.result) && isRecord(parsed.result.rateLimits)) {
    rateLimits = parsed.result.rateLimits
  } else if (isRecord(parsed.rateLimits)) {
    rateLimits = parsed.rateLimits
  }

  if (!rateLimits) {
    return { fetchState: 'unavailable', entries: [], checkedAt: now }
  }

  const entries: ParsedAccountEntry[] = []

  for (const [key, value] of Object.entries(rateLimits)) {
    if (!isRateLimitProviderRecord(key, value)) {
      continue
    }
    entries.push(parseRateLimitProviderEntry(key, value, locale))
  }

  // Managed Antigravity accounts populate quota details under rateLimits.antigravityAccounts[*].rateLimits
  // while leaving top-level rateLimits.antigravity as an empty `unavailable` placeholder.
  const existingAntigravityIdx = entries.findIndex(
    (entry) => entry.info.providerKey.toLowerCase() === 'antigravity'
  )
  const existingAntigravity =
    existingAntigravityIdx >= 0 ? entries[existingAntigravityIdx] : undefined
  const shouldFallbackAntigravity =
    !existingAntigravity ||
    (!existingAntigravity.hasQuotaData && existingAntigravity.rawStatus !== 'ok')

  if (shouldFallbackAntigravity) {
    const managedEntry = selectManagedAntigravityEntry(
      existingAntigravity?.info.providerKey ?? 'antigravity',
      rateLimits.antigravityAccounts,
      locale
    )
    if (managedEntry) {
      if (existingAntigravityIdx >= 0) {
        entries[existingAntigravityIdx] = managedEntry
      } else {
        entries.push(managedEntry)
      }
    }
  }

  return {
    fetchState: 'ok',
    entries,
    checkedAt: now
  }
}

function filterCachedEntries(
  probe: CachedAccountQuotaProbe,
  referencedProviders?: ReadonlySet<string>,
  locale: UiLocale = DEFAULT_LOCALE
): OrcaAccountQuotaSnapshot {
  if (probe.fetchState !== 'ok') {
    return {
      fetchState: probe.fetchState,
      providers: [],
      hiddenUnconfiguredCount: 0,
      checkedAt: probe.checkedAt
    }
  }

  const visible: ProviderQuotaInfo[] = []
  let hiddenUnconfiguredCount = 0

  for (const entry of probe.entries) {
    const isReferenced =
      referencedProviders !== undefined &&
      entry.normalizedAliases.some((alias) => referencedProviders.has(alias))
    const shouldInclude = entry.rawStatus === 'ok' || entry.hasQuotaData || isReferenced

    if (shouldInclude) {
      visible.push(localizeProviderInfo(entry.info, locale))
    } else {
      hiddenUnconfiguredCount += 1
    }
  }

  return {
    fetchState: 'ok',
    providers: sortProviders(visible).slice(0, MAX_ACCOUNT_QUOTA_PROVIDERS),
    hiddenUnconfiguredCount,
    checkedAt: probe.checkedAt
  }
}

/**
 * Pure parser for `orca account list --json` output (zero side effects, strict PII stripping,
 * open-ended dynamic auto-discovery of all providers in `result.rateLimits`).
 */
export function parseOrcaAccountListOutput(
  stdout: string,
  options?: { referencedProviders?: ReadonlySet<string>; now?: number; locale?: UiLocale }
): OrcaAccountQuotaSnapshot {
  const locale = options?.locale ?? DEFAULT_LOCALE
  const probe = parseAccountListToEntries(stdout, options?.now ?? Date.now(), locale)
  return filterCachedEntries(probe, options?.referencedProviders, locale)
}

export function shouldSkipAccountQuotaProbe(options?: { skipCliDiscovery?: boolean }): boolean {
  if (options?.skipCliDiscovery === true) return true
  if (isPluginCheckEnvironment()) return true
  if (customAccountQuotaRunnerForTest !== null) return false
  const skipEnv = process.env.ORCA_MODEL_ROUTER_SKIP_CLI?.trim().toLowerCase()
  if (skipEnv === '1' || skipEnv === 'true') return true
  if (isAutomatedTestRuntime()) return true
  return false
}

const accountQuotaCache = createSingleFlightCache<CachedAccountQuotaProbe>(
  async () => {
    const now = Date.now()
    try {
      let stdout: string
      if (customAccountQuotaRunnerForTest !== null) {
        stdout = await customAccountQuotaRunnerForTest()
      } else {
        const orcaBin = findOrcaCliBinary()
        const res = await execFileAsync(orcaBin, ['account', 'list', '--json'], {
          timeout: ACCOUNT_QUOTA_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024
        })
        stdout = res.stdout ?? ''
      }
      return parseAccountListToEntries(stdout, now, 'en')
    } catch {
      return {
        fetchState: 'unavailable',
        entries: [],
        checkedAt: now
      }
    }
  },
  ACCOUNT_QUOTA_CACHE_TTL_MS,
  () => true
)

export function clearAccountQuotaCache(): void {
  accountQuotaCache.clear()
}

export function setAccountQuotaRunnerForTest(runner: (() => Promise<string>) | null): void {
  customAccountQuotaRunnerForTest = runner
  accountQuotaCache.clear()
}

export function peekAccountQuotasCache(
  now = Date.now()
): { value: CachedAccountQuotaProbe; fetchedAt: number; fresh: boolean } | null {
  return accountQuotaCache.peek(now)
}

export async function collectAccountQuotas(
  config: RoutingConfig,
  options?: {
    skipCliDiscovery?: boolean
    forceRefresh?: boolean
    probeMode?: 'full' | 'cached_only' | 'hermes_cached_only'
    now?: number
  }
): Promise<OrcaAccountQuotaSnapshot> {
  const now = options?.now ?? Date.now()
  const probeMode = options?.probeMode ?? 'full'
  const locale: UiLocale = config.locale === 'zh' ? 'zh' : 'en'
  const referenced = extractReferencedOrcaProviders(config)

  if (probeMode === 'cached_only' || probeMode === 'hermes_cached_only') {
    const cached = accountQuotaCache.peek(now)
    if (cached) {
      return filterCachedEntries(cached.value, referenced, locale)
    }
    return {
      fetchState: 'skipped',
      providers: [],
      hiddenUnconfiguredCount: 0,
      checkedAt: null
    }
  }

  if (shouldSkipAccountQuotaProbe(options)) {
    return {
      fetchState: 'skipped',
      providers: [],
      hiddenUnconfiguredCount: 0,
      checkedAt: null
    }
  }

  const probe = await accountQuotaCache.get({
    forceRefresh: options?.forceRefresh,
    now
  })
  return filterCachedEntries(probe, referenced, locale)
}

function stableEntriesDigest(probe: CachedAccountQuotaProbe | null): string {
  if (!probe) return 'null'
  return JSON.stringify({
    fetchState: probe.fetchState,
    entries: probe.entries.map((e) => ({
      ...e.info,
      updatedAt: null
    }))
  })
}

export async function refreshAccountQuotas(options?: {
  forceRefresh?: boolean
  now?: number
}): Promise<boolean> {
  if (shouldSkipAccountQuotaProbe()) {
    return false
  }
  const now = options?.now ?? Date.now()
  const before = accountQuotaCache.peek(now)?.value ?? null
  const after = await accountQuotaCache.get({
    forceRefresh: options?.forceRefresh ?? true,
    now
  })
  return stableEntriesDigest(before) !== stableEntriesDigest(after)
}
