// Pure domain schema, errors, generic catalog metadata, native effort rules,
// dispatch builders, and local-model auto-fill helper.
// Zero node:* imports, zero storage imports, zero hardcoded private models.

import {
  DEFAULT_LOCALE,
  EFFORT_LABELS,
  FAMILY_LABELS,
  STAGE_TEXT,
  STRATEGY_TEXT,
  pickText,
  type UiLocale
} from '../i18n'

export type StageId = 'plan' | 'build' | 'review' | 'ops'

export type StageStrategy =
  | 'primary_fallback'
  | 'parallel_split'
  | 'risk_tiered'
  | 'parallel_all'

export type EffortLevel =
  | 'default'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra'
  | 'persistent'

export type GlobalSyncState =
  | 'synced_global'
  | 'local_only'
  | 'stale_rules'
  | 'partial_failure'
  | 'uninitialized'
  | 'corrupted'

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3'

/** Catalog metadata: 1=economy, 2=workhorse, 3=flagship. Never persisted to model-routing.json. */
export type ModelTier = 1 | 2 | 3

export type ConfigSource = 'disk' | 'storage_cache' | 'default' | 'isolated_storage'

export type SnapshotTrigger =
  | 'request'
  | 'mutation'
  | 'refresh'
  | 'external_change'
  | 'startup'

export interface StageModelEntry {
  /** Canonical model target, e.g. "codex/gpt-5", "claude/claude-sonnet", "opencode/provider/model", "hermes/provider/model". */
  model: string
  /** Reasoning effort level ("default" omits the effort flag and lets the target tool decide). */
  effort: EffortLevel
}

export interface StageConfig {
  /** Multi-model execution strategy for this stage. */
  strategy: StageStrategy
  /** Ordered pool of 0..MAX_MODELS_PER_STAGE distinct models (empty = unassigned; index 0 = primary). */
  models: StageModelEntry[]
  /** Auto-generated read-only summary derived from `models` (Primary / Fallback + effort). */
  note: string
}

export interface DispatchTarget {
  cli: 'orca' | 'opencode' | 'hermes' | 'custom'
  executable: boolean
  agent?: string
  provider?: string
  model: string
  effortFlag: string | null
  supervised: boolean
  commandTemplate: string | null
}

export interface StageDispatchConfig {
  strategy: StageStrategy
  targets: DispatchTarget[]
}

/** Alias kept for clarity across modules. */
export type StageDispatch = StageDispatchConfig

export interface RoutingConfig {
  schemaVersion: 3
  locale: UiLocale
  syncGlobalRules: boolean
  updatedAt: number
  stages: Record<StageId, StageConfig>
  /** Derived machine-readable dispatch parameters for every model in each stage. */
  dispatch?: Record<StageId, StageDispatchConfig>
}

export interface StageMeta {
  id: StageId
  order: number
  defaultStrategy: StageStrategy
  allowedStrategies: readonly StageStrategy[]
}

export type ModelFamily =
  | 'gemini'
  | 'claude'
  | 'openai'
  | 'deepseek'
  | 'kimi'
  | 'glm'
  | 'qwen'
  | 'minimax'
  | 'llama'
  | 'mistral'
  | 'grok'
  | 'custom'

export interface ModelOption {
  /** Canonical model target stored in config. */
  value: string
  /** Display label. */
  label: string
  /** Provider family for cross-family blind review checks. */
  family: ModelFamily
  /** Short badge text for status bar and summaries. */
  shortName: string
  /** Supported non-default effort levels for this model; undefined means unrestricted (custom model). */
  supportedEfforts?: readonly Exclude<EffortLevel, 'default'>[]
  /** Optional capability tier (1=economy, 2=workhorse, 3=flagship) for deterministic L3 plan selection. */
  tier?: ModelTier
  /** True when included only because it exists in saved config, not discovered from local CLI/Hermes. */
  fromConfigFallback?: boolean
}

export type CrossFamilyCode =
  | 'build_primary_no_reviewer'
  | 'build_primary_first_same'
  | 'parallel_all_insufficient'
  | 'build_secondary_no_reviewer'
  | 'plan_model_no_reviewer'

export interface CrossFamilyWarning {
  severity: 'error' | 'warning'
  code?: CrossFamilyCode
  message: string
}

export type RouteAlertId =
  | 'hermes_pool_down'
  | 'hermes_pool_degraded'
  | 'plan_l3_same_family'

export interface RouteAlert {
  id: RouteAlertId
  severity: 'danger' | 'warning'
  stage: StageId
  /** Concise single-line localized message. */
  message: string
}

export interface RouteResolveInput {
  stage: StageId
  risk: RiskLevel
  /** Number of parallel subtasks for build / ops (default 1). */
  parallelTasks?: number
  /** Author model whose output is being reviewed (defaults to build#1 for review). */
  authorModel?: string
  /** Stage 3 model that already diagnosed the bug root cause (prefer another reviewer on verification). */
  diagnosedBy?: string
  /** Model prefixes currently unavailable (e.g. ['hermes/my-provider/']). */
  unavailablePrefixes?: readonly string[]
  /** Output locale override (defaults to config.locale). */
  locale?: UiLocale
}

