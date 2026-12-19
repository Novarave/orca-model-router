// Bilingual blank-guided sidebar panel unit tests (executed via `orca plugin test`).
import { assert, mockHost, mount, test } from 'orca/testing'
import type { RoutingSaveInput } from './protocol'
import * as panel from './panel'
import {
  buildDispatchMap,
  cloneStages,
  createEmptyConfig,
  type ConfigSource,
  type GlobalSyncState,
  type HermesAccountHealth,
  type ModelOption,
  type RouterSnapshot,
  type RoutingConfig,
  type SnapshotTrigger,
  type UiLocale
} from './types'

const SAMPLE_DISCOVERED: ModelOption[] = [
  {
    value: 'antigravity/gemini-2.5-pro',
    label: 'antigravity / gemini-2.5-pro',
    family: 'gemini',
    shortName: 'gemini-2.5-pro',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    tier: 2
  },
  {
    value: 'antigravity/gemini-2.5-flash',
    label: 'antigravity / gemini-2.5-flash',
    family: 'gemini',
    shortName: 'gemini-2.5-flash',
    supportedEfforts: ['low', 'medium', 'high'],
    tier: 1
  },
  {
    value: 'codex/gpt-5',
    label: 'codex / gpt-5',
    family: 'openai',
    shortName: 'gpt-5',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    tier: 3
  },
  {
    value: 'claude/claude-opus-4',
    label: 'claude / claude-opus-4',
    family: 'claude',
    shortName: 'claude-opus-4',
    supportedEfforts: ['low', 'medium', 'high'],
    tier: 3
  }
]

function makeSnapshot(overrides?: {
  revision?: number
  workerInstanceId?: string
  trigger?: SnapshotTrigger
  locale?: UiLocale
  config?: RoutingConfig
  syncState?: GlobalSyncState
  configSource?: ConfigSource
  configBlockedReason?: string | null
  corruptFingerprint?: string | null
  configSha256?: string | null
  hermesDetected?: boolean
  hermesAccounts?: HermesAccountHealth[]
  discoveredModels?: ModelOption[]
}): RouterSnapshot {
  const config: RoutingConfig = overrides?.config
    ? {
        ...overrides.config,
        stages: cloneStages(overrides.config.stages),
        dispatch: buildDispatchMap(overrides.config.stages)
      }
    : createEmptyConfig(overrides?.locale ?? 'en', 1766121600000)

  const syncState: GlobalSyncState =
    overrides?.syncState ?? (overrides?.configBlockedReason ? 'corrupted' : 'uninitialized')

  return {
    revision: overrides?.revision ?? 1,
    workerInstanceId: overrides?.workerInstanceId ?? 'inst-1',
    trigger: overrides?.trigger ?? 'request',
    config,
    diagnostics: {
      checkedAt: 1766121600000,
      routingJsonPath: '~/.orca/model-routing.json',
      routingMdPath: '~/.orca/model-routing.md',
      syncState,
      configBlockedReason: overrides?.configBlockedReason ?? null,
      corruptFingerprint: overrides?.corruptFingerprint ?? null,
      configSha256: overrides?.configSha256 ?? null,
      configSource: overrides?.configSource ?? 'default',
      hermesDetected: overrides?.hermesDetected ?? false,
      hermesAccounts: overrides?.hermesAccounts ?? [],
      hermesPoolSummary:
        overrides?.hermesAccounts && overrides.hermesAccounts.length > 0
          ? `${overrides.hermesAccounts.filter((a) => a.status === 'ok').length}/${overrides.hermesAccounts.length} OK`
          : null,
      hermesQuotaSummary: null,
      syncTargets: [],
      discoveredModels: overrides?.discoveredModels ?? [],
      warnings: [],
      routeAlerts: [],
      unavailablePrefixes: []
    },
    markdownPreview: '# Preview\n',
    jsonPreview: '{}\n'
  }
}

test('blank onboarding renders in EN, supports live EN <-> ZH toggle, Auto-Fill, and Clear All without disk writes', async () => {
  const savedPayloads: RoutingSaveInput[] = []
  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED }),
      'routing.save': (payload) => {
        savedPayloads.push(payload)
        return makeSnapshot({
          revision: 2,
          syncState: 'synced_global',
          configSha256: 'sha-saved-1',
          discoveredModels: SAMPLE_DISCOVERED,
          config: {
            schemaVersion: 3,
            locale: payload.locale,
            syncGlobalRules: payload.syncGlobalRules,
            updatedAt: 1766121600100,
            stages: payload.stages
          }
        })
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])

    // 1. Blank EN onboarding callout visible with Auto-Fill button
    assert.ok(ui.find({ text: /Welcome — Blank-Guided Setup/ }))
    const autoFillBtn = ui.find({ type: 'Button', text: /Auto-Fill from Detected Models \(4\)/ })
    assert.ok(autoFillBtn)

    // 2. Click Auto-Fill: modifies local draft only (zero RPC writes!)
    await ui.press(autoFillBtn!)
    assert.equal(savedPayloads.length, 0)
    assert.ok(ui.find({ text: /Starter Draft Filled/ }))

    // 3. Toggle EN -> 中文 live
    await ui.press({ type: 'Button', text: '中文' })
    assert.ok(ui.find({ text: '多模型动态路由' }))
    assert.ok(ui.find({ type: 'Button', text: '保存并全局生效' }))
    assert.ok(ui.find({ type: 'Button', text: 'EN' }))

    // 4. Save persists locale='zh' and populated stages
    await ui.press({ type: 'Button', text: '保存并全局生效' })
    assert.equal(savedPayloads.length, 1)
    assert.equal(savedPayloads[0]!.locale, 'zh')
    assert.ok(savedPayloads[0]!.stages.build.models.length >= 1)
    assert.ok(savedPayloads[0]!.stages.review.models.length >= 2)

    // 5. Clear All clears all 4 stages locally and brings back ZH blank onboarding card
    await ui.press({ type: 'Button', text: '清空全部' })
    assert.ok(ui.find({ text: /欢迎使用 — 空白引导配置/ }))
  } finally {
    await ui.unmount()
  }
})

