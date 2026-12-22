// Deterministic route resolver, L3 plan tier selector, decision table builder, and route alerts.
// Pure functions, zero node:* imports, handles empty/unassigned stages cleanly in EN and ZH.

import { pickText, type UiLocale } from '../i18n'
import {
  BUILTIN_MODEL_OPTIONS,
  STAGE_ORDER,
  buildDispatchTarget,
  getStageShortTitle,
  isSameModelFamily,
  shortModelLabel,
  type DecisionTable,
  type DecisionTableRow,
  type EnvironmentDiagnostics,
  type ModelOption,
  type ModelTier,
  type ResolvedTarget,
  type RouteAlert,
  type RouteResolution,
  type RouteResolveInput,
  type RoutingConfig,
  type StageConfig,
  type StageModelEntry
} from './schema-catalog'

const TIER_3_RE = /\bopus\b|astra|(^|[/._:-])o3($|[/._:-])|pro-orchestrator/i
const TIER_1_RE = /flash|mini|haiku|helium|hydrogen|lite|nano|fast/i
const TIER_2_RE = /sonnet|neon|carbon|\bsol\b|kimi|\bpro\b|gpt-5|gpt-4/i

/** Resolve model tier: catalog metadata -> keyword heuristics -> default workhorse tier (2). */
export function resolveModelTier(
  model: string,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS
): ModelTier {
  const matched =
    knownModels.find((item) => item.value === model) ??
    BUILTIN_MODEL_OPTIONS.find((item) => item.value === model)
  if (matched?.tier !== undefined) {
    return matched.tier
  }
  const lower = model.toLowerCase()
  if (TIER_3_RE.test(lower)) return 3
  if (TIER_1_RE.test(lower)) return 1
  if (TIER_2_RE.test(lower)) return 2
  return 2
}

/** Deterministic L3 plan model selection: highest tier in plan.models (ties broken by earlier index). Returns null when empty. */
export function resolveL3PlanModel(
  planStage: StageConfig,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS
): StageModelEntry | null {
  const models = planStage.models
  if (models.length === 0) {
    return null
  }
  let best = models[0]!
  let bestTier = resolveModelTier(best.model, knownModels)
  for (let i = 1; i < models.length; i += 1) {
    const candidate = models[i]!
    const tier = resolveModelTier(candidate.model, knownModels)
    if (tier > bestTier) {
      best = candidate
      bestTier = tier
    }
  }
  return best
}

function isUnavailable(model: string, unavailablePrefixes?: readonly string[]): boolean {
  if (!unavailablePrefixes || unavailablePrefixes.length === 0) {
    return false
  }
  return unavailablePrefixes.some((prefix) => prefix.length > 0 && model.startsWith(prefix))
}

function toResolvedTarget(
  entry: StageModelEntry,
  role: ResolvedTarget['role']
): ResolvedTarget {
  return {
    model: entry.model,
    effort: entry.effort,
    role,
    dispatch: buildDispatchTarget(entry)
  }
}

