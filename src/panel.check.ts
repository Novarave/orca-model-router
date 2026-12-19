// `orca plugin check` scenarios for novarave.model-router (v1.0.0):
// Covers blank_en, blank_zh, configured_en, and configured_zh.
import type { JsonValue } from 'orca'
import { defineCheck } from 'orca/testing'
import { buildDispatchMap, createEmptyConfig, STAGE_ORDER, type RoutingConfig } from './types'

const CHECK_TIMESTAMP = 1766121600000

function toStorageJson(config: RoutingConfig): JsonValue {
  const stages: Record<string, JsonValue> = {}
  const dispatch: Record<string, JsonValue> = {}
  const computedDispatch = config.dispatch ?? buildDispatchMap(config.stages)

  for (const stageId of STAGE_ORDER) {
    const stage = config.stages[stageId]
    stages[stageId] = {
      strategy: stage.strategy,
      models: stage.models.map((entry) => ({
        model: entry.model,
        effort: entry.effort
      })),
      note: stage.note
    }
    const stageDispatch = computedDispatch[stageId]
    dispatch[stageId] = {
      strategy: stageDispatch.strategy,
      targets: stageDispatch.targets.map((target) => ({
        cli: target.cli,
        executable: target.executable,
        ...(target.agent ? { agent: target.agent } : {}),
        ...(target.provider ? { provider: target.provider } : {}),
        model: target.model,
        effortFlag: target.effortFlag,
        supervised: target.supervised,
        commandTemplate: target.commandTemplate
      }))
    }
  }

  return {
    schemaVersion: config.schemaVersion,
    locale: config.locale,
    syncGlobalRules: config.syncGlobalRules,
    updatedAt: config.updatedAt,
    stages,
    dispatch
  }
}

const blankEn = createEmptyConfig('en', CHECK_TIMESTAMP)
const blankZh = createEmptyConfig('zh', CHECK_TIMESTAMP)

const configuredStagesEn: RoutingConfig['stages'] = {
  plan: {
    strategy: 'primary_fallback',
    models: [
      { model: 'claude/claude-sonnet-4', effort: 'high' },
      { model: 'claude/claude-opus-4', effort: 'high' }
    ],
    note: 'Clarify scope and freeze interfaces before coding.'
  },
  build: {
    strategy: 'parallel_split',
    models: [
      { model: 'antigravity/gemini-2.5-pro', effort: 'high' },
      { model: 'claude/claude-sonnet-4', effort: 'medium' }
    ],
    note: 'Split independent modules across worktrees.'
  },
  review: {
    strategy: 'risk_tiered',
    models: [
      { model: 'codex/gpt-5', effort: 'high' },
      { model: 'claude/claude-opus-4', effort: 'high' }
    ],
    note: 'Cross-family single audit for L1/L2, dual audit for L3.'
  },
  ops: {
    strategy: 'primary_fallback',
    models: [{ model: 'antigravity/gemini-2.5-flash', effort: 'default' }],
    note: 'Deploy, summarize long logs, and write zero-token health scripts.'
  }
}

const configuredEn: RoutingConfig = {
  schemaVersion: 3,
  locale: 'en',
  syncGlobalRules: true,
  updatedAt: CHECK_TIMESTAMP,
  stages: configuredStagesEn,
  dispatch: buildDispatchMap(configuredStagesEn)
}

const configuredStagesZh: RoutingConfig['stages'] = {
  plan: {
    strategy: 'primary_fallback',
    models: [
      { model: 'claude/claude-sonnet-4', effort: 'high' },
      { model: 'claude/claude-opus-4', effort: 'high' }
    ],
    note: '需求澄清、风险分级与架构拍板。'
  },
  build: {
    strategy: 'parallel_split',
    models: [
      { model: 'antigravity/gemini-2.5-pro', effort: 'high' },
      { model: 'claude/claude-sonnet-4', effort: 'medium' }
    ],
    note: '多模块按独立 worktree 并行分流开发。'
  },
  review: {
    strategy: 'risk_tiered',
    models: [
      { model: 'codex/gpt-5', effort: 'high' },
      { model: 'claude/claude-opus-4', effort: 'high' }
    ],
    note: '常规单审省额度，L3 核心/发版跨家族双审。'
  },
  ops: {
    strategy: 'primary_fallback',
    models: [{ model: 'antigravity/gemini-2.5-flash', effort: 'default' }],
    note: '部署、长日志压缩与 0-Token 巡检脚本。'
  }
}

const configuredZh: RoutingConfig = {
  schemaVersion: 3,
  locale: 'zh',
  syncGlobalRules: true,
  updatedAt: CHECK_TIMESTAMP,
  stages: configuredStagesZh,
  dispatch: buildDispatchMap(configuredStagesZh)
}

export default defineCheck({
  blank_en: {
    storage: {
      routingConfig: toStorageJson(blankEn)
    }
  },
  blank_zh: {
    storage: {
      routingConfig: toStorageJson(blankZh)
    }
  },
  configured_en: {
    storage: {
      routingConfig: toStorageJson(configuredEn)
    }
  },
  configured_zh: {
    storage: {
      routingConfig: toStorageJson(configuredZh)
    }
  }
})
