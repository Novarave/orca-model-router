// Managed-block marker parsing (bilingual EN/ZH header recognition), strict signature verification,
// routing input normalization (0..4 models/stage), and strict schemaVersion 3 validation.
import type { RoutingSaveInput } from '../protocol'
import {
  ALLOWED_STRATEGIES_BY_STAGE,
  BUILTIN_MODEL_OPTIONS,
  DEFAULT_LOCALE,
  HERMES_SUPPORTED_EFFORTS,
  MAX_MODELS_PER_STAGE,
  MAX_NOTE_LENGTH,
  ModelRouterError,
  STAGE_ORDER,
  VALID_EFFORT_SET,
  VALID_STRATEGY_SET,
  buildDispatchMap,
  buildDispatchTarget,
  coerceEffortForModel,
  generateStageNote,
  getStageTitle,
  getSupportedEffortsForModel,
  inferHermesNativeEfforts,
  inferOpenCodeNativeEfforts,
  isOpenCodeModel,
  pickText,
  validateModelId,
  withAutoStageNotes,
  type EffortLevel,
  type ModelOption,
  type RoutingConfig,
  type StageConfig,
  type StageDispatchConfig,
  type StageId,
  type StageModelEntry,
  type StageStrategy,
  type UiLocale
} from '../types'
import { isRecord } from './fs-safe'

export const MANAGED_BLOCK_START = '<!-- ORCA-MODEL-ROUTER:START -->'
export const MANAGED_BLOCK_END = '<!-- ORCA-MODEL-ROUTER:END -->'
export const MANAGED_BLOCK_SIGNATURE = '<!-- ORCA-MODEL-ROUTER:SIG v1 -->'
export const MANAGED_BLOCK_KNOWN_HEADER_EN =
  '## Global Multi-Model Dynamic Routing (Managed by Orca Multi-Model Router)'
export const MANAGED_BLOCK_KNOWN_HEADER_ZH =
  '## 全局多模型动态路由（由 Orca「多模型动态路由」自动维护）'
export const MANAGED_BLOCK_KNOWN_HEADERS: readonly string[] = [
  MANAGED_BLOCK_KNOWN_HEADER_EN,
  MANAGED_BLOCK_KNOWN_HEADER_ZH
] as const

export function getManagedBlockHeader(locale: UiLocale = DEFAULT_LOCALE): string {
  return locale === 'zh' ? MANAGED_BLOCK_KNOWN_HEADER_ZH : MANAGED_BLOCK_KNOWN_HEADER_EN
}

export const MALFORMED_MARKER_DETAIL =
  'Incomplete, reversed, or duplicate managed block markers detected; write skipped to protect existing rules'
export const AMBIGUOUS_MARKER_DETAIL =
  'Managed block markers without a valid signature header detected; write skipped to protect existing rules'
export const UNCLOSED_FENCE_DETAIL =
  'Unclosed Markdown code fence detected; write skipped to protect existing rules'
export const STALE_DISPATCH_DETAIL =
  'Config file is missing or has outdated dispatch entries; save or sync to refresh'

export function localizeMarkerDetail(detail: string, locale: UiLocale = DEFAULT_LOCALE): string {
  if (locale === 'en') return detail
  switch (detail) {
    case MALFORMED_MARKER_DETAIL:
      return '检测到不完整、倒置或重复的受管区块标记，为保护原有规则已跳过写入，请手动检查文件'
    case AMBIGUOUS_MARKER_DETAIL:
      return '检测到缺少有效签名头的受管区块标记，为保护原有规则已跳过写入，请手动检查文件'
    case UNCLOSED_FENCE_DETAIL:
      return '检测到未闭合的代码围栏，为保护原有规则已跳过写入，请手动检查文件'
    case STALE_DISPATCH_DETAIL:
      return '配置文件缺少或存在过期派发字段，保存或同步后将更新'
    default:
      return detail
  }
}