export interface ResolvedTarget {
  model: string
  effort: EffortLevel
  role: 'primary' | 'parallel' | 'fallback' | 'reviewer' | 'arch_reviewer'
  dispatch: DispatchTarget
}

export interface RouteResolution {
  stage: StageId
  risk: RiskLevel
  strategy: StageStrategy
  /** Targets to dispatch immediately (empty for L0 plan/build/review or unassigned stages). */
  dispatchNow: ResolvedTarget[]
  /** Ordered fallback targets. */
  fallbacks: ResolvedTarget[]
  skipped: { model: string; reason: 'same_family' | 'unavailable' | 'diagnosed_by' }[]
  /** Localized explanatory notes (e.g. L3 single-review fallback). */
  notes: string[]
  /** Non-null localized reason when the stage cannot be safely dispatched. */
  blocked: string | null
}

export interface DecisionTableRow {
  stage: StageId
  risk: RiskLevel
  author?: string
  models: string[]
  note: string | null
}

export interface DecisionTable {
  rows: DecisionTableRow[]
}

export type HermesReasonCode = 'ok' | 'expired' | 'rate_limited' | 'auth_error' | 'unknown'

export interface HermesAccountHealth {
  /** Strictly indexed/redacted account identifier (never raw email/token). */
  label: string
  status: 'ok' | 'rate_limited' | 'expired' | 'unknown'
  reason?: HermesReasonCode
  /** Optional sanitized provider bucket tag (never email/token). */
  provider?: string
  active?: boolean
  /** Safe relative hint like "~6d" parsed from CLI status (never raw timestamps or tokens). */
  reSignInHint?: string
  /** Safe relative cooldown recovery hint like "~3h" derived from auth.json (never raw timestamps). */
  recoverHint?: string
  expiresAtMs?: number | null
}

export interface SyncTargetStatus {
  label: string
  path: string
  synced: boolean
  exists: boolean
  required: boolean
  /** True when the file exists and is valid, only its managed block / dispatch schema is outdated. */
  stale?: boolean
  detail: string
}

export type ProviderQuotaStatus = 'ok' | 'rate_limited' | 'error' | 'unavailable' | 'unconfigured'

export interface ProviderQuotaWindow {
  /** Normalized 0..100 used percentage (at most 1 decimal). */
  usedPercent: number
  /** Remaining percentage (100 - usedPercent), clamped 0..100. */
  remainingPercent: number
  /** Window duration in minutes if provided (e.g. 300 for 5h, 10080 for 7d). */
  windowMinutes: number | null
  /** Reset epoch milliseconds if provided and finite positive. */
  resetsAt: number | null
  /** Sanitized short reset description (zero emails/tokens/paths), or null. */
  resetDescription: string | null
}

export interface ProviderQuotaBucket {
  /** Sanitized display label for the model/pool bucket. */
  label: string
  /** Optional sanitized group label. */
  group: string | null
  /** Optional sanitized window label. */
  windowName: string | null
  usedPercent: number
  remainingPercent: number
  windowMinutes: number | null
  resetsAt: number | null
  resetDescription: string | null
}

export interface ProviderQuotaInfo {
  /** Provider key inside `result.rateLimits` (e.g. "codex", "antigravity", or future keys). */
  providerKey: string
  /** Sanitized human-readable display name. */
  displayName: string
  status: ProviderQuotaStatus
  /** Localized status label. */
  statusLabel: string
  /** Sanitized plan label (e.g. "Plus", "Pro", "Max", "Ultra") or null. */
  planType: string | null
  session: ProviderQuotaWindow | null
  weekly: ProviderQuotaWindow | null
  monthly: ProviderQuotaWindow | null
  /** Optional sanitized numeric/currency prepaid balance string. */
  prepaidBalance: string | null
  /** Available rate-limit reset credits count (> 0), or null. */
  resetCreditsAvailable: number | null
  /** Next expiry epoch ms for reset credits, or null. */
  resetCreditsNextExpiresAt: number | null
  /** Sanitized per-model/pool buckets. */
  buckets: ProviderQuotaBucket[]
  /** Last updated epoch ms reported by Orca, or null. */
  updatedAt: number | null
}

export type OrcaAccountQuotaFetchState = 'ok' | 'unavailable' | 'skipped'

export interface OrcaAccountQuotaSnapshot {
  fetchState: OrcaAccountQuotaFetchState
  /** Auto-discovered active or configured providers (strictly sanitized, zero PII). */
  providers: ProviderQuotaInfo[]
  /** Count of hidden unconfigured/signed-out providers kept out of UI clutter. */
  hiddenUnconfiguredCount: number
  checkedAt: number | null
}

