// Comprehensive unit & integration tests for Live Route Monitor (v2.3.3).
// All fixtures are strictly synthetic — zero real home paths, emails, secrets, or session IDs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import {
  buildSafePromptSummary,
  classifyStageFromModelAndText,
  computeStallLevel,
  extractReviewVerdict,
  parseHermesPsOutput,
  plainAgentTypeLabel,
  plainDispatchState,
  plainDispatchVerdict,
  plainToolActivity,
  redactSensitiveText,
  stripMarkdownForSnippet,
  stripOrcaMailBoilerplate
} from './live/classifier'
import {
  clearLiveCollectorCache,
  collectLiveMonitorSnapshot,
  enforceSnapshotByteBudget,
  extractTaskIdFromPrompt,
  getSettledWorkerShowCacheSize,
  MAX_LIVE_SNAPSHOT_BYTES,
  pickActiveStageDispatchRun,
  stripOrcaWorkerBoilerplate,
  type LiveCommandRunner,
  type StageDispatchRunRecord
} from './live/collector'
import { formatLiveStatusBar } from './live/status-bar'
import type { LiveMonitorSnapshot } from './live/types'
import * as panel from './panel'
import {
  buildDispatchMap,
  createEmptyConfig,
  withAutoStageNotes,
  type RouterSnapshot,
  type RoutingConfig,
  type StageConfig,
  type StageId,
  type UiLocale
} from './types'
import * as workerMain from './worker'