const MAX_STRICT_SIGNED_BLOCK_LINES = 30
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^\s*(`{3,}|~{3,})\s*$/
const EXPLICIT_SIG_LINE_RE = /^<!--\s*ORCA-MODEL-ROUTER:SIG\b.*-->$/

export interface CapabilityContext {
  knownModels: readonly ModelOption[]
  authoritativeModels: readonly ModelOption[] | null
}

export type MarkerState =
  | { kind: 'none' }
  | { kind: 'valid'; startOffset: number; endOffset: number }
  | { kind: 'malformed'; reason: 'syntax' | 'ambiguous' | 'unclosed_fence' }

export type ValidatedStoredConfigResult =
  | {
      ok: true
      config: RoutingConfig
      rawUpdatedAt: number
      diskDispatchValid: boolean
      capabilityUnverified: boolean
    }
  | { ok: false; code: 'unsupported_version' | 'invalid_schema'; message: string }

interface IndexedLine {
  text: string
  startOffset: number
  endOffset: number
}

interface ScannedMarkers {
  lines: IndexedLine[]
  starts: Array<{ lineIndex: number; startOffset: number; endOffset: number }>
  ends: Array<{ lineIndex: number; startOffset: number; endOffset: number }>
  unclosedFence: boolean
}

function stripUnsafeNoteTokens(value: string): string {
  return value
    .split(MANAGED_BLOCK_START)
    .join('')
    .split(MANAGED_BLOCK_END)
    .join('')
    .split(MANAGED_BLOCK_SIGNATURE)
    .join('')
    .split('<!--')
    .join('')
    .split('-->')
    .join('')
    .replace(/`/g, '')
}

export function sanitizeNote(value: unknown): string {
  if (typeof value !== 'string') return ''
  return stripUnsafeNoteTokens(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .trim()
    .slice(0, MAX_NOTE_LENGTH)
}

export function isValidModelId(raw: unknown): boolean {
  return validateModelId(raw).ok
}

function splitIndexedLines(content: string): IndexedLine[] {
  const lines: IndexedLine[] = []
  let pos = 0
  while (pos <= content.length) {
    const nlIdx = content.indexOf('\n', pos)
    if (nlIdx === -1) {
      const rawLine = content.slice(pos)
      const text = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      lines.push({ text, startOffset: pos, endOffset: pos + text.length })
      break
    }
    const rawLine = content.slice(pos, nlIdx)
    const text = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    lines.push({ text, startOffset: pos, endOffset: pos + text.length })
    pos = nlIdx + 1
  }
  return lines
}

function scanTopLevelMarkers(content: string): ScannedMarkers {
  const lines = splitIndexedLines(content)
  let activeFence: { char: '`' | '~'; length: number } | null = null
  const starts: Array<{ lineIndex: number; startOffset: number; endOffset: number }> = []
  const ends: Array<{ lineIndex: number; startOffset: number; endOffset: number }> = []

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (activeFence === null) {
      const openMatch = FENCE_OPEN_RE.exec(line.text)
      if (openMatch) {
        const fenceSeq = openMatch[1]!
        const info = openMatch[2] ?? ''
        const fenceChar = fenceSeq[0] as '`' | '~'
        if (!(fenceChar === '`' && info.includes('`'))) {
          activeFence = { char: fenceChar, length: fenceSeq.length }
          continue
        }
      }
    } else {
      const closeMatch = FENCE_CLOSE_RE.exec(line.text)
      if (closeMatch) {
        const closeSeq = closeMatch[1]!
        if (closeSeq[0] === activeFence.char && closeSeq.length >= activeFence.length) {
          activeFence = null
        }
      }
      continue
    }

    const trimmed = line.text.trim()
    if (trimmed === MANAGED_BLOCK_START) {
      starts.push({ lineIndex: i, startOffset: line.startOffset, endOffset: line.endOffset })
    } else if (trimmed === MANAGED_BLOCK_END) {
      ends.push({ lineIndex: i, startOffset: line.startOffset, endOffset: line.endOffset })
    }
  }

  return { lines, starts, ends, unclosedFence: activeFence !== null }
}

