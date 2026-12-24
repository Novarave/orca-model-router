// v2.3.3: Hermes main-chat real model lookup (read-only), collector wiring, custom-isolated ps leaf matching,
// and bilingual live panel rendering of session-sourced models. Strictly synthetic isolated fixtures.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mount, test } from 'orca/testing'
import {
  classifyStageFromModelAndText,
  parseHermesPsOutput,
  resolveModelToPoolDisplayId
} from './live/classifier'
import {
  clearLiveCollectorCache,
  collectLiveMonitorSnapshot,
  type LiveCommandRunner
} from './live/collector'
import {
  loadHermesSessionModels,
  pickHermesSessionModel,
  scratchDirHashForOrcaSessionId
} from './live/hermes-sessions'
import type { LiveAgentSession, LiveMonitorSnapshot } from './live/types'
import * as panel from './panel'
import {
  buildDispatchMap,
  withAutoStageNotes,
  type RouterSnapshot,
  type RoutingConfig,
  type StageConfig,
  type StageId,
  type UiLocale
} from './types'

function makeLiveStages(locale: UiLocale = 'en'): Record<StageId, StageConfig> {
  return withAutoStageNotes(
    {
      plan: {
        strategy: 'primary_fallback',
        models: [
          { model: 'hermes/provider-a/gpt-5', effort: 'medium' },
          { model: 'codex/gpt-5', effort: 'medium' },
          { model: 'hermes/provider-b/kimi-k3-pro', effort: 'high' }
        ]
      },
      build: {
        strategy: 'parallel_split',
        models: [
          { model: 'hermes/provider-c/gemini-2.5-pro', effort: 'high' },
          { model: 'antigravity/gemini-2.5-pro', effort: 'high' },
          { model: 'hermes/provider-b/glm-5.4', effort: 'high' }
        ]
      },
      review: {
        strategy: 'risk_tiered',
        models: [
          { model: 'hermes/provider-a/gpt-5', effort: 'medium' },
          { model: 'codex/gpt-5', effort: 'medium' },
          { model: 'hermes/provider-b/kimi-k3-pro', effort: 'high' }
        ]
      },
      ops: {
        strategy: 'primary_fallback',
        models: [
          { model: 'hermes/provider-b/deepseek-v4-flash', effort: 'high' },
          { model: 'antigravity/gemini-2.5-flash', effort: 'high' }
        ]
      }
    },
    locale
  )
}

function makeRoutingSnapshot(locale: UiLocale = 'en'): RouterSnapshot {
  const stages = makeLiveStages(locale)
  const cfg: RoutingConfig = {
    schemaVersion: 3,
    locale,
    syncGlobalRules: true,
    updatedAt: 1_766_121_600_000,
    stages,
    dispatch: buildDispatchMap(stages)
  }
  return {
    revision: 1,
    workerInstanceId: 'inst-live-hermes-session#1',
    config: cfg,
    diagnostics: {
      checkedAt: 1_766_121_600_000,
      routingJsonPath: '~/.orca/model-routing.json',
      routingMdPath: '~/.orca/model-routing.md',
      syncState: 'synced_global',
      configSource: 'disk',
      configBlockedReason: null,
      corruptFingerprint: null,
      configSha256: null,
      hermesDetected: false,
      syncTargets: [],
      hermesAccounts: [],
      hermesPoolSummary: null,
      hermesQuotaSummary: null,
      discoveredModels: [],
      warnings: [],
      routeAlerts: [],
      unavailablePrefixes: []
    },
    markdownPreview: '# Handbook',
    jsonPreview: '{}'
  }
}

function withTempHermesHome(
  fn: (homeDir: string, hermesHome: string) => void | Promise<void>
): () => Promise<void> {
  return async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-hermes-session-'))
    try {
      await fn(homeDir, path.join(homeDir, '.hermes'))
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  }
}

