// Official vendor API list pricing (USD per 1M tokens) and cost calculation helpers.
// Strictly zero node:* imports — safe in both worker and panel.
import type { ModelPricePerM, UsageTokenBucket } from './types'

const PRIVATE_OR_LOCAL_PREFIX_RE = /(?:^|\/)(?:group|private|local|ollama|lmstudio|vllm|custom)\//i
const UNPRICED_ALIAS_RE =
  /(?:^|[-_/: ])(?:worker|orchestrator|nyro|opencode-go|synthetic|unknown|promo)(?:$|[-_/: ])|(?:^|[-_:])free$/i

/**
 * Verified official published vendor API list prices (USD per 1M tokens).
 * Ordered from most specific to least specific within each vendor family.
 */
export const OFFICIAL_MODEL_PRICING: ReadonlyArray<{ pattern: RegExp; price: ModelPricePerM }> = [
  // Anthropic Claude
  { pattern: /^claude[-_ ]?opus[-_ ]?5[.-]5[-_ ]?fast\b/i, price: { input: 8, cached: 0.4, cacheWrite: 10, output: 40 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?opus\b/i, price: { input: 4, cached: 0.2, cacheWrite: 5, output: 20 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?5(?:[.-]0)?\b|^claude[-_ ]?5(?:[.-]0)?[-_ ]?opus\b/i, price: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 } },
  { pattern: /^claude[-_ ]?fable[-_ ]?5[.-]2\b|^claude[-_ ]?5[.-]2[-_ ]?fable\b/i, price: { input: 8, cached: 0.2, cacheWrite: 10, output: 40 } },
  { pattern: /^claude[-_ ]?sonnet[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?sonnet\b/i, price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 } },
  { pattern: /^claude[-_ ]?sonnet[-_ ]?5(?:[.-]0)?\b|^claude[-_ ]?5(?:[.-]0)?[-_ ]?sonnet\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2.5, output: 10 } },
  { pattern: /^claude[-_ ]?haiku[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?haiku\b/i, price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?4[.-][5-8]\b|^claude[-_ ]?4[.-][5-8][-_ ]?opus\b/i, price: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?4(?:[.-][01])?\b|^claude[-_ ]?4(?:[.-][01])?[-_ ]?opus\b/i, price: { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 } },
  { pattern: /^claude[-_ ]?sonnet[-_ ]?4(?:[.-][056])?\b|^claude[-_ ]?4(?:[.-][056])?[-_ ]?sonnet\b|^claude[-_ ]?3[.-][57][-_ ]?sonnet\b/i, price: { input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 } },
  { pattern: /^claude[-_ ]?haiku[-_ ]?4[.-]5\b|^claude[-_ ]?4[.-]5[-_ ]?haiku\b/i, price: { input: 1, cached: 0.1, cacheWrite: 1.25, output: 5 } },
  { pattern: /^claude[-_ ]?haiku[-_ ]?4(?:[.-]0)?\b|^claude[-_ ]?3[.-]5[-_ ]?haiku\b/i, price: { input: 0.8, cached: 0.08, cacheWrite: 1, output: 4 } },

  // OpenAI GPT / o-series
  { pattern: /^gpt[-_ ]?6[.-][23][-_ ]?astra\b/i, price: { input: 8, cached: 0.4, cacheWrite: 10, output: 40 } },
  { pattern: /^gpt[-_ ]?6(?:[.-]0)?[-_ ]?astra\b/i, price: { input: 10, cached: 1, cacheWrite: 10, output: 50 } },
  { pattern: /^gpt[-_ ]?6(?:[.-][012])?[-_ ]?sol\b/i, price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 } },
  { pattern: /^gpt[-_ ]?6(?:[.-][01])?[-_ ]?terra\b/i, price: { input: 1, cached: 0.05, cacheWrite: 1.25, output: 5 } },
  { pattern: /^gpt[-_ ]?6(?:[.-]0)?[-_ ]?luna\b/i, price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?sol\b/i, price: { input: 5, cached: 0.5, cacheWrite: 5, output: 30 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?terra\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2, output: 12 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?luna\b/i, price: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 1.2 } },
  { pattern: /^gpt[-_ ]?5[.-][45][-_ ]?pro\b/i, price: { input: 30, cached: 30, cacheWrite: 30, output: 180 } },
  { pattern: /^gpt[-_ ]?5[.-]5\b/i, price: { input: 5, cached: 0.5, cacheWrite: 5, output: 30 } },
  { pattern: /^gpt[-_ ]?5[.-]4[-_ ]?nano\b/i, price: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 1.25 } },
  { pattern: /^gpt[-_ ]?5[.-]4[-_ ]?mini\b/i, price: { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 4.5 } },
  { pattern: /^gpt[-_ ]?5[.-]4\b/i, price: { input: 2.5, cached: 0.25, cacheWrite: 2.5, output: 15 } },
  { pattern: /^gpt[-_ ]?5[.-]2[-_ ]?pro\b/i, price: { input: 21, cached: 21, cacheWrite: 21, output: 168 } },
  { pattern: /^gpt[-_ ]?5[.-][23]\b(?![-_ ]?(?:mini|nano|pro)\b)/i, price: { input: 1.75, cached: 0.175, cacheWrite: 1.75, output: 14 } },
  { pattern: /^gpt[-_ ]?5[-_ ]?pro\b/i, price: { input: 15, cached: 15, cacheWrite: 15, output: 120 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?[-_ ]?(?:codex[-_ ]?)?nano\b/i, price: { input: 0.05, cached: 0.005, cacheWrite: 0.05, output: 0.4 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?[-_ ]?(?:codex[-_ ]?)?mini\b/i, price: { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?\b|^codex[-_ ]?mini\b/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /^gpt[-_ ]?4\.1[-_ ]?nano\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gpt[-_ ]?4\.1[-_ ]?mini\b/i, price: { input: 0.4, cached: 0.1, cacheWrite: 0.4, output: 1.6 } },
  { pattern: /^gpt[-_ ]?4\.1\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /^gpt[-_ ]?4o[-_ ]?mini\b/i, price: { input: 0.15, cached: 0.075, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /^(?:chatgpt[-_ ]?)?gpt[-_ ]?4o\b/i, price: { input: 2.5, cached: 1.25, cacheWrite: 2.5, output: 10 } },
  { pattern: /^o4[-_ ]?mini\b/i, price: { input: 1.1, cached: 0.275, cacheWrite: 1.1, output: 4.4 } },
  { pattern: /^o3[-_ ]?mini\b/i, price: { input: 1.1, cached: 0.55, cacheWrite: 1.1, output: 4.4 } },
  { pattern: /^o3\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /^o1\b/i, price: { input: 15, cached: 7.5, cacheWrite: 15, output: 60 } },

  // Google Gemini
  { pattern: /^gemini[-_ ]?4[-_ ]?carbon\b/i, price: { input: 4, cached: 0.2, cacheWrite: 4, output: 20 } },
  { pattern: /^gemini[-_ ]?4[-_ ]?neon\b/i, price: { input: 3, cached: 0.15, cacheWrite: 3, output: 15 } },
  { pattern: /^gemini[-_ ]?4[-_ ]?hydrogen\b/i, price: { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 } },
  { pattern: /^gemini[-_ ]?(?:4[-_ ]?)?helium\b/i, price: { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 } },
  { pattern: /^gemini[-_ ]?3\.8[-_ ]?flash\b/i, price: { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 3.75 } },
  { pattern: /^gemini[-_ ]?3(?:\.[01])?[-_ ]?pro\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2, output: 12 } },
  { pattern: /^gemini[-_ ]?3(?:\.0)?[-_ ]?flash\b/i, price: { input: 0.5, cached: 0.05, cacheWrite: 0.5, output: 3 } },
  { pattern: /^gemini[-_ ]?2(?:\.0|\.5)?[-_ ]?flash[-_ ]?lite\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gemini[-_ ]?2\.0[-_ ]?flash\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gemini[-_ ]?2\.5[-_ ]?flash\b/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 2.5 } },
  { pattern: /^gemini[-_ ]?2\.5[-_ ]?pro\b/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },

  // DeepSeek
  { pattern: /^deepseek[-_ ]?v4(?:\.\d+)?[-_ ]?pro\b/i, price: { input: 1.32, cached: 0.044, cacheWrite: 1.32, output: 3.96 } },
  { pattern: /^deepseek[-_ ]?(?:v4(?:\.\d+)?[-_ ]?)?flash\b/i, price: { input: 0.3, cached: 0.006, cacheWrite: 0.3, output: 1.2 } },
  { pattern: /^deepseek[-_ ]?(?:r1|reasoner)\b/i, price: { input: 0.55, cached: 0.14, cacheWrite: 0.55, output: 2.19 } },
  { pattern: /^deepseek[-_ ]?(?:v3(?:[.-][12])?|chat|coder)\b/i, price: { input: 0.27, cached: 0.07, cacheWrite: 0.27, output: 1.1 } },

  // Qwen
  { pattern: /^qwen[-_ ]?(?:turbo|flash)\b|^qwen3\.8[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.03, cacheWrite: 0.15, output: 0.47 } },
  { pattern: /^qwen4[-_ ]?max\b/i, price: { input: 1.5, cached: 0.3, cacheWrite: 1.5, output: 4.5 } },
  { pattern: /^qwen3\.8[-_ ]?max\b/i, price: { input: 2, cached: 0.4, cacheWrite: 2, output: 6 } },
  { pattern: /^qwen(?:2\.5|3)?[-_ ]?coder\b/i, price: { input: 0.3, cached: 0.06, cacheWrite: 0.3, output: 1.2 } },
  { pattern: /^qwen(?:3)?[-_ ]?max\b/i, price: { input: 1.6, cached: 0.32, cacheWrite: 1.6, output: 6.4 } },
  { pattern: /^(?:qwen(?:2\.5|3|[-_ ]?plus)|qwq)\b/i, price: { input: 0.4, cached: 0.08, cacheWrite: 0.4, output: 1.6 } },

  // Zhipu GLM
  { pattern: /^glm[-_ ]?5[.-]3[-_ ]?flashx\b/i, price: { input: 0.37, cached: 0.075, cacheWrite: 0.37, output: 1.25 } },
  { pattern: /^glm[-_ ]?5[.-]3[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.03, cacheWrite: 0.15, output: 0.5 } },
  { pattern: /^glm[-_ ]?5[.-][34]\b/i, price: { input: 1.4, cached: 0.26, cacheWrite: 1.4, output: 4.4 } },
  { pattern: /^glm[-_ ]?5\b/i, price: { input: 1, cached: 0.2, cacheWrite: 1, output: 3.2 } },
  { pattern: /^glm[-_ ]?4(?:[.-]5)?[-_ ]?(?:air|flash)\b/i, price: { input: 0.2, cached: 0.04, cacheWrite: 0.2, output: 1.1 } },
  { pattern: /^glm[-_ ]?4(?:[.-][567]|[-_ ]?plus)?\b/i, price: { input: 0.6, cached: 0.11, cacheWrite: 0.6, output: 2.2 } },

  // Moonshot Kimi
  { pattern: /^kimi[-_ ]?k3[.-]1[-_ ]?pro\b/i, price: { input: 1.2, cached: 0.2, cacheWrite: 1.2, output: 4.8 } },
  { pattern: /^kimi[-_ ]?k2[.-][67]\b/i, price: { input: 0.95, cached: 0.19, cacheWrite: 0.95, output: 4 } },
  { pattern: /^(?:kimi[-_ ]?k2(?:\.5)?|moonshot[-_ ]?v1)\b/i, price: { input: 0.6, cached: 0.15, cacheWrite: 0.6, output: 2.5 } },

  // MiniMax
  { pattern: /^minimax[-_ ]?m3(?:\.[015])?[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.015, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /^minimax[-_ ]?(?:m[123](?:\.[15])?|text)\b/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 1.2 } },

  // xAI Grok
  { pattern: /^grok[-_ ]?4[.-]7\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 6 } },
  { pattern: /^grok[-_ ]?(?:3[-_ ]?mini|4[-_ ]?fast)\b/i, price: { input: 0.3, cached: 0.075, cacheWrite: 0.3, output: 0.5 } },
  { pattern: /^grok[-_ ]?[234]\b/i, price: { input: 3, cached: 0.75, cacheWrite: 3, output: 15 } },

  // Mistral
  { pattern: /^(?:codestral|devstral)\b/i, price: { input: 0.3, cached: 0.3, cacheWrite: 0.3, output: 0.9 } },
  { pattern: /^mistral[-_ ]?small\b/i, price: { input: 0.1, cached: 0.1, cacheWrite: 0.1, output: 0.3 } },
  { pattern: /^mistral[-_ ]?large\b/i, price: { input: 2, cached: 2, cacheWrite: 2, output: 6 } },

  // Doubao / Seed & Amazon Nova
  { pattern: /^(?:doubao[-_ ]?(?:seed|1[.-]5[-_ ]?pro)|seed[-_ ]?1[.-]6)\b/i, price: { input: 0.12, cached: 0.024, cacheWrite: 0.12, output: 0.3 } },
  { pattern: /^nova[-_ ]?micro\b/i, price: { input: 0.035, cached: 0.00875, cacheWrite: 0.035, output: 0.14 } },
  { pattern: /^nova[-_ ]?lite\b/i, price: { input: 0.06, cached: 0.015, cacheWrite: 0.06, output: 0.24 } },
  { pattern: /^nova[-_ ]?pro\b/i, price: { input: 0.8, cached: 0.2, cacheWrite: 0.8, output: 3.2 } }
]