function hasKnownBlockSignature(
  lines: readonly IndexedLine[],
  startLineIdx: number,
  endLineIdx: number
): boolean {
  let sawExplicitSig = false
  let hasExactV1Sig = false
  for (let i = startLineIdx + 1; i < endLineIdx; i += 1) {
    const trimmed = lines[i]?.text.trim() ?? ''
    if (EXPLICIT_SIG_LINE_RE.test(trimmed)) {
      if (sawExplicitSig) {
        return false
      }
      sawExplicitSig = true
      if (trimmed !== MANAGED_BLOCK_SIGNATURE) {
        return false
      }
      hasExactV1Sig = true
    }
  }

  if (sawExplicitSig) {
    return hasExactV1Sig
  }

  // Fallback header recognition ONLY when no explicit SIG tag exists
  let inspectedNonEmpty = 0
  for (let i = startLineIdx + 1; i < endLineIdx; i += 1) {
    const trimmed = lines[i]?.text.trim() ?? ''
    if (!trimmed) continue
    if (MANAGED_BLOCK_KNOWN_HEADERS.includes(trimmed)) {
      return true
    }
    inspectedNonEmpty += 1
    if (inspectedNonEmpty >= 2) {
      break
    }
  }
  return false
}

export function inspectMarkers(content: string): MarkerState {
  const { lines, starts, ends, unclosedFence } = scanTopLevelMarkers(content)

  if (starts.length === 0 && ends.length === 0) {
    if (unclosedFence) {
      return { kind: 'malformed', reason: 'unclosed_fence' }
    }
    return { kind: 'none' }
  }

  if (starts.length === 1 && ends.length === 1 && starts[0]!.lineIndex < ends[0]!.lineIndex) {
    if (!hasKnownBlockSignature(lines, starts[0]!.lineIndex, ends[0]!.lineIndex)) {
      return { kind: 'malformed', reason: 'ambiguous' }
    }
    return {
      kind: 'valid',
      startOffset: starts[0]!.startOffset,
      endOffset: ends[0]!.endOffset
    }
  }

  return { kind: 'malformed', reason: 'syntax' }
}

/**
 * Strict proof for symlinked cleanup targets: requires EXACT `SIG v1` AND either
 * EN or ZH known header AND block line count <= 30, with ZERO legacy-heading fallback.
 */
export function hasStrictSignedBlock(content: string): boolean {
  const { lines, starts, ends, unclosedFence } = scanTopLevelMarkers(content)
  if (unclosedFence || starts.length !== 1 || ends.length !== 1) {
    return false
  }
  const startLineIdx = starts[0]!.lineIndex
  const endLineIdx = ends[0]!.lineIndex
  if (startLineIdx >= endLineIdx) {
    return false
  }
  const blockLineCount = endLineIdx - startLineIdx + 1
  if (blockLineCount > MAX_STRICT_SIGNED_BLOCK_LINES) {
    return false
  }

  let explicitSigCount = 0
  let hasExactV1Sig = false
  let hasKnownHeader = false

  for (let i = startLineIdx + 1; i < endLineIdx; i += 1) {
    const trimmed = lines[i]?.text.trim() ?? ''
    if (EXPLICIT_SIG_LINE_RE.test(trimmed)) {
      explicitSigCount += 1
      if (trimmed === MANAGED_BLOCK_SIGNATURE) {
        hasExactV1Sig = true
      } else {
        return false
      }
    }
    if (MANAGED_BLOCK_KNOWN_HEADERS.includes(trimmed)) {
      hasKnownHeader = true
    }
  }

  return explicitSigCount === 1 && hasExactV1Sig && hasKnownHeader
}

export function markerFailureDetail(
  reason: 'syntax' | 'ambiguous' | 'unclosed_fence',
  locale: UiLocale = DEFAULT_LOCALE
): string {
  const raw =
    reason === 'ambiguous'
      ? AMBIGUOUS_MARKER_DETAIL
      : reason === 'unclosed_fence'
        ? UNCLOSED_FENCE_DETAIL
        : MALFORMED_MARKER_DETAIL
  return localizeMarkerDetail(raw, locale)
}

export function upsertManagedBlock(existingContent: string, managedBlock: string): string {
  const state = inspectMarkers(existingContent)
  if (state.kind === 'malformed') {
    throw new ModelRouterError('malformed_markers', markerFailureDetail(state.reason, 'en'))
  }
  if (state.kind === 'valid') {
    const before = existingContent.slice(0, state.startOffset)
    const after = existingContent.slice(state.endOffset)
    return `${before}${managedBlock}${after}`
  }

  if (existingContent.length === 0) {
    return `${managedBlock}\n`
  }
  if (existingContent.endsWith('\n\n')) {
    return `${existingContent}${managedBlock}\n`
  }
  if (existingContent.endsWith('\n')) {
    return `${existingContent}\n${managedBlock}\n`
  }
  return `${existingContent}\n\n${managedBlock}\n`
}

