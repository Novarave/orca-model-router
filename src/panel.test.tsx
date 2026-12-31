// Bilingual blank-guided sidebar panel unit tests (executed via `orca plugin test`).
import { assert, mockHost, mount, test } from 'orca/testing'
import type {
  LiveAgentSession,
  LiveFocusTargetInput,
  LiveMonitorSnapshot,
  LiveWorkspaceView
} from './live/types'
import type { RoutingSaveInput } from './protocol'
import * as panel from './panel'
import {
  getModelSortGroup,
  handleSimulatorParallelTasksChange,
  loadLiveSnapshot
} from './panel/actions-helpers'
import { readPanelState } from './panel/state'
import { computeWorkspaceRunningTaskCount } from './panel/view-live'
import {
  PARALLEL_TASK_OPTIONS,
  QUOTA_STALE_THRESHOLD_MS,
  formatStaleAgeText,
  getParallelTaskOptions,
  isQuotaSnapshotStale
} from './panel/view-secondary'
import { formatSyncGlobalRulesSwitchLabel } from './panel/view-stages'
import {
  PLUGIN_VERSION,
  STAGE_ORDER,
  buildDispatchMap,
  cloneStages,
  createEmptyConfig,
  getStageTitle,
  type ConfigSource,
  type GlobalSyncState,
  type HermesAccountHealth,
  type ModelOption,
  type OrcaAccountQuotaSnapshot,
  type RouterSnapshot,
  type RoutingConfig,
  type SnapshotTrigger,
  type SyncTargetStatus,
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
  accountQuotas?: OrcaAccountQuotaSnapshot
  syncTargets?: SyncTargetStatus[]
  openCodeProviders?: string[]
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
      ...(overrides?.accountQuotas ? { accountQuotas: overrides.accountQuotas } : {}),
      ...(overrides?.openCodeProviders ? { openCodeProviders: overrides.openCodeProviders } : {}),
      syncTargets: overrides?.syncTargets ?? [],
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

type TreeNode = {
  type?: string
  props?: Record<string, unknown>
  children?: unknown[]
}

function textOfTreeNode(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOfTreeNode).join('')
  const el = node as TreeNode
  return Array.isArray(el.children) ? el.children.map(textOfTreeNode).join('') : ''
}

function findTabSubtree(node: unknown, tabValue: string): TreeNode | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findTabSubtree(item, tabValue)
      if (hit) return hit
    }
    return null
  }
  const el = node as TreeNode
  if (el.type === 'Tab' && el.props?.value === tabValue) return el
  return Array.isArray(el.children) ? findTabSubtree(el.children, tabValue) : null
}

function findParentBoxOf(
  node: unknown,
  predicate: (el: TreeNode) => boolean,
  nearestBox: TreeNode | null = null
): TreeNode | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findParentBoxOf(item, predicate, nearestBox)
      if (hit) return hit
    }
    return null
  }
  const el = node as TreeNode
  if (predicate(el)) return nearestBox
  const nextBox = el.type === 'Box' ? el : nearestBox
  return Array.isArray(el.children) ? findParentBoxOf(el.children, predicate, nextBox) : null
}

function findCardByTitle(node: unknown, title: string): TreeNode | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findCardByTitle(item, title)
      if (hit) return hit
    }
    return null
  }
  const el = node as TreeNode
  if (el.type === 'Card' && el.props?.title === title) return el
  return Array.isArray(el.children) ? findCardByTitle(el.children, title) : null
}

function collectTextLines(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectTextLines(item, out)
    return out
  }
  const el = node as TreeNode
  if (el.type === 'Text') {
    out.push(textOfTreeNode(el))
  }
  if (Array.isArray(el.children)) {
    collectTextLines(el.children, out)
  }
  return out
}

function makeLiveAgentFixture(overrides: Partial<LiveAgentSession> & { paneKey: string }): LiveAgentSession {
  return {
    orcaSessionId: `sess-${overrides.paneKey}`,
    agentType: 'antigravity',
    state: 'working',
    conversationName: null,
    promptSnippet: null,
    toolName: 'read_file',
    toolInputSnippet: 'src/panel.tsx',
    lastMessageSnippet: null,
    stateStartedAt: 1766121550000,
    updatedAt: 1766121590000,
    elapsedMs: 50_000,
    idleMs: 10_000,
    stallLevel: 'none',
    stageAssessment: { stage: 'build', confidence: 'exact', reason: 'build' },
    model: 'antigravity/gemini-2.5-pro',
    modelSource: 'configured',
    linkedDispatchId: null,
    isChild: false,
    childrenCount: 0,
    ...overrides
  }
}

function makeLiveWorkspaceFixture(
  overrides: Partial<LiveWorkspaceView> & { worktreeId: string; repo: string; displayName: string }
): LiveWorkspaceView {
  return {
    path: `/tmp/${overrides.displayName}`,
    branch: 'main',
    status: 'working',
    isFocused: false,
    workspaceKind: 'worktree',
    agents: [],
    dispatches: [],
    activeStageAssessment: { stage: 'build', confidence: 'exact', reason: 'build' },
    activeAgentCount: 0,
    stalledCount: 0,
    waitingCount: 0,
    latestVerdict: null,
    ...overrides
  }
}

test('v2.4.0 4-Tab UI alignment, badge semantics, duplicate-label removal, and dynamic sync labels (EN & ZH)', async () => {
  const openCodeSyncTargets: SyncTargetStatus[] = [
    {
      label: 'Orca Routing Config (JSON)',
      path: '~/.orca/model-routing.json',
      synced: true,
      exists: true,
      required: true,
      detail: 'Synced'
    },
    {
      label: 'Antigravity / Gemini Global Rules',
      path: '~/.gemini/GEMINI.md',
      synced: true,
      exists: true,
      required: true,
      detail: 'Synced'
    },
    {
      label: 'Codex Global Rules',
      path: '~/.codex/AGENTS.md',
      synced: true,
      exists: true,
      required: true,
      detail: 'Synced'
    },
    {
      label: 'OpenCode Global Rules',
      path: '~/.config/opencode/AGENTS.md',
      synced: true,
      exists: true,
      required: true,
      detail: 'Synced'
    }
  ]

  assert.equal(
    formatSyncGlobalRulesSwitchLabel(openCodeSyncTargets, 'en'),
    'Sync global rule blocks (Antigravity / Codex / OpenCode)'
  )
  assert.equal(
    formatSyncGlobalRulesSwitchLabel(openCodeSyncTargets, 'zh'),
    '同步全局规则（Antigravity / Codex / OpenCode）'
  )
  assert.equal(formatSyncGlobalRulesSwitchLabel([], 'en'), 'Sync global rule blocks')
  assert.equal(formatSyncGlobalRulesSwitchLabel([], 'zh'), '同步全局规则')

  const cfg = createEmptyConfig('en', 1766121600000)
  cfg.stages.plan.models = [{ model: 'claude/claude-opus-4', effort: 'high' }]
  cfg.stages.build.models = [
    { model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' },
    { model: 'antigravity/gemini-2.5-flash', effort: 'medium' }
  ]
  cfg.stages.review.models = [{ model: 'codex/gpt-5', effort: 'high' }]
  cfg.stages.ops.models = [{ model: 'antigravity/gemini-2.5-flash', effort: 'default' }]

  const longChatTitle = 'Refactor Four-Tab Layout'
  const wsCurrent = makeLiveWorkspaceFixture({
    worktreeId: 'ws-cur',
    repo: 'demo-repo',
    displayName: 'main',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-work',
        conversationName: longChatTitle,
        state: 'working'
      }),
      makeLiveAgentFixture({
        paneKey: 'pane-done',
        conversationName: 'Finished Session',
        state: 'done'
      }),
      makeLiveAgentFixture({
        paneKey: 'pane-blocked',
        conversationName: 'Blocked Approval',
        state: 'blocked'
      }),
      makeLiveAgentFixture({
        paneKey: 'pane-stall-warn',
        conversationName: 'Slow Build Chat',
        state: 'working',
        stallLevel: 'warning',
        idleMs: 95_000
      })
    ],
    dispatches: [
      {
        dispatchId: 'disp_ui_1',
        taskId: 'task_ui_1',
        runId: null,
        workspace: 'ws-cur',
        workspaceRepo: 'demo-repo',
        state: 'running',
        stage: 'working',
        liveness: 'live',
        waitingOnHuman: null,
        model: 'antigravity/gemini-2.5-pro',
        effort: 'xhigh',
        modelSource: 'configured',
        verdict: null,
        subjectSnippet: 'Align 4-tab fixed badge columns',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: { stage: 'build', confidence: 'exact', reason: 'build' }
      }
    ]
  })
  const wsIdle = makeLiveWorkspaceFixture({
    worktreeId: 'ws-idle',
    repo: 'other-repo',
    displayName: 'idle-branch',
    isFocused: false,
    activeAgentCount: 0,
    agents: [],
    dispatches: [
      {
        dispatchId: 'disp_idle_1',
        taskId: 'task_idle_1',
        runId: null,
        workspace: 'ws-idle',
        workspaceRepo: 'other-repo',
        state: 'succeeded',
        stage: 'settled',
        liveness: 'exited',
        waitingOnHuman: null,
        model: 'codex/gpt-5',
        effort: 'high',
        modelSource: 'admitted',
        verdict: 'APPROVED',
        subjectSnippet: 'Completed review',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: { stage: 'review', confidence: 'exact', reason: 'review' }
      }
    ]
  })

  const liveSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-cur',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsCurrent, wsIdle],
    hermesProcesses: [],
    statusBarText: 'Live: demo-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'demo-repo'
  }

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({
          config: cfg,
          syncState: 'synced_global',
          configSha256: 'sha-align-1',
          discoveredModels: SAMPLE_DISCOVERED,
          syncTargets: openCodeSyncTargets,
          openCodeProviders: ['provider-alpha'],
          accountQuotas: {
            fetchState: 'ok',
            checkedAt: 1766121600000,
            hiddenUnconfiguredCount: 1,
            providers: [
              {
                providerKey: 'antigravity',
                displayName: 'Antigravity',
                status: 'rate_limited',
                statusLabel: 'Rate Limited',
                planType: 'Pro',
                session: {
                  usedPercent: 100,
                  remainingPercent: 0,
                  windowMinutes: 300,
                  resetsAt: 1766125200000,
                  resetDescription: null
                },
                weekly: null,
                monthly: null,
                prepaidBalance: null,
                resetCreditsAvailable: null,
                resetCreditsNextExpiresAt: null,
                buckets: [
                  {
                    label: 'Gemini Pool · 5h',
                    group: null,
                    windowName: null,
                    usedPercent: 100,
                    remainingPercent: 0,
                    windowMinutes: 300,
                    resetsAt: null,
                    resetDescription: null
                  }
                ],
                updatedAt: 1766121600000
              }
            ]
          }
        }),
      'live.get': () => liveSnap,
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()

    // 1) Stages tab: workflow strip, uniform non-rainbow stage titles, strict fixed-width row columns, dynamic sync switch
    assert.ok(ui.find({ text: /Parallel Build ≥2 agents/ }))
    const stagesTree = findTabSubtree(ui.tree(), 'stages')
    assert.ok(stagesTree)
    for (const stageId of STAGE_ORDER) {
      const title = getStageTitle(stageId, 'en')
      const titleNode = ui.find({ type: 'Text', text: title })
      assert.ok(titleNode, `Expected stage title ${title}`)
      assert.equal(titleNode.props.weight, 'semibold')
      assert.equal(titleNode.props.size, 'sm')
      assert.equal(titleNode.props.tone, undefined)
    }

    const rankBox = findParentBoxOf(
      stagesTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '#1'
    )
    assert.equal(rankBox?.props?.width, 34)
    assert.equal(rankBox?.props?.shrink, false)
    assert.equal(rankBox?.props?.align, 'center')

    const modelBox = findParentBoxOf(
      stagesTree,
      (el) => el.type === 'Select' && el.props?.label === '1. Plan & Architect #1 model'
    )
    assert.equal(modelBox?.props?.grow, true)
    assert.equal(modelBox?.props?.minWidth, 0)

    const effortBox = findParentBoxOf(
      stagesTree,
      (el) => el.type === 'Select' && el.props?.label === '1. Plan & Architect #1 effort'
    )
    assert.equal(effortBox?.props?.width, 84)
    assert.equal(effortBox?.props?.shrink, false)

    const strategyBox = findParentBoxOf(
      stagesTree,
      (el) => el.type === 'Select' && el.props?.label === '2. Build & Fix strategy'
    )
    assert.equal(strategyBox?.props?.width, 132)

    const upBox = findParentBoxOf(
      stagesTree,
      (el) => el.type === 'Button' && textOfTreeNode(el) === '↑'
    )
    assert.equal(upBox?.props?.width, 24)
    const rmBox = findParentBoxOf(
      stagesTree,
      (el) => el.type === 'Button' && textOfTreeNode(el) === '×'
    )
    assert.equal(rmBox?.props?.width, 24)

    await ui.toggle({ type: 'Collapsible', text: /Advanced:/ })
    assert.ok(ui.find({ label: 'Sync global rule blocks (Antigravity / Codex / OpenCode)' }))
    assert.equal(ui.find({ label: /Hermes/ }), null)

    // 2) Live tab: unclipped chat title with tooltip, no duplicate status label, aligned badges & uniform tones
    await ui.select({ label: 'Navigation' }, 'live')
    await ui.settled()

    const longTabBtn = ui.find({ type: 'Button', text: longChatTitle })
    assert.ok(longTabBtn)
    assert.equal(longTabBtn.props.tooltip, longChatTitle)
    assert.equal(ui.find({ text: /^Status: Working$/ }), null)
    assert.ok(ui.find({ type: 'Text', text: 'Status' }))

    const liveTree = findTabSubtree(ui.tree(), 'live')
    assert.ok(liveTree)
    const runningBadgeBox = findParentBoxOf(
      liveTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Running'
    )
    assert.equal(runningBadgeBox?.props?.width, 108)
    assert.equal(runningBadgeBox?.props?.shrink, false)
    assert.equal(runningBadgeBox?.props?.align, 'end')

    await ui.press({ type: 'Button', text: 'Finished Session' })
    const doneBadge = ui.find({ type: 'Badge', text: 'Done' })
    assert.equal(doneBadge?.props.tone, 'neutral')

    await ui.press({ type: 'Button', text: 'Blocked Approval' })
    const blockedBadge = ui.find({ type: 'Badge', text: 'Waiting on You' })
    assert.equal(blockedBadge?.props.tone, 'danger')

    await ui.press({ type: 'Button', text: 'Slow Build Chat' })
    const warnStallBadge = ui.find({ type: 'Badge', text: 'May Be Stalled' })
    assert.equal(warnStallBadge?.props.tone, 'warning')

    await ui.press({ type: 'Button', text: 'All Active' })
    const allLiveTree = findTabSubtree(ui.tree(), 'live')
    const idleBadgeBox = findParentBoxOf(
      allLiveTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Idle'
    )
    assert.equal(idleBadgeBox?.props?.width, 108)
    assert.equal(idleBadgeBox?.props?.align, 'end')

    // 3) Status tab: aligned quota columns, circuit-breaker warning, generic OpenCode card, zero Hermes residue
    await ui.select({ label: 'Navigation' }, 'status')
    const statusTree = findTabSubtree(ui.tree(), 'status')
    assert.ok(statusTree)
    assert.equal(/hermes/i.test(JSON.stringify(statusTree)), false)
    assert.ok(ui.find({ text: /Circuit breaker active/ }))
    assert.ok(ui.find({ text: /OpenCode channel \(provider-alpha\)/ }))

    const planBox = findParentBoxOf(
      statusTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Pro'
    )
    assert.equal(planBox?.props?.width, 60)
    const statusBadgeBox = findParentBoxOf(
      statusTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Rate Limited'
    )
    assert.equal(statusBadgeBox?.props?.width, 92)
    const percentBadgeBox = findParentBoxOf(
      statusTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '0% left · 100% used'
    )
    assert.equal(percentBadgeBox?.props?.width, 156)
    const bucketBadgeBox = findParentBoxOf(
      statusTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '0% left'
    )
    assert.equal(bucketBadgeBox?.props?.width, 92)

    // 4) Guide tab: concise short-line Quick Guide + aligned Simulator label columns
    await ui.select({ label: 'Navigation' }, 'memory')
    const memoryTree = findTabSubtree(ui.tree(), 'memory')
    assert.ok(memoryTree)
    const guideCard = findCardByTitle(memoryTree, '4-Stage Workflow Quick Guide')
    assert.ok(guideCard)
    const guideLines = collectTextLines(guideCard)
    assert.ok(guideLines.length >= 12)
    for (const line of guideLines) {
      assert.ok(line.length <= 72, `Expected concise guide line, got (${line.length}): ${line}`)
    }
    const authorLabelBox = findParentBoxOf(
      memoryTree,
      (el) => el.type === 'Text' && textOfTreeNode(el) === 'Author'
    )
    assert.equal(authorLabelBox?.props?.width, 64)

    // 5) Switch to ZH and verify concise tab labels & ZH fixed widths
    await ui.press({ type: 'Button', text: '中文' })
    await ui.select({ label: '导航标签' }, 'stages')
    const zhStagesTree = findTabSubtree(ui.tree(), 'stages')
    const zhAddBox = findParentBoxOf(
      zhStagesTree,
      (el) => el.type === 'Button' && textOfTreeNode(el) === '+ 模型'
    )
    assert.equal(zhAddBox?.props?.width, 62)
    const zhEffortBox = findParentBoxOf(
      zhStagesTree,
      (el) => el.type === 'Select' && el.props?.label === '① 需求与架构 #1 推理强度'
    )
    assert.equal(zhEffortBox?.props?.width, 80)

    await ui.select({ label: '导航标签' }, 'status')
    const zhStatusTree = findTabSubtree(ui.tree(), 'status')
    const zhPlanBox = findParentBoxOf(
      zhStatusTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Pro'
    )
    assert.equal(zhPlanBox?.props?.width, 56)
    const zhStatusBox = findParentBoxOf(
      zhStatusTree,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '限流'
    )
    assert.equal(zhStatusBox?.props?.width, 76)

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.0 Live Monitor displays active child subtask models under Active Model and redacts emails/short prompts in tabs & tooltips', async () => {
  const syntheticEmail = ['reviewer.ops', 'corp.example'].join('@')
  const secretShortPrompt = 'SECRET_SHORT_PROMPT_ALPHA'

  const wsMain = makeLiveWorkspaceFixture({
    worktreeId: 'ws-main',
    repo: 'app-repo',
    displayName: 'main',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-main-1',
        conversationName: `Sync with ${syntheticEmail}`,
        promptSnippet: secretShortPrompt,
        state: 'working',
        model: 'antigravity/gemini-2.5-pro',
        stageAssessment: { stage: 'plan', confidence: 'exact', reason: 'plan' }
      }),
      makeLiveAgentFixture({
        paneKey: 'pane-main-2',
        conversationName: null,
        promptSnippet: secretShortPrompt,
        state: 'done',
        model: null,
        stageAssessment: { stage: null, confidence: 'unknown', reason: 'unknown' }
      })
    ],
    dispatches: [
      {
        dispatchId: 'disp_child_1',
        taskId: 'task_child_1',
        runId: null,
        workspace: 'ws-child-api',
        workspaceRepo: 'app-repo',
        state: 'running',
        stage: 'working',
        liveness: 'live',
        waitingOnHuman: null,
        model: 'antigravity/gemini-2.5-pro',
        effort: 'xhigh',
        modelSource: 'configured',
        verdict: null,
        subjectSnippet: 'Build API slot 1',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: {
          stage: 'build',
          confidence: 'exact',
          reason: 'build',
          matchedModel: 'antigravity/gemini-2.5-pro'
        }
      },
      {
        dispatchId: 'disp_child_2',
        taskId: 'task_child_2',
        runId: null,
        workspace: 'ws-child-ui',
        workspaceRepo: 'app-repo',
        state: 'running',
        stage: 'working',
        liveness: 'live',
        waitingOnHuman: null,
        model: 'codex/gpt-5',
        effort: 'high',
        modelSource: 'configured',
        verdict: null,
        subjectSnippet: 'Build UI slot 2',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: {
          stage: 'review',
          confidence: 'exact',
          reason: 'review',
          matchedModel: 'codex/gpt-5'
        }
      },
      {
        dispatchId: 'disp_child_done',
        taskId: 'task_child_done',
        runId: null,
        workspace: 'ws-child-settled',
        workspaceRepo: 'app-repo',
        state: 'succeeded',
        stage: 'settled',
        liveness: 'exited',
        waitingOnHuman: null,
        model: 'claude/claude-sonnet-4',
        effort: 'medium',
        modelSource: 'admitted',
        verdict: 'APPROVED',
        subjectSnippet: 'Settled child',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: { stage: 'review', confidence: 'exact', reason: 'review' }
      }
    ]
  })
  const wsChildApi = makeLiveWorkspaceFixture({
    worktreeId: 'ws-child-api',
    repo: 'app-repo',
    displayName: 'feat-api'
  })
  const wsChildUi = makeLiveWorkspaceFixture({
    worktreeId: 'ws-child-ui',
    repo: 'app-repo',
    displayName: 'feat-ui'
  })

  const liveSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-main',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsMain, wsChildApi, wsChildUi],
    hermesProcesses: [],
    statusBarText: 'Live: app-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'app-repo',
    pendingOpenLiveTab: true
  }

  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED }),
      'live.get': () => liveSnap,
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    const serialized = JSON.stringify(ui.tree())
    assert.equal(serialized.includes(syntheticEmail), false)
    assert.equal(serialized.includes(secretShortPrompt), false)

    // Active Model card displays active subtasks directly underneath with aligned stage badge boxes
    const liveTree = findTabSubtree(ui.tree(), 'live')
    const modelCard = findCardByTitle(liveTree, 'Active Model') ?? liveTree
    assert.ok(modelCard)
    assert.ok(ui.find({ text: 'Active Subtasks (2)' }))
    assert.ok(ui.find({ text: 'feat-api' }))
    assert.ok(ui.find({ text: 'gemini-2.5-pro · xhigh' }))
    assert.ok(ui.find({ text: 'feat-ui' }))
    assert.ok(ui.find({ text: 'gpt-5 · high' }))
    const liveTextEn = textOfTreeNode(liveTree)
    const activeModelStart = liveTextEn.indexOf('Active Model')
    const dispatchedStart = liveTextEn.indexOf('Dispatched Tasks')
    const activeModelSlice =
      activeModelStart >= 0 && dispatchedStart > activeModelStart
        ? liveTextEn.slice(activeModelStart, dispatchedStart)
        : liveTextEn
    assert.equal(activeModelSlice.includes('claude-sonnet-4'), false)

    const childStageBox = findParentBoxOf(
      modelCard,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '2. Build & Fix'
    )
    assert.equal(childStageBox?.props?.width, 132)
    assert.equal(childStageBox?.props?.align, 'end')

    // Second chat tab without conversationName falls back to generic label, never raw short prompt
    assert.ok(ui.find({ type: 'Button', text: 'Chat #2' }))
    assert.ok(ui.find({ text: /Prompt active \(\d+ chars · content hidden\)/ }))

    // Switch to ZH and verify localized subtask heading & 92px stage badge column
    await ui.press({ type: 'Button', text: '中文' })
    assert.ok(ui.find({ text: '子任务正在调用（2）' }))
    const zhLiveTree = findTabSubtree(ui.tree(), 'live')
    const zhModelCard = findCardByTitle(zhLiveTree, '正在用哪个模型') ?? zhLiveTree
    const zhChildStageBox = findParentBoxOf(
      zhModelCard,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '② 开发修复'
    )
    assert.equal(zhChildStageBox?.props?.width, 92)

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.0 getModelSortGroup orders native Orca agents before OpenCode and Hermes', () => {
  const ordered = [
    'custom/my-model',
    'hermes/provider-a/model-x',
    'opencode/provider-b/model-y',
    'claude/claude-opus-4',
    'codex/gpt-5',
    'antigravity/gemini-2.5-pro'
  ].sort((a, b) => getModelSortGroup(a) - getModelSortGroup(b))

  assert.deepEqual(ordered, [
    'antigravity/gemini-2.5-pro',
    'codex/gpt-5',
    'claude/claude-opus-4',
    'opencode/provider-b/model-y',
    'hermes/provider-a/model-x',
    'custom/my-model'
  ])
})