function makeSampleStages(locale: UiLocale = 'en'): Record<StageId, StageConfig> {
  return withAutoStageNotes(
    {
      plan: {
        strategy: 'primary_fallback',
        models: [
          { model: 'claude/claude-opus-4', effort: 'high' },
          { model: 'codex/gpt-5', effort: 'high' }
        ]
      },
      build: {
        strategy: 'parallel_split',
        models: [
          { model: 'hermes/provider-a/gemini-2.5-pro', effort: 'xhigh' },
          { model: 'antigravity/gemini-2.5-pro', effort: 'high' }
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
        models: [{ model: 'hermes/provider-b/deepseek-v4-flash', effort: 'default' }]
      }
    },
    locale
  )
}

function makeRoutingSnapshot(locale: UiLocale = 'en'): RouterSnapshot {
  const stages = makeSampleStages(locale)
  const cfg: RoutingConfig = {
    schemaVersion: 3,
    locale,
    syncGlobalRules: true,
    updatedAt: 1766121600000,
    stages,
    dispatch: buildDispatchMap(stages)
  }
  return {
    revision: 1,
    workerInstanceId: 'inst-live-test#1',
    config: cfg,
    diagnostics: {
      checkedAt: 1766121600000,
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

test('live classifier: unique model match is exact, shared plan/review models disambiguate, verdict overrides, and unknown main chat falls back honestly', () => {
  const stages = makeSampleStages('en')

  // 1) Unique stage pool match -> exact
  const buildExact = classifyStageFromModelAndText({
    agentType: 'hermes',
    model: 'hermes/provider-a/gemini-2.5-pro',
    effort: 'xhigh',
    stages,
    locale: 'en'
  })
  assert.equal(buildExact.stage, 'build')
  assert.equal(buildExact.confidence, 'exact')
  assert.equal(buildExact.matchedModel, 'hermes/provider-a/gemini-2.5-pro')
  assert.equal(buildExact.matchedEffort, 'xhigh')

  const opsExact = classifyStageFromModelAndText({
    agentType: 'hermes',
    model: 'deepseek-v4-flash',
    stages,
    locale: 'en'
  })
  assert.equal(opsExact.stage, 'ops')
  assert.equal(opsExact.confidence, 'exact')

  // 2) Shared plan + review model disambiguation via text keywords
  const opusReview = classifyStageFromModelAndText({
    agentType: 'claude',
    model: 'claude-opus-4',
    effort: 'high',
    text: 'Run read-only code review and audit for P0/P1 issues',
    stages,
    locale: 'en'
  })
  assert.equal(opusReview.stage, 'review')
  assert.equal(opusReview.confidence, 'inferred')

  const codexPlan = classifyStageFromModelAndText({
    agentType: 'codex',
    model: 'gpt-5',
    effort: 'high',
    text: 'Architecture blueprint and planning for the API contract',
    stages,
    locale: 'en'
  })
  assert.equal(codexPlan.stage, 'plan')
  assert.equal(codexPlan.confidence, 'inferred')

  // Shared plan + review with read-only tool and no text -> review inferred
  const opusReadOnly = classifyStageFromModelAndText({
    agentType: 'claude',
    model: 'claude/claude-opus-4',
    toolName: 'read_file',
    stages,
    locale: 'en'
  })
  assert.equal(opusReadOnly.stage, 'review')
  assert.equal(opusReadOnly.confidence, 'inferred')

  // 3) Verdict override -> review exact; escalation does NOT force review
  const verdictExact = classifyStageFromModelAndText({
    agentType: 'claude',
    model: 'claude/claude-opus-4',
    text: 'architecture',
    verdict: 'APPROVED',
    stages,
    locale: 'en'
  })
  assert.equal(verdictExact.stage, 'review')
  assert.equal(verdictExact.confidence, 'exact')

  const escalationBuild = classifyStageFromModelAndText({
    agentType: 'hermes',
    model: 'hermes/provider-a/gemini-2.5-pro',
    verdict: 'ESCALATION',
    stages,
    locale: 'en'
  })
  assert.equal(escalationBuild.stage, 'build')
  assert.equal(escalationBuild.confidence, 'exact')

  // 4) Unknown main chat fallback (EN & ZH keywords, write tool, unknown)
  const inferredBuild = classifyStageFromModelAndText({
    agentType: 'antigravity',
    text: 'Implement feature and add unit tests',
    stages,
    locale: 'en'
  })
  assert.equal(inferredBuild.stage, 'build')
  assert.equal(inferredBuild.confidence, 'inferred')
  assert.equal(inferredBuild.matchedModel, undefined)

  const inferredOps = classifyStageFromModelAndText({
    agentType: 'hermes',
    text: 'deploy docker service and run health check',
    stages,
    locale: 'en'
  })
  assert.equal(inferredOps.stage, 'ops')
  assert.equal(inferredOps.confidence, 'inferred')

  const inferredByWriteTool = classifyStageFromModelAndText({
    agentType: 'antigravity',
    toolName: 'patch',
    stages,
    locale: 'en'
  })
  assert.equal(inferredByWriteTool.stage, 'build')
  assert.equal(inferredByWriteTool.confidence, 'inferred')

  const unknownMain = classifyStageFromModelAndText({
    agentType: 'hermes',
    text: 'hello there',
    stages,
    locale: 'en'
  })
  assert.equal(unknownMain.stage, null)
  assert.equal(unknownMain.confidence, 'unknown')
  assert.match(unknownMain.reason, /does not expose model/)
})

test('live classifier: verdicts, stall thresholds, redaction, markdown/mail stripping, and Hermes ps parsing', () => {
  assert.equal(extractReviewVerdict('APPROVED | release check passed'), 'APPROVED')
  assert.equal(extractReviewVerdict('PASS'), 'PASS')
  assert.equal(extractReviewVerdict('NEEDS_FIX: race condition'), 'NEEDS_FIX')
  assert.equal(extractReviewVerdict('BLOCK (P1) build failure'), 'BLOCK')
  assert.equal(extractReviewVerdict('Worker hit limit', 'error', 'escalation'), 'ESCALATION')
  assert.equal(extractReviewVerdict('Status', 'We pass the config into this code block safely'), null)

  const now = 1_766_121_600_000
  assert.equal(computeStallLevel('working', now - 89_999, now), 'none')
  assert.equal(computeStallLevel('working', now - 90_000, now), 'warning')
  assert.equal(computeStallLevel('working', now - 120_000, now), 'danger')
  assert.equal(computeStallLevel('done', now - 300_000, now), 'none')

  const fakeKey = ['sk', 'synthetic123456789'].join('-')
  const fakeGh = ['ghp', 'synthetic1234567890'].join('_')
  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig1234567890'
  const raw = `Authorization: Bearer ${fakeJwt} key=${fakeKey} token=${fakeGh} password="secret-value"`
  const out = redactSensitiveText(raw, 200)
  assert.ok(out)
  assert.equal(out.includes('eyJhbGci'), false)
  assert.equal(out.includes(fakeKey), false)
  assert.equal(out.includes(fakeGh), false)
  assert.equal(out.includes('secret-value'), false)
  assert.match(out, /\[REDACTED\]/)

  assert.equal(stripMarkdownForSnippet('## [Link](https://example.test) **bold** `code`'), 'Link bold code')
  assert.equal(
    stripOrcaMailBoilerplate('--- From: worker (worker_done)\nSubject: APPROVED [Payload: {}]\nBody'),
    'APPROVED'
  )
  assert.equal(plainAgentTypeLabel('antigravity', 'en'), 'Antigravity')
  assert.equal(plainToolActivity('patch', 'en'), 'Editing files')
  assert.equal(plainToolActivity('patch', 'zh'), '正在修改文件')
  assert.equal(plainDispatchVerdict('APPROVED', 'en'), 'Passed')
  assert.equal(plainDispatchState('running', 'live', null, 'en'), 'Running')

  const stages = makeSampleStages('en')
  const psStdout = [
    '  PID      ELAPSED COMMAND',
    ' 5942        01:05 /opt/hermes/bin/python3 -P -c from hermes_cli.main import main; sys.exit(main()) chat -Q --oneshot --provider provider-a -m gemini-2.5-pro --reasoning xhigh --source tool --in /workspace/demo --query-file /tmp/scratch/spec-feature.md',
    ` 6120        00:22 /usr/local/bin/hermes chat --provider=provider-b --model deepseek-v4-flash --query "TOP_SECRET ${fakeKey} --model fake-model" --api-key ${fakeKey}`,
    '50146     22:42:04 /opt/hermes/bin/python3 -c from hermes_cli.main import main; sys.exit(main()) gateway run',
    '82592        26:00 /opt/hermes/bin/python3 -c from hermes_cli.main import main; sys.exit(main()) acp',
    ' 6797        00:00 grep -i hermes chat'
  ].join('\n')

  const procs = parseHermesPsOutput(psStdout, stages, 'en')
  assert.equal(procs.length, 2)
  assert.equal(procs[0]!.pid, 5942)
  assert.equal(procs[0]!.provider, 'provider-a')
  assert.equal(procs[0]!.model, 'gemini-2.5-pro')
  assert.equal(procs[0]!.queryFileName, 'spec-feature.md')
  assert.equal(procs[0]!.stageAssessment.stage, 'build')
  assert.equal(procs[0]!.stageAssessment.confidence, 'exact')

  assert.equal(procs[1]!.pid, 6120)
  assert.equal(procs[1]!.stageAssessment.stage, 'ops')
  assert.equal(procs[1]!.stageAssessment.confidence, 'exact')

  const serialized = JSON.stringify(procs)
  assert.equal(serialized.includes('TOP_SECRET'), false)
  assert.equal(serialized.includes(fakeKey), false)
  assert.equal(serialized.includes('fake-model'), false)
})

test('live collector: joins inbox verdicts, caches settled worker-show, picks stage-dispatch runs, enforces byte budget, and degrades on CLI failure', async () => {
  clearLiveCollectorCache()
  const now = 1_766_121_600_000
  const showCalls: string[] = []
  const fakeKey = ['sk', 'syntheticsecret987654'].join('-')

  assert.equal(extractTaskIdFromPrompt('Your task ID is: task_abc12345'), 'task_abc12345')
  assert.equal(
    stripOrcaWorkerBoilerplate('You are working inside Orca\n=== TASK ===\nImplement parser'),
    'Implement parser'
  )

  const runRecs: StageDispatchRunRecord[] = [
    {
      runId: 'run-1',
      stage: 'build',
      repo: 'demo-app',
      status: 'running',
      startedAt: now - 10_000,
      updatedAt: now - 1_000,
      current: { index: 1, model: 'antigravity/gemini-2.5-pro', dispatchId: 'disp_live_1' }
    }
  ]
  assert.equal(
    pickActiveStageDispatchRun(
      runRecs,
      { repo: 'demo-app', displayName: 'demo-app', path: '/tmp/demo-app', dispatchIds: ['disp_live_1'] },
      now
    )?.stage,
    'build'
  )

  const workerEntries: Array<Record<string, unknown>> = [
    {
      dispatchId: 'disp_live_1',
      taskId: 'task_live_1',
      state: 'ready',
      liveness: 'live',
      agent: 'antigravity/gemini-2.5-pro',
      terminal: 'worker_live_1',
      workspace: 'repo1::/tmp/demo-app/review-child'
    },
    {
      dispatchId: 'disp_settled_1',
      taskId: 'task_settled_1',
      state: 'succeeded',
      liveness: 'exited',
      agent: 'codex/gpt-5',
      terminal: 'worker_settled_1',
      workspace: 'repo1::/tmp/demo-app'
    }
  ]
  for (let i = 0; i < 24; i += 1) {
    workerEntries.push({
      dispatchId: `disp_extra_${i}`,
      taskId: `task_extra_${i}`,
      state: 'succeeded',
      liveness: 'exited',
      agent: 'codex/gpt-5',
      workspace: `other_${Math.floor(i / 4)}::/tmp/ws_${i}`
    })
  }

  const mockRunner: LiveCommandRunner = {
    async exec(bin, args) {
      if (bin === 'ps') {
        return {
          stdout:
            '  PID ELAPSED COMMAND\n 7001 00:40 hermes chat --provider provider-a -m gemini-2.5-pro --reasoning xhigh --query-file /tmp/feat.md\n'
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'repo1::/tmp/demo-app',
                  repoId: 'repo1',
                  repo: 'demo-app',
                  displayName: 'demo-app',
                  path: '/tmp/demo-app',
                  branch: 'main',
                  status: 'working',
                  isActive: true,
                  isMainWorktree: true,
                  workspaceKind: 'worktree',
                  childWorktreeIds: ['repo1::/tmp/demo-app/review-child'],
                  agents: [
                    {
                      paneKey: 'pane-main-1',
                      orcaSessionId: 'sess-1',
                      agentType: 'antigravity',
                      state: 'working',
                      conversationName: 'demo-app',
                      prompt: `Fix auth bug ${fakeKey}`,
                      toolName: 'patch',
                      toolInput: 'token=syntheticval123 src/auth.ts',
                      stateStartedAt: now - 130_000,
                      updatedAt: now - 125_000,
                      children: []
                    }
                  ]
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return { stdout: JSON.stringify({ ok: true, result: { workers: workerEntries } }) }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              messages: [
                {
                  id: 'm1',
                  type: 'worker_done',
                  from: 'worker_settled_1',
                  subject: 'BLOCK: concurrency race found',
                  body: 'Details',
                  payload: { dispatchId: 'disp_settled_1', taskId: 'task_settled_1' }
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        const dispatchId = args[3]!
        showCalls.push(dispatchId)
        if (dispatchId === 'disp_live_1') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatchId,
                taskId: 'task_live_1',
                runId: 'run_1',
                state: 'ready',
                stage: 'input_accepted',
                liveness: 'live',
                settings: { configured: { model: 'gemini-2.5-pro', effort: 'high' } },
                progress: 'Implementing core handler',
                workspace: 'repo1::/tmp/demo-app/review-child'
              }
            })
          }
        }
        const matchedEntry = workerEntries.find((e) => e.dispatchId === dispatchId)
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              dispatchId,
              taskId: (matchedEntry?.taskId as string) ?? 'task_settled_1',
              runId: 'run_1',
              state: 'succeeded',
              stage: 'settled',
              liveness: 'exited',
              settings: { runtime: { source: 'admitted', model: 'gpt-5', effort: 'high' } },
              workspace: (matchedEntry?.workspace as string) ?? 'repo1::/tmp/demo-app'
            }
          })
        }
      }
      throw new Error(`unexpected command: ${bin} ${args.join(' ')}`)
    }
  }

  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-runs-'))
  try {
    const snap1 = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/demo-app',
      stages: makeSampleStages('en'),
      locale: 'en',
      runner: mockRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })

    assert.equal(showCalls.length, 20)
    assert.equal(snap1.cliAvailable, true)
    assert.equal(snap1.workspaces.length, 1)
    const ws = snap1.workspaces[0]!
    assert.equal(ws.isFocused, true)
    assert.equal(ws.stalledCount, 1)
    assert.equal(ws.agents[0]?.stallLevel, 'danger')
    assert.equal(ws.agents[0]?.promptSnippet?.includes(fakeKey), false)
    assert.equal(ws.agents[0]?.toolInputSnippet?.includes('syntheticval123'), false)

    const settled = ws.dispatches.find((d) => d.dispatchId === 'disp_settled_1')
    assert.ok(settled)
    assert.equal(settled.verdict, 'BLOCK')
    assert.equal(settled.model, 'codex/gpt-5')
    assert.equal(settled.stageAssessment.stage, 'review')
    assert.equal(settled.stageAssessment.confidence, 'exact')
    assert.equal(ws.latestVerdict, 'BLOCK')
    assert.equal(snap1.hermesProcesses.length, 1)
    assert.equal(snap1.statusBarTone, 'danger')
    assert.match(snap1.statusBarText, /demo-app · Stalled 125s/)

    // Second collection reuses settled worker-show cache
    const callsBeforeSecond = showCalls.length
    assert.equal(getSettledWorkerShowCacheSize(), 19)
    await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/demo-app',
      stages: makeSampleStages('en'),
      locale: 'en',
      runner: mockRunner,
      orcaBin: 'orca',
      nowMs: now + 5_000,
      stageRunsDir: runsDir
    })
    const secondCycleCalls = showCalls.slice(callsBeforeSecond)
    assert.equal(secondCycleCalls.includes('disp_live_1'), true)
    assert.equal(secondCycleCalls.includes('disp_settled_1'), false)
    assert.equal(secondCycleCalls.length, 1 + (26 - 20))

    // Byte budget enforcement never drops focused workspace
    const budgeted = enforceSnapshotByteBudget(snap1, 512)
    assert.ok(Buffer.byteLength(JSON.stringify(budgeted), 'utf8') <= Math.max(512, MAX_LIVE_SNAPSHOT_BYTES))
    assert.equal(budgeted.workspaces.some((w) => w.isFocused), true)

    // CLI failure degrades gracefully
    const failingRunner: LiveCommandRunner = {
      async exec(bin) {
        if (bin === 'ps') {
          return {
            stdout: 'PID ELAPSED COMMAND\n 8888 00:10 hermes chat --provider provider-b -m deepseek-v4-flash\n'
          }
        }
        throw new Error('ENOENT: orca not running')
      }
    }
    const unavailableSnap = await collectLiveMonitorSnapshot({
      runner: failingRunner,
      orcaBin: 'orca',
      locale: 'en',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(unavailableSnap.cliAvailable, false)
    assert.equal(unavailableSnap.workspaces.length, 0)
    assert.equal(unavailableSnap.hermesProcesses.length, 1)
    assert.equal(unavailableSnap.statusBarText, 'Live: Unavailable')
    assert.equal(unavailableSnap.statusBarTone, 'warning')
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('live status bar: formats idle, active, waiting, and stalled in both EN and ZH', () => {
  const baseSnap = (overrides: Partial<LiveMonitorSnapshot>): LiveMonitorSnapshot => ({
    generatedAt: 1_766_121_600_000,
    focusedWorkspaceId: 'ws-1',
    focusedDisplayName: 'demo-app',
    cliAvailable: true,
    unavailableReason: null,
    workspaces: [],
    hermesProcesses: [],
    statusBarText: '',
    statusBarTone: 'accent',
    statusBarTooltip: '',
    ...overrides
  })

  const idleEn = formatLiveStatusBar(baseSnap({}), 'en')
  assert.equal(idleEn.text, 'Live: Idle')
  assert.equal(idleEn.tone, 'neutral')

  const idleZh = formatLiveStatusBar(baseSnap({}), 'zh')
  assert.equal(idleZh.text, '实时: 待机')
  assert.equal(idleZh.tone, 'neutral')

  const exactEn = formatLiveStatusBar(
    baseSnap({
      workspaces: [
        {
          worktreeId: 'ws-1',
          repo: 'demo-app',
          displayName: 'demo-app',
          path: '/tmp/demo-app',
          branch: 'main',
          status: 'working',
          isFocused: true,
          workspaceKind: 'worktree',
          agents: [],
          dispatches: [],
          activeStageAssessment: {
            stage: 'review',
            confidence: 'exact',
            reason: 'exact',
            matchedModel: 'codex/gpt-5',
            matchedEffort: 'high'
          },
          activeAgentCount: 1,
          stalledCount: 0,
          waitingCount: 0,
          latestVerdict: null
        }
      ]
    }),
    'en'
  )
  assert.equal(exactEn.text, 'demo-app · 3.Review · gpt-5')
  assert.equal(exactEn.tone, 'accent')

  const waitingZh = formatLiveStatusBar(
    baseSnap({
      workspaces: [
        {
          worktreeId: 'ws-1',
          repo: 'demo-app',
          displayName: 'demo-app',
          path: '/tmp/demo-app',
          branch: 'main',
          status: 'working',
          isFocused: true,
          workspaceKind: 'worktree',
          agents: [],
          dispatches: [],
          activeStageAssessment: { stage: 'plan', confidence: 'inferred', reason: 'waiting' },
          activeAgentCount: 0,
          stalledCount: 0,
          waitingCount: 1,
          latestVerdict: null
        }
      ]
    }),
    'zh'
  )
  assert.equal(waitingZh.text, 'demo-app · 待确认')
  assert.equal(waitingZh.tone, 'warning')
})

test('live worker + panel integration: live.get, openLive command, tab switch, chat pinning, and EN <-> ZH switching', async () => {
  const now = Date.now()
  const mockRunner: LiveCommandRunner = {
    async exec(bin, args) {
      if (bin === 'ps') {
        return {
          stdout:
            'PID ELAPSED COMMAND\n 9012 01:15 hermes chat --provider provider-a -m gemini-2.5-pro --reasoning xhigh --query-file /tmp/build-task.md\n'
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'ws-demo',
                  repoId: 'repo-demo',
                  repo: 'demo-app',
                  displayName: 'demo-app',
                  path: '/tmp/demo-app',
                  branch: 'feat/live',
                  status: 'working',
                  isActive: true,
                  isMainWorktree: true,
                  workspaceKind: 'worktree',
                  childWorktreeIds: [],
                  agents: [
                    {
                      paneKey: 'pane-a',
                      orcaSessionId: 'sess-a',
                      agentType: 'hermes',
                      state: 'working',
                      conversationName: 'Live UI',
                      prompt: 'Implement live monitor view',
                      toolName: 'patch',
                      toolInput: 'src/panel/view-live.tsx',
                      stateStartedAt: now - 100_000,
                      updatedAt: now - 95_000,
                      children: []
                    },
                    {
                      paneKey: 'pane-b',
                      orcaSessionId: 'sess-b',
                      agentType: 'antigravity',
                      state: 'done',
                      conversationName: 'API Docs',
                      prompt: 'Document API contract',
                      lastAssistantMessage: 'API contract finalized',
                      stateStartedAt: now - 300_000,
                      updatedAt: now - 200_000,
                      children: []
                    }
                  ]
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return { stdout: JSON.stringify({ ok: true, result: { workers: [] } }) }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
      }
      throw new Error(`unexpected command: ${bin} ${args.join(' ')}`)
    }
  }

  workerMain.setLiveCommandRunnerForTest(mockRunner)
  workerMain.setOpenPanelRunner(async () => undefined)
  const workerHost = mockHost({
    capabilities: ['storage:own', 'notifications:show', 'workspace:read', 'agent:read']
  })
  const mountedWorker = await mountWorker(workerMain, { host: workerHost })
  try {
    // 1. Trigger openLive command -> marks one-shot openLive intent and posts live.openTab
    await mountedWorker.command('model-router.openLive')
    assert.ok(mountedWorker.posts.some((p) => p.event === 'live.openTab'))

    // 2. live.get consumes pendingOpenLiveTab=true and returns live workspaces
    const liveSnap = await mountedWorker.request('live.get', { forceRefresh: true })
    assert.equal(liveSnap.cliAvailable, true)
    assert.equal(liveSnap.pendingOpenLiveTab, true)
    assert.equal(liveSnap.workspaces.length, 1)

    // 3. Mount panel wired to live snapshot and verify Live tab renders in EN and ZH
    const panelHost = mockHost({
      requests: {
        'routing.get': () => makeRoutingSnapshot('en'),
        'live.get': () => ({ ...liveSnap, pendingOpenLiveTab: true }),
        'live.consumeOpenIntent': () => ({ openLive: false })
      }
    })
    const ui = await mount(panel, { host: panelHost })
    try {
      await ui.settled()
      assert.deepEqual(ui.errors, [])
      assert.ok(ui.find({ type: 'Card', label: 'demo-app' }))
      assert.ok(ui.find({ type: 'Card', label: 'Most Recent Chat' }))

      // Pin second chat tab -> Card title changes to "Selected Chat" and shows Auto-Follow button
      await ui.press({ type: 'Button', text: 'API Docs' })
      assert.ok(ui.find({ type: 'Card', label: 'Selected Chat' }))
      assert.ok(ui.find({ type: 'Button', text: 'Auto-Follow' }))

      // Switch to All Active scope -> shows External Hermes CLI Tasks
      await ui.press({ type: 'Button', text: 'All Active' })
      assert.ok(ui.find({ type: 'Card', label: /External Hermes CLI Tasks/ }))

      // Toggle UI live to Chinese -> Live Monitor labels switch instantaneously
      await ui.press({ type: 'Button', text: '中文' })
      assert.ok(ui.find({ type: 'Button', text: '当前项目' }))
      assert.ok(ui.find({ type: 'Card', label: /外部 Hermes 命令行任务/ }))
    } finally {
      await ui.unmount()
    }
    assert.deepEqual(mountedWorker.refusals, [])
  } finally {
    await mountedWorker.deactivate()
    workerMain.setLiveCommandRunnerForTest(null)
    workerMain.setOpenPanelRunner(null)
  }
})

test('live privacy regression: redacts raw email addresses and hides short prompts verbatim across classifier, collector, and panel UI', async () => {
  clearLiveCollectorCache()
  const now = 1_766_121_600_000
  const syntheticEmail = ['alice.smith', 'corp.example'].join('@')
  const syntheticEmail2 = ['bob+ops', 'mail.example.org'].join('@')
  const shortPromptPhrase = 'PRIVATE_SHORT_PROMPT_Q4_NUMBERS'
  const shortPrompt = `Fix auth bug for ${syntheticEmail} ${shortPromptPhrase}`

  // 1. Classifier email redaction preserves package@semver while redacting emails
  const redacted = redactSensitiveText(
    `Notify ${syntheticEmail} and <${syntheticEmail2}> about react@18.2.0`,
    200
  )
  assert.ok(redacted)
  assert.equal(redacted.includes(syntheticEmail), false)
  assert.equal(redacted.includes(syntheticEmail2), false)
  assert.ok(redacted.includes('react@18.2.0'))
  assert.match(redacted, /\[REDACTED\]/)

  // 2. Safe prompt summary never echoes raw prompt prose or emails, and re-localizes EN <-> ZH
  const summaryEn = buildSafePromptSummary({ rawPrompt: shortPrompt, locale: 'en' })
  assert.ok(summaryEn)
  assert.equal(summaryEn.includes(shortPromptPhrase), false)
  assert.equal(summaryEn.includes(syntheticEmail), false)
  assert.match(summaryEn, /^Prompt active \(\d+ chars · content hidden\)$/)

  const summaryZh = buildSafePromptSummary({ rawPrompt: summaryEn, locale: 'zh' })
  assert.ok(summaryZh)
  assert.match(summaryZh, /^已发送提示词（\d+ 字符 · 正文已隐藏）$/)

  const dispatchedEn = buildSafePromptSummary({ taskId: 'task_abc12345', locale: 'en' })
  assert.equal(dispatchedEn, 'Dispatched task task_abc12345')
  assert.equal(
    buildSafePromptSummary({ rawPrompt: dispatchedEn, locale: 'zh' }),
    '派发任务 task_abc12345'
  )

  // 3. Collector hides raw short prompts & redacts emails while still classifying stage via local prompt keywords
  const mockRunner: LiveCommandRunner = {
    async exec(bin, args) {
      if (bin === 'ps') {
        return { stdout: 'PID ELAPSED COMMAND\n' }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'repo1::/tmp/privacy-demo',
                  repoId: 'repo1',
                  repo: 'privacy-demo',
                  displayName: 'privacy-demo',
                  path: '/tmp/privacy-demo',
                  branch: 'main',
                  status: 'working',
                  isActive: true,
                  isMainWorktree: true,
                  workspaceKind: 'worktree',
                  childWorktreeIds: [],
                  agents: [
                    {
                      paneKey: 'pane-privacy-1',
                      orcaSessionId: 'sess-privacy-1',
                      agentType: 'antigravity',
                      state: 'working',
                      conversationName: `Follow up with ${syntheticEmail}`,
                      prompt: shortPrompt,
                      toolName: 'read_file',
                      toolInput: `owner=${syntheticEmail2} src/auth.ts`,
                      lastAssistantMessage: `Sent status update to ${syntheticEmail}`,
                      stateStartedAt: now - 10_000,
                      updatedAt: now - 2_000,
                      children: []
                    }
                  ]
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              workers: [
                {
                  dispatchId: 'disp_priv_1',
                  taskId: 'task_priv_1',
                  state: 'succeeded',
                  liveness: 'exited',
                  agent: 'codex/gpt-5',
                  workspace: 'repo1::/tmp/privacy-demo'
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              messages: [
                {
                  id: 'm-priv',
                  type: 'worker_done',
                  from: 'worker_priv',
                  subject: `APPROVED for ${syntheticEmail}`,
                  body: 'All checks passed',
                  payload: { dispatchId: 'disp_priv_1', taskId: 'task_priv_1' }
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              dispatchId: 'disp_priv_1',
              taskId: 'task_priv_1',
              state: 'succeeded',
              stage: 'settled',
              liveness: 'exited',
              settings: { runtime: { source: 'admitted', model: 'gpt-5', effort: 'high' } },
              workspace: 'repo1::/tmp/privacy-demo'
            }
          })
        }
      }
      throw new Error(`unexpected command: ${bin} ${args.join(' ')}`)
    }
  }

  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-priv-runs-'))
  try {
    const snap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/privacy-demo',
      stages: makeSampleStages('en'),
      locale: 'en',
      runner: mockRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const serialized = JSON.stringify(snap)
    assert.equal(serialized.includes(shortPromptPhrase), false)
    assert.equal(serialized.includes(syntheticEmail), false)
    assert.equal(serialized.includes(syntheticEmail2), false)

    const agent = snap.workspaces[0]?.agents[0]
    assert.ok(agent)
    assert.equal(agent.stageAssessment.stage, 'build')
    assert.match(agent.promptSnippet ?? '', /^Prompt active \(\d+ chars · content hidden\)$/)

    // 4. Panel defense-in-depth: even if an untrusted snapshot passes raw short prompt + email directly, UI hides them
    const rawUntrustedSnap: LiveMonitorSnapshot = {
      ...snap,
      pendingOpenLiveTab: true,
      workspaces: snap.workspaces.map((ws) => ({
        ...ws,
        agents: ws.agents.map((a) => ({
          ...a,
          conversationName: `Chat with ${syntheticEmail}`,
          promptSnippet: `RAW_UNTRUSTED_SHORT_PROMPT ${syntheticEmail}`,
          toolInputSnippet: `mailto:${syntheticEmail2}`,
          lastMessageSnippet: `Replied to ${syntheticEmail}`
        })),
        dispatches: ws.dispatches.map((d) => ({
          ...d,
          subjectSnippet: `Review mail ${syntheticEmail}`
        }))
      }))
    }
    const panelHost = mockHost({
      requests: {
        'routing.get': () => makeRoutingSnapshot('en'),
        'live.get': () => rawUntrustedSnap,
        'live.consumeOpenIntent': () => ({ openLive: false })
      }
    })
    const ui = await mount(panel, { host: panelHost })
    try {
      await ui.settled()
      assert.deepEqual(ui.errors, [])
      assert.equal(ui.find({ text: /RAW_UNTRUSTED_SHORT_PROMPT/ }), null)
      assert.equal(ui.find({ text: /alice\.smith/ }), null)
      assert.equal(ui.find({ text: /bob\+ops/ }), null)
      assert.equal(ui.find({ label: /alice\.smith/ }), null)
      assert.ok(ui.find({ text: /Prompt active \(\d+ chars · content hidden\)/ }))
      assert.ok(ui.find({ text: /\[REDACTED\]/ }))
      await ui.press({ type: 'Button', text: '中文' })
      assert.equal(ui.find({ text: /RAW_UNTRUSTED_SHORT_PROMPT/ }), null)
      assert.equal(ui.find({ text: /alice\.smith/ }), null)
      assert.ok(ui.find({ text: /已发送提示词（\d+ 字符 · 正文已隐藏）/ }))
    } finally {
      await ui.unmount()
    }
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('v2.4.0 live OpenCode support: recognizes opencode/opencode2 agents, strips #variant suffixes, and formats status bar cleanly', async () => {
  clearLiveCollectorCache()
  const now = 1_797_900_000_000
  const stages = withAutoStageNotes(
    {
      plan: {
        strategy: 'risk_tiered',
        models: [
          { model: 'opencode/provider-a/kimi-k3-pro', effort: 'max' },
          { model: 'claude/claude-opus-4', effort: 'high' }
        ]
      },
      build: {
        strategy: 'parallel_split',
        models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }]
      },
      review: {
        strategy: 'risk_tiered',
        models: [
          { model: 'codex/gpt-5', effort: 'high' },
          { model: 'opencode/relay-a/gpt-5', effort: 'high' }
        ]
      },
      ops: {
        strategy: 'primary_fallback',
        models: [{ model: 'opencode/provider-a/deepseek-v4-flash', effort: 'max' }]
      }
    },
    'en'
  )

  assert.equal(plainAgentTypeLabel('opencode', 'en'), 'OpenCode')
  assert.equal(plainAgentTypeLabel('opencode2', 'zh'), 'OpenCode')

  const kimiPlan = classifyStageFromModelAndText({
    agentType: 'opencode',
    model: 'provider-a/kimi-k3-pro#max',
    effort: 'max',
    stages,
    locale: 'en'
  })
  assert.equal(kimiPlan.stage, 'plan')
  assert.equal(kimiPlan.confidence, 'exact')

  const gptReview = classifyStageFromModelAndText({
    agentType: 'opencode2',
    model: 'relay-a/gpt-5#high',
    effort: 'high',
    stages,
    locale: 'en'
  })
  assert.equal(gptReview.stage, 'review')
  assert.equal(gptReview.confidence, 'exact')

  const ocRunner: LiveCommandRunner = {
    async exec(bin, args) {
      if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'ws-oc-1',
                  repo: 'demo-oc',
                  displayName: 'demo-oc',
                  path: '/tmp/demo-oc',
                  branch: 'main',
                  status: 'working',
                  isActive: true,
                  isMainWorktree: true,
                  agents: [
                    {
                      paneKey: 'pane-oc-1',
                      orcaSessionId: 'sess-oc-1',
                      agentType: 'opencode',
                      state: 'working',
                      updatedAt: now - 5000
                    }
                  ]
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              workers: [
                {
                  dispatchId: 'disp_oc_1',
                  taskId: 'task_oc_1',
                  state: 'running',
                  liveness: 'live',
                  agent: 'opencode',
                  sessionId: 'sess-oc-1',
                  workspace: 'ws-oc-1'
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              dispatchId: 'disp_oc_1',
              taskId: 'task_oc_1',
              state: 'running',
              liveness: 'live',
              sessionId: 'sess-oc-1',
              workspace: 'ws-oc-1',
              settings: {
                runtime: {
                  model: 'provider-a/deepseek-v4-flash',
                  effort: 'max',
                  source: 'runtime'
                }
              }
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
      }
      throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
    }
  }

  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-oc-runs-'))
  try {
    const snap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'ws-oc-1',
      stages,
      locale: 'en',
      runner: ocRunner,
      orcaBin: 'orca',
      nowMs: now,
      hermesHomeDir: '/tmp/nonexistent-hermes-dir-for-test-999999',
      stageRunsDir: runsDir
    })
    assert.equal(snap.cliAvailable, true)
    const ws = snap.workspaces[0]
    assert.ok(ws)
    assert.equal(ws.dispatches[0]?.model, 'opencode/provider-a/deepseek-v4-flash')
    assert.equal(ws.dispatches[0]?.stageAssessment.stage, 'ops')
    assert.equal(ws.dispatches[0]?.stageAssessment.confidence, 'exact')
    assert.equal(ws.activeStageAssessment.stage, 'ops')
    assert.match(snap.statusBarText, /4\.Ops/)

    // Unmatched opencode agent falls back to OpenCode label in status bar
    const fallbackBar = formatLiveStatusBar(
      {
        ...snap,
        workspaces: [
          {
            ...ws,
            activeStageAssessment: { stage: null, confidence: 'unknown', reason: 'unknown' },
            agents: ws.agents.map((a) => ({
              ...a,
              model: null,
              stageAssessment: { stage: null, confidence: 'unknown', reason: 'unknown' }
            }))
          }
        ]
      },
      'en'
    )
    assert.ok(fallbackBar.text.includes('OpenCode'))
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})