export interface EnvironmentDiagnostics {
  checkedAt: number
  routingJsonPath: string
  routingMdPath: string
  syncState: GlobalSyncState
  configBlockedReason: string | null
  /** SHA-256 fingerprint of raw corrupt disk bytes (bound to explicit forceOverwrite recovery). */
  corruptFingerprint: string | null
  /** SHA-256 fingerprint of raw valid model-routing.json bytes (for optimistic concurrency lock). */
  configSha256?: string | null
  /** Where the displayed config came from (disk, storage_cache, default, or isolated_storage). */
  configSource?: ConfigSource
  /** True only when local Hermes config/auth is detected or user configured a hermes/* model. */
  hermesDetected: boolean
  hermesAccounts: HermesAccountHealth[]
  /** Concise localized pool summary, e.g. "2/2 OK" or null if not detected. */
  hermesPoolSummary: string | null
  /** Concise sanitized quota summary if available, else null. */
  hermesQuotaSummary: string | null
  /** Configured OpenCode provider channels discovered via CLI (generic names only, zero secrets). */
  openCodeProviders?: string[]
  /** Sanitized multi-provider quota overview fetched from `orca account list --json`. */
  accountQuotas?: OrcaAccountQuotaSnapshot
  syncTargets: SyncTargetStatus[]
  discoveredModels: ModelOption[]
  warnings: string[]
  /** Structured health/routing alerts for Tab 1 banners. */
  routeAlerts?: RouteAlert[]
  /** Model prefixes currently detected as unavailable (for route resolution). */
  unavailablePrefixes?: string[]
}

export interface RouterSnapshot {
  /** Hybrid-clock monotonic revision (strictly increasing even across worker restarts). */
  revision: number
  /** Unique per-activation worker instance identifier to guard restart boundaries. */
  workerInstanceId?: string
  /** Event/call trigger that produced this snapshot. */
  trigger?: SnapshotTrigger
  config: RoutingConfig
  diagnostics: EnvironmentDiagnostics
  markdownPreview: string
  jsonPreview: string
}

export class ModelRouterError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ModelRouterError'
    this.code = code
  }
}

export const CUSTOM_MODEL_SENTINEL = '__custom__'
export const MAX_MODEL_ID_LENGTH = 120
export const MAX_NOTE_LENGTH = 200
export const MAX_MODELS_PER_STAGE = 4
export const MODEL_ID_REGEX = /^[A-Za-z0-9._:@/+-]{1,120}$/

export const STAGE_ORDER: readonly StageId[] = ['plan', 'build', 'review', 'ops'] as const

export const VALID_STRATEGY_SET: ReadonlySet<string> = new Set([
  'primary_fallback',
  'parallel_split',
  'risk_tiered',
  'parallel_all'
])

export const ALLOWED_STRATEGIES_BY_STAGE: Record<StageId, readonly StageStrategy[]> = {
  plan: ['risk_tiered', 'parallel_split', 'primary_fallback'],
  build: ['parallel_split', 'risk_tiered', 'primary_fallback'],
  review: ['risk_tiered', 'parallel_all', 'parallel_split', 'primary_fallback'],
  ops: ['parallel_split', 'risk_tiered', 'primary_fallback']
} as const

export const STAGE_META: Record<StageId, StageMeta> = {
  plan: {
    id: 'plan',
    order: 1,
    defaultStrategy: 'risk_tiered',
    allowedStrategies: ALLOWED_STRATEGIES_BY_STAGE.plan
  },
  build: {
    id: 'build',
    order: 2,
    defaultStrategy: 'parallel_split',
    allowedStrategies: ALLOWED_STRATEGIES_BY_STAGE.build
  },
  review: {
    id: 'review',
    order: 3,
    defaultStrategy: 'risk_tiered',
    allowedStrategies: ALLOWED_STRATEGIES_BY_STAGE.review
  },
  ops: {
    id: 'ops',
    order: 4,
    defaultStrategy: 'primary_fallback',
    allowedStrategies: ALLOWED_STRATEGIES_BY_STAGE.ops
  }
}

export function getStageTitle(stageId: StageId, locale: UiLocale = DEFAULT_LOCALE): string {
  return STAGE_TEXT[locale][stageId].title
}

export function getStageShortTitle(stageId: StageId, locale: UiLocale = DEFAULT_LOCALE): string {
  return STAGE_TEXT[locale][stageId].shortTitle
}

export function getStrategyMeta(strategy: StageStrategy, locale: UiLocale = DEFAULT_LOCALE) {
  return STRATEGY_TEXT[locale][strategy]
}

export const HERMES_SUPPORTED_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
] as const

export const CLAUDE_SUPPORTED_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high'
] as const

export const GEMINI_XHIGH_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high',
  'xhigh'
] as const

export const CODEX_FULL_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent'
] as const

export const CODEX_STD_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
] as const

export const DEEPSEEK_V4_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high',
  'max'
] as const