export function removeManagedBlockFromText(
  existingContent: string
): { changed: boolean; nextContent: string } {
  const state = inspectMarkers(existingContent)
  if (state.kind === 'none') {
    return { changed: false, nextContent: existingContent }
  }
  if (state.kind === 'malformed') {
    throw new ModelRouterError('malformed_markers', markerFailureDetail(state.reason, 'en'))
  }

  const before = existingContent.slice(0, state.startOffset)
  const after = existingContent.slice(state.endOffset)
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n'

  if (before.length === 0) {
    const cleanedAfter = after.replace(/^\r?\n(?:\r?\n)?/, '')
    return { changed: true, nextContent: cleanedAfter }
  }

  if (/^\r?\n?$/.test(after)) {
    const trimmedBefore = before.replace(/(?:\r?\n){2}$/, eol)
    return { changed: true, nextContent: trimmedBefore }
  }

  const afterBlockLine = after.replace(/^\r?\n/, '')
  const trimmedAfter =
    /(?:\r?\n){2}$/.test(before) && /^\r?\n/.test(afterBlockLine)
      ? afterBlockLine.replace(/^\r?\n/, '')
      : afterBlockLine
  return { changed: true, nextContent: `${before}${trimmedAfter}` }
}

export function resolveExplicitDiskEfforts(
  model: string,
  authoritativeModels?: readonly ModelOption[] | null
):
  | { verified: true; supported: readonly Exclude<EffortLevel, 'default'>[] }
  | { verified: false } {
  if (model.startsWith('hermes/')) {
    return { verified: true, supported: inferHermesNativeEfforts(model) }
  }
  if (isOpenCodeModel(model)) {
    const matched = authoritativeModels?.find((item) => item.value === model)
    if (matched?.supportedEfforts !== undefined && matched.supportedEfforts.length > 0) {
      return { verified: true, supported: matched.supportedEfforts }
    }
    return { verified: true, supported: inferOpenCodeNativeEfforts(model) }
  }
  if (!authoritativeModels || authoritativeModels.length === 0) {
    return { verified: false }
  }
  const matched = authoritativeModels.find((item) => item.value === model)
  if (matched?.supportedEfforts !== undefined) {
    return { verified: true, supported: matched.supportedEfforts }
  }
  return { verified: false }
}

