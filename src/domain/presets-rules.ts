// Pure domain config helpers, cross-family evaluation, config equality, and 2D stage x strategy copy.
// Zero node:* imports, zero storage imports, zero hardcoded private presets.

import {
  DEFAULT_LOCALE,
  STAGE_STRATEGY_COPY_I18N,
  pickText,
  type StrategyStageCopy,
  type UiLocale
} from '../i18n'
import {
  STAGE_META,
  STAGE_ORDER,
  buildDispatchMap,
  formatFamilyLabel,
  inferModelFamily,
  isSameModelFamily,
  shortModelLabel,
  type CrossFamilyWarning,
  type RoutingConfig,
  type StageConfig,
  type StageId,
  type StageStrategy
} from './schema-catalog'

export function getStageStrategyCopy(
  stageId: StageId,
  strategy: StageStrategy,
  locale: UiLocale = DEFAULT_LOCALE
): StrategyStageCopy | undefined {
  return STAGE_STRATEGY_COPY_I18N[locale][stageId][strategy]
}

export function getAllDefaultNotesForStage(stageId: StageId): Set<string> {
  const out = new Set<string>()
  for (const locale of ['en', 'zh'] as const) {
    const entries = STAGE_STRATEGY_COPY_I18N[locale][stageId]
    for (const entry of Object.values(entries)) {
      if (entry?.defaultNote) {
        out.add(entry.defaultNote.trim())
      }
    }
  }
  return out
}

export function cloneStageConfig(stage: StageConfig): StageConfig {
  return {
    strategy: stage.strategy,
    models: stage.models.map((entry) => ({ model: entry.model, effort: entry.effort })),
    note: stage.note
  }
}

export function cloneStages(stages: Record<StageId, StageConfig>): Record<StageId, StageConfig> {
  return {
    plan: cloneStageConfig(stages.plan),
    build: cloneStageConfig(stages.build),
    review: cloneStageConfig(stages.review),
    ops: cloneStageConfig(stages.ops)
  }
}

export function createEmptyStages(): Record<StageId, StageConfig> {
  return {
    plan: { strategy: STAGE_META.plan.defaultStrategy, models: [], note: '' },
    build: { strategy: STAGE_META.build.defaultStrategy, models: [], note: '' },
    review: { strategy: STAGE_META.review.defaultStrategy, models: [], note: '' },
    ops: { strategy: STAGE_META.ops.defaultStrategy, models: [], note: '' }
  }
}

export function createEmptyConfig(
  locale: UiLocale = DEFAULT_LOCALE,
  now = Date.now()
): RoutingConfig {
  const stages = createEmptyStages()
  return {
    schemaVersion: 3,
    locale,
    syncGlobalRules: true,
    updatedAt: now,
    stages,
    dispatch: buildDispatchMap(stages)
  }
}

export function isConfigAllEmpty(stages: Record<StageId, StageConfig>): boolean {
  return STAGE_ORDER.every((stageId) => stages[stageId].models.length === 0)
}

export function anyStageUsesHermes(stages: Record<StageId, StageConfig>): boolean {
  return STAGE_ORDER.some((stageId) =>
    stages[stageId].models.some((entry) => entry.model.toLowerCase().startsWith('hermes/'))
  )
}

export function anyStageUsesOpenCode(stages: Record<StageId, StageConfig>): boolean {
  return STAGE_ORDER.some((stageId) =>
    stages[stageId].models.some((entry) => {
      const lower = entry.model.toLowerCase()
      return lower.startsWith('opencode/') || lower.startsWith('opencode2/')
    })
  )
}

export function stagesEqual(
  a: Record<StageId, StageConfig>,
  b: Record<StageId, StageConfig>,
  options?: { compareNotes?: boolean }
): boolean {
  const compareNotes = options?.compareNotes === true
  for (const stageId of STAGE_ORDER) {
    const stageA = a[stageId]
    const stageB = b[stageId]
    if (stageA.strategy !== stageB.strategy) return false
    if (compareNotes && stageA.note !== stageB.note) return false
    if (stageA.models.length !== stageB.models.length) return false
    for (let i = 0; i < stageA.models.length; i += 1) {
      const mA = stageA.models[i]
      const mB = stageB.models[i]
      if (!mA || !mB || mA.model !== mB.model || mA.effort !== mB.effort) {
        return false
      }
    }
  }
  return true
}