export function resolveStageRoute(
  config: RoutingConfig,
  input: RouteResolveInput,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS
): RouteResolution {
  const locale: UiLocale = input.locale ?? config.locale ?? 'en'
  const stageConfig = config.stages[input.stage]
  const strategy = stageConfig.strategy
  const parallelTasks = Math.max(1, Math.floor(input.parallelTasks ?? 1))
  const unavailablePrefixes = input.unavailablePrefixes
  const skipped: RouteResolution['skipped'] = []
  const notes: string[] = []

  // L0 fast-path: zero plan/build/review, ops runs directly
  if (input.risk === 'L0' && input.stage !== 'ops') {
    const l0Note =
      input.stage === 'plan'
        ? pickText(
            locale,
            'L0 Q&A/script tasks skip formal architecture planning; answer directly or run via Ops.',
            'L0 纯问答/脚本任务可省略架构定界，直接由当前会话或 ④ 运维执行'
          )
        : input.stage === 'build'
          ? pickText(
              locale,
              'L0 follows the zero-build rule; Stage 2 (Build) is skipped.',
              'L0 任务执行零开发原则，不派发 ② 开发阶段'
            )
          : pickText(
              locale,
              'L0 tasks skip Stage 3 (Review).',
              'L0 任务免审，不派发 ③ 审核阶段'
            )
    return {
      stage: input.stage,
      risk: input.risk,
      strategy,
      dispatchNow: [],
      fallbacks: [],
      skipped: [],
      notes: [l0Note],
      blocked: null
    }
  }

  // Empty stage check: clear localized message without crashing
  if (stageConfig.models.length === 0) {
    const stageName = getStageShortTitle(input.stage, locale)
    return {
      stage: input.stage,
      risk: input.risk,
      strategy,
      dispatchNow: [],
      fallbacks: [],
      skipped: [],
      notes: [],
      blocked: pickText(
        locale,
        `Stage "${stageName}" has no models configured yet. Add at least one model to dispatch.`,
        `「${stageName}」尚未配置模型，请先添加至少 1 个模型后再派发`
      )
    }
  }

  // Filter unavailable models while recording skip reasons
  const available: StageModelEntry[] = []
  for (const entry of stageConfig.models) {
    if (isUnavailable(entry.model, unavailablePrefixes)) {
      skipped.push({ model: entry.model, reason: 'unavailable' })
    } else {
      available.push(entry)
    }
  }

  // Stage 1: plan
  if (input.stage === 'plan') {
    if (available.length === 0) {
      return {
        stage: 'plan',
        risk: input.risk,
        strategy,
        dispatchNow: [],
        fallbacks: [],
        skipped,
        notes,
        blocked: pickText(
          locale,
          'No available models in Plan pool. Check account quota or add a fallback model.',
          '需求与架构池当前无可用模型，请检查额度或补充备选模型'
        )
      }
    }

    if (input.risk === 'L3') {
      const l3Primary =
        resolveL3PlanModel({ ...stageConfig, models: available }, knownModels) ?? available[0]!
      const dispatchNow: ResolvedTarget[] = [toResolvedTarget(l3Primary, 'primary')]
      const fallbacks = available
        .filter((e) => e.model !== l3Primary.model)
        .map((e) => toResolvedTarget(e, 'fallback'))

      const reviewPool = config.stages.review.models
      const archReviewer = reviewPool.find(
        (r) =>
          !isUnavailable(r.model, unavailablePrefixes) &&
          !isSameModelFamily(l3Primary.model, r.model)
      )
      if (archReviewer) {
        dispatchNow.push(toResolvedTarget(archReviewer, 'arch_reviewer'))
        notes.push(
          pickText(
            locale,
            `L3 architecture is finalized by ${shortModelLabel(l3Primary.model)} and blind-reviewed by ${shortModelLabel(archReviewer.model)} before coding.`,
            `L3 架构由 ${shortModelLabel(l3Primary.model)} 定案，编码前先送 ${shortModelLabel(archReviewer.model)} 做 1 轮跨家族架构盲审`
          )
        )
      } else {
        notes.push(
          pickText(
            locale,
            'No cross-family reviewer available in Stage 3 for L3 pre-code architecture blind review.',
            '审核池无与 L3 定案模型跨家族的可用模型，暂无法完成编码前架构交叉盲审'
          )
        )
      }

      return {
        stage: 'plan',
        risk: input.risk,
        strategy,
        dispatchNow,
        fallbacks,
        skipped,
        notes,
        blocked: archReviewer
          ? null
          : pickText(
              locale,
              'No cross-family reviewer in Review pool for the L3 pre-code architecture blind-review gate.',
              '审核池无与 L3 定案模型跨家族的可用模型，暂无法满足编码前跨家族架构盲审门禁'
            )
      }
    }

    const primary = available[0]!
    const fallbacks = available.slice(1).map((e) => toResolvedTarget(e, 'fallback'))
    if (strategy === 'parallel_split' && parallelTasks >= 2 && available.length >= 2) {
      const count = Math.min(parallelTasks, available.length)
      const dispatchNow = available
        .slice(0, count)
        .map((e, idx) => toResolvedTarget(e, idx === 0 ? 'primary' : 'parallel'))
      const remainingFallbacks = available
        .slice(count)
        .map((e) => toResolvedTarget(e, 'fallback'))
      notes.push(
        pickText(
          locale,
          `Plan parallel collaboration active (${count} independent scoping tracks); send finalized design to Stage 3 review before coding.`,
          `需求与架构启用并行协作（${count} 路拆分定界），定稿后先送 ③ 审核把关`
        )
      )
      return {
        stage: 'plan',
        risk: input.risk,
        strategy,
        dispatchNow,
        fallbacks: remainingFallbacks,
        skipped,
        notes,
        blocked: null
      }
    }
    if (strategy === 'risk_tiered' && available.length >= 2) {
      notes.push(
        pickText(
          locale,
          `Risk-tiered dual-model planning: ${shortModelLabel(primary.model)} handles routine scoping; high-risk changes promote to highest-tier model and pass Stage 3 review first.`,
          `双模型按风险分级交叉配合：常规由 ${shortModelLabel(primary.model)} 起草，高风险升级高阶模型定案并先送 ③ 审方案`
        )
      )
    }
    return {
      stage: 'plan',
      risk: input.risk,
      strategy,
      dispatchNow: [toResolvedTarget(primary, 'primary')],
      fallbacks,
      skipped,
      notes,
      blocked: null
    }
  }

  // Stage 2 (build) & Stage 4 (ops)
  if (input.stage === 'build' || input.stage === 'ops') {
    if (available.length === 0) {
      return {
        stage: input.stage,
        risk: input.risk,
        strategy,
        dispatchNow: [],
        fallbacks: [],
        skipped,
        notes,
        blocked:
          input.stage === 'build'
            ? pickText(
                locale,
                'No available models in Build pool. Switch providers or add a fallback model.',
                '开发池当前无可用模型，请切换渠道或补充备选模型'
              )
            : pickText(
                locale,
                'No available models in Ops pool. Check provider health or add a fallback model.',
                '运维池当前无可用模型，请检查渠道状态或补充兜底模型'
              )
      }
    }

    const canParallel =
      strategy === 'parallel_split' &&
      parallelTasks >= 2 &&
      (input.stage === 'ops' || input.risk === 'L2' || input.risk === 'L3')

    if (canParallel) {
      const count = Math.min(parallelTasks, available.length)
      const dispatchNow = available
        .slice(0, count)
        .map((e, idx) => toResolvedTarget(e, idx === 0 ? 'primary' : 'parallel'))
      const fallbacks = available.slice(count).map((e) => toResolvedTarget(e, 'fallback'))
      if (count >= 2) {
        notes.push(
          pickText(
            locale,
            `Parallel split active (${count} independent subtasks; never edit the same file concurrently).`,
            `已启用横向并行分流（${count} 路独立子任务，严禁重复修改同一文件）`
          )
        )
      }
      return {
        stage: input.stage,
        risk: input.risk,
        strategy,
        dispatchNow,
        fallbacks,
        skipped,
        notes,
        blocked: null
      }
    }

    const primary = available[0]!
    const fallbacks = available.slice(1).map((e) => toResolvedTarget(e, 'fallback'))
    if (skipped.length > 0) {
      notes.push(
        pickText(
          locale,
          `Skipped unavailable primary model; failed over to ${shortModelLabel(primary.model)}.`,
          `已跳过不可用优先模型，自动顺延至 ${shortModelLabel(primary.model)}`
        )
      )
    }
    return {
      stage: input.stage,
      risk: input.risk,
      strategy,
      dispatchNow: [toResolvedTarget(primary, 'primary')],
      fallbacks,
      skipped,
      notes,
      blocked: null
    }
  }

  // Stage 3: review (strict cross-family filtering + diagnosedBy avoidance)
  const effectiveAuthor = input.authorModel?.trim() || config.stages.build.models[0]?.model || ''
  const eligible: StageModelEntry[] = []
  for (const entry of available) {
    if (effectiveAuthor && isSameModelFamily(effectiveAuthor, entry.model)) {
      skipped.push({ model: entry.model, reason: 'same_family' })
    } else {
      eligible.push(entry)
    }
  }

  if (eligible.length === 0) {
    return {
      stage: 'review',
      risk: input.risk,
      strategy,
      dispatchNow: [],
      fallbacks: [],
      skipped,
      notes,
      blocked: pickText(
        locale,
        'All available Review models share the author model family; cannot run cross-family blind review.',
        '审核池与作者模型全部同家族（或均不可用），无法跨家族审核'
      )
    }
  }

  const diagnosedBy = input.diagnosedBy?.trim()
  let orderedEligible = eligible
  if (diagnosedBy) {
    const others = eligible.filter((e) => e.model !== diagnosedBy)
    const diagEntry = eligible.find((e) => e.model === diagnosedBy)
    if (diagEntry && others.length > 0) {
      orderedEligible = [...others, diagEntry]
      skipped.push({ model: diagEntry.model, reason: 'diagnosed_by' })
      notes.push(
        pickText(
          locale,
          `Avoided root-cause model (${shortModelLabel(diagEntry.model)}) in favor of another independent cross-family reviewer.`,
          `已优先避开根因定因模型（${shortModelLabel(diagEntry.model)}），改由其他跨家族模型独立复审`
        )
      )
    } else if (diagEntry) {
      notes.push(
        pickText(
          locale,
          'Only the root-cause model remains in Review pool; double-check critical paths manually.',
          '审核池仅余根因定因模型可用，复审建议人工重点复核关键路径'
        )
      )
    }
  }

  const wantsDual =
    strategy === 'parallel_all' || (strategy === 'risk_tiered' && input.risk === 'L3')

  if (wantsDual) {
    const dualCandidates =
      diagnosedBy && orderedEligible.length > 1
        ? orderedEligible.filter((e) => e.model !== diagnosedBy)
        : orderedEligible
    const dispatchNow = dualCandidates.map((e) => toResolvedTarget(e, 'reviewer'))
    const fallbacks = orderedEligible
      .filter((e) => !dualCandidates.some((d) => d.model === e.model))
      .map((e) => toResolvedTarget(e, 'fallback'))
    if (dispatchNow.length === 1) {
      notes.push(
        pickText(
          locale,
          'Only 1 cross-family reviewer available; degraded to single review.',
          '仅 1 个跨家族审核模型可用，降级为单审'
        )
      )
    }
    return {
      stage: 'review',
      risk: input.risk,
      strategy,
      dispatchNow,
      fallbacks,
      skipped,
      notes,
      blocked: null
    }
  }

  const primaryReviewer = orderedEligible[0]!
  const fallbacks = orderedEligible.slice(1).map((e) => toResolvedTarget(e, 'fallback'))
  return {
    stage: 'review',
    risk: input.risk,
    strategy,
    dispatchNow: [toResolvedTarget(primaryReviewer, 'reviewer')],
    fallbacks,
    skipped,
    notes,
    blocked: null
  }
}