test('v2.4.0 P2 follow-through: live plan cross-collab/parallel stage notes render in UI and persist via handleSave', async () => {
  const savedPayloads: RoutingSaveInput[] = []
  const cfg = createEmptyConfig('en', 1766121600000)
  cfg.stages.plan = {
    strategy: 'risk_tiered',
    models: [
      { model: 'opencode/provider-a/kimi-k3-pro', effort: 'max' },
      { model: 'claude/claude-opus-4', effort: 'high' }
    ],
    note: ''
  }
  cfg.stages.build = {
    strategy: 'parallel_split',
    models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }],
    note: ''
  }
  cfg.stages.review = {
    strategy: 'risk_tiered',
    models: [{ model: 'codex/gpt-5', effort: 'high' }],
    note: ''
  }

  const discovered: ModelOption[] = [
    ...SAMPLE_DISCOVERED,
    {
      value: 'opencode/provider-a/kimi-k3-pro',
      label: 'opencode / provider-a / kimi-k3-pro',
      family: 'kimi',
      shortName: 'kimi-k3-pro',
      supportedEfforts: ['low', 'high', 'max']
    }
  ]

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({
          config: cfg,
          syncState: 'synced_global',
          configSha256: 'sha-plan-note',
          discoveredModels: discovered
        }),
      'routing.save': (payload) => {
        savedPayloads.push(payload)
        return makeSnapshot({
          revision: 2,
          syncState: 'synced_global',
          configSha256: 'sha-plan-note-2',
          discoveredModels: discovered,
          config: {
            schemaVersion: 3,
            locale: payload.locale,
            syncGlobalRules: payload.syncGlobalRules,
            updatedAt: 1766121600500,
            stages: payload.stages
          }
        })
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    assert.deepEqual(ui.errors, [])
    // 1. Live EN cross-collab plan note renders in Stage 1 card & Advanced notes
    assert.ok(
      ui.find({
        text: 'Cross-collab (risk-tiered): oc/provider-a/kimi-k3-pro (max) ⇄ claude/claude-opus-4 (high)'
      })
    )

    // 2. Switch plan strategy to parallel_split -> note updates immediately to Parallel collab
    await ui.select({ label: '1. Plan & Architect strategy' }, 'parallel_split')
    assert.ok(
      ui.find({
        text: 'Parallel collab: oc/provider-a/kimi-k3-pro (max) ∥ claude/claude-opus-4 (high)'
      })
    )

    // 3. Switch to ZH -> localized parallel collab note renders and Save persists exact note
    await ui.press({ type: 'Button', text: '中文' })
    const expectedZhNote =
      '并行协作：oc/provider-a/kimi-k3-pro（max） ∥ claude/claude-opus-4（high）'
    assert.ok(ui.find({ text: expectedZhNote }))
    await ui.press({ type: 'Button', text: '保存并全局生效' })
    assert.equal(savedPayloads.length, 1)
    assert.equal(savedPayloads[0]!.stages.plan.strategy, 'parallel_split')
    assert.equal(savedPayloads[0]!.stages.plan.note, expectedZhNote)
  } finally {
    await ui.unmount()
  }
})