export function configsEqual(
  a: RoutingConfig,
  b: RoutingConfig,
  options?: { compareNotes?: boolean; compareLocale?: boolean }
): boolean {
  if (a.syncGlobalRules !== b.syncGlobalRules) return false
  if (options?.compareLocale !== false && a.locale !== b.locale) return false
  return stagesEqual(a.stages, b.stages, { compareNotes: options?.compareNotes })
}

export function evaluateCrossFamilyWarnings(
  stages: Record<StageId, StageConfig>,
  locale: UiLocale = DEFAULT_LOCALE
): CrossFamilyWarning[] {
  const warnings: CrossFamilyWarning[] = []
  const buildModels = stages.build.models
  const reviewModels = stages.review.models
  const planModels = stages.plan.models

  if (reviewModels.length === 0) {
    return warnings
  }

  if (buildModels.length > 0) {
    const primaryBuild = buildModels[0]!
    const primaryBuildFamily = inferModelFamily(primaryBuild.model)
    const famLabel = formatFamilyLabel(primaryBuildFamily, locale)
    const eligibleForPrimary = reviewModels.filter(
      (entry) => !isSameModelFamily(primaryBuild.model, entry.model)
    )

    if (eligibleForPrimary.length === 0) {
      warnings.push({
        severity: 'error',
        code: 'build_primary_no_reviewer',
        message: pickText(
          locale,
          `Build primary (${shortModelLabel(primaryBuild.model)}) and all Review models belong to the "${famLabel}" family. Add a different model family to Review for independent blind audits.`,
          `开发主模型（${shortModelLabel(primaryBuild.model)}）与审核池全部同属「${famLabel}」家族，无法完成跨家族独立盲审，请在审核池添加不同家族模型`
        )
      })
    } else {
      if (isSameModelFamily(primaryBuild.model, reviewModels[0]!.model)) {
        warnings.push({
          severity: 'warning',
          code: 'build_primary_first_same',
          message: pickText(
            locale,
            `Build primary and Review #1 share the "${famLabel}" family; Review #1 will be skipped automatically in favor of another cross-family reviewer.`,
            `开发主模型与审核首选模型同属「${famLabel}」家族，执行时将自动跳过审核首选并改用其他跨家族模型`
          )
        })
      }
      if (stages.review.strategy === 'parallel_all' && eligibleForPrimary.length < 2) {
        warnings.push({
          severity: 'warning',
          code: 'parallel_all_insufficient',
          message: pickText(
            locale,
            `Review is set to "Always Dual", but only ${eligibleForPrimary.length} cross-family reviewer is available for Build #1; it will fall back to single review.`,
            `审核已设为「全员双审」，但相对开发主模型仅有 ${eligibleForPrimary.length} 个跨家族审核模型，无法达成双模型跨家族并行审核`
          )
        })
      }
    }

    for (let i = 1; i < buildModels.length; i += 1) {
      const secondary = buildModels[i]!
      const eligible = reviewModels.filter(
        (entry) => !isSameModelFamily(secondary.model, entry.model)
      )
      if (eligible.length === 0) {
        const fam = formatFamilyLabel(inferModelFamily(secondary.model), locale)
        warnings.push({
          severity: 'warning',
          code: 'build_secondary_no_reviewer',
          message: pickText(
            locale,
            `Build #${i + 1} (${shortModelLabel(secondary.model)}) shares the "${fam}" family with all Review models; no cross-family reviewer will be available when it runs.`,
            `开发池 #${i + 1} 模型（${shortModelLabel(secondary.model)}）与审核池全部同属「${fam}」家族，启用该模型开发时将无跨家族审核可用`
          )
        })
      }
    }
  }

  for (let i = 0; i < planModels.length; i += 1) {
    const planEntry = planModels[i]!
    const eligibleForPlan = reviewModels.filter(
      (entry) => !isSameModelFamily(planEntry.model, entry.model)
    )
    if (eligibleForPlan.length === 0) {
      const planFam = formatFamilyLabel(inferModelFamily(planEntry.model), locale)
      warnings.push({
        severity: 'warning',
        code: 'plan_model_no_reviewer',
        message: pickText(
          locale,
          `Plan #${i + 1} (${shortModelLabel(planEntry.model)}) shares the "${planFam}" family with all Review models; L3 pre-code architecture blind review has no cross-family reviewer.`,
          `${i === 0 ? '架构主模型' : `架构池 #${i + 1} 模型`}（${shortModelLabel(planEntry.model)}）与审核池全部同属「${planFam}」家族，L3 编码前架构交叉盲审将无跨家族模型可用`
        )
      })
    }
  }

  return warnings
}