export const KIMI_K3_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'high',
  'max'
] as const

export const KIMI_K2_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high'
] as const

export const GLM52_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = ['high', 'max'] as const

export const GLM53_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high',
  'max'
] as const

export const OPENCODE_GPT_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const

export const OPENCODE_SUPPORTED_EFFORTS: readonly Exclude<EffortLevel, 'default'>[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const

const HERMES_NAMESPACE_PREFIX_RE = /^(?:cn|global):/
const HERMES_GEMINI_XHIGH_RE =
  /^(?:gemini-4-(?:neon|hydrogen|helium)|gemini-helium|gemini-2\.5|gemini-3)(?=$|[^a-z0-9])/
const OPENCODE_GEMINI_XHIGH_RE =
  /^(?:gemini-4-(?:neon|carbon|hydrogen|helium)|gemini-helium|gemini-2\.5|gemini-3)(?=$|[^a-z0-9])/
const HERMES_CLAUDE_OR_CARBON_RE = /^(?:gemini-4-(?:carbon|argon)(?=$|[^a-z0-9])|claude-)/
const OPENCODE_CLAUDE_RE = /^claude-/
const OPENCODE_GPT_RE = /^(?:gpt-|astra(?=$|[^a-z0-9])|o[134](?=$|[^a-z0-9]))/
const HERMES_DEEPSEEK_V4_RE = /^deepseek-v4(?=$|[^0-9])/
const HERMES_KIMI_K2_RE = /^kimi-k2(?=$|[^0-9])/
const HERMES_KIMI_K3_RE = /^(?:kimi-)?k3(?=$|[^0-9])/
const HERMES_GLM52_RE = /^glm-5\.2(?=$|[^0-9])/
const HERMES_GLM53_RE = /^glm-5\.[34](?=$|[^0-9])/

const EFFORT_LADDER: readonly Exclude<EffortLevel, 'default'>[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent'
] as const

export const ALL_EFFORT_VALUES: readonly EffortLevel[] = [
  'default',
  ...EFFORT_LADDER
] as const

export const VALID_EFFORT_SET: ReadonlySet<string> = new Set(ALL_EFFORT_VALUES)

/** Community blank-guided edition: zero hardcoded private models. Options come purely from local discovery or user input. */
export const BUILTIN_MODEL_OPTIONS: readonly ModelOption[] = [] as const

export function getEffortLabel(effort: EffortLevel, locale: UiLocale = DEFAULT_LOCALE): string {
  return EFFORT_LABELS[locale][effort] ?? effort
}

export function getAllEffortOptions(
  locale: UiLocale = DEFAULT_LOCALE
): readonly { value: EffortLevel; label: string }[] {
  return ALL_EFFORT_VALUES.map((value) => ({
    value,
    label: EFFORT_LABELS[locale][value]
  }))
}

export function isOpenCodeModel(model: string): boolean {
  const lower = model.trim().toLowerCase()
  return lower.startsWith('opencode/') || lower.startsWith('opencode2/')
}

/** Infer native supported reasoning effort levels for an OpenCode model. */
export function inferOpenCodeNativeEfforts(
  model: string
): readonly Exclude<EffortLevel, 'default'>[] {
  const slug = model.trim().toLowerCase().split('/').pop() ?? ''
  const bare = slug.replace(HERMES_NAMESPACE_PREFIX_RE, '')

  if (OPENCODE_GEMINI_XHIGH_RE.test(bare)) {
    return GEMINI_XHIGH_EFFORTS
  }
  if (OPENCODE_CLAUDE_RE.test(bare)) {
    return CLAUDE_SUPPORTED_EFFORTS
  }
  if (HERMES_DEEPSEEK_V4_RE.test(bare)) {
    return DEEPSEEK_V4_EFFORTS
  }
  if (HERMES_KIMI_K2_RE.test(bare)) {
    return KIMI_K2_EFFORTS
  }
  if (HERMES_KIMI_K3_RE.test(bare)) {
    return KIMI_K3_EFFORTS
  }
  if (HERMES_GLM52_RE.test(bare)) {
    return GLM52_EFFORTS
  }
  if (HERMES_GLM53_RE.test(bare)) {
    return GLM53_EFFORTS
  }
  if (OPENCODE_GPT_RE.test(bare)) {
    return OPENCODE_GPT_EFFORTS
  }
  return OPENCODE_SUPPORTED_EFFORTS
}

/** Infer native supported reasoning effort levels for a Hermes model. */
export function inferHermesNativeEfforts(
  model: string
): readonly Exclude<EffortLevel, 'default'>[] {
  const slug = model.trim().toLowerCase().split('/').pop() ?? ''
  const bare = slug.replace(HERMES_NAMESPACE_PREFIX_RE, '')

  if (HERMES_GEMINI_XHIGH_RE.test(bare)) {
    return GEMINI_XHIGH_EFFORTS
  }
  if (HERMES_CLAUDE_OR_CARBON_RE.test(bare)) {
    return CLAUDE_SUPPORTED_EFFORTS
  }
  if (HERMES_DEEPSEEK_V4_RE.test(bare)) {
    return DEEPSEEK_V4_EFFORTS
  }
  if (HERMES_KIMI_K2_RE.test(bare)) {
    return KIMI_K2_EFFORTS
  }
  if (HERMES_KIMI_K3_RE.test(bare)) {
    return KIMI_K3_EFFORTS
  }
  if (HERMES_GLM52_RE.test(bare)) {
    return GLM52_EFFORTS
  }
  if (HERMES_GLM53_RE.test(bare)) {
    return GLM53_EFFORTS
  }
  return HERMES_SUPPORTED_EFFORTS
}

export type ModelIdValidationResult =
  | { ok: true; value: string }
  | { ok: false; code: 'invalid_model'; message: string }

/** Shared model identifier validator used identically by worker, disk reader, CLI discovery, and panel. */
export function validateModelId(
  raw: unknown,
  locale: UiLocale = DEFAULT_LOCALE
): ModelIdValidationResult {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      code: 'invalid_model',
      message: pickText(locale, 'Model ID cannot be empty', '模型标识不能为空')
    }
  }
  if (raw !== raw.trim()) {
    return {
      ok: false,
      code: 'invalid_model',
      message: pickText(
        locale,
        'Model ID cannot have leading or trailing whitespace',
        '模型标识首尾不能包含空白字符'
      )
    }
  }
  const value = raw
  if (!value) {
    return {
      ok: false,
      code: 'invalid_model',
      message: pickText(locale, 'Model ID cannot be empty', '模型标识不能为空')
    }
  }
  if (value === CUSTOM_MODEL_SENTINEL) {
    return {
      ok: false,
      code: 'invalid_model',
      message: pickText(locale, 'Model ID cannot use a reserved sentinel value', '模型标识不能使用系统保留值')
    }
  }
  if (value.length > MAX_MODEL_ID_LENGTH) {
    return {
      ok: false,
      code: 'invalid_model',
      message: pickText(
        locale,
        `Model ID cannot exceed ${MAX_MODEL_ID_LENGTH} characters`,
        `模型标识长度不能超过 ${MAX_MODEL_ID_LENGTH} 个字符`
      )
    }
  }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//')) {
    return {
      ok: false,
      code: 'invalid_model',
      message: pickText(
        locale,
        'Model ID cannot start/end with "/" or contain consecutive slashes',
        '模型标识不能以斜杠开头或结尾，也不能包含连续斜杠'
      )
    }
  }
  if (/[\r\n\t\s`]|<!--|-->|[\u0000-\u001f\u007f]/.test(value) || !MODEL_ID_REGEX.test(value)) {
    return {
      ok: false,
      code: 'invalid_model',
      message: pickText(
        locale,
        'Invalid model ID: only ASCII letters, digits, and / . _ : @ + - are allowed (no spaces, backticks, or control characters)',
        '模型标识格式无效：仅支持英文字母、数字及 / . _ : @ + -，不能包含空格、反引号或控制字符'
      )
    }
  }
  return { ok: true, value }
}

export function getSupportedEffortsForModel(
  model: string,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS
): readonly Exclude<EffortLevel, 'default'>[] | undefined {
  if (model.startsWith('hermes/')) {
    return inferHermesNativeEfforts(model)
  }
  const matched =
    knownModels.find((item) => item.value === model) ??
    BUILTIN_MODEL_OPTIONS.find((item) => item.value === model)
  if (isOpenCodeModel(model)) {
    if (matched?.supportedEfforts !== undefined && matched.supportedEfforts.length > 0) {
      return matched.supportedEfforts
    }
    return inferOpenCodeNativeEfforts(model)
  }
  if (matched?.supportedEfforts !== undefined) {
    return matched.supportedEfforts
  }
  return undefined
}

export function getEffortOptionsForModel(
  model: string,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS,
  locale: UiLocale = DEFAULT_LOCALE
): readonly { value: EffortLevel; label: string }[] {
  const allOptions = getAllEffortOptions(locale)
  const supported = getSupportedEffortsForModel(model, knownModels)
  if (supported === undefined) {
    return allOptions
  }
  const allowed = new Set<EffortLevel>(['default', ...supported])
  return allOptions.filter((opt) => allowed.has(opt.value))
}

export function coerceEffortForModel(
  effort: EffortLevel,
  model: string,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS
): EffortLevel {
  if (effort === 'default') return 'default'
  const supported = getSupportedEffortsForModel(model, knownModels)
  if (supported === undefined) return effort
  if (supported.length === 0) return 'default'
  if (supported.includes(effort)) return effort

  const hasMaxWithoutXhigh = supported.includes('max') && !supported.includes('xhigh')
  if (
    effort === 'medium' &&
    hasMaxWithoutXhigh &&
    supported.includes('high') &&
    !supported.includes('medium')
  ) {
    return 'high'
  }
  if (effort === 'xhigh' && hasMaxWithoutXhigh) {
    return 'max'
  }

  const nonNoneSupported = supported.filter((level) => level !== 'none')
  if (nonNoneSupported.length === 0) {
    return 'default'
  }
  const candidateSet = new Set<Exclude<EffortLevel, 'default'>>(nonNoneSupported)
  const orderedCandidates = EFFORT_LADDER.filter((level) => candidateSet.has(level))
  if (orderedCandidates.length === 0) {
    return 'default'
  }

  const targetIndex = EFFORT_LADDER.indexOf(effort)
  if (targetIndex === -1) {
    return orderedCandidates[0]!
  }

  for (let i = orderedCandidates.length - 1; i >= 0; i -= 1) {
    const candidate = orderedCandidates[i]!
    if (EFFORT_LADDER.indexOf(candidate) < targetIndex) {
      return candidate
    }
  }

  return orderedCandidates[0]!
}

const ORCA_DIRECT_AGENTS = new Set(['antigravity', 'codex', 'claude'])
const ANTIGRAVITY_LEVEL_SUFFIX_RE = /^(.+)[-:](none|minimal|low|medium|high|xhigh|max)$/i
const ANTIGRAVITY_STATIC_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high'])
const ANTIGRAVITY_COMPOSITE_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'minimal',
  'xhigh',
  'max'
])

/**
 * Map Antigravity model + effort to Orca worker-start arguments matching official `agy` model IDs.
 * Orca's static preflight allows `--effort` in {low, medium, high}, while composite model IDs
 * (e.g. `<model>-xhigh` without `--effort`) handle {none, minimal, xhigh, max} natively.
 */
export function resolveAntigravityOrcaLaunch(
  modelId: string,
  effort: EffortLevel
): { model: string; effortFlag: string | null } {
  const normalizedEffort = effort.trim().toLowerCase()
  if (!normalizedEffort || normalizedEffort === 'default') {
    return { model: modelId, effortFlag: null }
  }
  const suffixMatch = ANTIGRAVITY_LEVEL_SUFFIX_RE.exec(modelId)
  const family = suffixMatch ? suffixMatch[1]! : modelId
  const existingLevel = suffixMatch ? suffixMatch[2]!.toLowerCase() : null

  if (ANTIGRAVITY_COMPOSITE_EFFORTS.has(normalizedEffort)) {
    if (existingLevel === normalizedEffort) {
      return { model: modelId, effortFlag: null }
    }
    return { model: `${family}-${normalizedEffort}`, effortFlag: null }
  }
  if (ANTIGRAVITY_STATIC_EFFORTS.has(normalizedEffort)) {
    if (existingLevel === normalizedEffort) {
      return { model: modelId, effortFlag: null }
    }
    return { model: family, effortFlag: `--effort ${normalizedEffort}` }
  }
  return { model: modelId, effortFlag: `--effort ${effort}` }
}

export function buildDispatchTarget(entry: StageModelEntry): DispatchTarget {
  const rawModel = entry.model.trim()
  const parts = rawModel.split('/').filter(Boolean)
  const effort = entry.effort

  if ((parts[0] === 'opencode' || parts[0] === 'opencode2') && parts.length >= 3) {
    const provider = parts[1]!
    const modelId = parts.slice(2).join('/')
    const effortFlag = effort !== 'default' ? `#${effort}` : null
    const variantSuffix = effortFlag ?? ''
    return {
      cli: 'opencode',
      executable: true,
      provider,
      model: modelId,
      effortFlag,
      supervised: false,
      commandTemplate: `opencode run --archived -m ${provider}/${modelId}${variantSuffix} --file '/path/to/spec.md' 'Execute the task described in the attached file.'`
    }
  }

  if (parts[0] === 'hermes' && parts.length >= 3) {
    const provider = parts[1]!
    const modelId = parts.slice(2).join('/')
    const effortFlag = effort !== 'default' ? `--reasoning ${effort}` : null
    const reasoningPart = effortFlag ? ` ${effortFlag}` : ''
    return {
      cli: 'hermes',
      executable: true,
      provider,
      model: modelId,
      effortFlag,
      supervised: false,
      commandTemplate: `hermes chat -Q --oneshot --provider ${provider} -m ${modelId}${reasoningPart} --query-file '/path/to/spec.md'`
    }
  }

  if (parts[0] && ORCA_DIRECT_AGENTS.has(parts[0]) && parts.length >= 2) {
    const agent = parts[0]
    const rawModelId = parts.slice(1).join('/')
    const resolved =
      agent === 'antigravity'
        ? resolveAntigravityOrcaLaunch(rawModelId, effort)
        : {
            model: rawModelId,
            effortFlag: effort !== 'default' ? `--effort ${effort}` : null
          }
    const effortPart = resolved.effortFlag ? ` ${resolved.effortFlag}` : ''
    return {
      cli: 'orca',
      executable: true,
      agent,
      model: resolved.model,
      effortFlag: resolved.effortFlag,
      supervised: true,
      commandTemplate: `orca orchestration worker-start --environment local --agent ${agent} --model ${resolved.model}${effortPart} --worktree new-child --repo '<repo>' --spec-file '/path/to/spec.md'`
    }
  }

  const effortFlag = effort !== 'default' ? `--effort ${effort}` : null
  return {
    cli: 'custom',
    executable: false,
    model: rawModel,
    effortFlag,
    supervised: false,
    commandTemplate: null
  }
}