test('v2.4.1 panel header renders dynamic top-right version badge cleanly in EN and ZH without shrinking', async () => {
  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': () => ({
        generatedAt: 1766121600000,
        focusedWorkspaceId: null,
        focusedDisplayName: null,
        cliAvailable: false,
        unavailableReason: null,
        workspaces: [],
        hermesProcesses: [],
        statusBarText: 'Live: Idle',
        statusBarTone: 'neutral',
        statusBarTooltip: 'Idle'
      }),
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    const expectedBadgeText = `v${PLUGIN_VERSION}`
    const badge = ui.find({ type: 'Badge', text: expectedBadgeText })
    assert.ok(badge, `Expected top-right version badge ${expectedBadgeText}`)
    assert.equal(badge.props.tone, 'neutral')

    const badgeBox = findParentBoxOf(
      ui.tree(),
      (el) => el.type === 'Badge' && textOfTreeNode(el) === expectedBadgeText
    )
    assert.ok(badgeBox)
    assert.equal(badgeBox.props?.shrink, false)
    assert.equal(badgeBox.props?.align, 'end')

    await ui.press({ type: 'Button', text: '中文' })
    assert.ok(ui.find({ type: 'Heading', text: '多模型动态路由' }))
    assert.ok(ui.find({ type: 'Badge', text: expectedBadgeText }))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.1 quota snapshot >30m stale warning: pure boundary checks, bilingual EN/ZH badge & hint, and fixed column preservation', async () => {
  const nowMs = 1766121600000
  const MINUTE_MS = 60 * 1000
  const HOUR_MS = 60 * MINUTE_MS

  // 1) Pure boundary checks
  assert.equal(QUOTA_STALE_THRESHOLD_MS, 30 * MINUTE_MS)
  assert.equal(isQuotaSnapshotStale(nowMs - 5 * MINUTE_MS, nowMs, 'ok'), false)
  assert.equal(isQuotaSnapshotStale(nowMs - 30 * MINUTE_MS, nowMs, 'ok'), false)
  assert.equal(isQuotaSnapshotStale(nowMs - (30 * MINUTE_MS + 1), nowMs, 'ok'), true)
  assert.equal(isQuotaSnapshotStale(nowMs - 45 * MINUTE_MS, nowMs, 'ok'), true)
  assert.equal(isQuotaSnapshotStale(nowMs - 6 * HOUR_MS, nowMs, 'ok'), true)
  assert.equal(isQuotaSnapshotStale(nowMs - 6 * HOUR_MS, nowMs, 'unavailable'), false)
  assert.equal(isQuotaSnapshotStale(nowMs - 6 * HOUR_MS, nowMs, 'unconfigured'), false)
  assert.equal(isQuotaSnapshotStale(null, nowMs, 'ok'), false)
  assert.equal(isQuotaSnapshotStale(undefined, nowMs, 'ok'), false)
  assert.equal(isQuotaSnapshotStale(0, nowMs, 'ok'), false)
  assert.equal(isQuotaSnapshotStale(-1000, nowMs, 'ok'), false)
  assert.equal(isQuotaSnapshotStale(nowMs + 5 * MINUTE_MS, nowMs, 'ok'), false)

  assert.equal(formatStaleAgeText(nowMs - 45 * MINUTE_MS, nowMs, 'en'), '45m ago')
  assert.equal(formatStaleAgeText(nowMs - 6 * HOUR_MS, nowMs, 'en'), '6h ago')
  assert.equal(formatStaleAgeText(nowMs - 25 * HOUR_MS, nowMs, 'en'), '1d ago')
  assert.equal(formatStaleAgeText(nowMs - 45 * MINUTE_MS, nowMs, 'zh'), '45 分钟前')
  assert.equal(formatStaleAgeText(nowMs - 6 * HOUR_MS, nowMs, 'zh'), '6 小时前')
  assert.equal(formatStaleAgeText(nowMs - 25 * HOUR_MS, nowMs, 'zh'), '1 天前')

  const makeProvider = (overrides: {
    providerKey: string
    displayName: string
    status?: 'ok' | 'rate_limited' | 'error' | 'unavailable' | 'unconfigured'
    statusLabel?: string
    planType?: string | null
    updatedAt: number | null
  }) => ({
    providerKey: overrides.providerKey,
    displayName: overrides.displayName,
    status: overrides.status ?? ('ok' as const),
    statusLabel: overrides.statusLabel ?? 'OK',
    planType: overrides.planType ?? null,
    session: {
      usedPercent: 10,
      remainingPercent: 90,
      windowMinutes: 300,
      resetsAt: nowMs + 2 * HOUR_MS,
      resetDescription: null
    },
    weekly: null,
    monthly: null,
    prepaidBalance: null,
    resetCreditsAvailable: null,
    resetCreditsNextExpiresAt: null,
    buckets: [],
    updatedAt: overrides.updatedAt
  })

  // Case A: 5m fresh -> no stale badge
  const freshUi = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({
            accountQuotas: {
              fetchState: 'ok',
              checkedAt: nowMs,
              hiddenUnconfiguredCount: 0,
              providers: [
                makeProvider({
                  providerKey: 'antigravity',
                  displayName: 'Antigravity',
                  updatedAt: nowMs - 5 * MINUTE_MS
                })
              ]
            }
          })
      }
    })
  })
  try {
    await freshUi.select({ label: 'Navigation' }, 'status')
    assert.ok(freshUi.find({ text: 'Antigravity' }))
    assert.equal(freshUi.find({ type: 'Badge', text: 'May Be Stale' }), null)
    assert.deepEqual(freshUi.errors, [])
    assert.deepEqual(freshUi.refusals, [])
  } finally {
    await freshUi.unmount()
  }

  // Case B: 45m stale -> bilingual warning badge & hint, preserving right-side fixed columns in EN & ZH
  const stale45Ui = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({
            accountQuotas: {
              fetchState: 'ok',
              checkedAt: nowMs,
              hiddenUnconfiguredCount: 0,
              providers: [
                makeProvider({
                  providerKey: 'codex',
                  displayName: 'Codex',
                  planType: 'Plus',
                  updatedAt: nowMs - 45 * MINUTE_MS
                })
              ]
            }
          })
      }
    })
  })
  try {
    await stale45Ui.select({ label: 'Navigation' }, 'status')
    const staleBadgeEn = stale45Ui.find({ type: 'Badge', text: 'May Be Stale' })
    assert.ok(staleBadgeEn)
    assert.equal(staleBadgeEn.props.tone, 'warning')
    assert.ok(
      stale45Ui.find({
        text: 'Updated 45m ago; refresh in Orca account settings or restart Orca'
      })
    )

    const statusTreeEn = findTabSubtree(stale45Ui.tree(), 'status')
    assert.equal(
      findParentBoxOf(statusTreeEn, (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Plus')
        ?.props?.width,
      60
    )
    assert.equal(
      findParentBoxOf(statusTreeEn, (el) => el.type === 'Badge' && textOfTreeNode(el) === 'OK')
        ?.props?.width,
      92
    )
    assert.equal(
      findParentBoxOf(
        statusTreeEn,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === '90% left · 10% used'
      )?.props?.width,
      156
    )

    // Switch live to ZH and confirm localized badge, hint, and ZH fixed column widths
    await stale45Ui.press({ type: 'Button', text: '中文' })
    const staleBadgeZh = stale45Ui.find({ type: 'Badge', text: '可能已过期' })
    assert.ok(staleBadgeZh)
    assert.equal(staleBadgeZh.props.tone, 'warning')
    assert.ok(
      stale45Ui.find({
        text: '更新于 45 分钟前，可在 Orca 账号设置刷新或重启 Orca'
      })
    )
    const statusTreeZh = findTabSubtree(stale45Ui.tree(), 'status')
    assert.equal(
      findParentBoxOf(statusTreeZh, (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Plus')
        ?.props?.width,
      56
    )
    assert.equal(
      findParentBoxOf(statusTreeZh, (el) => el.type === 'Badge' && textOfTreeNode(el) === '正常')
        ?.props?.width,
      76
    )
    assert.equal(
      findParentBoxOf(
        statusTreeZh,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === '余 90% · 已用 10%'
      )?.props?.width,
      140
    )

    assert.deepEqual(stale45Ui.errors, [])
    assert.deepEqual(stale45Ui.warnings, [])
    assert.deepEqual(stale45Ui.refusals, [])
  } finally {
    await stale45Ui.unmount()
  }

  // Case C: unavailable / unconfigured / null / 0 / exact 30m -> zero false positives
  const nonStaleUi = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({
            accountQuotas: {
              fetchState: 'ok',
              checkedAt: nowMs,
              hiddenUnconfiguredCount: 0,
              providers: [
                makeProvider({
                  providerKey: 'prov-unavail',
                  displayName: 'Unavailable Provider',
                  status: 'unavailable',
                  statusLabel: 'Unavailable',
                  updatedAt: nowMs - 6 * HOUR_MS
                }),
                makeProvider({
                  providerKey: 'prov-unconf',
                  displayName: 'Unconfigured Provider',
                  status: 'unconfigured',
                  statusLabel: 'Not Configured',
                  updatedAt: nowMs - 6 * HOUR_MS
                }),
                makeProvider({
                  providerKey: 'prov-null',
                  displayName: 'Null UpdatedAt Provider',
                  updatedAt: null
                }),
                makeProvider({
                  providerKey: 'prov-zero',
                  displayName: 'Zero UpdatedAt Provider',
                  updatedAt: 0
                }),
                makeProvider({
                  providerKey: 'prov-exact30',
                  displayName: 'Exact 30m Provider',
                  updatedAt: nowMs - 30 * MINUTE_MS
                })
              ]
            }
          })
      }
    })
  })
  try {
    await nonStaleUi.select({ label: 'Navigation' }, 'status')
    assert.ok(nonStaleUi.find({ text: 'Unavailable Provider' }))
    assert.ok(nonStaleUi.find({ text: 'Exact 30m Provider' }))
    assert.equal(nonStaleUi.find({ type: 'Badge', text: 'May Be Stale' }), null)
    assert.deepEqual(nonStaleUi.errors, [])
    assert.deepEqual(nonStaleUi.refusals, [])
  } finally {
    await nonStaleUi.unmount()
  }
})