export function buildDecisionTable(
  config: RoutingConfig,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS,
  unavailablePrefixes?: readonly string[]
): DecisionTable {
  const locale = config.locale ?? 'en'
  const rows: DecisionTableRow[] = []

  // Plan: L1/L2 + L3
  const planL2 = resolveStageRoute(
    config,
    { stage: 'plan', risk: 'L2', unavailablePrefixes, locale },
    knownModels
  )
  rows.push({
    stage: 'plan',
    risk: 'L2',
    models: planL2.dispatchNow.map((t) => t.model),
    note:
      planL2.blocked ??
      planL2.notes[0] ??
      pickText(locale, 'Routine L1/L2 scoping and contract freeze', 'L1/L2 常规需求与契约确认')
  })

  const planL3 = resolveStageRoute(
    config,
    { stage: 'plan', risk: 'L3', unavailablePrefixes, locale },
    knownModels
  )
  const archTag = pickText(locale, ' (Arch Blind Review)', '（架构盲审）')
  const leadTag = pickText(locale, ' (Lead)', '（定案）')
  rows.push({
    stage: 'plan',
    risk: 'L3',
    models: planL3.dispatchNow.map((t) =>
      t.role === 'arch_reviewer' ? `${t.model}${archTag}` : `${t.model}${leadTag}`
    ),
    note: planL3.blocked ?? planL3.notes[0] ?? null
  })

  // Build: L1 single + L2/L3 parallel (2 tasks)
  const buildL1 = resolveStageRoute(
    config,
    { stage: 'build', risk: 'L1', parallelTasks: 1, unavailablePrefixes, locale },
    knownModels
  )
  rows.push({
    stage: 'build',
    risk: 'L1',
    models: buildL1.dispatchNow.map((t) => t.model),
    note:
      buildL1.blocked ??
      buildL1.notes[0] ??
      pickText(locale, 'Single task uses #1; fail over on quota', '单任务仅用 #1，限流顺延')
  })

  const buildL2Parallel = resolveStageRoute(
    config,
    { stage: 'build', risk: 'L2', parallelTasks: 2, unavailablePrefixes, locale },
    knownModels
  )
  rows.push({
    stage: 'build',
    risk: 'L2',
    models: buildL2Parallel.dispatchNow.map((t) => t.model),
    note:
      buildL2Parallel.blocked ??
      buildL2Parallel.notes[0] ??
      (config.stages.build.strategy === 'parallel_split'
        ? pickText(
            locale,
            'Parallel split for >=2 modules; single module uses #1',
            '多模块（≥2）并行分流，单模块仅用 #1'
          )
        : pickText(locale, 'Sequential primary-fallback (#1 only)', '顺序主备模式，始终仅用 #1'))
  })

  // Review: expand per build model as author (or default row if build is empty)
  const seenAuthors = new Set<string>()
  if (config.stages.build.models.length === 0) {
    const rev = resolveStageRoute(
      config,
      { stage: 'review', risk: 'L2', unavailablePrefixes, locale },
      knownModels
    )
    rows.push({
      stage: 'review',
      risk: 'L2',
      models: rev.dispatchNow.map((t) => t.model),
      note: rev.blocked ?? rev.notes[0] ?? null
    })
  } else {
    for (const buildEntry of config.stages.build.models) {
      if (seenAuthors.has(buildEntry.model)) continue
      seenAuthors.add(buildEntry.model)
      for (const risk of ['L2', 'L3'] as const) {
        const rev = resolveStageRoute(
          config,
          { stage: 'review', risk, authorModel: buildEntry.model, unavailablePrefixes, locale },
          knownModels
        )
        rows.push({
          stage: 'review',
          risk,
          author: buildEntry.model,
          models: rev.dispatchNow.map((t) => t.model),
          note: rev.blocked ?? rev.notes[0] ?? null
        })
      }
    }
  }

  // Ops: L0
  const opsL0 = resolveStageRoute(
    config,
    { stage: 'ops', risk: 'L0', parallelTasks: 1, unavailablePrefixes, locale },
    knownModels
  )
  rows.push({
    stage: 'ops',
    risk: 'L0',
    models: opsL0.dispatchNow.map((t) => t.model),
    note:
      opsL0.blocked ??
      opsL0.notes[0] ??
      pickText(
        locale,
        'Cost-efficient deploy, log compression, and zero-token scripts',
        '低成本部署、日志压缩与 0-Token 脚本'
      )
  })

  return { rows }
}