export function buildDispatchMap(
  stages: Record<StageId, StageConfig>
): Record<StageId, StageDispatchConfig> {
  return {
    plan: {
      strategy: stages.plan.strategy,
      targets: stages.plan.models.map((entry) => buildDispatchTarget(entry))
    },
    build: {
      strategy: stages.build.strategy,
      targets: stages.build.models.map((entry) => buildDispatchTarget(entry))
    },
    review: {
      strategy: stages.review.strategy,
      targets: stages.review.models.map((entry) => buildDispatchTarget(entry))
    },
    ops: {
      strategy: stages.ops.strategy,
      targets: stages.ops.models.map((entry) => buildDispatchTarget(entry))
    }
  }
}

export function formatFamilyLabel(
  family: ModelFamily,
  locale: UiLocale = DEFAULT_LOCALE
): string {
  return FAMILY_LABELS[locale][family] ?? family
}

function matchModelFamilyText(text: string, allowPrefixFallback: boolean): ModelFamily {
  if (text.includes('deepseek')) return 'deepseek'
  if (text.includes('kimi') || text.includes('moonshot')) return 'kimi'
  if (text.includes('glm') || text.includes('zhipu')) return 'glm'
  if (text.includes('qwen')) return 'qwen'
  if (text.includes('minimax')) return 'minimax'
  if (text.includes('llama')) return 'llama'
  if (text.includes('mistral') || text.includes('codestral') || text.includes('mixtral')) {
    return 'mistral'
  }
  if (text.includes('grok')) return 'grok'
  if (
    text.includes('claude') ||
    text.includes('opus') ||
    text.includes('sonnet') ||
    text.includes('haiku')
  ) {
    return 'claude'
  }
  if (
    text.includes('gemini') ||
    text.includes('neon') ||
    text.includes('carbon') ||
    text.includes('helium') ||
    text.includes('hydrogen')
  ) {
    return 'gemini'
  }
  if (
    text.includes('gpt-') ||
    text.includes('astra') ||
    /(^|[/._:-])o[134]($|[/._:-])/.test(text) ||
    (allowPrefixFallback && (text.startsWith('codex/') || text.startsWith('openai/')))
  ) {
    return 'openai'
  }
  return 'custom'
}

