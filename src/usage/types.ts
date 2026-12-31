// Pure token-usage & official API cost analytics types (zero node:* imports).
// Shared identically between worker and panel.

export type UsageRangeId = '1d' | '3d' | '7d' | '30d' | '365d'

export interface ModelPricePerM {
  /** USD per 1M uncached input tokens. */
  input: number
  /** USD per 1M cached read input tokens. */
  cached: number
  /** USD per 1M cache write / creation tokens. */
  cacheWrite: number
  /** USD per 1M output tokens (including reasoning tokens). */
  output: number
}

export interface UsageTokenBucket {
  /** Uncached input tokens (canonical: does NOT include cacheRead or cacheWrite). */
  inputTokens: number
  /** Output tokens (including reasoning tokens when reported separately). */
  outputTokens: number
  /** Cache read / hit tokens. */
  cacheReadTokens: number
  /** Cache write / creation tokens. */
  cacheWriteTokens: number
  /** Reasoning / thinking tokens (informational subset of outputTokens). */
  reasoningTokens: number
  /** Total tokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens. */
  totalTokens: number
  /** Number of turns / API call batches counted in this bucket. */
  turns: number
}

export interface UsageModelBreakdown extends UsageTokenBucket {
  model: string
  unitPrice: ModelPricePerM | null
  estimatedCostUsd: number | null
  /** Percentage share (0..100) of total tokens within the parent scope (project or overall). */
  sharePercent: number
  /** Percentage share (0..100) of priced cost within the parent scope, or null if unpriced. */
  costSharePercent: number | null
  /** Cache hit rate (0..100) = cacheRead / (input + cacheRead). */
  cacheHitRate: number
}

export interface UsageProjectSummary extends UsageTokenBucket {
  projectKey: string
  projectName: string
  estimatedCostUsd: number | null
  unpricedTokens: number
  /** Percentage share (0..100) of grand total tokens across all projects in range. */
  sharePercent: number
  /** Percentage share (0..100) of grand total priced cost across all projects. */
  costSharePercent: number | null
  cacheHitRate: number
  models: UsageModelBreakdown[]
}

export interface UsageSnapshot {
  generatedAt: number
  range: UsageRangeId
  rangeStartAt: number
  totals: UsageTokenBucket & {
    estimatedCostUsd: number | null
    unpricedTokens: number
    cacheHitRate: number
    projectCount: number
    modelCount: number
  }
  projects: UsageProjectSummary[]
  models: UsageModelBreakdown[]
  sourcesScanned: string[]
}

export const USAGE_RANGE_MS: Record<UsageRangeId, number> = {
  '1d': 24 * 3600_000,
  '3d': 3 * 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
  '30d': 30 * 24 * 3600_000,
  '365d': 365 * 24 * 3600_000
}

export const USAGE_RANGE_ORDER: readonly UsageRangeId[] = ['1d', '3d', '7d', '30d', '365d']