export function normalizeRoutingInput(
  input: RoutingSaveInput | RoutingConfig,
  now = Date.now(),
  capability: CapabilityContext = {
    knownModels: BUILTIN_MODEL_OPTIONS,
    authoritativeModels: null
  },
  options?: { allowUnverifiedEffort?: boolean }
): RoutingConfig {
  const rawLocale = isRecord(input) ? input.locale : undefined
  if (rawLocale !== undefined && rawLocale !== 'en' && rawLocale !== 'zh') {
    throw new ModelRouterError('invalid_locale', 'Invalid locale: must be "en" or "zh"')
  }
  const locale: UiLocale = rawLocale === 'zh' ? 'zh' : 'en'

  if (!isRecord(input) || !isRecord(input.stages)) {
    throw new ModelRouterError(
      'invalid_stage',
      pickText(locale, 'Invalid routing config: missing 4-stage definition', '路由配置格式无效，缺少 4 阶段配置定义')
    )
  }

  const normalizedStages = {} as Record<StageId, StageConfig>
  for (const stageId of STAGE_ORDER) {
    const stageTitle = getStageTitle(stageId, locale)
    const rawStage = input.stages[stageId]
    if (!isRecord(rawStage)) {
      throw new ModelRouterError(
        'invalid_stage',
        pickText(locale, `Missing stage config for "${stageTitle}"`, `缺少「${stageTitle}」阶段配置`)
      )
    }

    const rawStrategy = typeof rawStage.strategy === 'string' ? rawStage.strategy : ''
    const allowedStrategies = ALLOWED_STRATEGIES_BY_STAGE[stageId]
    if (
      !VALID_STRATEGY_SET.has(rawStrategy) ||
      !allowedStrategies.includes(rawStrategy as StageStrategy)
    ) {
      throw new ModelRouterError(
        'invalid_strategy',
        pickText(
          locale,
          `Stage "${stageTitle}" does not support strategy "${rawStrategy || 'unspecified'}"`,
          `「${stageTitle}」不支持协作策略「${rawStrategy || '未指定'}」`
        )
      )
    }
    const strategy = rawStrategy as StageStrategy

    if (!Array.isArray(rawStage.models)) {
      throw new ModelRouterError(
        'invalid_model',
        pickText(locale, `Stage "${stageTitle}" must have a models array`, `「${stageTitle}」模型列表格式无效`)
      )
    }
    if (rawStage.models.length > MAX_MODELS_PER_STAGE) {
      throw new ModelRouterError(
        'invalid_model',
        pickText(
          locale,
          `Stage "${stageTitle}" supports at most ${MAX_MODELS_PER_STAGE} models`,
          `「${stageTitle}」最多支持配置 ${MAX_MODELS_PER_STAGE} 个模型`
        )
      )
    }

    const seenModels = new Set<string>()
    const normalizedModels: StageModelEntry[] = []
    for (const rawEntry of rawStage.models) {
      if (!isRecord(rawEntry)) {
        throw new ModelRouterError(
          'invalid_model',
          pickText(locale, `Invalid model entry in "${stageTitle}"`, `「${stageTitle}」中存在无效的模型条目`)
        )
      }
      const rawModel = typeof rawEntry.model === 'string' ? rawEntry.model : ''
      if (CONTROL_CHAR_RE.test(rawModel)) {
        throw new ModelRouterError(
          'invalid_model',
          pickText(
            locale,
            'Model ID cannot contain control characters or newlines',
            '模型标识不能包含控制字符或换行符'
          )
        )
      }
      const checked = validateModelId(rawModel, locale)
      if (!checked.ok) {
        throw new ModelRouterError(checked.code, checked.message)
      }
      const model = checked.value
      if (seenModels.has(model)) {
        throw new ModelRouterError(
          'duplicate_model',
          pickText(
            locale,
            `Duplicate model "${model}" in "${stageTitle}"`,
            `「${stageTitle}」中存在重复模型（${model}），同一阶段内模型不可重复`
          )
        )
      }
      seenModels.add(model)

      if (typeof rawEntry.effort !== 'string' || !VALID_EFFORT_SET.has(rawEntry.effort)) {
        throw new ModelRouterError(
          'invalid_effort',
          pickText(
            locale,
            `Invalid effort level for "${model}" in "${stageTitle}"`,
            `「${stageTitle}」模型（${model}）的推理强度取值无效`
          )
        )
      }
      const effort = rawEntry.effort as EffortLevel

      if (effort !== 'default') {
        if (options?.allowUnverifiedEffort) {
          const explicitPool = capability.authoritativeModels ?? capability.knownModels
          const resolved = resolveExplicitDiskEfforts(model, explicitPool)
          if (resolved.verified && !resolved.supported.includes(effort)) {
            const rangeText =
              resolved.supported.length > 0
                ? resolved.supported.join(' / ')
                : pickText(locale, 'default only', '仅支持默认')
            throw new ModelRouterError(
              'invalid_effort',
              pickText(
                locale,
                `Model "${model}" in "${stageTitle}" does not support effort "${effort}" (allowed: ${rangeText})`,
                `「${stageTitle}」所选模型（${model}）不支持推理强度「${effort}」（可选：${rangeText}）`
              )
            )
          }
        } else {
          const supported = getSupportedEffortsForModel(model, capability.knownModels)
          if (supported !== undefined && !supported.includes(effort)) {
            const rangeText =
              supported.length > 0
                ? supported.join(' / ')
                : pickText(locale, 'default only', '仅支持默认')
            throw new ModelRouterError(
              'invalid_effort',
              pickText(
                locale,
                `Model "${model}" in "${stageTitle}" does not support effort "${effort}" (allowed: ${rangeText})`,
                `「${stageTitle}」所选模型（${model}）不支持推理强度「${effort}」（可选：${rangeText}）`
              )
            )
          }
        }
      }

      normalizedModels.push({ model, effort })
    }

    if (rawStage.note !== undefined && typeof rawStage.note !== 'string') {
      throw new ModelRouterError(
        'invalid_stage',
        pickText(locale, `Invalid note for "${stageTitle}"`, `「${stageTitle}」的备注格式无效`)
      )
    }

    normalizedStages[stageId] = {
      strategy,
      models: normalizedModels,
      note: generateStageNote(normalizedModels, locale, { stageId, strategy })
    }
  }

  const syncGlobalRules =
    typeof input.syncGlobalRules === 'boolean' ? input.syncGlobalRules : true

  return {
    schemaVersion: 3,
    locale,
    syncGlobalRules,
    updatedAt: now,
    stages: normalizedStages,
    dispatch: buildDispatchMap(normalizedStages)
  }
}

