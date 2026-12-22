// Auto-generated read-only bilingual stage notes (v2.3.2).
// Every stage note is derived purely from its ordered model pool (#1 primary, #2+ fallbacks)
// and each model's effort. Zero node:* or storage imports — shared identically by worker and panel.
import { DEFAULT_LOCALE, pickText, type UiLocale } from '../i18n'
import {
  MAX_NOTE_LENGTH,
  STAGE_ORDER,
  type EffortLevel,
  type ModelOption,
  type StageConfig,
  type StageId,
  type StageModelEntry,
  type StageStrategy
} from './schema-catalog'

export function getAutoNoteHint(locale: UiLocale = DEFAULT_LOCALE): string {
  return pickText(
    locale,
    'Auto-generated, updates live with the model pool',
    '自动生成，随模型池实时更新'
  )
}

/** Shortens common Orca agent prefixes cleanly for compact sidebar Select menus and stage notes. */
export function formatModelOptionLabel(option: Pick<ModelOption, 'value' | 'label'>): string {
  const value = option.value
  const lower = value.toLowerCase()
  if (lower.startsWith('antigravity/')) {
    return `agy/${value.slice('antigravity/'.length)}`
  }
  if (lower.startsWith('codex/')) {
    return `codex/${value.slice('codex/'.length)}`
  }
  if (lower.startsWith('claude/')) {
    return `claude/${value.slice('claude/'.length)}`
  }
  if (lower.startsWith('opencode/')) {
    return `oc/${value.slice('opencode/'.length)}`
  }
  if (lower.startsWith('opencode2/')) {
    return `oc2/${value.slice('opencode2/'.length)}`
  }
  return value
}

export type StageNoteModelEntry = Pick<StageModelEntry, 'model' | 'effort'>

export type StageNoteSource = Pick<StageConfig, 'strategy'> & {
  readonly models: readonly StageNoteModelEntry[]
}

function formatNoteEntry(entry: StageNoteModelEntry, locale: UiLocale): string {
  const label = formatModelOptionLabel({ value: entry.model, label: entry.model })
  const effort = entry.effort as EffortLevel
  return locale === 'zh' ? `${label}（${effort}）` : `${label} (${effort})`
}

export interface GenerateStageNoteOptions {
  stageId?: StageId
  strategy?: StageStrategy
}

/**
 * Deterministic bilingual note generator:
 *   0 models                          -> ''
 *   plan + risk_tiered (1 model)      -> EN: `Risk-tiered: <label> (<effort>)`
 *                                        ZH: `按风险分级：<label>（<effort>）`
 *   plan + risk_tiered (>=2 models)   -> EN: `Cross-collab (risk-tiered): <#1> ⇄ <#2>[ -> <#3>...]`
 *                                        ZH: `交叉配合（按风险分级）：<#1> ⇄ <#2>[ → <#3>...]`
 *   plan + parallel_split (>=2 models)-> EN: `Parallel collab: <#1> ∥ <#2>[ -> <#3>...]`
 *                                        ZH: `并行协作：<#1> ∥ <#2>[ → <#3>...]`
 *   other pools (1 model)             -> EN: `Primary: <label> (<effort>)`
 *                                        ZH: `主用：<label>（<effort>）`
 *   other pools (>=2 models)          -> EN: `Primary: <#1> (<effort>) | Fallback: <#2> (<effort>) -> <#3> (<effort>)`
 *                                        ZH: `主用：<#1>（<effort>）｜兜底：<#2>（<effort>） → <#3>（<effort>）`
 * Strictly bounded to MAX_NOTE_LENGTH (200 chars).
 */