export function buildStrategyCopy(
  strategy: StageStrategy,
  locale: UiLocale = DEFAULT_LOCALE
): {
  blockSummary: string
  l2BuildCell: string
  l3BuildCell: string
} {
  if (strategy === 'primary_fallback') {
    return {
      blockSummary: pickText(
        locale,
        'Build runs in primary-with-fallback order (#1 primary, failing over #2 -> #3 on quota/rate-limit/circuit-breaker) with at least 2 concurrent sub-agents and no 2-way hard cap on the same active model for conflict-free splittable tasks, scaling dynamically by task complexity and splittable modules (2/3/4/5/6/7+ workers; omit `--slot` and pass distinct `--name <worktree>` with non-overlapping file boundaries, never editing the same file concurrently; only pass `--slot 1/2/...` when intentionally splitting across different models in `parallel_split`; fallback models follow the same min-2 concurrency rule with no hard cap; single-worker only for tiny single-file or strictly serial tasks with a stated reason)',
        '② 按「主用+兜底」顺序执行（优先 #1 主用，无额度/限流/熔断再按序顺延 #2→#3），凡可无冲突拆分任务须用同一当前命中模型最低并发 2 路且不设 2 路硬上限，按任务复杂度与可无冲突拆分的模块数自动调配子 Agent 数量（2/3/4/5/6/7+ 路均可；默认各路均不传 `--slot` 以免拆给备用模型，分别传不同 `--name <worktree名>` 与互不重叠文件边界、绝不重复写同文件；仅主动横向分摊不同模型 `parallel_split` 时才传 `--slot 1/2/…`；兜底同样遵循最低并发 2 路且不设硬上限），仅极小单文件或强串行无法无冲突拆分时允许单路并说明原因'
      ),
      l2BuildCell: pickText(
        locale,
        'Build #1 primary-fallback · min 2 concurrent sub-agents, elastic 2+ by complexity on same active model (no 2-way hard cap, 2/3/4/5/6/7+ workers; omit `--slot`, distinct `--name`, conflict-free split; fallback follows same rule)',
        '② #1 顺序主备 · 同模型最低并发 2 路、按复杂度弹性 2+ 路（不设 2 路硬上限，2/3/4/5/6/7+ 路均可；默认各路不传 `--slot`、独立 `--name`，无冲突拆分，兜底同样遵循）'
      ),
      l3BuildCell: pickText(
        locale,
        'Build #1 primary-fallback · min 2 concurrent sub-agents, elastic 2+ by complexity on same active model + full tests (no 2-way hard cap, 2/3/4/5/6/7+ workers; omit `--slot`; fallback follows same rule)',
        '② #1 顺序主备 · 同模型最低并发 2 路、按复杂度弹性 2+ 路 + 完整自测（不设 2 路硬上限，2/3/4/5/6/7+ 路均可；默认各路不传 `--slot`，兜底同样遵循）'
      )
    }
  }
  return {
    blockSummary: pickText(
      locale,
      'Build splits multi-module tasks with at least 2 concurrent sub-agents and no 2-way hard cap on conflict-free splittable tasks, scaling dynamically by task complexity and splittable modules (2/3/4/5/6/7+ workers; Plan freezes shared contracts and partitions isolated worktrees & non-overlapping file boundaries first; never edit the same file concurrently; omit `--slot` with distinct `--name <worktree>` to run the same active model concurrently, and pass `--slot 1/2/...` only when intentionally splitting across different models in `parallel_split`); fallback models follow the same min-2 concurrency rule with no hard cap (single-worker only for tiny single-file or strictly serial tasks with a stated reason)',
      '② 多模块横向并行分流，凡可无冲突拆分任务最低并发 2 路且不设 2 路硬上限，按任务复杂度与可无冲突拆分的模块数自动调配子 Agent 数量（2/3/4/5/6/7+ 路均可；并行前由 ① 冻结契约并划分独立 worktree 与互不重叠文件边界、绝不重复写同文件；默认各路均不传 `--slot` 同走当前顺位模型、分别传不同 `--name <worktree名>`，仅主动横向分摊不同模型 `parallel_split` 时才传 `--slot 1/2/…`），限流/熔断顺延备选后兜底同样遵循最低并发 2 路且不设硬上限，仅极小单文件或强串行无法无冲突拆分时允许单路并说明原因'
    ),
    l2BuildCell: pickText(
      locale,
      'Parallel split · min 2 concurrent sub-agents, elastic 2+ by complexity (no 2-way hard cap, 2/3/4/5/6/7+ workers; distinct `--name`, `--slot 1/2/...` only when splitting across different models; conflict-free split; fallback follows same rule; never edit same file)',
      '多模块并行分流 · 最低并发 2 路、按复杂度弹性 2+ 路（不设 2 路硬上限，2/3/4/5/6/7+ 路均可；独立 `--name`、仅横向分摊不同模型传 `--slot 1/2/…`，无冲突拆分，兜底同样遵循，绝不重复写同文件）'
    ),
    l3BuildCell: pickText(
      locale,
      'Parallel split · min 2 concurrent sub-agents, elastic 2+ by complexity + full test suite (no 2-way hard cap, 2/3/4/5/6/7+ workers; fallback follows same rule)',
      '② 并行分流 · 最低并发 2 路、按复杂度弹性 2+ 路 + 完整自测（不设 2 路硬上限，2/3/4/5/6/7+ 路均可；兜底同样遵循）'
    )
  }
}

