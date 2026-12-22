// `orca plugin check` scenarios for novarave.model-router (v2.4.0):
// Covers blank_en, blank_zh, configured_en, and configured_zh.
import type { JsonValue } from 'orca'
import { defineCheck } from 'orca/testing'
import {
  STAGE_ORDER,
  buildDispatchMap,
  createEmptyConfig,
  withAutoStageNotes,
  type RoutingConfig
} from './types'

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

const configuredStagesEn = withAutoStageNotes(
  {
    plan: {
      strategy: 'primary_fallback',
      models: [
        { model: 'claude/claude-sonnet-4', effort: 'high' },
        { model: 'claude/claude-opus-4', effort: 'high' }
      ]
    },
    build: {
      strategy: 'parallel_split',
      models: [
        { model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' },
        { model: 'claude/claude-sonnet-4', effort: 'medium' }
      ]
    },
    review: {
      strategy: 'risk_tiered',
      models: [
        { model: 'codex/gpt-5', effort: 'high' },
        { model: 'claude/claude-opus-4', effort: 'high' }
      ]
    },
    ops: {
      strategy: 'primary_fallback',
      models: [{ model: 'antigravity/gemini-2.5-flash', effort: 'default' }]
    }
  },
  'en'
)

const configuredEn: RoutingConfig = {
  schemaVersion: 3,
  locale: 'en',
  syncGlobalRules: true,
  updatedAt: CHECK_TIMESTAMP,
  stages: configuredStagesEn,
  dispatch: buildDispatchMap(configuredStagesEn)
}

const configuredStagesZh = withAutoStageNotes(
  {
    plan: {
      strategy: 'primary_fallback',
      models: [
        { model: 'claude/claude-sonnet-4', effort: 'high' },
        { model: 'claude/claude-opus-4', effort: 'high' }
      ]
    },
    build: {
      strategy: 'parallel_split',
      models: [
        { model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' },
        { model: 'claude/claude-sonnet-4', effort: 'medium' }
      ]
    },
    review: {
      strategy: 'risk_tiered',
      models: [
        { model: 'codex/gpt-5', effort: 'high' },
        { model: 'claude/claude-opus-4', effort: 'high' }
      ]
    },
    ops: {
      strategy: 'primary_fallback',
      models: [{ model: 'antigravity/gemini-2.5-flash', effort: 'default' }]
    }
  },
  'zh'
)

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