test('v2.4.2 Live Monitor renders calm Waiting on children badge & hint in EN/ZH with fixed badge widths and keeps real stall alerts red', async () => {
  const wsWaiting = makeLiveWorkspaceFixture({
    worktreeId: 'ws-waiting',
    repo: 'app-repo',
    displayName: 'main',
    isFocused: true,
    activeAgentCount: 1,
    stalledCount: 0,
    waitingCount: 0,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-parent-wait',
        conversationName: 'Release Coordinator',
        state: 'working',
        idleMs: 125_000,
        stallLevel: 'none',
        waitingOnChildren: true,
        waitingChildCount: 2
      })
    ]
  })
  const wsStalled = makeLiveWorkspaceFixture({
    worktreeId: 'ws-stalled',
    repo: 'other-repo',
    displayName: 'broken-branch',
    isFocused: false,
    activeAgentCount: 1,
    stalledCount: 1,
    waitingCount: 0,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-real-stall',
        conversationName: 'Hung Build',
        state: 'working',
        idleMs: 140_000,
        stallLevel: 'danger'
      })
    ]
  })

  const liveSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-waiting',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsWaiting, wsStalled],
    hermesProcesses: [],
    statusBarText: 'main · Waiting on 2 child tasks',
    statusBarTone: 'accent',
    statusBarTooltip: 'main is waiting on 2 active child tasks',
    pendingOpenLiveTab: true
  }

  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': () => liveSnap,
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()

    // Top-right version badge updates dynamically from PLUGIN_VERSION
    assert.ok(ui.find({ type: 'Badge', text: `v${PLUGIN_VERSION}` }))

    // EN: workspace summary header badge + main chat status badge show calm accent "Waiting on children", zero red stalled text
    const liveTreeEn = findTabSubtree(ui.tree(), 'live')
    assert.ok(liveTreeEn)
    const waitingBadgesEn = ui.findAll({ type: 'Badge', text: 'Waiting on children' })
    assert.equal(waitingBadgesEn.length, 2)
    for (const badge of waitingBadgesEn) {
      assert.equal(badge.props.tone, 'accent')
    }
    const summaryCardEn = findCardByTitle(liveTreeEn, 'main')
    const chatCardEn = findCardByTitle(liveTreeEn, 'Most Recent Chat')
    assert.ok(summaryCardEn)
    assert.ok(chatCardEn)
    const summaryBadgeBoxEn = findParentBoxOf(
      summaryCardEn,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Waiting on children'
    )
    assert.equal(summaryBadgeBoxEn?.props?.width, 108)
    assert.equal(summaryBadgeBoxEn?.props?.shrink, false)
    assert.equal(summaryBadgeBoxEn?.props?.align, 'end')
    const chatBadgeBoxEn = findParentBoxOf(
      chatCardEn,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Waiting on children'
    )
    assert.equal(chatBadgeBoxEn?.props?.width, 108)
    assert.equal(chatBadgeBoxEn?.props?.shrink, false)
    assert.equal(chatBadgeBoxEn?.props?.align, 'end')

    assert.ok(ui.find({ text: 'Waiting for 2 child task(s) (2m 5s elapsed)' }))
    assert.equal(ui.find({ type: 'Badge', text: 'May Be Stalled' }), null)
    assert.equal(ui.find({ text: /may be stalled/i }), null)

    // ZH: live toggle renders calm "等待子任务" badges (80px fixed column) & hint, zero "可能卡住了"
    await ui.press({ type: 'Button', text: '中文' })
    const liveTreeZh = findTabSubtree(ui.tree(), 'live')
    assert.ok(liveTreeZh)
    const waitingBadgesZh = ui.findAll({ type: 'Badge', text: '等待子任务' })
    assert.equal(waitingBadgesZh.length, 2)
    for (const badge of waitingBadgesZh) {
      assert.equal(badge.props.tone, 'accent')
    }
    const summaryCardZh = findCardByTitle(liveTreeZh, 'main')
    const chatCardZh = findCardByTitle(liveTreeZh, '最近有动静的聊天')
    assert.ok(summaryCardZh)
    assert.ok(chatCardZh)
    const summaryBadgeBoxZh = findParentBoxOf(
      summaryCardZh,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '等待子任务'
    )
    assert.equal(summaryBadgeBoxZh?.props?.width, 80)
    assert.equal(summaryBadgeBoxZh?.props?.shrink, false)
    assert.equal(summaryBadgeBoxZh?.props?.align, 'end')
    const chatBadgeBoxZh = findParentBoxOf(
      chatCardZh,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '等待子任务'
    )
    assert.equal(chatBadgeBoxZh?.props?.width, 80)
    assert.equal(chatBadgeBoxZh?.props?.shrink, false)
    assert.equal(chatBadgeBoxZh?.props?.align, 'end')

    assert.ok(ui.find({ text: '正在等待 2 个子任务回报（已等 2 分 5 秒）' }))
    assert.equal(ui.find({ type: 'Badge', text: '可能卡住了' }), null)
    assert.equal(ui.find({ text: /可能卡住了/ }), null)

    // Genuinely danger-stalled workspace still renders red danger stall badge & hint unchanged
    await ui.press({ type: 'Button', text: '全部活跃' })
    await ui.press({ type: 'Button', text: 'other-repo · broken-branch' })
    const stalledBadgesZh = ui.findAll({ type: 'Badge', text: '可能卡住了' })
    assert.ok(stalledBadgesZh.length >= 2)
    assert.equal(stalledBadgesZh[0]?.props.tone, 'danger')
    assert.ok(ui.find({ text: '已经 2 分 20 秒 没有新动静，可能卡住了' }))

    await ui.press({ type: 'Button', text: 'EN' })
    const stalledBadgesEn = ui.findAll({ type: 'Badge', text: 'May Be Stalled' })
    assert.ok(stalledBadgesEn.length >= 2)
    assert.equal(stalledBadgesEn[0]?.props.tone, 'danger')
    assert.ok(ui.find({ text: 'No progress for 2m 20s — may be stalled' }))

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.3 dispatch simulator: exposes 1-7 bilingual parallel task options, applies 4-7 selections, preserves pool-cap semantics, and rejects invalid inputs', async () => {
  assert.equal(PLUGIN_VERSION, '2.5.0')
  assert.deepEqual(PARALLEL_TASK_OPTIONS.en, [
    { value: '1', label: '1 task (single)' },
    { value: '2', label: '2 parallel tasks' },
    { value: '3', label: '3 parallel tasks' },
    { value: '4', label: '4 parallel tasks' },
    { value: '5', label: '5 parallel tasks' },
    { value: '6', label: '6 parallel tasks' },
    { value: '7', label: '7 parallel tasks' }
  ])
  assert.deepEqual(PARALLEL_TASK_OPTIONS.zh, [
    { value: '1', label: '1 路单任务' },
    { value: '2', label: '2 路并行' },
    { value: '3', label: '3 路并行' },
    { value: '4', label: '4 路并行' },
    { value: '5', label: '5 路并行' },
    { value: '6', label: '6 路并行' },
    { value: '7', label: '7 路并行' }
  ])
  assert.deepEqual(getParallelTaskOptions('en'), [...PARALLEL_TASK_OPTIONS.en])
  assert.deepEqual(getParallelTaskOptions('zh'), [...PARALLEL_TASK_OPTIONS.zh])

  const cfg: RoutingConfig = {
    schemaVersion: 3,
    locale: 'en',
    syncGlobalRules: true,
    updatedAt: 1766121600000,
    stages: {
      plan: {
        strategy: 'risk_tiered',
        models: [{ model: 'claude/claude-opus-4', effort: 'high' }],
        note: ''
      },
      build: {
        strategy: 'parallel_split',
        models: [
          { model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' },
          { model: 'antigravity/gemini-2.5-flash', effort: 'high' },
          { model: 'codex/gpt-5', effort: 'high' },
          { model: 'claude/claude-opus-4', effort: 'high' }
        ],
        note: ''
      },
      review: {
        strategy: 'risk_tiered',
        models: [{ model: 'codex/gpt-5', effort: 'high' }],
        note: ''
      },
      ops: {
        strategy: 'primary_fallback',
        models: [{ model: 'antigravity/gemini-2.5-flash', effort: 'default' }],
        note: ''
      }
    }
  }
  cfg.dispatch = buildDispatchMap(cfg.stages)

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({
            config: cfg,
            discoveredModels: SAMPLE_DISCOVERED,
            syncState: 'synced_global'
          })
      }
    })
  })
  try {
    await ui.settled()
    assert.ok(ui.find({ type: 'Badge', text: `v${PLUGIN_VERSION}` }))

    await ui.select({ label: 'Navigation' }, 'memory')
    await ui.select({ label: 'Stage' }, 'build')
    await ui.select({ label: 'Risk Tier' }, 'L2')

    const parallelSelectEn = ui.find({ type: 'Select', label: 'Parallel subtasks' })
    assert.ok(parallelSelectEn)
    assert.deepEqual(parallelSelectEn.props.options, [...PARALLEL_TASK_OPTIONS.en])

    // Selecting 4 dispatches all 4 distinct models in the build pool
    await ui.select({ label: 'Parallel subtasks' }, '4')
    assert.equal(readPanelState().simulatorParallelTasks, 4)
    assert.equal(ui.find({ type: 'Select', label: 'Parallel subtasks' })?.props.value, '4')
    assert.ok(ui.find({ text: /#4 claude\/claude-opus-4 \(Parallel/ }))
    assert.ok(ui.find({ text: /Parallel split active \(4 independent subtasks/ }))

    // Selecting 5, 6, 7 persists state & Select value while keeping Math.min(parallelTasks, available.length) semantics
    for (const count of [5, 6, 7] as const) {
      await ui.select({ label: 'Parallel subtasks' }, String(count))
      assert.equal(readPanelState().simulatorParallelTasks, count)
      assert.equal(
        ui.find({ type: 'Select', label: 'Parallel subtasks' })?.props.value,
        String(count)
      )
      assert.ok(ui.find({ text: /#4 claude\/claude-opus-4 \(Parallel/ }))
      assert.ok(ui.find({ text: /Parallel split active \(4 independent subtasks/ }))
    }

    // Switch live to ZH and confirm localized 1-7 options & preserved selection
    await ui.press({ type: 'Button', text: '中文' })
    const parallelSelectZh = ui.find({ type: 'Select', label: '并行任务数' })
    assert.ok(parallelSelectZh)
    assert.deepEqual(parallelSelectZh.props.options, [...PARALLEL_TASK_OPTIONS.zh])
    assert.equal(parallelSelectZh.props.value, '7')
    assert.ok(ui.find({ text: /#4 claude\/claude-opus-4 \(并行分流/ }))
    assert.ok(ui.find({ text: /已启用横向并行分流（4 路独立子任务/ }))

    // Valid whitespace-padded integer updates state
    handleSimulatorParallelTasksChange(' 6 ')
    assert.equal(readPanelState().simulatorParallelTasks, 6)

    // Out-of-range or malformed inputs are strictly ignored without mutating state
    for (const invalid of ['0', '8', '-1', '4abc', '4.5', '', ' ', '10', ' 8 ']) {
      handleSimulatorParallelTasksChange(invalid)
      assert.equal(readPanelState().simulatorParallelTasks, 6)
    }

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.4 quota concrete date+time formatting across all channels and Antigravity partial vs full bucket exhaustion UI (EN & ZH)', async () => {
  // Local timezone-safe reference: Tue 2026-12-22 17:11:00
  const nowMs = new Date(2026, 11, 22, 17, 11, 0, 0).getTime()
  const resetSameYearMs = new Date(2026, 11, 28, 7, 36, 0, 0).getTime()
  const creditCrossYearMs = new Date(2027, 0, 2, 7, 36, 0, 0).getTime()

  const cfgGeminiOnly = createEmptyConfig('en', nowMs)
  cfgGeminiOnly.stages.build.models = [{ model: 'antigravity/gemini-4-neon', effort: 'high' }]
  cfgGeminiOnly.stages.review.models = [{ model: 'codex/gpt-5', effort: 'high' }]

  const partialQuotas: OrcaAccountQuotaSnapshot = {
    fetchState: 'ok',
    checkedAt: nowMs,
    hiddenUnconfiguredCount: 0,
    providers: [
      {
        providerKey: 'antigravity',
        displayName: 'Antigravity',
        status: 'ok',
        statusLabel: 'OK',
        planType: 'Pro',
        session: null,
        weekly: null,
        monthly: null,
        prepaidBalance: null,
        resetCreditsAvailable: 2,
        resetCreditsNextExpiresAt: creditCrossYearMs,
        buckets: [
          {
            label: 'Claude and GPT models · 5h',
            group: 'Claude and GPT models',
            windowName: '5h',
            usedPercent: 100,
            remainingPercent: 0,
            windowMinutes: 300,
            resetsAt: resetSameYearMs,
            resetDescription: 'Sun 7:36 AM'
          },
          {
            label: 'Gemini Models · 5h',
            group: 'Gemini Models',
            windowName: '5h',
            usedPercent: 34,
            remainingPercent: 66,
            windowMinutes: 300,
            resetsAt: null,
            resetDescription: 'in 4d 22h'
          }
        ],
        updatedAt: nowMs
      },
      {
        providerKey: 'codex',
        displayName: 'Codex',
        status: 'ok',
        statusLabel: 'OK',
        planType: 'Plus',
        session: {
          usedPercent: 20,
          remainingPercent: 80,
          windowMinutes: 300,
          resetsAt: null,
          resetDescription: '9:10 PM'
        },
        weekly: {
          usedPercent: 40,
          remainingPercent: 60,
          windowMinutes: 10080,
          resetsAt: null,
          resetDescription: 'Sun 7:36 AM'
        },
        monthly: null,
        prepaidBalance: null,
        resetCreditsAvailable: null,
        resetCreditsNextExpiresAt: null,
        buckets: [],
        updatedAt: nowMs
      }
    ]
  }

  const hermesAccounts: HermesAccountHealth[] = [
    {
      label: 'acct #1',
      provider: 'relay',
      status: 'rate_limited',
      active: false,
      reSignInHint: '~6d',
      recoverHint: '~3h'
    },
    {
      label: 'acct #2',
      provider: 'relay',
      status: 'ok',
      active: true
    }
  ]

  // 1) Partial exhaustion: Gemini-only build stage has zero false exhaustion alert; header pill is warning
  const makePartialSnap = (config: RoutingConfig): RouterSnapshot => {
    const base = makeSnapshot({
      config,
      syncState: 'synced_global',
      discoveredModels: SAMPLE_DISCOVERED,
      accountQuotas: partialQuotas,
      hermesDetected: true,
      hermesAccounts
    })
    base.diagnostics.checkedAt = nowMs
    return base
  }

  const uiPartial = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () => makePartialSnap(cfgGeminiOnly)
      }
    })
  })
  try {
    await uiPartial.settled()
    assert.ok(uiPartial.find({ type: 'Badge', text: 'v2.5.0' }))

    // Header pill reflects partial limit (warning, NOT red exhausted)
    const headerPillEn = uiPartial.find({ type: 'Button', text: /1 Partial Limit/ })
    assert.ok(headerPillEn)
    assert.equal(headerPillEn.props.tone, 'warning')

    // Stages tab: Gemini-only config is NOT falsely flagged as exhausted
    assert.equal(uiPartial.find({ text: /Antigravity \(Claude and GPT models\) quota exhausted/ }), null)

    // Status tab (EN): top callout names Antigravity (Claude and GPT models) with warning tone;
    // concrete date+time rendered across windows, buckets, reset credits, and Hermes hints
    await uiPartial.select({ label: 'Navigation' }, 'status')
    assert.ok(uiPartial.find({ text: /Partial Model Pool Exhausted/ }))
    assert.ok(uiPartial.find({ text: /Antigravity \(Claude and GPT models\) exhausted/ }))
    assert.ok(uiPartial.find({ text: 'Resets Dec 28, 07:36' }))
    assert.ok(uiPartial.find({ text: 'Resets Dec 27, 15:11' }))
    assert.ok(uiPartial.find({ text: 'Resets Dec 22, 21:10' }))
    assert.ok(uiPartial.find({ text: 'Resets Dec 27, 07:36' }))
    assert.ok(uiPartial.find({ text: /Expires 2027-01-02 07:36/ }))
    assert.ok(uiPartial.find({ text: /Re-sign in: Dec 28, 17:11/ }))
    assert.ok(uiPartial.find({ text: /Recovers Dec 22, 20:11/ }))

    // Exhausted bucket uses danger tone on both label & badge; healthy Gemini bucket stays normal & success
    const exhaustedBucketText = uiPartial.find({
      type: 'Text',
      text: 'Claude and GPT models · 5h'
    })
    assert.equal(exhaustedBucketText?.props.tone, 'danger')
    const healthyBucketText = uiPartial.find({ type: 'Text', text: 'Gemini Models · 5h' })
    assert.equal(healthyBucketText?.props.tone, undefined)
    const healthyBucketBadge = uiPartial.find({ type: 'Badge', text: '66% left' })
    assert.equal(healthyBucketBadge?.props.tone, 'success')
    const exhaustedBucketBadge = uiPartial.find({ type: 'Badge', text: '0% left' })
    assert.equal(exhaustedBucketBadge?.props.tone, 'danger')

    // Strict EN fixed column alignment preserved
    const statusTreeEn = findTabSubtree(uiPartial.tree(), 'status')
    assert.equal(
      findParentBoxOf(statusTreeEn, (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Partial Limit')
        ?.props?.width,
      92
    )
    assert.equal(
      findParentBoxOf(statusTreeEn, (el) => el.type === 'Badge' && textOfTreeNode(el) === '66% left')
        ?.props?.width,
      92
    )

    // Switch live to ZH: concrete Chinese dates everywhere, ZERO English countdown/time residue, ZERO duplicate "重置 重置"
    await uiPartial.press({ type: 'Button', text: '中文' })
    const headerPillZh = uiPartial.find({ type: 'Button', text: /1 项部分耗尽/ })
    assert.ok(headerPillZh)
    assert.equal(headerPillZh.props.tone, 'warning')

    assert.ok(uiPartial.find({ text: /部分模型组额度耗尽/ }))
    assert.ok(uiPartial.find({ text: /部分模型组耗尽：Antigravity \(Claude and GPT models\)/ }))
    assert.ok(uiPartial.find({ text: '12月28日 07:36 重置' }))
    assert.ok(uiPartial.find({ text: '12月27日 15:11 重置' }))
    assert.ok(uiPartial.find({ text: '12月22日 21:10 重置' }))
    assert.ok(uiPartial.find({ text: '12月27日 07:36 重置' }))
    assert.ok(uiPartial.find({ text: /2027年1月2日 07:36 过期/ }))
    assert.ok(uiPartial.find({ text: /预计重登：12月28日 17:11/ }))
    assert.ok(uiPartial.find({ text: /12月22日 20:11 恢复/ }))

    const statusTreeZh = findTabSubtree(uiPartial.tree(), 'status')
    const statusZhJson = JSON.stringify(statusTreeZh)
    assert.equal(statusZhJson.includes('Sun 7:36 AM'), false)
    assert.equal(statusZhJson.includes('9:10 PM'), false)
    assert.equal(statusZhJson.includes('4d 22h'), false)
    assert.equal(statusZhJson.includes('~6d'), false)
    assert.equal(statusZhJson.includes('~3h'), false)
    assert.equal(statusZhJson.includes('重置 重置'), false)
    assert.equal(
      findParentBoxOf(statusTreeZh, (el) => el.type === 'Badge' && textOfTreeNode(el) === '部分耗尽')
        ?.props?.width,
      76
    )
    assert.equal(
      findParentBoxOf(statusTreeZh, (el) => el.type === 'Badge' && textOfTreeNode(el) === '余 66%')
        ?.props?.width,
      76
    )

    assert.deepEqual(uiPartial.errors, [])
    assert.deepEqual(uiPartial.warnings, [])
    assert.deepEqual(uiPartial.refusals, [])
  } finally {
    await uiPartial.unmount()
  }

  // 2) Stages tab accurately flags Antigravity (Claude and GPT models) when a Claude model IS configured
  const cfgWithClaude = createEmptyConfig('en', nowMs)
  cfgWithClaude.stages.plan.models = [{ model: 'antigravity/claude-sonnet-5-5', effort: 'high' }]
  cfgWithClaude.stages.build.models = [{ model: 'antigravity/gemini-4-neon', effort: 'high' }]
  cfgWithClaude.stages.review.models = [{ model: 'codex/gpt-5', effort: 'high' }]

  const uiClaudeAlert = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () => makePartialSnap(cfgWithClaude)
      }
    })
  })
  try {
    await uiClaudeAlert.settled()
    assert.ok(
      uiClaudeAlert.find({
        text: /Antigravity \(Claude and GPT models\) quota exhausted/
      })
    )
    assert.deepEqual(uiClaudeAlert.errors, [])
  } finally {
    await uiClaudeAlert.unmount()
  }

  // 3) Full Antigravity exhaustion (all buckets 100%) renders danger top circuit-breaker callout
  const fullQuotas: OrcaAccountQuotaSnapshot = {
    ...partialQuotas,
    providers: [
      {
        ...partialQuotas.providers[0]!,
        status: 'rate_limited',
        statusLabel: 'Rate Limited',
        buckets: partialQuotas.providers[0]!.buckets.map((bucket) => ({
          ...bucket,
          usedPercent: 100,
          remainingPercent: 0
        }))
      }
    ]
  }
  const uiFull = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () => {
          const snap = makeSnapshot({
            config: cfgGeminiOnly,
            syncState: 'synced_global',
            accountQuotas: fullQuotas
          })
          snap.diagnostics.checkedAt = nowMs
          return snap
        }
      }
    })
  })
  try {
    await uiFull.settled()
    const headerDanger = uiFull.find({ type: 'Button', text: '● Antigravity Exhausted' })
    assert.ok(headerDanger)
    assert.equal(headerDanger.props.tone, 'danger')
    await uiFull.select({ label: 'Navigation' }, 'status')
    const callout = uiFull.find({ type: 'Callout', title: 'Quota Circuit Breaker Active' })
    assert.ok(callout)
    assert.equal(callout.props.tone, 'danger')
    assert.ok(uiFull.find({ text: /Antigravity \(Claude and GPT models, Gemini Models\)/ }))
    assert.deepEqual(uiFull.errors, [])
  } finally {
    await uiFull.unmount()
  }
})