test('inline custom model addition works with zero discovered models, and removal down to 0 models is allowed', async () => {
  const savedPayloads: RoutingSaveInput[] = []
  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: [] }),
      'routing.save': (payload) => {
        savedPayloads.push(payload)
        return makeSnapshot({
          revision: 2,
          syncState: 'synced_global',
          configSha256: 'sha-custom-1',
          config: {
            schemaVersion: 3,
            locale: payload.locale,
            syncGlobalRules: payload.syncGlobalRules,
            updatedAt: 1766121600200,
            stages: payload.stages
          }
        })
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    assert.deepEqual(ui.errors, [])
    assert.ok(ui.find({ text: /No local models detected automatically/ }))

    // Click "+ Add Model" on Stage 2 (Build & Fix) -> opens inline custom add input
    const addButtons = ui.findAll({ type: 'Button', text: '+ Add Model' })
    assert.equal(addButtons.length, 4)
    await ui.press(addButtons[1]!)

    await ui.type({ label: '2. Build & Fix add custom model' }, 'codex/gpt-5', { replace: true })
    await ui.press({ type: 'Button', text: 'Confirm' })

    // Save with only Stage 2 populated (other 3 stages empty)
    await ui.press({ type: 'Button', text: 'Save & Apply' })
    assert.equal(savedPayloads.length, 1)
    assert.equal(savedPayloads[0]!.stages.build.models.length, 1)
    assert.equal(savedPayloads[0]!.stages.build.models[0]!.model, 'codex/gpt-5')
    assert.equal(savedPayloads[0]!.stages.plan.models.length, 0)

    // Remove the only model in Stage 2 -> allowed! Returns to 0 models
    await ui.press({ type: 'Button', text: '×' })
    assert.ok(ui.find({ text: /Welcome — Blank-Guided Setup/ }))
  } finally {
    await ui.unmount()
  }
})

test('cross-family blocking callout appears in real time when Build and Review share the same family', async () => {
  const cfg = createEmptyConfig('en', 1766121600000)
  cfg.stages.build.models = [{ model: 'codex/gpt-5', effort: 'high' }]
  cfg.stages.review.models = [{ model: 'codex/gpt-5', effort: 'high' }]

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({
          config: cfg,
          syncState: 'synced_global',
          configSha256: 'sha-1',
          discoveredModels: SAMPLE_DISCOVERED
        })
    }
  })

  const ui = await mount(panel, { host })
  try {
    assert.deepEqual(ui.errors, [])
    assert.ok(ui.find({ text: /Cross-Family Blind Review Blocked/ }))
  } finally {
    await ui.unmount()
  }
})

test('Tab 2 hides Hermes card when Hermes is not detected and Tab 3 Dispatch Simulator works on blank & configured drafts', async () => {
  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({
          discoveredModels: SAMPLE_DISCOVERED,
          hermesDetected: false,
          hermesAccounts: []
        })
    }
  })

  const ui = await mount(panel, { host })
  try {
    assert.deepEqual(ui.errors, [])
    const tabs = { label: 'Navigation' }

    // Switch to Status tab: shows Detected Local Models, hides Hermes Credential Pool
    await ui.select(tabs, 'status')
    assert.ok(ui.find({ text: /Detected Local Models/ }))
    assert.equal(ui.find({ text: /Hermes Credential Pool/ }), null)

    // Switch to Guide & Sim tab on blank draft: Dispatch Simulator renders cleanly with blocked notice
    await ui.select(tabs, 'memory')
    assert.ok(ui.find({ text: /Dispatch Simulator/ }))
    assert.ok(ui.find({ text: /Dispatch Blocked/ }))

    // Switch back, Auto-Fill, then revisit Guide & Sim: shows simulated dispatch command
    await ui.select(tabs, 'stages')
    await ui.press({ type: 'Button', text: /Auto-Fill from Detected Models/ })
    await ui.select(tabs, 'memory')
    assert.equal(ui.find({ text: /Dispatch Blocked/ }), null)
    assert.ok(ui.find({ label: 'Simulated Dispatch Command' }))
  } finally {
    await ui.unmount()
  }
})