export function serializeRoutingConfig(config: RoutingConfig): RoutingConfig {
  const locale: UiLocale = config.locale === 'zh' ? 'zh' : 'en'
  const stages = withAutoStageNotes(config.stages, locale)
  return {
    schemaVersion: 3,
    locale,
    syncGlobalRules: config.syncGlobalRules,
    updatedAt: config.updatedAt,
    stages,
    dispatch: buildDispatchMap(stages)
  }
}

function validateStoredV3Stage(
  rawStage: unknown,
  stageId: StageId,
  locale: UiLocale,
  authoritativeModels?: readonly ModelOption[] | null
):
  | { ok: true; stage: StageConfig; capabilityUnverified: boolean; effortCoerced: boolean }
  | { ok: false; code: 'invalid_schema'; message: string } {
  const stageTitle = getStageTitle(stageId, locale)
  if (!isRecord(rawStage)) {
    return {
      ok: false,
      code: 'invalid_schema',
      message: pickText(
        locale,
        `Config file is missing stage "${stageTitle}"; automatic overwrite blocked`,
        `路由配置文件缺少「${stageTitle}」阶段定义，已阻止自动覆盖`
      )
    }
  }
  if (
    typeof rawStage.strategy !== 'string' ||
    !VALID_STRATEGY_SET.has(rawStage.strategy) ||
    !ALLOWED_STRATEGIES_BY_STAGE[stageId].includes(rawStage.strategy as StageStrategy)
  ) {
    return {
      ok: false,
      code: 'invalid_schema',
      message: pickText(
        locale,
        `Invalid strategy in stage "${stageTitle}"; automatic overwrite blocked`,
        `路由配置文件中「${stageTitle}」的协作策略无效，已阻止自动覆盖`
      )
    }
  }
  if (!Array.isArray(rawStage.models)) {
    return {
      ok: false,
      code: 'invalid_schema',
      message: pickText(
        locale,
        `Invalid models array in stage "${stageTitle}"; automatic overwrite blocked`,
        `路由配置文件中「${stageTitle}」模型池格式无效，已阻止自动覆盖`
      )
    }
  }
  if (rawStage.models.length > MAX_MODELS_PER_STAGE) {
    return {
      ok: false,
      code: 'invalid_schema',
      message: pickText(
        locale,
        `Stage "${stageTitle}" exceeds the ${MAX_MODELS_PER_STAGE}-model limit; automatic overwrite blocked`,
        `路由配置文件中「${stageTitle}」模型数量超过 ${MAX_MODELS_PER_STAGE} 个上限，已阻止自动覆盖`
      )
    }
  }

  const seenModels = new Set<string>()
  const models: StageModelEntry[] = []
  let capabilityUnverified = false
  let effortCoerced = false

  for (const rawEntry of rawStage.models) {
    if (!isRecord(rawEntry)) {
      return {
        ok: false,
        code: 'invalid_schema',
        message: pickText(
          locale,
          `Invalid model entry in stage "${stageTitle}"; automatic overwrite blocked`,
          `路由配置文件中「${stageTitle}」包含无效模型条目，已阻止自动覆盖`
        )
      }
    }
    if (typeof rawEntry.model !== 'string' || !isValidModelId(rawEntry.model)) {
      return {
        ok: false,
        code: 'invalid_schema',
        message: pickText(
          locale,
          `Invalid model ID in stage "${stageTitle}"; automatic overwrite blocked`,
          `路由配置文件中「${stageTitle}」的模型标识无效，已阻止自动覆盖`
        )
      }
    }
    if (seenModels.has(rawEntry.model)) {
      return {
        ok: false,
        code: 'invalid_schema',
        message: pickText(
          locale,
          `Duplicate model ID in stage "${stageTitle}"; automatic overwrite blocked`,
          `路由配置文件中「${stageTitle}」存在重复模型标识，已阻止自动覆盖`
        )
      }
    }
    seenModels.add(rawEntry.model)

    if (typeof rawEntry.effort !== 'string' || !VALID_EFFORT_SET.has(rawEntry.effort)) {
      return {
        ok: false,
        code: 'invalid_schema',
        message: pickText(
          locale,
          `Invalid effort level in stage "${stageTitle}"; automatic overwrite blocked`,
          `路由配置文件中「${stageTitle}」的推理强度取值无效，已阻止自动覆盖`
        )
      }
    }
    let effort = rawEntry.effort as EffortLevel
    if (effort !== 'default') {
      const resolved = resolveExplicitDiskEfforts(rawEntry.model, authoritativeModels)
      if (resolved.verified) {
        if (!resolved.supported.includes(effort)) {
          if (rawEntry.model.startsWith('hermes/') && HERMES_SUPPORTED_EFFORTS.includes(effort)) {
            effort = coerceEffortForModel(effort, rawEntry.model)
            effortCoerced = true
          } else {
            return {
              ok: false,
              code: 'invalid_schema',
              message: pickText(
                locale,
                `Model "${rawEntry.model}" in "${stageTitle}" does not support effort "${effort}"; automatic overwrite blocked`,
                `路由配置文件中「${stageTitle}」模型（${rawEntry.model}）不支持推理强度「${effort}」，已阻止自动覆盖`
              )
            }
          }
        }
      } else {
        capabilityUnverified = true
      }
    }
    models.push({ model: rawEntry.model, effort })
  }

  if (rawStage.note !== undefined) {
    if (typeof rawStage.note !== 'string') {
      return {
        ok: false,
        code: 'invalid_schema',
        message: pickText(
          locale,
          `Invalid note format in stage "${stageTitle}"; automatic overwrite blocked`,
          `路由配置文件中「${stageTitle}」的备注格式无效，已阻止自动覆盖`
        )
      }
    }
    if (rawStage.note.length > MAX_NOTE_LENGTH) {
      return {
        ok: false,
        code: 'invalid_schema',
        message: pickText(
          locale,
          `Note in stage "${stageTitle}" exceeds ${MAX_NOTE_LENGTH} characters; automatic overwrite blocked`,
          `路由配置文件中「${stageTitle}」的备注超过 ${MAX_NOTE_LENGTH} 字符上限，已阻止自动覆盖`
        )
      }
    }
  }

  return {
    ok: true,
    stage: {
      strategy: rawStage.strategy as StageStrategy,
      models,
      note: generateStageNote(models, locale, { stageId, strategy: rawStage.strategy as StageStrategy })
    },
    capabilityUnverified,
    effortCoerced
  }
}