test('v2.4.5 non-contagious header summary, Stages per-model quota badges, and Status 3m auto-sync hint (EN & ZH)', async () => {
  const nowMs = new Date(2026, 11, 22, 19, 15, 0, 0).getTime()

  const cfg = createEmptyConfig('en', nowMs)
  cfg.stages.plan.models = [
    { model: 'opencode/provider-alpha/glm-5', effort: 'high' },
    { model: 'antigravity/claude-opus-4', effort: 'high' }
  ]
  cfg.stages.build.models = [{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }]
  cfg.stages.review.models = [{ model: 'codex/gpt-5', effort: 'high' }]

  const quotas: OrcaAccountQuotaSnapshot = {
    fetchState: 'ok',
    checkedAt: nowMs,
    hiddenUnconfiguredCount: 0,
    providers: [
      {
        providerKey: 'codex',
        displayName: 'Codex',
        status: 'rate_limited',
        statusLabel: 'Rate Limited',
        planType: 'Plus',
        session: {
          usedPercent: 100,
          remainingPercent: 0,
          windowMinutes: 300,
          resetsAt: nowMs + 3_600_000,
          resetDescription: null
        },
        weekly: null,
        monthly: null,
        prepaidBalance: null,
        resetCreditsAvailable: null,
        resetCreditsNextExpiresAt: null,
        buckets: [],
        updatedAt: nowMs
      },
      {
        providerKey: 'antigravity',
        displayName: 'Antigravity',
        status: 'ok',
        statusLabel: 'OK',
        planType: 'Pro',
        session: null,
        weekly: null,
        monthly: null,
        prepaidBalance: null,
        resetCreditsAvailable: null,
        resetCreditsNextExpiresAt: null,
        buckets: [
          {
            label: 'Claude and GPT models · 5h',
            group: 'Claude and GPT models',
            windowName: '5h',
            usedPercent: 100,
            remainingPercent: 0,
            windowMinutes: 300,
            resetsAt: nowMs + 7_200_000,
            resetDescription: null
          },
          {
            label: 'Gemini Models · 5h',
            group: 'Gemini Models',
            windowName: '5h',
            usedPercent: 44,
            remainingPercent: 56,
            windowMinutes: 300,
            resetsAt: nowMs + 7_200_000,
            resetDescription: null
          }
        ],
        updatedAt: nowMs
      }
    ]
  }

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () => {
          const snap = makeSnapshot({
            config: cfg,
            syncState: 'synced_global',
            discoveredModels: SAMPLE_DISCOVERED,
            accountQuotas: quotas
          })
          snap.diagnostics.checkedAt = nowMs
          return snap
        }
      }
    })
  })

  try {
    await ui.settled()

    // 1) Header pill specifies Codex is exhausted while others remain OK
    const headerPillEn = ui.find({ type: 'Button', text: '● Codex Exhausted · Others OK' })
    assert.ok(headerPillEn)
    assert.equal(headerPillEn.props.tone, 'danger')

    // 2) Stages tab renders independent per-model quota badges without contaminating OpenCode relay or Gemini
    const buildQuotaBadgeEn = ui.find({
      type: 'Badge',
      text: '#1 agy/gemini-2.5-pro · 56% left'
    })
    assert.ok(buildQuotaBadgeEn)
    assert.equal(buildQuotaBadgeEn.props.tone, 'success')

    const reviewQuotaBadgeEn = ui.find({
      type: 'Badge',
      text: '#1 codex/gpt-5 · Exhausted'
    })
    assert.ok(reviewQuotaBadgeEn)
    assert.equal(reviewQuotaBadgeEn.props.tone, 'danger')

    const planClaudeQuotaBadgeEn = ui.find({
      type: 'Badge',
      text: '#2 agy/claude-opus-4 · Exhausted'
    })
    assert.ok(planClaudeQuotaBadgeEn)
    assert.equal(planClaudeQuotaBadgeEn.props.tone, 'danger')

    // OpenCode relay must NOT get any quota badge
    assert.equal(ui.find({ type: 'Badge', text: /glm-5/ }), null)

    // Fixed column widths in Stages tab stay intact
    const stagesTreeEn = findTabSubtree(ui.tree(), 'stages')
    assert.equal(
      findParentBoxOf(stagesTreeEn, (el) => el.type === 'Badge' && textOfTreeNode(el) === '#1')
        ?.props?.width,
      34
    )
    assert.equal(
      findParentBoxOf(
        stagesTreeEn,
        (el) => el.type === 'Select' && el.props?.label === '2. Build & Fix #1 effort'
      )?.props?.width,
      84
    )
    assert.equal(
      findParentBoxOf(
        stagesTreeEn,
        (el) => el.type === 'Select' && el.props?.label === '2. Build & Fix strategy'
      )?.props?.width,
      132
    )

    // 3) Status tab shows 3m auto-sync hint and preserves fixed quota column widths
    await ui.select({ label: 'Navigation' }, 'status')
    assert.ok(ui.find({ text: 'Auto-synced every 3m · Last synced' }))
    const statusTreeEn = findTabSubtree(ui.tree(), 'status')
    assert.equal(
      findParentBoxOf(statusTreeEn, (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Plus')
        ?.props?.width,
      60
    )
    assert.equal(
      findParentBoxOf(
        statusTreeEn,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Rate Limited'
      )?.props?.width,
      92
    )
    assert.equal(
      findParentBoxOf(
        statusTreeEn,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === '0% left · 100% used'
      )?.props?.width,
      156
    )

    // 4) Switch live to ZH and confirm localized header pill, 3m auto-sync hint, per-model badges, and ZH widths
    await ui.press({ type: 'Button', text: '中文' })
    const headerPillZh = ui.find({ type: 'Button', text: '● Codex 耗尽 · 其余可用' })
    assert.ok(headerPillZh)
    assert.equal(headerPillZh.props.tone, 'danger')

    assert.ok(ui.find({ text: '每 3 分钟自动同步 · 上次同步' }))
    const statusTreeZh = findTabSubtree(ui.tree(), 'status')
    assert.equal(
      findParentBoxOf(statusTreeZh, (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Plus')
        ?.props?.width,
      56
    )
    assert.equal(
      findParentBoxOf(statusTreeZh, (el) => el.type === 'Badge' && textOfTreeNode(el) === '限流')
        ?.props?.width,
      76
    )

    await ui.select({ label: '导航标签' }, 'stages')
    const buildQuotaBadgeZh = ui.find({
      type: 'Badge',
      text: '#1 agy/gemini-2.5-pro · 余 56%'
    })
    assert.ok(buildQuotaBadgeZh)
    assert.equal(buildQuotaBadgeZh.props.tone, 'success')
    const reviewQuotaBadgeZh = ui.find({
      type: 'Badge',
      text: '#1 codex/gpt-5 · 已耗尽'
    })
    assert.ok(reviewQuotaBadgeZh)
    assert.equal(reviewQuotaBadgeZh.props.tone, 'danger')

    const stagesTreeZh = findTabSubtree(ui.tree(), 'stages')
    assert.equal(
      findParentBoxOf(
        stagesTreeZh,
        (el) => el.type === 'Select' && el.props?.label === '② 开发与修复 #1 推理强度'
      )?.props?.width,
      80
    )

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

function collectCardTitlesInOrder(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectCardTitlesInOrder(item, out)
    return out
  }
  const el = node as TreeNode
  if (el.type === 'Card' && typeof el.props?.title === 'string') {
    out.push(el.props.title)
  }
  if (Array.isArray(el.children)) {
    collectCardTitlesInOrder(el.children, out)
  }
  return out
}

test('v2.4.6 Current Project always unpins & force-refreshes, and coalesced queue never swallows busy clicks', async () => {
  const liveRequests: Array<{
    includeAll?: boolean
    forceRefresh?: boolean
    pinnedWorkspaceId?: string | null
  }> = []
  let deferredResolve: ((snap: LiveMonitorSnapshot) => void) | null = null
  let deferredStarted: (() => void) | null = null
  let deferNextRequest = false

  const makeTwoPaneSnap = (generatedAt: number): LiveMonitorSnapshot => ({
    generatedAt,
    focusedWorkspaceId: 'ws-cur',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [
      makeLiveWorkspaceFixture({
        worktreeId: 'ws-cur',
        repo: 'demo-repo',
        displayName: 'main',
        isFocused: true,
        activeAgentCount: 1,
        agents: [
          makeLiveAgentFixture({
            paneKey: 'pane-active',
            conversationName: 'Active Chat',
            state: 'working',
            stateStartedAt: generatedAt - 10_000,
            updatedAt: generatedAt - 1_000
          }),
          makeLiveAgentFixture({
            paneKey: 'pane-stale',
            conversationName: 'Stale Pinned Chat',
            state: 'done',
            stateStartedAt: generatedAt - 60_000,
            updatedAt: generatedAt - 50_000
          })
        ]
      })
    ],
    hermesProcesses: [],
    statusBarText: 'Live: demo-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'demo-repo',
    pendingOpenLiveTab: true
  })

  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': (input) => {
        liveRequests.push({
          includeAll: input?.includeAll,
          forceRefresh: input?.forceRefresh,
          pinnedWorkspaceId: input?.pinnedWorkspaceId
        })
        if (deferNextRequest) {
          deferNextRequest = false
          deferredStarted?.()
          deferredStarted = null
          return new Promise<LiveMonitorSnapshot>((resolve) => {
            deferredResolve = resolve
          })
        }
        return makeTwoPaneSnap(1766121600000 + liveRequests.length * 1000)
      },
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    assert.equal(readPanelState().activeTab, 'live')
    assert.equal(readPanelState().liveScope, 'current')

    // 1) Pin stale chat tab -> Current Project click while ALREADY on 'current' unpins & force-refreshes
    await ui.press({ type: 'Button', text: 'Stale Pinned Chat' })
    assert.equal(readPanelState().liveChatPinned, true)
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-stale')
    assert.ok(ui.find({ type: 'Card', label: 'Selected Chat' }))

    const countBeforeClick = liveRequests.length
    await ui.press({ type: 'Button', text: 'Current Project' })
    await ui.settled()
    assert.equal(readPanelState().liveChatPinned, false)
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-active')
    assert.ok(ui.find({ type: 'Card', label: 'Most Recent Chat' }))
    assert.equal(liveRequests.length, countBeforeClick + 1)
    assert.deepEqual(liveRequests[liveRequests.length - 1], {
      includeAll: false,
      forceRefresh: true,
      pinnedWorkspaceId: null
    })

    // 2) Busy click while an in-flight live.get is pending is queued (never swallowed) and executes next!
    deferNextRequest = true
    const countBeforeBusy = liveRequests.length
    const requestInFlight = new Promise<void>((resolve) => {
      deferredStarted = resolve
    })
    // Start in-flight Live Monitor refresh (note: panel header also has a "Refresh" button, so pick the Live tab one!)
    const refreshBtns = ui.findAll({ type: 'Button', text: 'Refresh' })
    const liveRefreshBtn = refreshBtns[refreshBtns.length - 1]!
    const inflightPress = ui.press(liveRefreshBtn)
    await requestInFlight
    assert.equal(liveRequests.length, countBeforeBusy + 1)
    assert.equal(readPanelState().liveLoading, true)

    // Rapid click on Current Project while request is in flight -> must enqueue rather than drop
    const busyClickPress = ui.press({ type: 'Button', text: 'Current Project' })
    await Promise.resolve()
    assert.equal(liveRequests.length, countBeforeBusy + 1)

    // Resolve first in-flight request -> dequeues and fires the coalesced Current Project request
    deferredResolve!(makeTwoPaneSnap(1766121700000))
    await Promise.all([inflightPress, busyClickPress])
    await ui.settled()

    assert.equal(liveRequests.length, countBeforeBusy + 2)
    assert.deepEqual(liveRequests[liveRequests.length - 1], {
      includeAll: false,
      forceRefresh: true,
      pinnedWorkspaceId: null
    })
    assert.equal(readPanelState().liveLoading, false)
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.6 All Active drill-down moves details to top, requests pinnedWorkspaceId, prevents broadcast swap, and collapses overflow idle worktrees', async () => {
  const liveRequests: Array<{
    includeAll?: boolean
    forceRefresh?: boolean
    pinnedWorkspaceId?: string | null
  }> = []

  const wsFocused = makeLiveWorkspaceFixture({
    worktreeId: 'ws-focused',
    repo: 'alpha-repo',
    displayName: 'main',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-alpha',
        conversationName: 'Alpha Focus Chat',
        state: 'working'
      })
    ]
  })
  const wsTarget = makeLiveWorkspaceFixture({
    worktreeId: 'ws-target',
    repo: 'beta-repo',
    displayName: 'feat-drill',
    isFocused: false,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-beta',
        conversationName: 'Beta Inspect Chat',
        state: 'working',
        model: 'codex/gpt-5'
      })
    ]
  })
  const idleWorkspaces: LiveWorkspaceView[] = Array.from({ length: 12 }, (_, idx) =>
    makeLiveWorkspaceFixture({
      worktreeId: `ws-idle-${idx + 1}`,
      repo: 'archive-repo',
      displayName: `old-wt-${idx + 1}`,
      isFocused: false,
      activeAgentCount: 0,
      dispatches: [
        {
          dispatchId: `disp_idle_${idx + 1}`,
          taskId: `task_idle_${idx + 1}`,
          runId: null,
          workspace: `ws-idle-${idx + 1}`,
          workspaceRepo: 'archive-repo',
          state: 'succeeded',
          stage: 'settled',
          liveness: 'exited',
          waitingOnHuman: null,
          model: 'codex/gpt-5',
          effort: 'medium',
          modelSource: 'admitted',
          verdict: 'APPROVED',
          subjectSnippet: `Done task ${idx + 1}`,
          progressSnippet: null,
          from: 'worker',
          followUpOf: null,
          stageAssessment: { stage: 'review', confidence: 'exact', reason: 'review' }
        }
      ]
    })
  )

  const baseSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-focused',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsFocused, wsTarget, ...idleWorkspaces],
    hermesProcesses: [],
    statusBarText: 'Live: alpha-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'alpha-repo',
    pendingOpenLiveTab: true
  }

  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': (input) => {
        liveRequests.push({
          includeAll: input?.includeAll,
          forceRefresh: input?.forceRefresh,
          pinnedWorkspaceId: input?.pinnedWorkspaceId
        })
        return { ...baseSnap, pinnedWorkspaceId: input?.pinnedWorkspaceId ?? null }
      },
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()

    // 1) Switch to All Active -> All Projects appears first; 12 idle worktrees split into 8 inline + 4 collapsed
    await ui.press({ type: 'Button', text: 'All Active' })
    await ui.settled()
    assert.equal(readPanelState().liveScope, 'all')
    assert.equal(readPanelState().liveInspectingAllProject, false)
    const idleCollapsibleEn = ui.find({ type: 'Collapsible', text: /Recent Idle Worktrees \(4\)/ })
    assert.ok(idleCollapsibleEn)
    assert.equal(idleCollapsibleEn.props.title, 'Recent Idle Worktrees (4)')
    assert.equal(idleCollapsibleEn.props.defaultOpen, false)
    assert.ok(ui.find({ type: 'Button', text: 'archive-repo · old-wt-8' }))

    const cardsBeforeDrill = collectCardTitlesInOrder(findTabSubtree(ui.tree(), 'live'))
    assert.ok(ui.find({ type: 'Text', text: 'All Projects' }))
    assert.equal(cardsBeforeDrill.includes('feat-drill'), false)

    // 2) Click beta-repo · feat-drill -> immediately moves detail cards ABOVE All Projects with Back button & pinnedWorkspaceId
    await ui.press({ type: 'Button', text: 'beta-repo · feat-drill' })
    await ui.settled()
    assert.equal(readPanelState().liveInspectingAllProject, true)
    assert.equal(readPanelState().liveSelectedWorkspaceId, 'ws-target')
    assert.equal(liveRequests[liveRequests.length - 1]?.pinnedWorkspaceId, 'ws-target')
    assert.equal(liveRequests[liveRequests.length - 1]?.includeAll, true)

    assert.ok(ui.find({ type: 'Badge', text: 'Project Details' }))
    assert.ok(ui.find({ type: 'Button', text: 'Back to Project List' }))

    const allTextsDuringDrill = JSON.stringify(findTabSubtree(ui.tree(), 'live'))
    const detailIdx = allTextsDuringDrill.indexOf('"feat-drill"')
    const allProjectsIdx = allTextsDuringDrill.indexOf('"All Projects"')
    assert.ok(
      detailIdx >= 0 && allProjectsIdx > detailIdx,
      `Expected feat-drill before All Projects`
    )

    // 3) Background live.updated broadcast changing focusedWorkspaceId MUST NOT kick user out or swap project
    await ui.post('live.updated', {
      ...baseSnap,
      generatedAt: 1766121610000,
      focusedWorkspaceId: 'ws-idle-1',
      focusedDisplayName: 'old-wt-1',
      workspaces: [
        { ...wsFocused, isFocused: false },
        wsTarget,
        { ...idleWorkspaces[0]!, isFocused: true },
        ...idleWorkspaces.slice(1)
      ]
    })
    assert.equal(readPanelState().liveScope, 'all')
    assert.equal(readPanelState().liveInspectingAllProject, true)
    assert.equal(readPanelState().liveSelectedWorkspaceId, 'ws-target')
    assert.ok(ui.find({ type: 'Card', label: 'feat-drill' }))

    // 4) Background broadcast where ws-target disappears shows "Loading or Project Closed" (NEVER silently swaps to focused)
    await ui.post('live.updated', {
      ...baseSnap,
      generatedAt: 1766121620000,
      workspaces: [wsFocused, ...idleWorkspaces]
    })
    assert.ok(ui.find({ type: 'Callout', title: 'Loading or Project Closed' }))
    assert.equal(ui.find({ type: 'Card', label: 'main' }), null)

    // Switch live to ZH -> localized drill-down labels, callout, and collapsed drawer
    await ui.press({ type: 'Button', text: '中文' })
    assert.ok(ui.find({ type: 'Badge', text: '项目详情' }))
    assert.ok(ui.find({ type: 'Callout', title: '正在加载该项目或项目已关闭' }))
    const idleCollapsibleZh = ui.find({ type: 'Collapsible', text: /近期已结束工作区（4）/ })
    assert.ok(idleCollapsibleZh)
    assert.equal(idleCollapsibleZh.props.title, '近期已结束工作区（4）')

    // 5) Click 返回项目列表 -> exits drill-down while keeping All Projects list at top
    const backBtns = ui.findAll({ type: 'Button', text: '返回项目列表' })
    assert.ok(backBtns.length >= 1)
    await ui.press(backBtns[0]!)
    assert.equal(readPanelState().liveInspectingAllProject, false)
    const cardsAfterBack = collectCardTitlesInOrder(findTabSubtree(ui.tree(), 'live'))
    assert.equal(cardsAfterBack.includes('feat-drill'), false)
    assert.ok(ui.find({ type: 'Text', text: '所有项目' }))

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.6 Live Monitor accurately renders running background child-worktree and stage-dispatch work when main chat is done (EN & ZH)', async () => {
  const wsStageDispatch = makeLiveWorkspaceFixture({
    worktreeId: 'ws-stage-run',
    repo: 'router-repo',
    displayName: 'main',
    isFocused: true,
    activeAgentCount: 0,
    childActiveCount: 0,
    hasActiveStageDispatch: true,
    activeStageAssessment: {
      stage: 'build',
      confidence: 'exact',
      reason: 'stage-dispatch:build',
      matchedModel: 'opencode/provider-alpha/glm-5',
      stageDispatch: true
    },
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-main-done',
        conversationName: 'Main Turn Finished',
        state: 'done'
      })
    ]
  })
  const wsChildTasks = makeLiveWorkspaceFixture({
    worktreeId: 'ws-child-bg',
    repo: 'service-repo',
    displayName: 'parent-branch',
    isFocused: false,
    activeAgentCount: 0,
    childActiveCount: 3,
    hasActiveStageDispatch: false,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-child-parent-done',
        conversationName: 'Coordinator Done',
        state: 'done'
      })
    ]
  })
  const wsMixed = makeLiveWorkspaceFixture({
    worktreeId: 'ws-mixed',
    repo: 'mixed-repo',
    displayName: 'mixed-branch',
    isFocused: false,
    activeAgentCount: 1,
    childActiveCount: 2,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-mixed-work',
        conversationName: 'Active Main',
        state: 'working'
      })
    ]
  })

  // Pure helper assertions
  assert.deepEqual(computeWorkspaceRunningTaskCount(wsStageDispatch, wsStageDispatch.agents), {
    workingChats: 0,
    backgroundTasks: 1,
    totalRunning: 1
  })
  assert.deepEqual(computeWorkspaceRunningTaskCount(wsChildTasks, wsChildTasks.agents), {
    workingChats: 0,
    backgroundTasks: 3,
    totalRunning: 3
  })
  assert.deepEqual(computeWorkspaceRunningTaskCount(wsMixed, wsMixed.agents), {
    workingChats: 1,
    backgroundTasks: 2,
    totalRunning: 3
  })

  const liveSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-stage-run',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsStageDispatch, wsChildTasks, wsMixed],
    hermesProcesses: [],
    statusBarText: 'Live: router-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'router-repo',
    pendingOpenLiveTab: true
  }

  const host = mockHost({
    requests: {
      'routing.get': () => makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': () => liveSnap,
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()

    // 1) Main chat done + active stage-dispatch -> Working badge (108px EN), background task count & dispatch activity
    const liveTreeEn = findTabSubtree(ui.tree(), 'live')
    const summaryCardEn = findCardByTitle(liveTreeEn, 'main')
    assert.ok(summaryCardEn)
    const workingBadgeBoxEn = findParentBoxOf(
      summaryCardEn,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Working'
    )
    assert.equal(workingBadgeBoxEn?.props?.width, 108)
    assert.equal(workingBadgeBoxEn?.props?.align, 'end')
    assert.ok(ui.find({ text: '1 background task(s) running' }))
    assert.ok(
      ui.find({ text: 'Activity: Running background dispatch (opencode/provider-alpha/glm-5)' })
    )
    assert.equal(ui.find({ text: '0 active chat(s)' }), null)
    assert.equal(ui.find({ text: /Idle — waiting for your next message/ }), null)

    // 2) Switch to ZH -> 正在工作 (80px ZH), 1 个后台任务在运行, 正在运行后台派发任务
    await ui.press({ type: 'Button', text: '中文' })
    const liveTreeZh = findTabSubtree(ui.tree(), 'live')
    const summaryCardZh = findCardByTitle(liveTreeZh, 'main')
    const workingBadgeBoxZh = findParentBoxOf(
      summaryCardZh,
      (el) => el.type === 'Badge' && textOfTreeNode(el) === '正在工作'
    )
    assert.equal(workingBadgeBoxZh?.props?.width, 80)
    assert.equal(workingBadgeBoxZh?.props?.align, 'end')
    assert.ok(ui.find({ text: '1 个后台任务在运行' }))
    assert.ok(
      ui.find({ text: '正在做什么：正在运行后台派发任务（opencode/provider-alpha/glm-5）' })
    )
    assert.equal(ui.find({ text: '0 个聊天在运行' }), null)
    assert.equal(ui.find({ text: /没有在运行，等你说下一句/ }), null)

    // 3) Inspect child-active-only workspace via All Active -> shows 3 个后台任务在运行 & 后台有 3 个子任务正在运行
    await ui.press({ type: 'Button', text: '全部活跃' })
    await ui.settled()
    await ui.press({ type: 'Button', text: 'service-repo · parent-branch' })
    await ui.settled()
    assert.ok(ui.find({ text: '3 个后台任务在运行' }))
    assert.ok(ui.find({ text: '正在做什么：后台有 3 个子任务正在运行' }))

    // Switch back to EN and check mixed active chat + child sub-tasks
    await ui.press({ type: 'Button', text: 'EN' })
    assert.ok(ui.find({ text: '3 background task(s) running' }))
    assert.ok(ui.find({ text: 'Activity: Waiting on 3 running sub-task(s)' }))

    await ui.press({ type: 'Button', text: 'mixed-repo · mixed-branch' })
    await ui.settled()
    assert.ok(ui.find({ text: '1 active chat(s) · 2 sub-task(s)' }))

    await ui.press({ type: 'Button', text: '中文' })
    assert.ok(ui.find({ text: '1 个聊天 · 2 个子任务在运行' }))

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.6 R2 P1-2: loadLiveSnapshot silently ignores focus_superseded without overwriting snapshot or setting error, and applies subsequent live.updated', async () => {
  const wsA = makeLiveWorkspaceFixture({
    worktreeId: 'ws-a',
    repo: 'repo-a',
    displayName: 'branch-a',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-a',
        conversationName: 'Alpha Chat',
        state: 'working'
      })
    ]
  })
  const wsE = makeLiveWorkspaceFixture({
    worktreeId: 'ws-e',
    repo: 'repo-e',
    displayName: 'branch-e',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-e',
        conversationName: 'Echo Chat',
        state: 'working'
      })
    ]
  })

  const snapA: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-a',
    focusedDisplayName: 'branch-a',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsA],
    hermesProcesses: [],
    statusBarText: 'Live: repo-a',
    statusBarTone: 'accent',
    statusBarTooltip: 'repo-a',
    pendingOpenLiveTab: true
  }
  const snapE: LiveMonitorSnapshot = {
    generatedAt: 1766121605000,
    focusedWorkspaceId: 'ws-e',
    focusedDisplayName: 'branch-e',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsE],
    hermesProcesses: [],
    statusBarText: 'Live: repo-e',
    statusBarTone: 'accent',
    statusBarTooltip: 'repo-e'
  }

  let liveGetCalls = 0
  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': () => {
        liveGetCalls += 1
        if (liveGetCalls === 1) {
          return snapA
        }
        throw Object.assign(
          new Error(
            'Focused workspace changed repeatedly during live refresh; stale snapshot rejected.'
          ),
          { code: 'focus_superseded' }
        )
      },
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    assert.equal(readPanelState().liveSnapshot?.focusedWorkspaceId, 'ws-a')
    assert.equal(readPanelState().liveError, null)
    assert.equal(readPanelState().liveLoading, false)

    // Subsequent loadLiveSnapshot rejects with code='focus_superseded' -> silently ignored
    await loadLiveSnapshot({ forceRefresh: true })
    await ui.settled()
    assert.equal(liveGetCalls, 2)
    assert.equal(readPanelState().liveSnapshot?.focusedWorkspaceId, 'ws-a')
    assert.equal(readPanelState().liveError, null)
    assert.equal(readPanelState().liveLoading, false)

    // Subsequent automatic live.updated broadcast delivers settled ws-e
    await ui.post('live.updated', snapE)
    await ui.settled()
    assert.equal(readPanelState().liveSnapshot?.focusedWorkspaceId, 'ws-e')
    assert.equal(readPanelState().liveError, null)
    assert.equal(readPanelState().liveLoading, false)
    assert.ok(ui.find({ type: 'Card', label: 'branch-e' }))

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.7 All Projects drill-down and single/multi-chat topic tags call live.focusTarget while keeping single-chat card unpinned (EN & ZH)', async () => {
  const focusCalls: LiveFocusTargetInput[] = []

  const wsSolo = makeLiveWorkspaceFixture({
    worktreeId: 'ws-solo',
    repo: 'solo-repo',
    displayName: 'solo-main',
    path: '/tmp/solo-main',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-solo',
        orcaSessionId: 'sess-solo',
        terminalId: 'term-solo',
        conversationName: 'Solo Main Chat',
        state: 'working'
      })
    ]
  })
  const wsMulti = makeLiveWorkspaceFixture({
    worktreeId: 'ws-multi',
    repo: 'beta-repo',
    displayName: 'multi-branch',
    path: '/tmp/multi-branch',
    isFocused: false,
    activeAgentCount: 2,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-m1',
        orcaSessionId: 'sess-m1',
        terminalId: 'term-m1',
        conversationName: 'Primary Chat',
        state: 'working',
        stateStartedAt: 1766121590000,
        updatedAt: 1766121595000
      }),
      makeLiveAgentFixture({
        paneKey: 'pane-m2',
        orcaSessionId: 'sess-m2',
        terminalId: 'term-m2',
        conversationName: 'Secondary Chat',
        state: 'done',
        stateStartedAt: 1766121500000,
        updatedAt: 1766121510000
      })
    ]
  })

  const liveSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-solo',
    focusedDisplayName: 'solo-main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsSolo, wsMulti],
    hermesProcesses: [],
    statusBarText: 'Live: solo-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'solo-repo',
    pendingOpenLiveTab: true
  }

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': (input) => ({ ...liveSnap, pinnedWorkspaceId: input?.pinnedWorkspaceId ?? null }),
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': (input) => {
        focusCalls.push(input)
        return { ok: true, mode: input.terminalId ? ('terminal' as const) : ('workspace' as const) }
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()

    // 1) Single-chat project renders clickable topic tag button & keeps title "Most Recent Chat" on press
    const soloChatBtn = ui.find({ type: 'Button', text: 'Solo Main Chat' })
    assert.ok(soloChatBtn)
    assert.ok(ui.find({ type: 'Card', label: 'Most Recent Chat' }))
    assert.equal(ui.find({ type: 'Button', text: 'Auto-Follow' }), null)

    await ui.press(soloChatBtn)
    await ui.settled()
    assert.equal(readPanelState().liveChatPinned, false)
    assert.ok(ui.find({ type: 'Card', label: 'Most Recent Chat' }))
    assert.equal(ui.find({ type: 'Card', label: 'Selected Chat' }), null)
    assert.equal(ui.find({ type: 'Button', text: 'Auto-Follow' }), null)
    assert.equal(focusCalls.length, 1)
    assert.deepEqual(focusCalls[0], {
      kind: 'chat',
      workspaceId: 'ws-solo',
      workspacePath: '/tmp/solo-main',
      paneKey: 'pane-solo',
      orcaSessionId: 'sess-solo',
      terminalId: 'term-solo'
    })

    // ZH single-chat title also stays "最近有动静的聊天" after press
    await ui.press({ type: 'Button', text: '中文' })
    await ui.press({ type: 'Button', text: 'Solo Main Chat' })
    await ui.settled()
    assert.ok(ui.find({ type: 'Card', label: '最近有动静的聊天' }))
    assert.equal(ui.find({ type: 'Card', label: '当前聊天' }), null)
    await ui.press({ type: 'Button', text: 'EN' })

    // 2) All Active -> click project drills down AND invokes live.focusTarget(kind='workspace')
    await ui.press({ type: 'Button', text: 'All Active' })
    await ui.settled()
    await ui.press({ type: 'Button', text: 'beta-repo · multi-branch' })
    await ui.settled()
    assert.equal(readPanelState().liveInspectingAllProject, true)
    assert.equal(readPanelState().liveSelectedWorkspaceId, 'ws-multi')
    const wsFocusCall = focusCalls[focusCalls.length - 1]
    assert.deepEqual(wsFocusCall, {
      kind: 'workspace',
      workspaceId: 'ws-multi',
      workspacePath: '/tmp/multi-branch',
      paneKey: 'pane-m1',
      orcaSessionId: 'sess-m1',
      terminalId: 'term-m1'
    })

    // 3) Multi-chat project topic tag pins chat AND invokes live.focusTarget(kind='chat')
    await ui.press({ type: 'Button', text: 'Secondary Chat' })
    await ui.settled()
    assert.equal(readPanelState().liveChatPinned, true)
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-m2')
    assert.ok(ui.find({ type: 'Card', label: 'Selected Chat' }))
    assert.ok(ui.find({ type: 'Button', text: 'Auto-Follow' }))
    assert.deepEqual(focusCalls[focusCalls.length - 1], {
      kind: 'chat',
      workspaceId: 'ws-multi',
      workspacePath: '/tmp/multi-branch',
      paneKey: 'pane-m2',
      orcaSessionId: 'sess-m2',
      terminalId: 'term-m2'
    })

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.7 same-workspace 1-parent + 1-child dispatch click from Active Subtasks & Dispatched Tasks selects child chat, survives refreshes, and restores default on Auto-Follow or child exit', async () => {
  const focusCalls: LiveFocusTargetInput[] = []

  const parentAgent = makeLiveAgentFixture({
    paneKey: 'pane-parent',
    orcaSessionId: 'sess-parent',
    terminalId: 'term-parent',
    conversationName: 'Parent Coordinator',
    state: 'working',
    model: 'antigravity/gemini-4-neon',
    stageAssessment: {
      stage: 'plan',
      confidence: 'exact',
      reason: 'plan',
      matchedModel: 'antigravity/gemini-4-neon'
    },
    isChild: false,
    childrenCount: 1
  })
  const childAgent = makeLiveAgentFixture({
    paneKey: 'pane-child',
    orcaSessionId: 'sess-child',
    terminalId: null,
    conversationName: 'Review Sub-Worker',
    state: 'working',
    model: 'codex/gpt-5',
    stageAssessment: {
      stage: 'review',
      confidence: 'exact',
      reason: 'review',
      matchedModel: 'codex/gpt-5'
    },
    linkedDispatchId: 'disp-same-child',
    isChild: true,
    childrenCount: 0
  })
  const sameWsDispatch = {
    dispatchId: 'disp-same-child',
    taskId: 'task-same-child',
    runId: null,
    workspace: 'ws-same',
    workspaceRepo: 'same-repo',
    state: 'running',
    stage: 'working',
    liveness: 'live',
    waitingOnHuman: null,
    model: 'codex/gpt-5',
    effort: 'high',
    modelSource: 'configured',
    verdict: null,
    subjectSnippet: 'Audit same-ws worker',
    progressSnippet: null,
    from: 'worker',
    followUpOf: null,
    stageAssessment: {
      stage: 'review' as const,
      confidence: 'exact' as const,
      reason: 'review',
      matchedModel: 'codex/gpt-5'
    }
  }

  let includeChildAgent = true
  const buildSnap = (generatedAt: number): LiveMonitorSnapshot => ({
    generatedAt,
    focusedWorkspaceId: 'ws-same',
    focusedDisplayName: 'same-main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [
      makeLiveWorkspaceFixture({
        worktreeId: 'ws-same',
        repo: 'same-repo',
        displayName: 'same-main',
        path: '/tmp/same-main',
        isFocused: true,
        activeAgentCount: includeChildAgent ? 2 : 1,
        agents: includeChildAgent ? [parentAgent, childAgent] : [parentAgent],
        dispatches: [sameWsDispatch]
      })
    ],
    hermesProcesses: [],
    statusBarText: 'Live: same-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'same-repo',
    pendingOpenLiveTab: true
  })

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': () => buildSnap(1766121600000),
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': (input) => {
        focusCalls.push(input)
        return { ok: true, mode: 'workspace' as const }
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()

    // Default: only parent chat is visible; child dispatch appears in BOTH Active Subtasks and Dispatched Tasks
    assert.ok(ui.find({ type: 'Card', label: 'Most Recent Chat' }))
    assert.ok(ui.find({ text: 'Model: antigravity/gemini-4-neon' }))
    assert.ok(ui.find({ text: 'Active Subtasks (1)' }))
    const dispatchButtonsInitial = ui.findAll({ type: 'Button', text: 'Audit same-ws worker' })
    assert.equal(dispatchButtonsInitial.length, 2)

    // 1) Click from Active Subtasks (first button, inside Active Model card)
    await ui.press(dispatchButtonsInitial[0]!)
    await ui.settled()
    assert.deepEqual(readPanelState().liveExplicitAgentSelection, {
      workspaceId: 'ws-same',
      paneKey: 'pane-child'
    })
    assert.equal(readPanelState().liveChatPinned, true)
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-child')
    assert.ok(ui.find({ type: 'Card', label: 'Selected Chat' }))
    assert.ok(ui.find({ type: 'Button', text: 'Auto-Follow' }))
    assert.ok(ui.find({ text: 'Model: codex/gpt-5' }))
    assert.ok(ui.find({ text: 'Stage: 3. Review & Gate' }))
    assert.deepEqual(focusCalls[focusCalls.length - 1], {
      kind: 'dispatch',
      workspaceId: 'ws-same',
      workspacePath: '/tmp/same-main',
      paneKey: 'pane-child',
      orcaSessionId: 'sess-child',
      terminalId: null,
      dispatchId: 'disp-same-child'
    })

    // 2) Survives live.updated broadcast without reverting to parent chat
    await ui.post('live.updated', buildSnap(1766121610000))
    await ui.settled()
    assert.deepEqual(readPanelState().liveExplicitAgentSelection, {
      workspaceId: 'ws-same',
      paneKey: 'pane-child'
    })
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-child')
    assert.ok(ui.find({ type: 'Card', label: 'Selected Chat' }))
    assert.ok(ui.find({ text: 'Model: codex/gpt-5' }))

    // 3) Survives manual Refresh without reverting to parent chat
    const refreshBtns = ui.findAll({ type: 'Button', text: 'Refresh' })
    await ui.press(refreshBtns[refreshBtns.length - 1]!)
    await ui.settled()
    assert.deepEqual(readPanelState().liveExplicitAgentSelection, {
      workspaceId: 'ws-same',
      paneKey: 'pane-child'
    })
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-child')
    assert.ok(ui.find({ type: 'Card', label: 'Selected Chat' }))

    // 4) Clicking Auto-Follow (自动跟随 in ZH) restores parent-only default
    await ui.press({ type: 'Button', text: '中文' })
    assert.ok(ui.find({ type: 'Button', text: '自动跟随' }))
    await ui.press({ type: 'Button', text: '自动跟随' })
    await ui.settled()
    assert.equal(readPanelState().liveExplicitAgentSelection, null)
    assert.equal(readPanelState().liveChatPinned, false)
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-parent')
    assert.ok(ui.find({ type: 'Card', label: '最近有动静的聊天' }))
    assert.equal(ui.find({ type: 'Button', text: '自动跟随' }), null)
    await ui.press({ type: 'Button', text: 'EN' })

    // 5) Click from Dispatched Tasks (second button) also selects child chat
    const dispatchButtonsAgain = ui.findAll({ type: 'Button', text: 'Audit same-ws worker' })
    assert.equal(dispatchButtonsAgain.length, 2)
    await ui.press(dispatchButtonsAgain[1]!)
    await ui.settled()
    assert.deepEqual(readPanelState().liveExplicitAgentSelection, {
      workspaceId: 'ws-same',
      paneKey: 'pane-child'
    })
    assert.ok(ui.find({ type: 'Card', label: 'Selected Chat' }))
    assert.ok(ui.find({ text: 'Model: codex/gpt-5' }))

    // 6) When child agent disappears from workspace.agents, cleanly reverts to parent-only default
    includeChildAgent = false
    await ui.post('live.updated', buildSnap(1766121620000))
    await ui.settled()
    assert.equal(readPanelState().liveExplicitAgentSelection, null)
    assert.equal(readPanelState().liveChatPinned, false)
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-parent')
    assert.ok(ui.find({ type: 'Card', label: 'Most Recent Chat' }))
    assert.ok(ui.find({ text: 'Model: antigravity/gemini-4-neon' }))

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.7 closed child worktree dispatch shows calm EN/ZH Target Workspace Closed notice without setting liveError or swapping project, and preserves fixed badge widths', async () => {
  const focusCalls: LiveFocusTargetInput[] = []

  const wsParent = makeLiveWorkspaceFixture({
    worktreeId: 'ws-parent',
    repo: 'app-repo',
    displayName: 'main',
    path: '/tmp/app-repo',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-p1',
        conversationName: 'Main Coordinator',
        state: 'working'
      })
    ],
    dispatches: [
      {
        dispatchId: 'disp-closed-wt',
        taskId: 'task-closed-wt',
        runId: null,
        workspace: 'ws-closed-child',
        workspaceRepo: 'app-repo',
        state: 'running',
        stage: 'working',
        liveness: 'live',
        waitingOnHuman: null,
        model: 'antigravity/gemini-4-neon',
        effort: 'high',
        modelSource: 'configured',
        verdict: null,
        subjectSnippet: 'Closed subtask worktree',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: {
          stage: 'build',
          confidence: 'exact',
          reason: 'build',
          matchedModel: 'antigravity/gemini-4-neon'
        }
      }
    ]
  })

  const liveSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-parent',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsParent],
    hermesProcesses: [],
    statusBarText: 'Live: app-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'app-repo',
    pendingOpenLiveTab: true
  }

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': () => liveSnap,
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': (input) => {
        focusCalls.push(input)
        return { ok: false, mode: 'none' as const, reason: 'workspace_closed' as const }
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()

    // 1) Click closed child dispatch in EN -> neutral notice shown, liveError remains null, workspace not swapped
    const closedSubtaskBtn = ui.find({ type: 'Button', text: 'ws-closed-child' })
    assert.ok(closedSubtaskBtn)
    await ui.press(closedSubtaskBtn)
    await ui.settled()

    const noticeEn = ui.find({ type: 'Callout', title: 'Target Workspace Closed' })
    assert.ok(noticeEn)
    assert.equal(noticeEn.props.tone, 'neutral')
    assert.ok(ui.find({ text: 'This subtask worktree has already been cleaned up or closed.' }))
    assert.equal(readPanelState().liveError, null)
    assert.equal(readPanelState().liveSelectedWorkspaceId, 'ws-parent')
    assert.ok(ui.find({ type: 'Card', label: 'main' }))
    assert.equal(focusCalls.length, 1)
    assert.equal(focusCalls[0]?.kind, 'dispatch')
    assert.equal(focusCalls[0]?.workspaceId, 'ws-closed-child')

    // Fixed EN badge column widths preserved across Active Subtasks (132px) and Dispatched Tasks (108px)
    const liveTreeEn = findTabSubtree(ui.tree(), 'live')
    const modelCardEn = findCardByTitle(liveTreeEn, 'Active Model') ?? liveTreeEn
    const dispatchesCardEn = findCardByTitle(liveTreeEn, 'Dispatched Tasks (1)') ?? liveTreeEn
    assert.equal(
      findParentBoxOf(
        modelCardEn,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === '2. Build & Fix'
      )?.props?.width,
      132
    )
    assert.equal(
      findParentBoxOf(
        dispatchesCardEn,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === 'Running'
      )?.props?.width,
      108
    )

    // Manual Refresh clears the focus notice
    const refreshBtns = ui.findAll({ type: 'Button', text: 'Refresh' })
    await ui.press(refreshBtns[refreshBtns.length - 1]!)
    await ui.settled()
    assert.equal(readPanelState().liveFocusNotice, null)
    assert.equal(ui.find({ type: 'Callout', title: 'Target Workspace Closed' }), null)

    // 2) Switch to ZH, click closed dispatch from Dispatched Tasks -> calm ZH notice & fixed ZH column widths (92px / 80px)
    await ui.press({ type: 'Button', text: '中文' })
    await ui.press({ type: 'Button', text: 'Closed subtask worktree' })
    await ui.settled()

    const noticeZh = ui.find({ type: 'Callout', title: '目标工作区已关闭' })
    assert.ok(noticeZh)
    assert.equal(noticeZh.props.tone, 'neutral')
    assert.ok(ui.find({ text: '该子任务工作区已清理或已关闭。' }))
    assert.equal(readPanelState().liveError, null)
    assert.equal(readPanelState().liveSelectedWorkspaceId, 'ws-parent')

    const liveTreeZh = findTabSubtree(ui.tree(), 'live')
    const modelCardZh = findCardByTitle(liveTreeZh, '正在用哪个模型') ?? liveTreeZh
    const dispatchesCardZh = findCardByTitle(liveTreeZh, '派出去的任务（1）') ?? liveTreeZh
    assert.equal(
      findParentBoxOf(
        modelCardZh,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === '② 开发修复'
      )?.props?.width,
      92
    )
    assert.equal(
      findParentBoxOf(
        dispatchesCardZh,
        (el) => el.type === 'Badge' && textOfTreeNode(el) === '进行中'
      )?.props?.width,
      80
    )

    // Clicking Current Project clears the focus notice
    await ui.press({ type: 'Button', text: '当前项目' })
    await ui.settled()
    assert.equal(readPanelState().liveFocusNotice, null)

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.7 cross-workspace dispatch drill-down in All Active and out-of-order focusTarget sequence guard', async () => {
  const focusCalls: LiveFocusTargetInput[] = []
  let resolveFirstFocus: ((res: { ok: boolean; mode: 'none'; reason: 'workspace_closed' }) => void) | null =
    null
  let firstStartedResolve: (() => void) | null = null
  let secondStartedResolve: (() => void) | null = null
  const firstStarted = new Promise<void>((resolve) => {
    firstStartedResolve = resolve
  })
  const secondStarted = new Promise<void>((resolve) => {
    secondStartedResolve = resolve
  })
  let callIndex = 0

  const wsParent = makeLiveWorkspaceFixture({
    worktreeId: 'ws-main-all',
    repo: 'app-repo',
    displayName: 'main',
    path: '/tmp/app-repo',
    isFocused: true,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-main',
        conversationName: 'Main Chat',
        state: 'working'
      })
    ],
    dispatches: [
      {
        dispatchId: 'disp-stale-closed',
        taskId: 'task-stale-closed',
        runId: null,
        workspace: 'ws-stale-closed',
        workspaceRepo: 'app-repo',
        state: 'running',
        stage: 'working',
        liveness: 'live',
        waitingOnHuman: null,
        model: 'codex/gpt-5',
        effort: 'high',
        modelSource: 'configured',
        verdict: null,
        subjectSnippet: 'Slow closed subtask',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: { stage: 'review', confidence: 'exact', reason: 'review' }
      },
      {
        dispatchId: 'disp-live-child-wt',
        taskId: 'task-live-child-wt',
        runId: null,
        workspace: 'ws-child-live',
        workspaceRepo: 'app-repo',
        state: 'running',
        stage: 'working',
        liveness: 'live',
        waitingOnHuman: null,
        model: 'antigravity/gemini-4-neon',
        effort: 'high',
        modelSource: 'configured',
        verdict: null,
        subjectSnippet: 'Live child worktree task',
        progressSnippet: null,
        from: 'worker',
        followUpOf: null,
        stageAssessment: { stage: 'build', confidence: 'exact', reason: 'build' }
      }
    ]
  })
  const wsChildLive = makeLiveWorkspaceFixture({
    worktreeId: 'ws-child-live',
    repo: 'app-repo',
    displayName: 'feat-live-child',
    path: '/tmp/app-repo-child',
    isFocused: false,
    activeAgentCount: 1,
    agents: [
      makeLiveAgentFixture({
        paneKey: 'pane-child-wt',
        orcaSessionId: 'sess-child-wt',
        terminalId: 'term-child-wt',
        conversationName: 'Child WT Agent',
        state: 'working',
        linkedDispatchId: 'disp-live-child-wt'
      })
    ]
  })

  const liveSnap: LiveMonitorSnapshot = {
    generatedAt: 1766121600000,
    focusedWorkspaceId: 'ws-main-all',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [wsParent, wsChildLive],
    hermesProcesses: [],
    statusBarText: 'Live: app-repo',
    statusBarTone: 'accent',
    statusBarTooltip: 'app-repo',
    pendingOpenLiveTab: true
  }

  const host = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global' }),
      'live.get': (input) => ({ ...liveSnap, pinnedWorkspaceId: input?.pinnedWorkspaceId ?? null }),
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'live.focusTarget': (input) => {
        focusCalls.push(input)
        callIndex += 1
        if (callIndex === 1) {
          firstStartedResolve?.()
          return new Promise((resolve) => {
            resolveFirstFocus = resolve
          })
        }
        secondStartedResolve?.()
        return { ok: true, mode: 'terminal' as const }
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    await ui.press({ type: 'Button', text: 'All Active' })
    await ui.settled()

    // Trigger slow focus request #1 (closed), then immediately trigger focus request #2 (live child worktree)
    const p1 = ui.press({ type: 'Button', text: 'Slow closed subtask' })
    await firstStarted
    const p2 = ui.press({ type: 'Button', text: 'Live child worktree task' })
    await secondStarted

    // Request #2 drilled into ws-child-live synchronously
    assert.equal(readPanelState().liveInspectingAllProject, true)
    assert.equal(readPanelState().liveSelectedWorkspaceId, 'ws-child-live')
    assert.equal(readPanelState().liveSelectedPaneKey, 'pane-child-wt')
    assert.deepEqual(focusCalls[1], {
      kind: 'dispatch',
      workspaceId: 'ws-child-live',
      workspacePath: '/tmp/app-repo-child',
      paneKey: 'pane-child-wt',
      orcaSessionId: 'sess-child-wt',
      terminalId: 'term-child-wt',
      dispatchId: 'disp-live-child-wt'
    })

    // Now stale request #1 resolves late with workspace_closed -> MUST be ignored by sequence guard!
    resolveFirstFocus!({ ok: false, mode: 'none', reason: 'workspace_closed' })
    await Promise.all([p1, p2])
    await ui.settled()
    assert.equal(readPanelState().liveFocusNotice, null)
    assert.equal(ui.find({ type: 'Callout', title: 'Target Workspace Closed' }), null)

    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.refusals, [])
  } finally {
    await ui.unmount()
  }
})