/**
 * Normalize a raw model ID from any local CLI log into a clean canonical display name.
 * Strips provider/relay prefixes (e.g. `antigravity/`, `workbuddy/cn:`), effort suffixes, and bracket tags.
 */
export function normalizeUsageModelName(raw: string | null | undefined): string {
  let s = String(raw ?? '').trim()
  if (!s) return 'unknown'
  if (s.includes('/')) {
    const parts = s.split('/').filter(Boolean)
    s = parts[parts.length - 1] ?? s
  }
  s = s.replace(/^(?:cn|us|eu|ap|global):/i, '')
  s = s.replace(/^(?:(?:us|eu|ap|global)\.)?(?:anthropic|amazon|google|meta|mistral|deepseek)\./i, '')
  s = s.replace(/\[\d+[km]\]$/i, '')
  s = s.replace(/-(?:xhigh|high|medium|low|minimal|none|max|thinking)$/i, '')
  return s.trim() || 'unknown'
}

export function isUnpricedModelIdentifier(rawModel: string | null | undefined): boolean {
  const raw = String(rawModel ?? '').trim()
  if (!raw || raw === '<synthetic>' || raw === 'unknown' || raw === '__unknown__') {
    return true
  }
  return PRIVATE_OR_LOCAL_PREFIX_RE.test(raw) || UNPRICED_ALIAS_RE.test(raw)
}