export function reviewStrategyCopy(
  strategy: StageStrategy,
  l3Reviewers?: readonly string[],
  locale: UiLocale = DEFAULT_LOCALE,
  reviewUnassigned = false
): {
  blockSummary: string
  l1ReviewCell: string
  l2ReviewCell: string
  l3ReviewCell: string
  mergeRuleBullet: string
} {
  if (reviewUnassigned) {
    const unassignedCell = pickText(locale, 'Unassigned (configure Review stage)', '未分配（请先配置审核池）')
    return {
      blockSummary: pickText(
        locale,
        'L0 Q&A/scripts skip Build; Review stage is currently unassigned',
        'L0 纯问答/脚本零开发；③ 审核池暂未分配模型'
      ),
      l1ReviewCell: unassignedCell,
      l2ReviewCell: unassignedCell,
      l3ReviewCell: unassignedCell,
      mergeRuleBullet: pickText(
        locale,
        '- **Review Stage Unassigned**: Add at least one cross-family model to Stage 3 (Review) to enable independent blind code audits.',
        '- **审核阶段未分配**：请在 ③ 审核与终审中配置至少 1 个跨家族模型，以启用独立代码盲审。'
      )
    }
  }

  const l3Count = l3Reviewers?.length
  const l3SingleDegraded = l3Count === 1
  const l3Blocked = l3Count === 0
  const l3Names =
    l3Reviewers && l3Reviewers.length > 0 ? l3Reviewers.map(shortModelLabel).join(' + ') : null

  if (l3Blocked) {
    const blockedCell = pickText(
      locale,
      '**No cross-family reviewer (update Review pool)**',
      '**无可用跨家族审核模型（须先调整审核池）**'
    )
    return {
      blockSummary: pickText(
        locale,
        'L0 Q&A/scripts skip Build; no cross-family reviewer available (adjust Review pool)',
        'L0 纯问答/脚本零开发；当前无可用跨家族审核模型（须先调整审核池）'
      ),
      l1ReviewCell: blockedCell,
      l2ReviewCell: blockedCell,
      l3ReviewCell: blockedCell,
      mergeRuleBullet: pickText(
        locale,
        '- **Cross-Family Review Blocked**: No Review model is from a different family than Build #1. Add a cross-family reviewer before shipping changes.',
        '- **跨家族审核阻塞**：当前审核池相对主开发模型无可用跨家族审核模型（须先调整审核池），补充不同家族模型后方可放行代码审核。'
      )
    }
  }

  if (strategy === 'parallel_all') {
    const l3Detail = l3SingleDegraded
      ? pickText(
          locale,
          `Review ${l3Names} only (single-review fallback)`,
          `③ 仅 ${l3Names}（无第二个跨家族模型，降级单审）`
        )
      : pickText(
          locale,
          '**Parallel cross-family dual review (always on)**',
          '**③ 全员跨家族并行双审（当前策略）**'
        )
    return {
      blockSummary: l3SingleDegraded
        ? pickText(
            locale,
            'L0 skips Build; L1-L3 Always Dual (only 1 cross-family reviewer available, single-review fallback)',
            'L0 纯问答/脚本零开发；L1–L3 已设为「全员双审」（当前仅 1 个跨家族审核模型，降级单审）'
          )
        : pickText(
            locale,
            'L0 skips Build; L1-L3 dispatch all cross-family reviewers in parallel and merge findings',
            'L0 纯问答/脚本零开发；L1–L3 每次代码改动均按「全员双审」并行派发全部跨家族审核模型并合并去重'
          ),
      l1ReviewCell: l3SingleDegraded
        ? pickText(locale, `${l3Names} (single fallback)`, `③ 仅 ${l3Names}（降级单审）`)
        : pickText(locale, 'Parallel cross-family dual review', '③ 全员跨家族并行双审（当前策略）'),
      l2ReviewCell: l3SingleDegraded
        ? pickText(locale, `${l3Names} (single fallback)`, `③ 仅 ${l3Names}（降级单审）`)
        : pickText(locale, 'Parallel cross-family dual review', '③ 全员跨家族并行双审（当前策略）'),
      l3ReviewCell: l3Detail,
      mergeRuleBullet: pickText(
        locale,
        '- **Parallel Dual-Review Deduplication**: Always Dual is enabled; merge and deduplicate all cross-family findings into a single rework pass for Build.',
        '- **并行双审合并去重**：当前已设为「全员双审」，每次代码改动均先汇总并去重全部跨家族审稿结论，再向 ② 发起**一次性返工**，避免重复拉扯。'
      )
    }
  }

  if (strategy === 'primary_fallback') {
    return {
      blockSummary: pickText(
        locale,
        'L0 skips Build; L1-L3 single cross-family review with ordered fallback on quota/dispute',
        'L0 纯问答/脚本零开发；L1–L3 按「主用+兜底」跨家族单审（限流或争议顺延备选）'
      ),
      l1ReviewCell: pickText(locale, 'Review #1 cross-family single audit', '③ #1 跨家族单审（主用+兜底）'),
      l2ReviewCell: pickText(
        locale,
        'Review #1 cross-family single audit (fallback on quota)',
        '③ #1 跨家族单审（主用+兜底，限流顺延）'
      ),
      l3ReviewCell: pickText(
        locale,
        'Review #1 cross-family audit (escalate backup on dispute)',
        '③ #1 跨家族单审（主用+兜底，争议顺延备选）'
      ),
      mergeRuleBullet: pickText(
        locale,
        '- **Primary-Fallback Single Review**: Use the first eligible cross-family reviewer; escalate to backup reviewers only on rate limit or dispute.',
        '- **单审主备接力**：当前已设为「主用+兜底」单审模式，由首选跨家族模型出具返工清单；遇限流或争议顺延备选模型接手，不同时并行双审。'
      )
    }
  }

  const l3RiskCell = l3SingleDegraded
    ? pickText(
        locale,
        `${l3Names} only (single-review fallback)`,
        `③ 仅 ${l3Names}（无第二个跨家族模型，降级单审）`
      )
    : l3Names
      ? pickText(locale, `**${l3Names} parallel dual review**`, `**③ ${l3Names} 跨家族并行双审**`)
      : pickText(locale, '**Parallel cross-family dual review**', '**③ 全员跨家族并行双审**')

  return {
    blockSummary: l3SingleDegraded
      ? pickText(
          locale,
          'L0 skips Build; L1/L2 single review, L3 falls back to single review (1 cross-family reviewer)',
          'L0 纯问答/脚本零开发；L1/L2 单审，L3 仅 1 个跨家族审核模型（降级单审）'
        )
      : pickText(
          locale,
          'L0 skips Build; L1/L2 single cross-family review, L3 parallel dual review',
          'L0 纯问答/脚本零开发；L1/L2 单审，L3 核心/安全/发版并行双审'
        ),
    l1ReviewCell: pickText(locale, 'Review #1 cross-family single audit', '③ #1 跨家族单审'),
    l2ReviewCell: pickText(locale, 'Review #1 cross-family single audit', '③ #1 跨家族单审省额度'),
    l3ReviewCell: l3RiskCell,
    mergeRuleBullet: pickText(
      locale,
      '- **Risk-Tiered Dual-Review Deduplication**: On L3 core/security/release dual audits, merge and deduplicate findings into one rework pass (degrades cleanly to single review if only 1 cross-family reviewer is available).',
      '- **高风险并行双审合并去重**：L3 核心/安全/发版触发并行双审时，先汇总并去重多份审稿结论，再向 ② 发起**一次性返工**，避免重复拉扯；若仅 1 个跨家族模型可用则降级单审。'
    )
  }
}

export function resolveStageNoteForRender(
  stageId: StageId,
  stage: StageConfig,
  locale: UiLocale = DEFAULT_LOCALE
): string {
  const note = stage.note.trim()
  if (!note) {
    return getStageStrategyCopy(stageId, stage.strategy, locale)?.defaultNote ?? ''
  }
  const allDefaults = getAllDefaultNotesForStage(stageId)
  if (allDefaults.has(note)) {
    return getStageStrategyCopy(stageId, stage.strategy, locale)?.defaultNote ?? note
  }
  return stage.note
}