export function computeUnavailablePrefixes(
  diag: Pick<EnvironmentDiagnostics, 'hermesAccounts'>,
  options?: { isolated?: boolean }
): string[] {
  if (options?.isolated || diag.hermesAccounts.length === 0) {
    return []
  }

  const byProvider = new Map<string, EnvironmentDiagnostics['hermesAccounts']>()
  for (const acc of diag.hermesAccounts) {
    const prov = acc.provider?.trim()
    if (!prov) continue
    const list = byProvider.get(prov)
    if (list) {
      list.push(acc)
    } else {
      byProvider.set(prov, [acc])
    }
  }

  const prefixes: string[] = []
  for (const [provider, accounts] of byProvider) {
    const okCount = accounts.filter((a) => a.status === 'ok').length
    const hasDefiniteFailure = accounts.some(
      (a) => a.status === 'rate_limited' || a.status === 'expired'
    )
    if (okCount === 0 && hasDefiniteFailure) {
      prefixes.push(`hermes/${provider}/`)
    }
  }
  return prefixes
}

export function computeRouteAlerts(
  config: RoutingConfig,
  diag: Pick<EnvironmentDiagnostics, 'hermesAccounts'>,
  knownModels: readonly ModelOption[] = BUILTIN_MODEL_OPTIONS,
  options?: { isolated?: boolean }
): RouteAlert[] {
  const alerts: RouteAlert[] = []
  const isolated = options?.isolated === true
  const locale = config.locale ?? 'en'

  // 1. Optional Hermes credential pool alerts ONLY when user explicitly configured a hermes/* model
  if (!isolated && diag.hermesAccounts.length > 0) {
    const hermesStage = STAGE_ORDER.find((stageId) =>
      config.stages[stageId].models.some((entry) => entry.model.toLowerCase().startsWith('hermes/'))
    )
    if (hermesStage) {
      const total = diag.hermesAccounts.length
      const okCount = diag.hermesAccounts.filter((a) => a.status === 'ok').length
      const hasDefiniteFailure = diag.hermesAccounts.some(
        (a) => a.status === 'rate_limited' || a.status === 'expired'
      )
      if (okCount === 0 && hasDefiniteFailure) {
        alerts.push({
          id: 'hermes_pool_down',
          severity: 'danger',
          stage: hermesStage,
          message: pickText(
            locale,
            `Hermes credential pool has 0/${total} accounts available. Re-authenticate or switch to another provider.`,
            `Hermes 账号池当前 0/${total} 可用，建议重新登录或切换其他可用模型`
          )
        })
      } else if (okCount > 0 && okCount < total) {
        alerts.push({
          id: 'hermes_pool_degraded',
          severity: 'warning',
          stage: hermesStage,
          message: pickText(
            locale,
            `Hermes credential pool is degraded (${okCount}/${total} available); concurrency may be reduced.`,
            `Hermes 账号池已降级（${okCount}/${total} 可用），并发能力受限`
          )
        })
      }
    }
  }

  // 2. Pure-config alert: L3 resolved plan model has zero cross-family reviewer (only when both stages are non-empty)
  const l3Plan = resolveL3PlanModel(config.stages.plan, knownModels)
  const reviewModels = config.stages.review.models
  if (
    l3Plan !== null &&
    reviewModels.length > 0 &&
    reviewModels.every((r) => isSameModelFamily(l3Plan.model, r.model))
  ) {
    alerts.push({
      id: 'plan_l3_same_family',
      severity: 'warning',
      stage: 'plan',
      message: pickText(
        locale,
        `L3 Plan lead (${shortModelLabel(l3Plan.model)}) shares the same family as all Review models; pre-code architecture blind review is blocked.`,
        `L3 定案模型（${shortModelLabel(l3Plan.model)}）与审核池全同族，无法做架构跨家族盲审`
      )
    })
  }

  return alerts
}