function dispatchTargetMatches(
  actualEntry: unknown,
  expectedEntry: ReturnType<typeof buildDispatchTarget>
): boolean {
  if (!isRecord(actualEntry)) {
    return false
  }
  if (
    actualEntry.executable !== expectedEntry.executable ||
    actualEntry.commandTemplate !== expectedEntry.commandTemplate
  ) {
    return false
  }
  const expectedKeys = Object.keys(expectedEntry) as Array<keyof typeof expectedEntry>
  const actualKeys = Object.keys(actualEntry)
  if (actualKeys.length !== expectedKeys.length) {
    return false
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(actualEntry, key)) {
      return false
    }
    if (actualEntry[key] !== expectedEntry[key]) {
      return false
    }
  }
  return true
}

export function dispatchMapsMatch(
  rawDispatch: unknown,
  expected: Record<StageId, StageDispatchConfig>
): boolean {
  if (!isRecord(rawDispatch)) {
    return false
  }
  if (Object.keys(rawDispatch).length !== STAGE_ORDER.length) {
    return false
  }
  for (const stageId of STAGE_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(rawDispatch, stageId)) {
      return false
    }
    const actualStage = rawDispatch[stageId]
    const expectedStage = expected[stageId]
    if (!isRecord(actualStage)) {
      return false
    }
    if (Object.keys(actualStage).length !== 2) {
      return false
    }
    if (actualStage.strategy !== expectedStage.strategy) {
      return false
    }
    if (
      !Array.isArray(actualStage.targets) ||
      actualStage.targets.length !== expectedStage.targets.length
    ) {
      return false
    }
    for (let i = 0; i < expectedStage.targets.length; i += 1) {
      if (!dispatchTargetMatches(actualStage.targets[i], expectedStage.targets[i]!)) {
        return false
      }
    }
  }
  return true
}