test('v2.4.9 Live Monitor displays project single-run total duration and per-dispatch duration (EN & ZH)', async () => {
  const now = 1_800_500_000_000
  const baseSnapshot: LiveMonitorSnapshot = {
    generatedAt: now,
    focusedWorkspaceId: 'ws-dur',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    hermesProcesses: [],
    statusBarText: 'Live: Idle',
    statusBarTone: 'neutral',
    statusBarTooltip: 'Idle',
    pendingOpenLiveTab: true,
    workspaces: [
      {
        worktreeId: 'ws-dur',
        repo: 'demo-repo',
        displayName: 'main',
        path: '/tmp/demo-repo',
        branch: 'main',
        status: 'idle',
        isFocused: true,
        workspaceKind: 'main',
        activeAgentCount: 0,
        stalledCount: 0,
        waitingCount: 0,
        latestVerdict: 'PASS',
        runStartedAt: now - 255_000,
        runCompletedAt: now,
        totalDurationMs: 255_000,
        isRunActive: false,
        activeStageAssessment: { stage: 'review', confidence: 'exact', reason: 'test' },
        agents: [],
        dispatches: [
          {
            dispatchId: 'disp-dur-1',
            taskId: 'task-dur-1',
            runId: 'run-dur-1',
            workspace: 'ws-dur',
            workspaceRepo: 'demo-repo',
            state: 'succeeded',
            stage: 'settled',
            liveness: 'exited',
            waitingOnHuman: null,
            model: 'antigravity/claude-opus-5-5',
            effort: 'medium',
            modelSource: 'worker-show',
            verdict: 'PASS',
            subjectSnippet: 'Review changes',
            from: 'worker-1',
            followUpOf: null,
            stageAssessment: { stage: 'review', confidence: 'exact', reason: 'test' },
            startedAt: now - 165_000,
            completedAt: now,
            durationMs: 165_000
          }
        ]
      }
    ]
  }

  // EN
  const hostEn = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global', locale: 'en' }),
      'live.get': () => baseSnapshot,
      'live.consumeOpenIntent': () => ({ openLive: false })
    }
  })
  const uiEn = await mount(panel, { host: hostEn })
  try {
    await uiEn.settled()
    assert.ok(uiEn.find({ type: 'Text', text: 'Total duration 4m 15s' }))
    assert.ok(uiEn.find({ type: 'Text', text: 'Model: claude-opus-5-5 · Duration 2m 45s' }))
    assert.deepEqual(uiEn.errors, [])
  } finally {
    await uiEn.unmount()
  }

  // ZH
  const hostZh = mockHost({
    requests: {
      'routing.get': () =>
        makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global', locale: 'zh' }),
      'live.get': () => baseSnapshot,
      'live.consumeOpenIntent': () => ({ openLive: false })
    }
  })
  const uiZh = await mount(panel, { host: hostZh })
  try {
    await uiZh.settled()
    assert.ok(uiZh.find({ type: 'Text', text: '本轮总用时 4 分 15 秒' }))
    assert.ok(uiZh.find({ type: 'Text', text: '用的模型：claude-opus-5-5 · 用时 2 分 45 秒' }))
    assert.deepEqual(uiZh.errors, [])
  } finally {
    await uiZh.unmount()
  }
})