function writeSessionFile(hermesHome: string, sessionId: string, payload: unknown | string): void {
  const dir = path.join(hermesHome, 'orca-sessions')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${sessionId}.json`),
    typeof payload === 'string' ? payload : JSON.stringify(payload),
    'utf8'
  )
}

function writeStateDb(
  hermesHome: string,
  rows: Array<[string, string | null, string | null]>
): void {
  fs.mkdirSync(hermesHome, { recursive: true })
  const dbPath = path.join(hermesHome, 'state.db')
  const db = new DatabaseSync(dbPath)
  db.exec(
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT, prompt_cache_clock TEXT, last_activity_at REAL, cwd TEXT)'
  )
  const stmt = db.prepare('INSERT INTO sessions (id, model, prompt_cache_clock) VALUES (?, ?, ?)')
  for (const row of rows) stmt.run(row[0], row[1], row[2])
  db.close()
}

const SYNTHETIC_SESSION_A = '10000000-0000-4000-8000-000000000001'
const SYNTHETIC_SESSION_B = '10000000-0000-4000-8000-000000000002'
const HASH_A = scratchDirHashForOrcaSessionId(SYNTHETIC_SESSION_A)
const HASH_B = scratchDirHashForOrcaSessionId(SYNTHETIC_SESSION_B)

test('v2.3.3 hermes-sessions: maps orcaSessionId -> sha256 scratch hash -> real route model, skips invalid files, and degrades cleanly', async () => {
  assert.match(HASH_A, /^[0-9a-f]{32}$/)
  assert.match(HASH_B, /^[0-9a-f]{32}$/)
  assert.notEqual(HASH_A, HASH_B)

  await withTempHermesHome(async (homeDir, hermesHome) => {
    writeSessionFile(hermesHome, 'local-aaaa', {
      ORCA_STRUCTURED_SESSION: '1',
      ORCA_CHAT_SCRATCH_DIR: path.join(homeDir, 'chat-scratch', HASH_A),
      ORCA_AGENT_SESSION_TOOL_TOKEN: 'never-leak-me'
    })
    writeSessionFile(hermesHome, 'local-bbbb', {
      ORCA_CHAT_SCRATCH_DIR: `/tmp/chat-scratch/${HASH_B}/`
    })
    writeSessionFile(hermesHome, 'local-cccc', {})
    writeSessionFile(hermesHome, 'local-dddd', '{not json')
    writeSessionFile(hermesHome, 'local-eeee', { ORCA_CHAT_SCRATCH_DIR: '/tmp/chat-scratch/not-a-hash' })
    writeSessionFile(hermesHome, 'local-ffff', { OTHER: 1 })
    writeStateDb(hermesHome, [
      ['local-aaaa', 'glm-5.4', JSON.stringify({ route: ['custom', 'https://provider-b.example/v1', 'deepseek-v4-flash'] })],
      ['local-bbbb', ' gpt-5 ', JSON.stringify({ route: [] })],
      ['local-cccc', '', '{route: broken'],
      ['local-zzzz', 'glm-5.4', null]
    ])

    const models = await loadHermesSessionModels({ homeDir: hermesHome })
    assert.equal(models.size, 2)
    assert.equal(models.get(HASH_A), 'deepseek-v4-flash')
    assert.equal(models.get(HASH_B), 'gpt-5')
    assert.equal(JSON.stringify([...models]).includes('never-leak-me'), false)

    assert.equal(
      pickHermesSessionModel({ model: 'glm-5.4', prompt_cache_clock: '{"route":["custom","u","kimi-k3-pro"]}' }),
      'kimi-k3-pro'
    )
    assert.equal(
      pickHermesSessionModel({ model: 'glm-5.4', prompt_cache_clock: '{"route":["custom","u",""]}' }),
      'glm-5.4'
    )
    assert.equal(pickHermesSessionModel({ model: 'has space', prompt_cache_clock: null }), null)
    assert.equal(pickHermesSessionModel({ model: 'x'.repeat(500), prompt_cache_clock: null }), null)
  })()

  await withTempHermesHome(async (_homeDir, hermesHome) => {
    writeSessionFile(hermesHome, 'local-aaaa', { ORCA_CHAT_SCRATCH_DIR: `/tmp/${HASH_A}` })
    assert.equal((await loadHermesSessionModels({ homeDir: hermesHome })).size, 0)
    assert.equal((await loadHermesSessionModels({ homeDir: path.join(hermesHome, 'absent') })).size, 0)
  })()

  const stages = makeLiveStages('en')
  assert.equal(resolveModelToPoolDisplayId('deepseek-v4-flash', stages), 'hermes/provider-b/deepseek-v4-flash')
  assert.equal(resolveModelToPoolDisplayId('gpt-5', stages), 'gpt-5')
  assert.equal(resolveModelToPoolDisplayId('gemini-2.5-pro', stages), 'gemini-2.5-pro')
  assert.equal(resolveModelToPoolDisplayId('gemini-2.5-flash', stages), 'gemini-2.5-flash')
  assert.equal(resolveModelToPoolDisplayId('some-unknown-model', stages), 'some-unknown-model')
  assert.equal(resolveModelToPoolDisplayId('glm-5.4', null), 'glm-5.4')
})

test('v2.3.3 regression: Hermes session model colliding with unique antigravity/codex pool leaf never cross-matches foreign family', async () => {
  clearLiveCollectorCache()
  const now = 1_800_000_000_000
  const stages = makeLiveStages('en')
  stages.plan.models = [
    ...stages.plan.models,
    { model: 'codex/flagship-codex-only', effort: 'high' }
  ]

  const resolvedAnti = resolveModelToPoolDisplayId('gemini-2.5-flash', stages)
  assert.equal(resolvedAnti, 'gemini-2.5-flash')
  const classifiedAnti = classifyStageFromModelAndText({
    agentType: 'hermes',
    model: resolvedAnti,
    stages,
    locale: 'en'
  })
  assert.equal(classifiedAnti.stage, null)
  assert.notEqual(classifiedAnti.confidence, 'exact')
  assert.equal(classifiedAnti.matchedModel, 'gemini-2.5-flash')

  const resolvedCodex = resolveModelToPoolDisplayId('flagship-codex-only', stages)
  assert.equal(resolvedCodex, 'flagship-codex-only')
  const classifiedCodex = classifyStageFromModelAndText({
    agentType: 'hermes',
    model: resolvedCodex,
    stages,
    locale: 'en'
  })
  assert.equal(classifiedCodex.stage, null)
  assert.notEqual(classifiedCodex.confidence, 'exact')
  assert.equal(classifiedCodex.matchedModel, 'flagship-codex-only')

  const worktreePs = JSON.stringify({
    ok: true,
    result: {
      worktrees: [
        {
          worktreeId: 'folder:bot',
          repoId: 'folder:bot',
          repo: 'bot',
          displayName: 'bot',
          path: '/tmp/orca-bots/bot',
          branch: '',
          status: 'working',
          isActive: true,
          isMainWorktree: true,
          workspaceKind: 'folder',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-anti',
              orcaSessionId: SYNTHETIC_SESSION_A,
              agentType: 'hermes',
              state: 'working',
              conversationName: 'bot-anti',
              prompt: null,
              toolName: null,
              stateStartedAt: now - 10_000,
              updatedAt: now - 5_000,
              children: []
            },
            {
              paneKey: 'pane-codex',
              orcaSessionId: SYNTHETIC_SESSION_B,
              agentType: 'hermes',
              state: 'working',
              conversationName: 'bot-codex',
              prompt: null,
              toolName: null,
              stateStartedAt: now - 10_000,
              updatedAt: now - 5_000,
              children: []
            }
          ]
        }
      ]
    }
  })
  const runner: LiveCommandRunner = {
    async exec(bin, args) {
      if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
      if (args[0] === 'worktree' && args[1] === 'ps') return { stdout: worktreePs }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return { stdout: JSON.stringify({ ok: true, result: { workers: [] } }) }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
      }
      throw new Error(`unexpected command: ${bin} ${args.join(' ')}`)
    }
  }

  await withTempHermesHome(async (_homeDir, hermesHome) => {
    writeSessionFile(hermesHome, 'local-anti', { ORCA_CHAT_SCRATCH_DIR: `/tmp/${HASH_A}` })
    writeSessionFile(hermesHome, 'local-codex', { ORCA_CHAT_SCRATCH_DIR: `/tmp/${HASH_B}` })
    writeStateDb(hermesHome, [
      ['local-anti', 'gemini-2.5-flash', null],
      ['local-codex', 'flagship-codex-only', null]
    ])

    const snap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'folder:bot',
      stages,
      locale: 'en',
      runner,
      orcaBin: 'orca',
      nowMs: now,
      hermesHomeDir: hermesHome
    })
    const ws = snap.workspaces[0]!
    const antiAgent = ws.agents.find((a) => a.paneKey === 'pane-anti') as LiveAgentSession
    assert.equal(antiAgent.model, 'gemini-2.5-flash')
    assert.equal(antiAgent.modelSource, 'hermes-session')
    assert.equal(antiAgent.stageAssessment.stage, null)
    assert.notEqual(antiAgent.stageAssessment.confidence, 'exact')

    const codexAgent = ws.agents.find((a) => a.paneKey === 'pane-codex') as LiveAgentSession
    assert.equal(codexAgent.model, 'flagship-codex-only')
    assert.equal(codexAgent.modelSource, 'hermes-session')
    assert.equal(codexAgent.stageAssessment.stage, null)
    assert.notEqual(codexAgent.stageAssessment.confidence, 'exact')
  })()
  clearLiveCollectorCache()
})

test('v2.3.3 collector + custom-provider ps leaf matching + view-live rendering', async () => {
  clearLiveCollectorCache()
  const now = 1_800_000_000_000
  const stages = makeLiveStages('en')
  const fakeKey = ['sk', 'syntheticpskey12345'].join('-')
  const ps =
    '  PID ELAPSED COMMAND\n' +
    ` 7001 00:40 hermes chat -Q --oneshot --provider custom --base-url https://provider-a.example/v1 --api-key ${fakeKey} -m gpt-5 --reasoning medium --query-file /tmp/specs/review-audit.md\n` +
    ' 7002 00:40 hermes chat --provider custom --base-url https://provider-a.example/v1 -m gpt-5 --reasoning medium --query-file /tmp/specs/plan-architecture.md\n' +
    ' 7003 00:40 hermes chat --provider custom --base-url https://provider-c.example/v1 -m gemini-2.5-pro --reasoning high --query-file /tmp/specs/x.md\n' +
    ' 7004 00:40 hermes chat --provider custom --base-url https://provider-c.example/v1 -m not-in-any-pool --query-file /tmp/specs/x.md\n'

  const procs = parseHermesPsOutput(ps, stages, 'en')
  assert.deepEqual(
    procs.map((p) => p.pid),
    [7001, 7002, 7003, 7004]
  )
  assert.equal(procs[0]!.stageAssessment.stage, 'review')
  assert.equal(procs[1]!.stageAssessment.stage, 'plan')
  assert.equal(procs[2]!.stageAssessment.stage, 'build')
  assert.equal(procs[2]!.stageAssessment.confidence, 'exact')
  assert.equal(procs[3]!.stageAssessment.stage, null)
  assert.equal(JSON.stringify(procs).includes(fakeKey), false)

  // Non-Hermes custom prefixes remain strict
  assert.equal(
    classifyStageFromModelAndText({
      agentType: 'codex',
      model: 'codex/custom/gpt-5',
      stages,
      locale: 'en'
    }).stage,
    null
  )

  // View-live rendering with session-sourced model vs unmapped main chat
  const baseAgent: LiveAgentSession = {
    paneKey: 'pane-a',
    orcaSessionId: SYNTHETIC_SESSION_A,
    agentType: 'hermes',
    state: 'working',
    conversationName: 'bot',
    promptSnippet: null,
    toolName: null,
    toolInputSnippet: null,
    lastMessageSnippet: null,
    stateStartedAt: null,
    updatedAt: null,
    elapsedMs: null,
    idleMs: null,
    stallLevel: 'none',
    stageAssessment: {
      stage: 'ops',
      confidence: 'exact',
      reason: 'Model exactly matches "4. Ops & Deploy" pool',
      matchedModel: 'hermes/provider-b/deepseek-v4-flash'
    },
    model: 'hermes/provider-b/deepseek-v4-flash',
    modelSource: 'hermes-session',
    isChild: false,
    childrenCount: 0
  }
  const snap: LiveMonitorSnapshot = {
    generatedAt: now,
    focusedWorkspaceId: 'folder:bot',
    focusedDisplayName: 'bot',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [
      {
        worktreeId: 'folder:bot',
        repo: 'bot',
        displayName: 'bot',
        path: '/tmp/orca-bots/bot',
        branch: '',
        status: 'working',
        isFocused: true,
        workspaceKind: 'folder',
        agents: [
          baseAgent,
          {
            ...baseAgent,
            paneKey: 'pane-b',
            orcaSessionId: 'unmapped-session',
            conversationName: 'Second Chat',
            state: 'done',
            stageAssessment: {
              stage: null,
              confidence: 'unknown',
              reason: 'Main chat does not expose model name'
            },
            model: null,
            modelSource: null
          }
        ],
        dispatches: [],
        activeStageAssessment: { ...baseAgent.stageAssessment },
        activeAgentCount: 1,
        stalledCount: 0,
        waitingCount: 0,
        latestVerdict: null
      }
    ],
    hermesProcesses: [],
    statusBarText: 'bot · 4.Ops · deepseek-v4-flash',
    statusBarTone: 'accent',
    statusBarTooltip: 'bot'
  }

  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'routing.get': makeRoutingSnapshot('en'),
        'live.get': async () => ({ ...snap, pendingOpenLiveTab: true }),
        'live.consumeOpenIntent': async () => ({ openLive: false }),
        'live.focusTarget': async () => ({ ok: true, mode: 'workspace' as const })
      }
    })
  })
  try {
    await view.settled()
    assert.ok(view.find({ type: 'Card', label: 'Active Model' }))
    assert.ok(view.find({ text: 'Model: hermes/provider-b/deepseek-v4-flash' }))
    assert.ok(view.find({ text: 'Stage: 4. Ops & Deploy' }))

    await view.press({ type: 'Button', text: 'Second Chat' })
    assert.ok(view.find({ type: 'Card', label: 'Selected Chat' }))
    assert.ok(view.find({ text: 'Model name is not exposed by Orca for this chat.' }))
  } finally {
    await view.unmount()
  }
})