export function lookupOfficialModelPrice(rawModel: string | null | undefined): ModelPricePerM | null {
  if (isUnpricedModelIdentifier(rawModel)) {
    return null
  }
  const normalized = normalizeUsageModelName(rawModel)
  for (const entry of OFFICIAL_MODEL_PRICING) {
    if (entry.pattern.test(normalized)) {
      return entry.price
    }
  }
  return null
}

/**
 * Compute estimated official API cost (USD) for a canonical token bucket.
 * `inputTokens` MUST be uncached input (excluding `cacheReadTokens` and `cacheWriteTokens`).
 */
export function calculateUsageCostUsd(
  bucket: Pick<UsageTokenBucket, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens'>,
  price: ModelPricePerM | null
): number | null {
  if (!price) return null
  const cost =
    (Math.max(0, bucket.inputTokens) * price.input +
      Math.max(0, bucket.cacheReadTokens) * price.cached +
      Math.max(0, bucket.cacheWriteTokens) * price.cacheWrite +
      Math.max(0, bucket.outputTokens) * price.output) /
    1_000_000
  return Number.isFinite(cost) && cost >= 0 ? cost : null
}

export function computeCacheHitRate(inputTokens: number, cacheReadTokens: number): number {
  const denom = Math.max(0, inputTokens) + Math.max(0, cacheReadTokens)
  if (denom <= 0) return 0
  return Math.min(100, Math.max(0, (Math.max(0, cacheReadTokens) / denom) * 100))
}

export function formatTokenCount(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

export function formatUsd(usd: number | null | undefined): string {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return '—'
  if (usd === 0) return '$0.00'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 10) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}