export function inferModelFamily(model: string): ModelFamily {
  const lower = model.trim().toLowerCase()
  if (!lower) return 'custom'
  // Classify by leaf model slug first (stripping cn:/global: namespace) so relay/provider prefixes never mislead
  const leaf = (lower.split('/').filter(Boolean).pop() ?? lower).replace(
    HERMES_NAMESPACE_PREFIX_RE,
    ''
  )
  const leafFamily = matchModelFamilyText(leaf, false)
  if (leafFamily !== 'custom') {
    return leafFamily
  }
  return matchModelFamilyText(lower, true)
}

export function isSameModelFamily(modelA: string, modelB: string): boolean {
  const a = modelA.trim()
  const b = modelB.trim()
  if (!a || !b) return false
  const famA = inferModelFamily(a)
  const famB = inferModelFamily(b)
  if (famA !== famB) return false
  if (famA !== 'custom') return true
  if (a === b) return true
  const partsA = a.toLowerCase().split('/').filter(Boolean)
  const partsB = b.toLowerCase().split('/').filter(Boolean)
  if (partsA.length >= 3 && partsB.length >= 3) {
    return partsA[0] === partsB[0] && partsA[1] === partsB[1]
  }
  return false
}

export function shortModelLabel(model: string): string {
  const trimmed = model.trim()
  if (!trimmed) return '-'
  const parts = trimmed.split('/').filter(Boolean)
  const leaf = parts[parts.length - 1] ?? trimmed
  if (leaf.length <= 20) return leaf
  return `${leaf.slice(0, 19)}…`
}