export function validateStoredConfig(
  raw: unknown,
  capability: CapabilityContext = {
    knownModels: BUILTIN_MODEL_OPTIONS,
    authoritativeModels: null
  }
): ValidatedStoredConfigResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      code: 'invalid_schema',
      message: 'Routing config top-level structure is invalid; automatic overwrite blocked'
    }
  }

  if (raw.locale !== undefined && raw.locale !== 'en' && raw.locale !== 'zh') {
    return {
      ok: false,
      code: 'invalid_schema',
      message: 'Routing config has an invalid locale field (expected "en" or "zh"); automatic overwrite blocked'
    }
  }
  const locale: UiLocale = raw.locale === 'zh' ? 'zh' : 'en'

  if (raw.schemaVersion !== 3) {
    const versionTag =
      typeof raw.schemaVersion === 'number' && Number.isFinite(raw.schemaVersion)
        ? `v${raw.schemaVersion}`
        : pickText(locale, 'unknown', '未知版本')
    return {
      ok: false,
      code: 'unsupported_version',
      message: pickText(
        locale,
        `Routing config schema version (${versionTag}) is not supported; automatic overwrite blocked`,
        `路由配置文件结构版本（${versionTag}）不受当前插件支持，已阻止自动覆盖`
      )
    }
  }

  if (typeof raw.syncGlobalRules !== 'boolean') {
    return {
      ok: false,
      code: 'invalid_schema',
      message: pickText(
        locale,
        'Routing config is missing a valid syncGlobalRules boolean; automatic overwrite blocked',
        '路由配置文件缺少有效的全局规则同步开关字段，已阻止自动覆盖'
      )
    }
  }

  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt <= 0) {
    return {
      ok: false,
      code: 'invalid_schema',
      message: pickText(
        locale,
        'Routing config is missing a valid updatedAt timestamp; automatic overwrite blocked',
        '路由配置文件缺少有效的更新时间字段，已阻止自动覆盖'
      )
    }
  }

  if (!isRecord(raw.stages)) {
    return {
      ok: false,
      code: 'invalid_schema',
      message: pickText(
        locale,
        'Routing config is missing the 4-stage stages mapping; automatic overwrite blocked',
        '路由配置文件缺少 4 阶段映射，已阻止自动覆盖'
      )
    }
  }

  const stages = {} as Record<StageId, StageConfig>
  let capabilityUnverified = false
  let effortCoerced = false
  for (const stageId of STAGE_ORDER) {
    const checked = validateStoredV3Stage(
      raw.stages[stageId],
      stageId,
      locale,
      capability.authoritativeModels
    )
    if (!checked.ok) {
      return checked
    }
    stages[stageId] = checked.stage
    if (checked.capabilityUnverified) {
      capabilityUnverified = true
    }
    if (checked.effortCoerced) {
      effortCoerced = true
    }
  }

  const expectedDispatch = buildDispatchMap(stages)
  const diskDispatchValid = !effortCoerced && dispatchMapsMatch(raw.dispatch, expectedDispatch)

  const config: RoutingConfig = {
    schemaVersion: 3,
    locale,
    syncGlobalRules: raw.syncGlobalRules,
    updatedAt: raw.updatedAt,
    stages,
    dispatch: expectedDispatch
  }

  return {
    ok: true,
    config,
    rawUpdatedAt: raw.updatedAt,
    diskDispatchValid,
    capabilityUnverified
  }
}

export function parseStoredConfig(
  raw: unknown,
  capability?: CapabilityContext
): RoutingConfig | null {
  const checked = validateStoredConfig(raw, capability)
  return checked.ok ? checked.config : null
}