test('v2.4.12 Live Monitor shows frozen Last turn duration on done chats and hides idle elapsed (EN & ZH)', async () => {
  const now = 1_800_700_000_000
  const makeSnap = (lastTurnDurationMs?: number | null): LiveMonitorSnapshot => ({
    generatedAt: now,
    focusedWorkspaceId: 'ws-turn',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    hermesProcesses: [],
    statusBarText: 'Live: Idle',
    statusBarTone: 'neutral',
    statusBarTooltip: 'Idle',
    pendingOpenLiveTab: true,
    workspaces: [
      {
        worktreeId: 'ws-turn',
        repo: 'demo-repo',
        displayName: 'main',
        path: '/tmp/demo-repo',
        branch: 'main',
        status: 'idle',
        isFocused: true,
        workspaceKind: 'main',
        activeAgentCount: 0,
        stalledCount: 0,
        waitingCount: 0,
        latestVerdict: null,
        activeStageAssessment: { stage: null, confidence: 'unknown', reason: 'none' },
        dispatches: [],
        agents: [
          {
            paneKey: 'pane-turn-1',
            orcaSessionId: 'sess-turn-1',
            agentType: 'antigravity',
            state: 'done',
            conversationName: 'Turn test',
            promptSnippet: null,
            toolName: null,
            toolInputSnippet: null,
            lastMessageSnippet: 'All done',
            stateStartedAt: now - 300_000,
            updatedAt: now - 300_000,
            elapsedMs: 300_000,
            idleMs: 300_000,
            stallLevel: 'none',
            stageAssessment: { stage: null, confidence: 'unknown', reason: 'none' },
            isChild: false,
            childrenCount: 0,
            ...(lastTurnDurationMs !== undefined ? { lastTurnDurationMs } : {})
          }
        ]
      }
    ]
  })

  const uiEn = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global', locale: 'en' }),
        'live.get': () => makeSnap(85_000),
        'live.consumeOpenIntent': () => ({ openLive: false })
      }
    })
  })
  try {
    await uiEn.settled()
    assert.ok(uiEn.find({ type: 'Text', text: 'Last turn: 1m 25s' }))
    assert.equal(uiEn.find({ type: 'Text', text: 'Elapsed: ' }), null)
  } finally {
    await uiEn.unmount()
  }

  const uiZh = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global', locale: 'zh' }),
        'live.get': () => makeSnap(85_000),
        'live.consumeOpenIntent': () => ({ openLive: false })
      }
    })
  })
  try {
    await uiZh.settled()
    assert.ok(uiZh.find({ type: 'Text', text: '本轮耗时：1 分 25 秒' }))
    assert.equal(uiZh.find({ type: 'Text', text: '本轮已用时：' }), null)
  } finally {
    await uiZh.unmount()
  }

  const uiNoTurn = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global', locale: 'zh' }),
        'live.get': () => makeSnap(null),
        'live.consumeOpenIntent': () => ({ openLive: false })
      }
    })
  })
  try {
    await uiNoTurn.settled()
    assert.equal(uiNoTurn.find({ type: 'Text', text: '本轮已用时：' }), null)
    assert.equal(uiNoTurn.find({ type: 'Text', text: '已进行：' }), null)
  } finally {
    await uiNoTurn.unmount()
  }
})