const AUTOFILL_TIER3_RE = /\bopus\b|astra|(^|[/._:-])o3($|[/._:-])|pro-orchestrator|\bmax\b/i
const AUTOFILL_TIER1_RE = /flash|mini|haiku|helium|hydrogen|lite|nano|fast/i

function scoreModelTier(option: ModelOption): ModelTier {
  if (option.tier !== undefined) return option.tier
  const lower = option.value.toLowerCase()
  if (AUTOFILL_TIER3_RE.test(lower)) return 3
  if (AUTOFILL_TIER1_RE.test(lower)) return 1
  return 2
}

/**
 * Pure dynamic draft generator based solely on locally detected models (zero hardcoding).
 * Prioritizes assigning distinct model families to Build and Review for cross-family blind review.
 */
export function autoFillDraftFromDiscoveredModels(
  discoveredModels: readonly ModelOption[]
): Record<StageId, StageConfig> {
  const valid = discoveredModels.filter(
    (item) => item.fromConfigFallback !== true && validateModelId(item.value).ok
  )
  if (valid.length === 0) {
    return {
      plan: { strategy: STAGE_META.plan.defaultStrategy, models: [], note: '' },
      build: { strategy: STAGE_META.build.defaultStrategy, models: [], note: '' },
      review: { strategy: STAGE_META.review.defaultStrategy, models: [], note: '' },
      ops: { strategy: STAGE_META.ops.defaultStrategy, models: [], note: '' }
    }
  }

  const ranked = valid.map((option) => ({
    option,
    tier: scoreModelTier(option),
    family: option.family
  }))

  const makeEntry = (option: ModelOption, desired: EffortLevel): StageModelEntry => ({
    model: option.value,
    effort: coerceEffortForModel(desired, option.value, valid)
  })

  // 1. Pick Build primary: prefer tier-2 workhorse, fallback to highest available
  const buildSorted = [...ranked].sort((a, b) => {
    const prefA = a.tier === 2 ? 0 : a.tier === 3 ? 1 : 2
    const prefB = b.tier === 2 ? 0 : b.tier === 3 ? 1 : 2
    if (prefA !== prefB) return prefA - prefB
    return a.option.value.localeCompare(b.option.value, 'en')
  })
  const buildPrimary = buildSorted[0]!
  const buildModels: StageModelEntry[] = [makeEntry(buildPrimary.option, 'high')]
  // Optional Build #2: prefer same family (keeps Review cross-family) or distinct secondary workhorse
  const buildSecondary = buildSorted.find(
    (item) =>
      item.option.value !== buildPrimary.option.value &&
      item.family === buildPrimary.family
  )
  if (buildSecondary) {
    buildModels.push(makeEntry(buildSecondary.option, 'high'))
  }

  // 2. Pick Review pool: strictly prioritize models from DIFFERENT families than Build primary, highest tier first
  const crossFamilyReviewers = [...ranked]
    .filter((item) => !isSameModelFamily(item.option.value, buildPrimary.option.value))
    .sort((a, b) => {
      if (b.tier !== a.tier) return b.tier - a.tier
      return a.option.value.localeCompare(b.option.value, 'en')
    })

  const reviewModels: StageModelEntry[] = []
  const pickedReviewFamilies = new Set<ModelFamily>()
  for (const candidate of crossFamilyReviewers) {
    if (reviewModels.length >= 2) break
    if (pickedReviewFamilies.has(candidate.family) && crossFamilyReviewers.some((c) => !pickedReviewFamilies.has(c.family))) {
      continue
    }
    pickedReviewFamilies.add(candidate.family)
    reviewModels.push(makeEntry(candidate.option, 'high'))
  }
  if (reviewModels.length === 0) {
    // Only one model/family installed locally: still populate Review #1 if another distinct model exists
    const alt = ranked.find((item) => item.option.value !== buildPrimary.option.value)
    if (alt) {
      reviewModels.push(makeEntry(alt.option, 'high'))
    }
  }

  // 3. Pick Plan pool: prefer flagship (tier 3) or workhorse (tier 2)
  const planSorted = [...ranked].sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier
    return a.option.value.localeCompare(b.option.value, 'en')
  })
  const planModels: StageModelEntry[] = [makeEntry(planSorted[0]!.option, 'high')]
  const planSecondary = planSorted.find(
    (item) =>
      item.option.value !== planSorted[0]!.option.value &&
      item.tier >= 2
  )
  if (planSecondary) {
    planModels.push(makeEntry(planSecondary.option, 'default'))
  }

  // 4. Pick Ops pool: prefer economy (tier 1), fallback to lowest tier available
  const opsSorted = [...ranked].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    return a.option.value.localeCompare(b.option.value, 'en')
  })
  const opsModels: StageModelEntry[] = [makeEntry(opsSorted[0]!.option, 'default')]

  return {
    plan: {
      strategy: planModels.length >= 2 ? 'risk_tiered' : 'primary_fallback',
      models: planModels,
      note: ''
    },
    build: {
      strategy: buildModels.length >= 2 ? 'parallel_split' : 'primary_fallback',
      models: buildModels,
      note: ''
    },
    review: {
      strategy: reviewModels.length >= 2 ? 'risk_tiered' : 'primary_fallback',
      models: reviewModels,
      note: ''
    },
    ops: {
      strategy: 'primary_fallback',
      models: opsModels,
      note: ''
    }
  }
}