export function generateStageNote(
  models: readonly StageNoteModelEntry[],
  locale: UiLocale = DEFAULT_LOCALE,
  options?: GenerateStageNoteOptions
): string {
  if (models.length === 0) {
    return ''
  }

  const primary = models[0]!
  const arrow = locale === 'zh' ? ' → ' : ' -> '
  const isPlanRiskTiered = options?.stageId === 'plan' && options?.strategy === 'risk_tiered'
  const isPlanParallelSplit = options?.stageId === 'plan' && options?.strategy === 'parallel_split'

  if (isPlanRiskTiered) {
    const prefix =
      models.length === 1
        ? pickText(locale, 'Risk-tiered: ', '按风险分级：')
        : pickText(locale, 'Cross-collab (risk-tiered): ', '交叉配合（按风险分级）：')
    const primaryPart = `${prefix}${formatNoteEntry(primary, locale)}`
    if (primaryPart.length > MAX_NOTE_LENGTH) {
      return primaryPart.slice(0, MAX_NOTE_LENGTH)
    }
    if (models.length === 1) {
      return primaryPart
    }
    let tail = ''
    let added = 0
    for (let i = 1; i < models.length; i += 1) {
      const sep = added === 0 ? ' ⇄ ' : arrow
      const piece = `${sep}${formatNoteEntry(models[i]!, locale)}`
      if (primaryPart.length + tail.length + piece.length > MAX_NOTE_LENGTH) {
        break
      }
      tail += piece
      added += 1
    }
    if (added === 0) {
      return primaryPart.length + 1 <= MAX_NOTE_LENGTH ? `${primaryPart}…` : primaryPart
    }
    const complete = `${primaryPart}${tail}`
    if (added < models.length - 1 && complete.length + 1 <= MAX_NOTE_LENGTH) {
      return `${complete}…`
    }
    return complete
  }

  if (isPlanParallelSplit && models.length >= 2) {
    const primaryPart = `${pickText(locale, 'Parallel collab: ', '并行协作：')}${formatNoteEntry(primary, locale)}`
    if (primaryPart.length > MAX_NOTE_LENGTH) {
      return primaryPart.slice(0, MAX_NOTE_LENGTH)
    }
    let tail = ''
    let added = 0
    for (let i = 1; i < models.length; i += 1) {
      const sep = added === 0 ? ' ∥ ' : arrow
      const piece = `${sep}${formatNoteEntry(models[i]!, locale)}`
      if (primaryPart.length + tail.length + piece.length > MAX_NOTE_LENGTH) {
        break
      }
      tail += piece
      added += 1
    }
    if (added === 0) {
      return primaryPart.length + 1 <= MAX_NOTE_LENGTH ? `${primaryPart}…` : primaryPart
    }
    const complete = `${primaryPart}${tail}`
    if (added < models.length - 1 && complete.length + 1 <= MAX_NOTE_LENGTH) {
      return `${complete}…`
    }
    return complete
  }

  const primaryPrefix = locale === 'zh' ? '主用：' : 'Primary: '
  const primaryPart = `${primaryPrefix}${formatNoteEntry(primary, locale)}`
  if (primaryPart.length > MAX_NOTE_LENGTH) {
    return primaryPart.slice(0, MAX_NOTE_LENGTH)
  }

  if (models.length === 1) {
    return primaryPart
  }

  const fallbackPrefix = locale === 'zh' ? '｜兜底：' : ' | Fallback: '
  let fallbackPart = ''
  let fallbackCount = 0
  for (let i = 1; i < models.length; i += 1) {
    const piece = `${fallbackCount > 0 ? arrow : ''}${formatNoteEntry(models[i]!, locale)}`
    if (
      primaryPart.length + fallbackPrefix.length + fallbackPart.length + piece.length >
      MAX_NOTE_LENGTH
    ) {
      break
    }
    fallbackPart += piece
    fallbackCount += 1
  }

  if (fallbackCount === 0) {
    return primaryPart.length + 1 <= MAX_NOTE_LENGTH ? `${primaryPart}…` : primaryPart
  }

  const complete = `${primaryPart}${fallbackPrefix}${fallbackPart}`
  if (fallbackCount < models.length - 1 && complete.length + 1 <= MAX_NOTE_LENGTH) {
    return `${complete}…`
  }
  return complete
}

/** Returns a copy of the stage whose note is regenerated from its current model pool & strategy. */
export function withAutoStageNote(
  stage: StageNoteSource,
  locale: UiLocale = DEFAULT_LOCALE,
  stageId?: StageId
): StageConfig {
  return {
    strategy: stage.strategy,
    models: stage.models.map((entry) => ({ model: entry.model, effort: entry.effort })),
    note: generateStageNote(stage.models, locale, { stageId, strategy: stage.strategy })
  }
}

/** Regenerates the note of all 4 stages from their model pools (strategy + models untouched). */
export function withAutoStageNotes(
  stages: Record<StageId, StageNoteSource>,
  locale: UiLocale = DEFAULT_LOCALE
): Record<StageId, StageConfig> {
  const next = {} as Record<StageId, StageConfig>
  for (const stageId of STAGE_ORDER) {
    next[stageId] = withAutoStageNote(stages[stageId], locale, stageId)
  }
  return next
}