test('v2.4.14 Live Monitor truncates overlong dispatch and workspace button labels while preserving full tooltip', async () => {
  const now = 1_800_900_000_000
  const longTitle = 'R2 re-review: fixed P1 LRU eviction in trackWorkspaceWorkflowDuration'
  const snap: LiveMonitorSnapshot = {
    generatedAt: now,
    focusedWorkspaceId: 'ws-trunc',
    focusedDisplayName: 'main',
    cliAvailable: true,
    unavailableReason: null,
    hermesProcesses: [],
    statusBarText: 'Live: Idle',
    statusBarTone: 'neutral',
    statusBarTooltip: 'Idle',
    pendingOpenLiveTab: true,
    workspaces: [
      {
        worktreeId: 'ws-trunc',
        repo: 'demo-repo',
        displayName: 'main',
        path: '/tmp/demo-repo',
        branch: 'main',
        status: 'idle',
        isFocused: true,
        workspaceKind: 'main',
        activeAgentCount: 0,
        stalledCount: 0,
        waitingCount: 0,
        latestVerdict: null,
        activeStageAssessment: { stage: null, confidence: 'unknown', reason: 'none' },
        agents: [],
        dispatches: [
          {
            dispatchId: 'disp-long-1',
            taskId: 'task-long-1',
            runId: 'run-long-1',
            workspace: 'ws-trunc',
            workspaceRepo: 'demo-repo',
            state: 'succeeded',
            stage: 'settled',
            liveness: 'exited',
            waitingOnHuman: null,
            model: 'codex/gpt-6.3-astra',
            effort: 'medium',
            modelSource: 'worker-show',
            verdict: 'PASS',
            subjectSnippet: longTitle,
            from: 'worker-1',
            followUpOf: null,
            stageAssessment: { stage: 'review', confidence: 'exact', reason: 'test' }
          }
        ]
      }
    ]
  }
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': () =>
          makeSnapshot({ discoveredModels: SAMPLE_DISCOVERED, syncState: 'synced_global', locale: 'zh' }),
        'live.get': () => snap,
        'live.consumeOpenIntent': () => ({ openLive: false })
      }
    })
  })
  try {
    await ui.settled()
    assert.equal(ui.find({ type: 'Button', text: longTitle }), null)
    const expectedTruncated = 'R2 re-review: fixed P1 LRU eviction i…'
    const truncatedBtn = ui.find({
      type: 'Button',
      text: expectedTruncated,
      tooltip: longTitle
    })
    assert.ok(truncatedBtn)
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})