test('corrupted baseline recovery guard blocks silent overwrite after external recovery', async () => {
  let saveCalls = 0
  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({
          revision: 1,
          syncState: 'corrupted',
          configBlockedReason: 'JSON syntax is corrupted',
          corruptFingerprint: 'fp-bad-1',
          discoveredModels: SAMPLE_DISCOVERED
        }),
      'routing.save': () => {
        saveCalls += 1
        return makeSnapshot({ revision: 3, syncState: 'synced_global' })
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    assert.deepEqual(ui.errors, [])
    assert.ok(ui.find({ text: /Config Error — Auto-Write Paused/ }))

    // User edits draft while corrupted
    await ui.press({ type: 'Button', text: /Auto-Fill from Detected Models/ })

    // External process repairs disk config and broadcasts recovered snapshot
    await ui.post(
      'routing.updated',
      makeSnapshot({
        revision: 2,
        trigger: 'external_change',
        syncState: 'synced_global',
        configSha256: 'sha-fixed',
        discoveredModels: SAMPLE_DISCOVERED
      })
    )

    // Attempting Save must be blocked locally with conflict prompt (0 RPC save calls)
    await ui.press({ type: 'Button', text: 'Save & Apply' })
    assert.equal(saveCalls, 0)
    assert.ok(ui.find({ text: /Configuration Conflict/ }))
  } finally {
    await ui.unmount()
  }
})

test('P1-3: corrupted-baseline removeManagedBlocks omits expectedUpdatedAt and sends expectedSha256=null', async () => {
  const removePayloads: Array<Record<string, unknown>> = []
  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({
          revision: 1,
          syncState: 'corrupted',
          configBlockedReason: 'JSON syntax is corrupted',
          corruptFingerprint: 'fp-corrupt-1'
        }),
      'routing.removeManagedBlocks': (input) => {
        removePayloads.push((input ?? {}) as Record<string, unknown>)
        return {
          snapshot: makeSnapshot({
            revision: 2,
            syncState: 'corrupted',
            configBlockedReason: 'JSON syntax is corrupted',
            corruptFingerprint: 'fp-corrupt-1'
          }),
          outcome: { ok: true, removedCount: 1, unchangedCount: 2, failedTargets: [] }
        }
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.select({ label: 'Navigation' }, 'status')
    await ui.toggle({ type: 'Collapsible', text: /Pre-Uninstall Cleanup/ })
    await ui.press({ type: 'Button', text: 'Remove Managed Blocks' })
    await ui.press({ type: 'Button', text: 'Confirm Remove Blocks' })

    assert.equal(removePayloads.length, 1)
    assert.equal(removePayloads[0]!.disableSync, true)
    assert.equal(removePayloads[0]!.expectedUpdatedAt, undefined)
    assert.equal(removePayloads[0]!.expectedSha256, null)
  } finally {
    await ui.unmount()
  }
})

test('P2-1 & P2-4: fallback-only models hide Auto-Fill after Clear All, and stale lower-revision startup never retires live instance', async () => {
  const cfg = createEmptyConfig('en', 1766121600000)
  cfg.stages.build.models = [{ model: 'custom/old-model', effort: 'high' }]

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({
          revision: 100,
          workerInstanceId: 'inst-live',
          config: cfg,
          syncState: 'synced_global',
          configSha256: 'sha-live',
          discoveredModels: [
            {
              value: 'custom/old-model',
              label: 'custom/old-model',
              family: 'custom',
              shortName: 'old-model',
              fromConfigFallback: true
            }
          ]
        })
    }
  })

  const ui = await mount(panel, { host })
  try {
    // P2-1: Clear All -> onboarding appears WITHOUT Auto-Fill button because only fromConfigFallback existed
    await ui.press({ type: 'Button', text: 'Clear All' })
    assert.ok(ui.find({ text: /Welcome — Blank-Guided Setup/ }))
    assert.equal(ui.find({ type: 'Button', text: /Auto-Fill from Detected Models/ }), null)

    // Discard back to clean state before testing P2-4 broadcasts
    await ui.press({ type: 'Button', text: 'Discard' })

    // P2-4: Delayed stale startup broadcast from unknown instance with lower revision (50 <= 100) MUST NOT switch locale/instance
    await ui.post(
      'routing.updated',
      makeSnapshot({
        revision: 50,
        workerInstanceId: 'inst-stale-old',
        trigger: 'startup',
        locale: 'zh',
        syncState: 'synced_global'
      })
    )
    assert.ok(ui.find({ text: 'Model Router' }))

    // Genuine restart startup with strictly higher revision (200 > 100) DOES adopt new instance
    await ui.post(
      'routing.updated',
      makeSnapshot({
        revision: 200,
        workerInstanceId: 'inst-restarted',
        trigger: 'startup',
        locale: 'zh',
        syncState: 'synced_global'
      })
    )
    assert.ok(ui.find({ text: '多模型动态路由' }))
  } finally {
    await ui.unmount()
  }
})
