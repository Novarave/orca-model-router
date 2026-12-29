// Comprehensive unit & integration tests for Live Route Monitor (v2.3.3).
// All fixtures are strictly synthetic — zero real home paths, emails, secrets, or session IDs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
  loadStageDispatchRuns,
  pickActiveStageDispatchRun,
  stripOrcaWorkerBoilerplate,
  trackAgentTurnDuration,
  trackWorkspaceWorkflowDuration,
  type LiveCommandRunner,
  type StageDispatchRunRecord
} from './live/collector'
import { formatLiveStatusBar } from './live/status-bar'
import {
  ORCA_SESSION_DB_MODEL_SOURCE,
  loadOrcaSessionModels,
  loadOrcaTaskTimings,
  loadOrcaTaskTitles,
  parseOrcaDbTimestampMs,
  sanitizeSafeOrcaId
} from './live/orca-db'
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
    assert.equal(ws.stalledCount, 0)
    assert.equal(ws.agents[0]?.stallLevel, 'none')
    assert.equal(ws.agents[0]?.waitingOnChildren, true)
    assert.equal(ws.agents[0]?.waitingChildCount, 1)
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
    assert.equal(snap1.statusBarTone, 'accent')
    assert.match(snap1.statusBarText, /demo-app · Waiting on 1 child task/)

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
    capabilities: [
      'storage:own',
      'notifications:show',
      'workspace:read',
      'workspace:write',
      'agent:read'
    ]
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
        'live.consumeOpenIntent': () => ({ openLive: false }),
        'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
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
        'live.consumeOpenIntent': () => ({ openLive: false }),
        'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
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

test('v2.4.1 orca-db: extracts zero-PII model/effort and task titles, rejects SQL injection, and degrades silently on missing/corrupt/schema-changed DBs', async () => {
  // 1) Strict ID allowlist validation rejects SQL injection and malformed strings
  assert.equal(sanitizeSafeOrcaId('11111111-2222-4333-8444-555555555555'), '11111111-2222-4333-8444-555555555555')
  assert.equal(sanitizeSafeOrcaId('task_a8549332f405'), 'task_a8549332f405')
  assert.equal(
    sanitizeSafeOrcaId('orca_session_id:11111111-2222-4333-8444-555555555555'),
    'orca_session_id:11111111-2222-4333-8444-555555555555'
  )
  assert.equal(sanitizeSafeOrcaId("' OR 1=1 --"), null)
  assert.equal(sanitizeSafeOrcaId('task_1; DROP TABLE tasks;--'), null)
  assert.equal(sanitizeSafeOrcaId('id with space'), null)
  assert.equal(sanitizeSafeOrcaId('line1\nline2'), null)
  assert.equal(sanitizeSafeOrcaId('../etc/passwd'), null)
  assert.equal(sanitizeSafeOrcaId(''), null)
  assert.equal(sanitizeSafeOrcaId('a'.repeat(129)), null)

  const fakeEmail = ['private-user', 'example.test'].join('@')
  const fakeMcpToken = ['sk', 'mcpsecret999999999'].join('-')
  const fakeSpecToken = ['sk', 'specsecret999999999'].join('-')
  const fakeAccountHome = path.join(os.tmpdir(), 'synthetic-account-home')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-orca-db-'))
  try {
    const sessionDbPath = path.join(tmpDir, 'agent-session-domain.db')
    const orchDbPath = path.join(tmpDir, 'orchestration.db')
    const wrongSchemaPath = path.join(tmpDir, 'wrong-schema.db')

    const sdb = new DatabaseSync(sessionDbPath)
    sdb.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    const insSession = sdb.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
    insSession.run(
      '11111111-2222-4333-8444-555555555555',
      JSON.stringify({
        provider: 'antigravity',
        options: { model: 'gemini-2.5-pro', effort: 'xhigh' },
        launchedAccount: { accountId: 'acct-secret-001', email: fakeEmail },
        accountHome: fakeAccountHome,
        providerHandleChain: ['secret-handle'],
        resumeCursor: 'resume-cursor-secret-xyz',
        mcp: { servers: [{ token: fakeMcpToken }] }
      })
    )
    insSession.run(
      'structured-agent-session-22222222-3333-4444-8555-666666666666',
      JSON.stringify({
        provider: 'codex',
        options: { model: 'gpt-5', effort: 'medium' },
        resumeCursor: 'never-read-cursor'
      })
    )
    insSession.run(
      '33333333-4444-4555-8666-777777777777',
      JSON.stringify({
        provider: 'opencode',
        options: { model: 'provider-a/kimi-k3-pro', effort: 'high' }
      })
    )
    insSession.run(
      '44444444-5555-4666-8777-888888888888',
      JSON.stringify({ provider: 'codex', options: {} })
    )
    insSession.run('55555555-6666-4777-8888-999999999999', '{broken-json')
    sdb.close()

    const odb = new DatabaseSync(orchDbPath)
    odb.exec(
      'CREATE TABLE tasks (id TEXT PRIMARY KEY, task_title TEXT, display_name TEXT, spec TEXT NOT NULL, result TEXT)'
    )
    const insTask = odb.prepare(
      'INSERT INTO tasks (id, task_title, display_name, spec, result) VALUES (?, ?, ?, ?, ?)'
    )
    insTask.run(
      'task_real_title_1',
      'Live Monitor: backfill real session model and task title',
      'fallback display name',
      `TOP_SECRET_SPEC_DO_NOT_READ ${fakeSpecToken}`,
      'TOP_SECRET_RESULT'
    )
    insTask.run('task_display_fallback_2', '   ', 'Display-name fallback title', 'SPEC_2', null)
    insTask.run('task_blank_3', '', '', 'SPEC_3', null)
    odb.close()

    const wdb = new DatabaseSync(wrongSchemaPath)
    wdb.exec('CREATE TABLE unrelated_table (id TEXT PRIMARY KEY)')
    wdb.close()

    // 2) Session model lookup (bare UUID, structured prefix, orca_session_id prefix, SQLi mix)
    const sessionModels = await loadOrcaSessionModels(sessionDbPath, [
      '11111111-2222-4333-8444-555555555555',
      '22222222-3333-4444-8555-666666666666',
      'orca_session_id:22222222-3333-4444-8555-666666666666',
      '33333333-4444-4555-8666-777777777777',
      '44444444-5555-4666-8777-888888888888',
      '55555555-6666-4777-8888-999999999999',
      "' OR 1=1 --",
      'bad; DROP TABLE agent_session_records;--'
    ])

    assert.deepEqual(sessionModels.get('11111111-2222-4333-8444-555555555555'), {
      provider: 'antigravity',
      model: 'gemini-2.5-pro',
      effort: 'xhigh'
    })
    assert.deepEqual(sessionModels.get('22222222-3333-4444-8555-666666666666'), {
      provider: 'codex',
      model: 'gpt-5',
      effort: 'medium'
    })
    assert.deepEqual(sessionModels.get('orca_session_id:22222222-3333-4444-8555-666666666666'), {
      provider: 'codex',
      model: 'gpt-5',
      effort: 'medium'
    })
    assert.deepEqual(sessionModels.get('33333333-4444-4555-8666-777777777777'), {
      provider: 'opencode',
      model: 'provider-a/kimi-k3-pro',
      effort: 'high'
    })
    assert.equal(sessionModels.has('44444444-5555-4666-8777-888888888888'), false)
    assert.equal(sessionModels.has('55555555-6666-4777-8888-999999999999'), false)
    assert.equal(sessionModels.size, 4)

    // Strict zero-PII verification
    const serializedSessions = JSON.stringify([...sessionModels.entries()])
    for (const forbidden of [
      'acct-secret-001',
      fakeEmail,
      'launchedAccount',
      'accountHome',
      fakeAccountHome,
      'providerHandleChain',
      'resumeCursor',
      'resume-cursor-secret-xyz',
      'never-read-cursor',
      fakeMcpToken
    ]) {
      assert.equal(serializedSessions.includes(forbidden), false)
    }

    // 3) Task title lookup (task_title wins over display_name, fallback works, SQLi rejected)
    const titles = await loadOrcaTaskTitles(orchDbPath, [
      'task_real_title_1',
      'task_display_fallback_2',
      'task_blank_3',
      "' UNION SELECT id, spec, result FROM tasks --",
      'task_real_title_1; DROP TABLE tasks;--'
    ])
    assert.equal(
      titles.get('task_real_title_1'),
      'Live Monitor: backfill real session model and task title'
    )
    assert.equal(titles.get('task_display_fallback_2'), 'Display-name fallback title')
    assert.equal(titles.has('task_blank_3'), false)
    assert.equal(titles.size, 2)

    const serializedTitles = JSON.stringify([...titles.entries()])
    assert.equal(serializedTitles.includes('TOP_SECRET_SPEC'), false)
    assert.equal(serializedTitles.includes('TOP_SECRET_RESULT'), false)
    assert.equal(serializedTitles.includes(fakeSpecToken), false)

    // 4) Missing DB, corrupt DB, wrong schema, directory path, and isolated test default degrade cleanly
    assert.equal(
      (await loadOrcaSessionModels(path.join(tmpDir, 'missing.db'), ['11111111-2222-4333-8444-555555555555'])).size,
      0
    )
    assert.equal((await loadOrcaTaskTitles(path.join(tmpDir, 'missing.db'), ['task_real_title_1'])).size, 0)
    assert.equal(
      (await loadOrcaSessionModels(tmpDir, ['11111111-2222-4333-8444-555555555555'])).size,
      0
    )
    assert.equal(
      (await loadOrcaSessionModels(wrongSchemaPath, ['11111111-2222-4333-8444-555555555555'])).size,
      0
    )
    assert.equal((await loadOrcaTaskTitles(wrongSchemaPath, ['task_real_title_1'])).size, 0)

    const corruptPath = path.join(tmpDir, 'corrupt.db')
    fs.writeFileSync(corruptPath, 'not a sqlite file at all', 'utf8')
    assert.equal(
      (await loadOrcaSessionModels(corruptPath, ['11111111-2222-4333-8444-555555555555'])).size,
      0
    )
    assert.equal((await loadOrcaTaskTitles(corruptPath, ['task_real_title_1'])).size, 0)
    assert.equal(
      (await loadOrcaSessionModels(undefined, ['11111111-2222-4333-8444-555555555555'])).size,
      0
    )
    assert.equal((await loadOrcaTaskTitles(undefined, ['task_real_title_1'])).size, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v2.4.1 live collector + panel: backfills main-chat model/effort and redacted task titles from Orca DBs (EN & ZH)', async () => {
  clearLiveCollectorCache()
  const now = 1_800_000_000_000
  const stages = withAutoStageNotes(
    {
      plan: {
        strategy: 'risk_tiered',
        models: [{ model: 'opencode/provider-a/kimi-k3-pro', effort: 'high' }]
      },
      build: {
        strategy: 'primary_fallback',
        models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }]
      },
      review: {
        strategy: 'risk_tiered',
        models: [{ model: 'codex/gpt-5', effort: 'medium' }]
      },
      ops: {
        strategy: 'primary_fallback',
        models: [{ model: 'antigravity/gemini-2.5-flash', effort: 'high' }]
      }
    },
    'en'
  )

  const fakeOwnerEmail = ['owner', 'secret.invalid'].join('@')
  const fakeKey = ['sk', 'syntheticsecret987654'].join('-')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-collector-db-'))
  try {
    const sessionDbPath = path.join(tmpDir, 'agent-session-domain.db')
    const orchDbPath = path.join(tmpDir, 'orchestration.db')
    const runsDir = path.join(tmpDir, 'runs')
    fs.mkdirSync(runsDir, { recursive: true })

    const sdb = new DatabaseSync(sessionDbPath)
    sdb.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    const insSession = sdb.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
    insSession.run(
      '11111111-2222-4333-8444-555555555555',
      JSON.stringify({
        provider: 'antigravity',
        options: { model: 'gemini-2.5-flash', effort: 'high' },
        launchedAccount: { accountId: 'acct-never-leak', email: fakeOwnerEmail },
        resumeCursor: 'cursor-never-leak'
      })
    )
    insSession.run(
      'structured-agent-session-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      JSON.stringify({
        provider: 'codex',
        options: { model: 'gpt-5', effort: 'medium' }
      })
    )
    insSession.run(
      'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      JSON.stringify({
        provider: 'opencode',
        options: { model: 'provider-a/kimi-k3-pro', effort: 'high' }
      })
    )
    sdb.close()

    const odb = new DatabaseSync(orchDbPath)
    odb.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, task_title TEXT, display_name TEXT, spec TEXT NOT NULL)')
    const insTask = odb.prepare('INSERT INTO tasks (id, task_title, display_name, spec) VALUES (?, ?, ?, ?)')
    insTask.run(
      'task_live_no_inbox_1',
      `Live DB enrichment (token=${fakeKey} must redact)`,
      'fallback-1',
      'SENSITIVE_SPEC_BODY'
    )
    insTask.run('task_with_inbox_2', 'DB table title', 'fallback-2', 'SENSITIVE_SPEC_BODY_2')
    odb.close()

    const mockRunner: LiveCommandRunner = {
      async exec(bin, args) {
        if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktrees: [
                  {
                    worktreeId: 'folder:demo-bot',
                    repoId: 'folder:demo-bot',
                    repo: 'demo-bot',
                    displayName: 'demo-bot',
                    path: '/tmp/demo-bot',
                    branch: '',
                    status: 'working',
                    isActive: true,
                    isMainWorktree: true,
                    workspaceKind: 'folder',
                    childWorktreeIds: [],
                    agents: [
                      {
                        paneKey: 'pane-main-agy',
                        orcaSessionId: '11111111-2222-4333-8444-555555555555',
                        agentType: 'antigravity',
                        state: 'working',
                        conversationName: 'demo-bot',
                        prompt: 'Check live monitor status',
                        stateStartedAt: now - 15_000,
                        updatedAt: now - 3_000,
                        children: []
                      },
                      {
                        paneKey: 'pane-main-codex',
                        orcaSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
                        agentType: 'codex',
                        state: 'done',
                        conversationName: 'Codex chat',
                        updatedAt: now - 30_000,
                        children: []
                      },
                      {
                        paneKey: 'pane-main-oc',
                        orcaSessionId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
                        agentType: 'opencode',
                        state: 'done',
                        conversationName: 'OpenCode chat',
                        updatedAt: now - 40_000,
                        children: []
                      },
                      {
                        paneKey: 'pane-child-worker',
                        orcaSessionId: 'cccccccc-dddd-4eee-8fff-000000000000',
                        agentType: 'antigravity',
                        state: 'working',
                        conversationName: 'demo-bot',
                        prompt: 'Your task ID is: task_live_no_inbox_1\n=== TASK ===\nExecute task',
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
                    dispatchId: 'ctx_live_no_inbox_1',
                    taskId: 'task_live_no_inbox_1',
                    state: 'ready',
                    liveness: 'live',
                    agent: 'antigravity/gemini-2.5-pro',
                    terminal: 'pane-child-worker',
                    workspace: 'folder:demo-bot'
                  },
                  {
                    dispatchId: 'ctx_with_inbox_2',
                    taskId: 'task_with_inbox_2',
                    state: 'succeeded',
                    liveness: 'exited',
                    agent: 'codex/gpt-5',
                    workspace: 'folder:demo-bot'
                  }
                ]
              }
            })
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-show') {
          const dispatchId = args[3]!
          if (dispatchId === 'ctx_live_no_inbox_1') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  dispatchId,
                  taskId: 'task_live_no_inbox_1',
                  state: 'ready',
                  liveness: 'live',
                  terminal: 'pane-child-worker',
                  workspace: 'folder:demo-bot',
                  settings: { configured: { model: 'gemini-2.5-pro', effort: 'xhigh' } }
                }
              })
            }
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatchId,
                taskId: 'task_with_inbox_2',
                state: 'succeeded',
                stage: 'settled',
                liveness: 'exited',
                workspace: 'folder:demo-bot',
                settings: { runtime: { source: 'admitted', model: 'gpt-5', effort: 'medium' } }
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
                    id: 'm2',
                    type: 'worker_done',
                    from: 'w2',
                    subject: 'APPROVED | review passed',
                    body: 'Zero P0/P1',
                    payload: { dispatchId: 'ctx_with_inbox_2', taskId: 'task_with_inbox_2' }
                  }
                ]
              }
            })
          }
        }
        throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
      }
    }

    const snap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'folder:demo-bot',
      stages,
      locale: 'en',
      runner: mockRunner,
      orcaBin: 'orca',
      nowMs: now,
      hermesHomeDir: path.join(tmpDir, 'no-hermes'),
      stageRunsDir: runsDir,
      orcaSessionDbPath: sessionDbPath,
      orcaOrchestrationDbPath: orchDbPath
    })

    const ws = snap.workspaces[0]
    assert.ok(ws)

    const mainAgy = ws.agents.find((a) => a.paneKey === 'pane-main-agy')
    assert.ok(mainAgy)
    assert.equal(mainAgy.model, 'antigravity/gemini-2.5-flash')
    assert.equal(mainAgy.effort, 'high')
    assert.equal(mainAgy.modelSource, ORCA_SESSION_DB_MODEL_SOURCE)
    assert.equal(mainAgy.stageAssessment.matchedModel, 'antigravity/gemini-2.5-flash')
    assert.equal(mainAgy.stageAssessment.matchedEffort, 'high')
    assert.equal(mainAgy.stageAssessment.stage, 'ops')
    assert.equal(mainAgy.stageAssessment.confidence, 'exact')

    const mainCodex = ws.agents.find((a) => a.paneKey === 'pane-main-codex')
    assert.equal(mainCodex?.model, 'codex/gpt-5')
    assert.equal(mainCodex?.modelSource, ORCA_SESSION_DB_MODEL_SOURCE)
    assert.equal(mainCodex?.stageAssessment.matchedEffort, 'medium')
    assert.equal(mainCodex?.stageAssessment.stage, 'review')

    const mainOc = ws.agents.find((a) => a.paneKey === 'pane-main-oc')
    assert.equal(mainOc?.model, 'opencode/provider-a/kimi-k3-pro')
    assert.equal(mainOc?.modelSource, ORCA_SESSION_DB_MODEL_SOURCE)
    assert.equal(mainOc?.stageAssessment.matchedEffort, 'high')
    assert.equal(mainOc?.stageAssessment.stage, 'plan')

    const liveDispatch = ws.dispatches.find((d) => d.dispatchId === 'ctx_live_no_inbox_1')
    assert.ok(liveDispatch?.subjectSnippet)
    assert.match(liveDispatch.subjectSnippet, /Live DB enrichment/)
    assert.equal(liveDispatch.subjectSnippet.includes(fakeKey), false)
    assert.match(liveDispatch.subjectSnippet, /\[REDACTED\]/)

    const inboxDispatch = ws.dispatches.find((d) => d.dispatchId === 'ctx_with_inbox_2')
    assert.equal(inboxDispatch?.subjectSnippet, 'APPROVED | review passed')

    const childWorker = ws.agents.find((a) => a.paneKey === 'pane-child-worker')
    assert.ok(childWorker?.conversationName)
    assert.match(childWorker.conversationName, /Live DB enrichment/)
    assert.equal(childWorker.conversationName.includes(fakeKey), false)

    // Zero PII in full snapshot
    const serialized = JSON.stringify(snap)
    for (const leak of ['acct-never-leak', fakeOwnerEmail, 'cursor-never-leak', 'SENSITIVE_SPEC_BODY', fakeKey]) {
      assert.equal(serialized.includes(leak), false)
    }

    // Panel renders enriched main-chat model/effort/source and real dispatch title in EN & ZH
    const ui = await mount(panel, {
      host: mockHost({
        requests: {
          'routing.get': () => makeRoutingSnapshot('en'),
          'live.get': () => ({ ...snap, pendingOpenLiveTab: true }),
          'live.consumeOpenIntent': () => ({ openLive: false }),
          'live.focusTarget': () => ({ ok: true, mode: 'workspace' as const })
        }
      })
    })
    try {
      await ui.settled()
      assert.ok(ui.find({ text: /antigravity\/gemini-2\.5-flash/ }))
      assert.ok(ui.find({ text: '· high' }))
      assert.ok(ui.find({ text: /Source: Orca session/ }))
      assert.ok(ui.find({ text: /Live DB enrichment/ }))
      assert.equal(ui.findAll({ text: 'Unnamed Task' }).length, 0)

      await ui.press({ type: 'Button', text: '中文' })
      assert.ok(ui.find({ text: /来源：Orca 会话/ }))
      assert.equal(ui.findAll({ text: '未命名任务' }).length, 0)
      assert.deepEqual(ui.errors, [])
      assert.deepEqual(ui.refusals, [])
    } finally {
      await ui.unmount()
    }

    // Isolated test run without explicit DB paths does not read host real DBs
    const isolatedSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'folder:demo-bot',
      stages,
      locale: 'en',
      runner: mockRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const isolatedAgy = isolatedSnap.workspaces[0]?.agents.find((a) => a.paneKey === 'pane-main-agy')
    assert.equal(isolatedAgy?.model, undefined)
    assert.equal(isolatedAgy?.modelSource, undefined)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('v2.4.2 waiting-on-children false stall suppression: healthy children suppress, danger child surfaces, terminal children resume, and cross-workspace isolation holds', async () => {
  clearLiveCollectorCache()
  const now = 1_800_100_000_000
  const stages = makeSampleStages('en')

  function makeScenarioRunner(opts: {
    worktrees: Array<Record<string, unknown>>
    workers: Array<Record<string, unknown>>
    workerShows?: Record<string, Record<string, unknown>>
  }): LiveCommandRunner {
    return {
      async exec(bin, args) {
        if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return { stdout: JSON.stringify({ ok: true, result: { worktrees: opts.worktrees } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return { stdout: JSON.stringify({ ok: true, result: { workers: opts.workers } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-show') {
          const dispatchId = args[3]!
          const custom = opts.workerShows?.[dispatchId]
          const base = opts.workers.find((w) => w.dispatchId === dispatchId) ?? {}
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatchId,
                taskId: base.taskId ?? `task_${dispatchId}`,
                state: base.state ?? 'ready',
                stage: 'input_accepted',
                liveness: base.liveness ?? 'live',
                workspace: base.workspace ?? null,
                ...custom
              }
            })
          }
        }
        throw new Error(`unexpected command: ${bin} ${args.join(' ')}`)
      }
    }
  }

  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-v242-runs-'))
  try {
    // Case 1: 2 healthy active live child dispatches suppress false stall (both danger & warning parent idle) in EN & ZH
    const healthyChildRunner = (parentIdleMs: number) =>
      makeScenarioRunner({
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
            childWorktreeIds: ['repo1::/tmp/demo-app/child-1', 'repo1::/tmp/demo-app/child-2'],
            agents: [
              {
                paneKey: 'pane-parent',
                orcaSessionId: 'sess-parent',
                agentType: 'antigravity',
                state: 'working',
                conversationName: 'Coordinator',
                stateStartedAt: now - parentIdleMs - 10_000,
                updatedAt: now - parentIdleMs,
                children: []
              }
            ]
          },
          {
            worktreeId: 'repo1::/tmp/demo-app/child-1',
            repoId: 'repo1',
            repo: 'demo-app',
            displayName: 'child-1',
            path: '/tmp/demo-app/child-1',
            branch: 'feat/child-1',
            status: 'working',
            isActive: false,
            isMainWorktree: false,
            workspaceKind: 'worktree',
            childWorktreeIds: [],
            agents: [
              {
                paneKey: 'pane-c1',
                orcaSessionId: 'sess-c1',
                agentType: 'antigravity',
                state: 'working',
                stateStartedAt: now - 30_000,
                updatedAt: now - 10_000,
                children: []
              }
            ]
          },
          {
            worktreeId: 'repo1::/tmp/demo-app/child-2',
            repoId: 'repo1',
            repo: 'demo-app',
            displayName: 'child-2',
            path: '/tmp/demo-app/child-2',
            branch: 'feat/child-2',
            status: 'working',
            isActive: false,
            isMainWorktree: false,
            workspaceKind: 'worktree',
            childWorktreeIds: [],
            agents: [
              {
                paneKey: 'pane-c2',
                orcaSessionId: 'sess-c2',
                agentType: 'codex',
                state: 'working',
                stateStartedAt: now - 25_000,
                updatedAt: now - 8_000,
                children: []
              }
            ]
          }
        ],
        workers: [
          {
            dispatchId: 'disp_c1',
            taskId: 'task_c1',
            state: 'ready',
            liveness: 'live',
            agent: 'antigravity/gemini-2.5-pro',
            workspace: 'repo1::/tmp/demo-app/child-1'
          },
          {
            dispatchId: 'disp_c2',
            taskId: 'task_c2',
            state: 'running',
            liveness: 'live',
            agent: 'codex/gpt-5',
            workspace: 'repo1::/tmp/demo-app/child-2'
          }
        ]
      })

    for (const parentIdleMs of [95_000, 135_000]) {
      clearLiveCollectorCache()
      const snapEn = await collectLiveMonitorSnapshot({
        focusedWorkspaceId: 'repo1::/tmp/demo-app',
        stages,
        locale: 'en',
        runner: healthyChildRunner(parentIdleMs),
        orcaBin: 'orca',
        nowMs: now,
        stageRunsDir: runsDir
      })
      const parentWsEn = snapEn.workspaces.find((w) => w.worktreeId === 'repo1::/tmp/demo-app')
      assert.ok(parentWsEn)
      assert.equal(parentWsEn.stalledCount, 0)
      assert.equal(parentWsEn.agents[0]?.stallLevel, 'none')
      assert.equal(parentWsEn.agents[0]?.waitingOnChildren, true)
      assert.equal(parentWsEn.agents[0]?.waitingChildCount, 2)
      assert.equal(snapEn.statusBarTone, 'accent')
      assert.equal(snapEn.statusBarText, 'demo-app · Waiting on 2 child tasks')

      const snapZh = await collectLiveMonitorSnapshot({
        focusedWorkspaceId: 'repo1::/tmp/demo-app',
        stages,
        locale: 'zh',
        runner: healthyChildRunner(parentIdleMs),
        orcaBin: 'orca',
        nowMs: now,
        stageRunsDir: runsDir
      })
      assert.equal(snapZh.statusBarTone, 'accent')
      assert.equal(snapZh.statusBarText, 'demo-app · 等待 2 个子任务')
    }

    // Case 2: danger-stalled child does NOT suppress parent alarm (and child never suppresses itself)
    clearLiveCollectorCache()
    const dangerChildRunner = makeScenarioRunner({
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
          childWorktreeIds: ['repo1::/tmp/demo-app/child-1', 'repo1::/tmp/demo-app/child-2'],
          agents: [
            {
              paneKey: 'pane-parent',
              orcaSessionId: 'sess-parent',
              agentType: 'antigravity',
              state: 'working',
              stateStartedAt: now - 150_000,
              updatedAt: now - 135_000,
              children: []
            }
          ]
        },
        {
          worktreeId: 'repo1::/tmp/demo-app/child-1',
          repoId: 'repo1',
          repo: 'demo-app',
          displayName: 'child-1',
          path: '/tmp/demo-app/child-1',
          branch: 'feat/child-1',
          status: 'working',
          isActive: false,
          isMainWorktree: false,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-c1',
              orcaSessionId: 'sess-c1',
              agentType: 'antigravity',
              state: 'working',
              updatedAt: now - 10_000,
              children: []
            }
          ]
        },
        {
          worktreeId: 'repo1::/tmp/demo-app/child-2',
          repoId: 'repo1',
          repo: 'demo-app',
          displayName: 'child-2',
          path: '/tmp/demo-app/child-2',
          branch: 'feat/child-2',
          status: 'working',
          isActive: false,
          isMainWorktree: false,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-c2',
              orcaSessionId: 'sess-c2',
              agentType: 'codex',
              state: 'working',
              updatedAt: now - 130_000,
              children: []
            }
          ]
        }
      ],
      workers: [
        {
          dispatchId: 'disp_c1',
          taskId: 'task_c1',
          state: 'ready',
          liveness: 'live',
          agent: 'antigravity/gemini-2.5-pro',
          workspace: 'repo1::/tmp/demo-app/child-1'
        },
        {
          dispatchId: 'disp_c2',
          taskId: 'task_c2',
          state: 'ready',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-2'
        }
      ]
    })

    const dangerSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/demo-app',
      stages,
      locale: 'en',
      runner: dangerChildRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const dangerParentWs = dangerSnap.workspaces.find((w) => w.worktreeId === 'repo1::/tmp/demo-app')
    const dangerChildWs = dangerSnap.workspaces.find(
      (w) => w.worktreeId === 'repo1::/tmp/demo-app/child-2'
    )
    assert.ok(dangerParentWs)
    assert.ok(dangerChildWs)
    assert.equal(dangerChildWs.stalledCount, 1)
    assert.equal(dangerChildWs.agents[0]?.stallLevel, 'danger')
    assert.equal(dangerChildWs.agents[0]?.waitingOnChildren, undefined)
    assert.equal(dangerParentWs.stalledCount, 1)
    assert.equal(dangerParentWs.agents[0]?.stallLevel, 'danger')
    assert.equal(dangerParentWs.agents[0]?.waitingOnChildren, undefined)
    assert.equal(dangerParentWs.agents[0]?.waitingChildCount, undefined)
    assert.equal(dangerSnap.statusBarTone, 'danger')
    assert.equal(dangerSnap.statusBarText, 'demo-app · Stalled 135s')

    // Case 3: exited / succeeded / terminal / settled children do NOT suppress parent alarm
    clearLiveCollectorCache()
    const terminalChildrenRunner = makeScenarioRunner({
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
          childWorktreeIds: ['repo1::/tmp/demo-app/child-done'],
          agents: [
            {
              paneKey: 'pane-parent',
              orcaSessionId: 'sess-parent',
              agentType: 'antigravity',
              state: 'working',
              stateStartedAt: now - 150_000,
              updatedAt: now - 135_000,
              children: []
            }
          ]
        }
      ],
      workers: [
        {
          dispatchId: 'disp_term_1',
          state: 'succeeded',
          liveness: 'exited',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_2',
          state: 'failed',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_3',
          state: 'cancelled',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_4',
          state: 'stopped',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_5',
          state: 'error',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_6',
          state: 'done',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_7',
          state: 'exited',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_8',
          state: 'ready',
          liveness: 'live',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        },
        {
          dispatchId: 'disp_term_9',
          state: 'running',
          liveness: 'unknown',
          agent: 'codex/gpt-5',
          workspace: 'repo1::/tmp/demo-app/child-done'
        }
      ],
      workerShows: {
        disp_term_8: { state: 'ready', stage: 'settled', liveness: 'live' }
      }
    })

    const terminalSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/demo-app',
      stages,
      locale: 'en',
      runner: terminalChildrenRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const terminalWs = terminalSnap.workspaces[0]
    assert.ok(terminalWs)
    assert.equal(terminalWs.stalledCount, 1)
    assert.equal(terminalWs.agents[0]?.stallLevel, 'danger')
    assert.equal(terminalWs.agents[0]?.waitingOnChildren, undefined)
    assert.equal(terminalWs.agents[0]?.waitingChildCount, undefined)
    assert.equal(terminalSnap.statusBarTone, 'danger')
    assert.equal(terminalSnap.statusBarText, 'demo-app · Stalled 135s')

    // Case 4: cross-workspace isolation (healthy children in workspace B never suppress workspace A;
    // and when workspace B is focused while workspace A is genuinely danger-stalled, status bar surfaces A's stall)
    clearLiveCollectorCache()
    const makeCrossWorkspaceRunner = (focusedRepo: 'alpha' | 'beta') =>
      makeScenarioRunner({
        worktrees: [
          {
            worktreeId: 'repoA::/tmp/alpha',
            repoId: 'repoA',
            repo: 'alpha',
            displayName: 'alpha',
            path: '/tmp/alpha',
            branch: 'main',
            status: 'working',
            isActive: focusedRepo === 'alpha',
            isMainWorktree: true,
            workspaceKind: 'worktree',
            childWorktreeIds: [],
            agents: [
              {
                paneKey: 'pane-alpha',
                orcaSessionId: 'sess-alpha',
                agentType: 'antigravity',
                state: 'working',
                stateStartedAt: now - 150_000,
                updatedAt: now - 135_000,
                children: []
              }
            ]
          },
          {
            worktreeId: 'repoB::/tmp/beta',
            repoId: 'repoB',
            repo: 'beta',
            displayName: 'beta',
            path: '/tmp/beta',
            branch: 'main',
            status: 'working',
            isActive: focusedRepo === 'beta',
            isMainWorktree: true,
            workspaceKind: 'worktree',
            childWorktreeIds: ['repoB::/tmp/beta/child-1', 'repoB::/tmp/beta/child-2'],
            agents: [
              {
                paneKey: 'pane-beta',
                orcaSessionId: 'sess-beta',
                agentType: 'antigravity',
                state: 'working',
                stateStartedAt: now - 150_000,
                updatedAt: now - 130_000,
                children: []
              }
            ]
          }
        ],
        workers: [
          {
            dispatchId: 'disp_b1',
            taskId: 'task_b1',
            state: 'ready',
            liveness: 'live',
            agent: 'antigravity/gemini-2.5-pro',
            workspace: 'repoB::/tmp/beta/child-1'
          },
          {
            dispatchId: 'disp_b2',
            taskId: 'task_b2',
            state: 'running',
            liveness: 'live',
            agent: 'codex/gpt-5',
            workspace: 'repoB::/tmp/beta/child-2'
          }
        ]
      })

    const crossAlphaSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repoA::/tmp/alpha',
      stages,
      locale: 'en',
      runner: makeCrossWorkspaceRunner('alpha'),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const wsAlpha = crossAlphaSnap.workspaces.find((w) => w.worktreeId === 'repoA::/tmp/alpha')
    const wsBeta = crossAlphaSnap.workspaces.find((w) => w.worktreeId === 'repoB::/tmp/beta')
    assert.ok(wsAlpha)
    assert.ok(wsBeta)
    assert.equal(wsAlpha.stalledCount, 1)
    assert.equal(wsAlpha.agents[0]?.stallLevel, 'danger')
    assert.equal(wsAlpha.agents[0]?.waitingOnChildren, undefined)
    assert.equal(wsBeta.stalledCount, 0)
    assert.equal(wsBeta.agents[0]?.stallLevel, 'none')
    assert.equal(wsBeta.agents[0]?.waitingOnChildren, true)
    assert.equal(wsBeta.agents[0]?.waitingChildCount, 2)
    assert.equal(crossAlphaSnap.statusBarTone, 'danger')
    assert.equal(crossAlphaSnap.statusBarText, 'alpha · Stalled 135s')

    // When beta is focused while alpha is genuinely danger-stalled, status bar surfaces alpha's stall
    clearLiveCollectorCache()
    const crossBetaSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repoB::/tmp/beta',
      stages,
      locale: 'en',
      runner: makeCrossWorkspaceRunner('beta'),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(crossBetaSnap.statusBarTone, 'danger')
    assert.equal(crossBetaSnap.statusBarText, 'alpha · Stalled 135s')

    // Case 5 (same-workspace / folder workspace): healthy child worker suppresses parent false stall,
    // while danger-stalled child worker in same workspace surfaces both child & parent alarms
    const makeSameWorkspaceRunner = (childIdleMs: number) =>
      makeScenarioRunner({
        worktrees: [
          {
            worktreeId: 'folder:demo-bot',
            repoId: 'folder-workspace:demo-bot',
            repo: 'demo-bot',
            displayName: 'demo-bot',
            path: '/tmp/demo-bot',
            branch: '',
            status: 'working',
            isActive: true,
            isMainWorktree: true,
            workspaceKind: 'folder',
            childWorktreeIds: [],
            agents: [
              {
                paneKey: 'pane-main-bot',
                orcaSessionId: 'sess-main-bot',
                agentType: 'antigravity',
                state: 'working',
                conversationName: 'Main Bot',
                stateStartedAt: now - 150_000,
                updatedAt: now - 135_000,
                children: []
              },
              {
                paneKey: 'pane-child-bot',
                orcaSessionId: 'sess-child-bot',
                agentType: 'codex',
                state: 'working',
                prompt: 'Your task ID is: task_same_1\n=== TASK ===\nRun helper',
                stateStartedAt: now - childIdleMs - 5_000,
                updatedAt: now - childIdleMs,
                children: []
              }
            ]
          }
        ],
        workers: [
          {
            dispatchId: 'disp_same_1',
            taskId: 'task_same_1',
            state: 'ready',
            liveness: 'live',
            agent: 'codex/gpt-5',
            terminal: 'pane-child-bot',
            workspace: 'folder:demo-bot'
          }
        ]
      })

    clearLiveCollectorCache()
    const sameHealthySnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'folder:demo-bot',
      stages,
      locale: 'en',
      runner: makeSameWorkspaceRunner(10_000),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const sameHealthyWs = sameHealthySnap.workspaces[0]
    assert.ok(sameHealthyWs)
    const sameHealthyMain = sameHealthyWs.agents.find((a) => a.paneKey === 'pane-main-bot')
    const sameHealthyChild = sameHealthyWs.agents.find((a) => a.paneKey === 'pane-child-bot')
    assert.equal(sameHealthyWs.stalledCount, 0)
    assert.equal(sameHealthyMain?.stallLevel, 'none')
    assert.equal(sameHealthyMain?.waitingOnChildren, true)
    assert.equal(sameHealthyMain?.waitingChildCount, 1)
    assert.equal(sameHealthyChild?.stallLevel, 'none')
    assert.equal(sameHealthyChild?.waitingOnChildren, undefined)
    assert.equal(sameHealthySnap.statusBarTone, 'accent')
    assert.equal(sameHealthySnap.statusBarText, 'demo-bot · Waiting on 1 child task')

    clearLiveCollectorCache()
    const sameDangerSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'folder:demo-bot',
      stages,
      locale: 'en',
      runner: makeSameWorkspaceRunner(130_000),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const sameDangerWs = sameDangerSnap.workspaces[0]
    assert.ok(sameDangerWs)
    const sameDangerMain = sameDangerWs.agents.find((a) => a.paneKey === 'pane-main-bot')
    const sameDangerChild = sameDangerWs.agents.find((a) => a.paneKey === 'pane-child-bot')
    assert.equal(sameDangerWs.stalledCount, 2)
    assert.equal(sameDangerMain?.stallLevel, 'danger')
    assert.equal(sameDangerMain?.waitingOnChildren, undefined)
    assert.equal(sameDangerChild?.stallLevel, 'danger')
    assert.equal(sameDangerChild?.waitingOnChildren, undefined)
    assert.equal(sameDangerSnap.statusBarTone, 'danger')
    assert.equal(sameDangerSnap.statusBarText, 'demo-bot · Stalled 135s')

    // Case 6 (P1-1 regression — double-child in same workspace):
    // Linked child A (danger, 130s idle) + linked child B (healthy) + active main chat ->
    // A MUST NEVER be muted by sibling B (A stays danger, waitingOnChildren undefined, stalledCount === 1)
    clearLiveCollectorCache()
    const doubleChildRunner = makeScenarioRunner({
      worktrees: [
        {
          worktreeId: 'folder:demo-bot',
          repoId: 'folder-workspace:demo-bot',
          repo: 'demo-bot',
          displayName: 'demo-bot',
          path: '/tmp/demo-bot',
          branch: '',
          status: 'working',
          isActive: true,
          isMainWorktree: true,
          workspaceKind: 'folder',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-main-active',
              orcaSessionId: 'sess-main-active',
              agentType: 'antigravity',
              state: 'working',
              conversationName: 'Main Coordinator',
              stateStartedAt: now - 20_000,
              updatedAt: now - 5_000,
              children: []
            },
            {
              paneKey: 'pane-child-a',
              orcaSessionId: 'sess-child-a',
              agentType: 'codex',
              state: 'working',
              prompt: 'Your task ID is: task_child_a\n=== TASK ===\nWorker A',
              stateStartedAt: now - 140_000,
              updatedAt: now - 130_000,
              children: []
            },
            {
              paneKey: 'pane-child-b',
              orcaSessionId: 'sess-child-b',
              agentType: 'antigravity',
              state: 'working',
              prompt: 'Your task ID is: task_child_b\n=== TASK ===\nWorker B',
              stateStartedAt: now - 30_000,
              updatedAt: now - 8_000,
              children: []
            }
          ]
        }
      ],
      workers: [
        {
          dispatchId: 'disp_child_a',
          taskId: 'task_child_a',
          state: 'ready',
          liveness: 'live',
          agent: 'codex/gpt-5',
          terminal: 'pane-child-a',
          workspace: 'folder:demo-bot'
        },
        {
          dispatchId: 'disp_child_b',
          taskId: 'task_child_b',
          state: 'ready',
          liveness: 'live',
          agent: 'antigravity/gemini-2.5-pro',
          terminal: 'pane-child-b',
          workspace: 'folder:demo-bot'
        }
      ]
    })

    const doubleChildSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'folder:demo-bot',
      stages,
      locale: 'en',
      runner: doubleChildRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const doubleChildWs = doubleChildSnap.workspaces[0]
    assert.ok(doubleChildWs)
    const childA = doubleChildWs.agents.find((a) => a.paneKey === 'pane-child-a')
    const childB = doubleChildWs.agents.find((a) => a.paneKey === 'pane-child-b')
    const activeMain = doubleChildWs.agents.find((a) => a.paneKey === 'pane-main-active')
    assert.equal(doubleChildWs.stalledCount, 1)
    assert.equal(childA?.linkedDispatchId, 'disp_child_a')
    assert.equal(childA?.stallLevel, 'danger')
    assert.equal(childA?.waitingOnChildren, undefined)
    assert.equal(childA?.waitingChildCount, undefined)
    assert.equal(childB?.linkedDispatchId, 'disp_child_b')
    assert.equal(childB?.stallLevel, 'none')
    assert.equal(activeMain?.stallLevel, 'none')
    assert.equal(doubleChildSnap.statusBarTone, 'danger')
    assert.equal(doubleChildSnap.statusBarText, 'demo-bot · Stalled 130s')

    // Case 7 (P1-2 regression — double-main-chat in same workspace):
    // (7a) Chat 1 executing stage-dispatch.py + Chat 2 unrelated & stalled ->
    //      Chat 1 stays calm (waitingOnChildren: true, stallLevel: none),
    //      Chat 2 stays danger (waitingOnChildren undefined, stalledCount === 1).
    clearLiveCollectorCache()
    const doubleMainToolRunner = makeScenarioRunner({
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
          childWorktreeIds: ['repo1::/tmp/demo-app/child-b'],
          agents: [
            {
              paneKey: 'pane-chat-1',
              orcaSessionId: 'sess-chat-1',
              agentType: 'antigravity',
              state: 'working',
              conversationName: 'Release Dispatcher',
              toolName: 'run_command',
              toolInput: 'python3 bin/stage-dispatch.py --stage build --spec-file spec.md',
              stateStartedAt: now - 150_000,
              updatedAt: now - 135_000,
              children: []
            },
            {
              paneKey: 'pane-chat-2',
              orcaSessionId: 'sess-chat-2',
              agentType: 'codex',
              state: 'working',
              conversationName: 'Unrelated Bugfix',
              toolName: 'read_file',
              toolInput: 'src/index.ts',
              stateStartedAt: now - 145_000,
              updatedAt: now - 130_000,
              children: []
            }
          ]
        },
        {
          worktreeId: 'repo1::/tmp/demo-app/child-b',
          repoId: 'repo1',
          repo: 'demo-app',
          displayName: 'child-b',
          path: '/tmp/demo-app/child-b',
          branch: 'feat/child-b',
          status: 'working',
          isActive: false,
          isMainWorktree: false,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-worker-b',
              orcaSessionId: 'sess-worker-b',
              agentType: 'antigravity',
              state: 'working',
              updatedAt: now - 10_000,
              children: []
            }
          ]
        }
      ],
      workers: [
        {
          dispatchId: 'disp_b_healthy',
          taskId: 'task_b_healthy',
          state: 'ready',
          liveness: 'live',
          agent: 'antigravity/gemini-2.5-pro',
          workspace: 'repo1::/tmp/demo-app/child-b'
        }
      ]
    })

    const doubleMainToolSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/demo-app',
      stages,
      locale: 'en',
      runner: doubleMainToolRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const dmToolWs = doubleMainToolSnap.workspaces.find(
      (w) => w.worktreeId === 'repo1::/tmp/demo-app'
    )
    assert.ok(dmToolWs)
    const dmChat1 = dmToolWs.agents.find((a) => a.paneKey === 'pane-chat-1')
    const dmChat2 = dmToolWs.agents.find((a) => a.paneKey === 'pane-chat-2')
    assert.equal(dmToolWs.stalledCount, 1)
    assert.equal(dmChat1?.stallLevel, 'none')
    assert.equal(dmChat1?.waitingOnChildren, true)
    assert.equal(dmChat1?.waitingChildCount, 1)
    assert.equal(dmChat2?.stallLevel, 'danger')
    assert.equal(dmChat2?.waitingOnChildren, undefined)
    assert.equal(dmChat2?.waitingChildCount, undefined)
    assert.equal(doubleMainToolSnap.statusBarTone, 'danger')
    assert.equal(doubleMainToolSnap.statusBarText, 'demo-app · Stalled 130s')

    // (7b) Explicit parentSessionId attribution on dispatch strictly isolates ownership to Chat 1
    //      even when Chat 1 has no active shell tool, while unrelated Chat 2 stays danger.
    clearLiveCollectorCache()
    const doubleMainExplicitRunner = makeScenarioRunner({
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
          childWorktreeIds: ['repo1::/tmp/demo-app/child-b'],
          agents: [
            {
              paneKey: 'pane-chat-1',
              orcaSessionId: 'sess-chat-1',
              agentType: 'antigravity',
              state: 'working',
              conversationName: 'Owner Chat',
              stateStartedAt: now - 150_000,
              updatedAt: now - 135_000,
              children: []
            },
            {
              paneKey: 'pane-chat-2',
              orcaSessionId: 'sess-chat-2',
              agentType: 'codex',
              state: 'working',
              conversationName: 'Unrelated Chat',
              stateStartedAt: now - 145_000,
              updatedAt: now - 130_000,
              children: []
            }
          ]
        }
      ],
      workers: [
        {
          dispatchId: 'disp_b_owned',
          taskId: 'task_b_owned',
          state: 'ready',
          liveness: 'live',
          agent: 'antigravity/gemini-2.5-pro',
          workspace: 'repo1::/tmp/demo-app/child-b',
          parentSessionId: 'orca_session_id:sess-chat-1'
        }
      ],
      workerShows: {
        disp_b_owned: {
          parentSessionId: 'orca_session_id:sess-chat-1'
        }
      }
    })

    const doubleMainExplicitSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/demo-app',
      stages,
      locale: 'en',
      runner: doubleMainExplicitRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const dmExpWs = doubleMainExplicitSnap.workspaces[0]
    assert.ok(dmExpWs)
    const expChat1 = dmExpWs.agents.find((a) => a.paneKey === 'pane-chat-1')
    const expChat2 = dmExpWs.agents.find((a) => a.paneKey === 'pane-chat-2')
    assert.equal(dmExpWs.stalledCount, 1)
    assert.equal(expChat1?.stallLevel, 'none')
    assert.equal(expChat1?.waitingOnChildren, true)
    assert.equal(expChat1?.waitingChildCount, 1)
    assert.equal(expChat2?.stallLevel, 'danger')
    assert.equal(expChat2?.waitingOnChildren, undefined)

    // (7c) Ambiguous >=2 non-child working chats with unattributed dispatch -> fail-safe (neither suppressed)
    clearLiveCollectorCache()
    const ambiguousDoubleMainRunner = makeScenarioRunner({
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
          childWorktreeIds: ['repo1::/tmp/demo-app/child-b'],
          agents: [
            {
              paneKey: 'pane-chat-1',
              orcaSessionId: 'sess-chat-1',
              agentType: 'antigravity',
              state: 'working',
              stateStartedAt: now - 150_000,
              updatedAt: now - 135_000,
              children: []
            },
            {
              paneKey: 'pane-chat-2',
              orcaSessionId: 'sess-chat-2',
              agentType: 'codex',
              state: 'working',
              stateStartedAt: now - 145_000,
              updatedAt: now - 130_000,
              children: []
            }
          ]
        }
      ],
      workers: [
        {
          dispatchId: 'disp_b_unattr',
          taskId: 'task_b_unattr',
          state: 'ready',
          liveness: 'live',
          agent: 'antigravity/gemini-2.5-pro',
          workspace: 'repo1::/tmp/demo-app/child-b'
        }
      ]
    })

    const ambiguousSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo1::/tmp/demo-app',
      stages,
      locale: 'en',
      runner: ambiguousDoubleMainRunner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    const ambWs = ambiguousSnap.workspaces[0]
    assert.ok(ambWs)
    assert.equal(ambWs.stalledCount, 2)
    assert.equal(ambWs.agents.every((a) => a.stallLevel === 'danger' && a.waitingOnChildren === undefined), true)
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('v2.4.6 worktree ps pagination: --limit 1000 initial fetch, bounded truncated follow-up, graceful failure fallback, and row #205 focus accuracy', async () => {
  clearLiveCollectorCache()
  const now = 1_800_200_000_000
  const stages = makeSampleStages('en')
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-v246-page-'))

  const build205Worktrees = (): Array<Record<string, unknown>> => {
    const list: Array<Record<string, unknown>> = []
    for (let i = 1; i <= 205; i += 1) {
      if (i === 198) {
        list.push({
          worktreeId: 'repo-ops::/workspace/store-ops-demo',
          repoId: 'repo-ops',
          repo: 'store-ops-demo',
          displayName: 'main',
          path: '/workspace/store-ops-demo',
          branch: 'main',
          status: 'working',
          isActive: false,
          isMainWorktree: true,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-ops-198',
              orcaSessionId: 'sess-ops-198',
              agentType: 'antigravity',
              state: 'working',
              updatedAt: now - 5_000,
              children: []
            }
          ]
        })
      } else if (i === 205) {
        list.push({
          worktreeId: 'repo-proxy::/workspace/proxy-manager-demo',
          repoId: 'repo-proxy',
          repo: 'proxy-manager-demo',
          displayName: 'main',
          path: '/workspace/proxy-manager-demo',
          branch: 'main',
          status: 'idle',
          isActive: true,
          isMainWorktree: true,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: []
        })
      } else {
        list.push({
          worktreeId: `repo-filler-${i}::/workspace/filler-${i}`,
          repoId: `repo-filler-${i}`,
          repo: `filler-${i}`,
          displayName: `filler-${i}`,
          path: `/workspace/filler-${i}`,
          branch: 'main',
          status: 'idle',
          isActive: false,
          isMainWorktree: true,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: []
        })
      }
    }
    return list
  }

  try {
    const all205 = build205Worktrees()

    // Case 1: Initial --limit 1000 fetches all 205 rows and selects row #205 over active row #198
    const callsCase1: string[][] = []
    const runnerCase1: LiveCommandRunner = {
      async exec(bin, args) {
        if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          callsCase1.push([...args])
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { worktrees: all205, truncated: false, totalCount: 205 }
            })
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return { stdout: JSON.stringify({ ok: true, result: { workers: [] } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
        }
        throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
      }
    }

    const snap1 = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-proxy::/workspace/proxy-manager-demo',
      focusedDisplayName: 'main',
      stages,
      locale: 'en',
      runner: runnerCase1,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(callsCase1.length, 1)
    assert.deepEqual(callsCase1[0], ['worktree', 'ps', '--limit', '1000', '--json'])
    assert.equal(snap1.focusedWorkspaceId, 'repo-proxy::/workspace/proxy-manager-demo')
    assert.equal(snap1.workspaces[0]?.worktreeId, 'repo-proxy::/workspace/proxy-manager-demo')
    assert.equal(snap1.workspaces[0]?.repo, 'proxy-manager-demo')
    assert.equal(snap1.workspaces[0]?.isFocused, true)
    assert.equal(snap1.worktreeTruncated, undefined)

    // Case 2: Initial call reports truncated: true (200 rows returned of 205) -> bounded follow-up fetches 205 rows
    clearLiveCollectorCache()
    const callsCase2: string[][] = []
    const runnerCase2: LiveCommandRunner = {
      async exec(bin, args) {
        if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          callsCase2.push([...args])
          if (callsCase2.length === 1) {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { worktrees: all205.slice(0, 200), truncated: true, totalCount: 205 }
              })
            }
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { worktrees: all205, truncated: false, totalCount: 205 }
            })
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return { stdout: JSON.stringify({ ok: true, result: { workers: [] } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
        }
        throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
      }
    }

    const snap2 = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-proxy::/workspace/proxy-manager-demo',
      focusedDisplayName: 'main',
      stages,
      locale: 'en',
      runner: runnerCase2,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(callsCase2.length, 2)
    assert.deepEqual(callsCase2[0], ['worktree', 'ps', '--limit', '1000', '--json'])
    assert.deepEqual(callsCase2[1], ['worktree', 'ps', '--limit', '2000', '--json'])
    assert.equal(snap2.focusedWorkspaceId, 'repo-proxy::/workspace/proxy-manager-demo')
    assert.equal(snap2.workspaces[0]?.repo, 'proxy-manager-demo')
    assert.equal(snap2.worktreeTruncated, undefined)

    // Case 3: Follow-up fetch times out -> gracefully retains initial 200 entries, sets worktreeTruncated: true,
    // and NEVER misidentifies row #198 ("main") as focused row #205
    clearLiveCollectorCache()
    const callsCase3: string[][] = []
    const runnerCase3: LiveCommandRunner = {
      async exec(bin, args) {
        if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          callsCase3.push([...args])
          if (callsCase3.length === 1) {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { worktrees: all205.slice(0, 200), truncated: true, totalCount: 2500 }
              })
            }
          }
          throw new Error('ETIMEDOUT: follow-up worktree ps timed out')
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return { stdout: JSON.stringify({ ok: true, result: { workers: [] } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
        }
        throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
      }
    }

    const snap3 = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-proxy::/workspace/proxy-manager-demo',
      focusedDisplayName: 'main',
      stages,
      locale: 'en',
      runner: runnerCase3,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(callsCase3.length, 2)
    assert.deepEqual(callsCase3[1], ['worktree', 'ps', '--limit', '2500', '--json'])
    assert.equal(snap3.cliAvailable, true)
    assert.equal(snap3.worktreeTruncated, true)
    assert.equal(snap3.focusedWorkspaceId, null)
    assert.equal(snap3.workspaces.some((w) => w.isFocused), false)
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('v2.4.6 anti-misidentification focus resolution: non-empty missing focusedWorkspaceId never cross-matches main, ambiguous null-id returns null, and normalized path/same-repo fallback works', async () => {
  clearLiveCollectorCache()
  const now = 1_800_210_000_000
  const stages = makeSampleStages('en')
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-v246-focus-'))

  const makeRunner = (worktrees: Array<Record<string, unknown>>): LiveCommandRunner => ({
    async exec(bin, args) {
      if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees } }) }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return { stdout: JSON.stringify({ ok: true, result: { workers: [] } }) }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
      }
      throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
    }
  })

  try {
    // Case 0: Priority 1 — isActive: true from un-truncated `worktree ps` takes priority even when host context points elsewhere
    const isActivePrioritySnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-other::/workspace/other-app',
      focusedDisplayName: 'main',
      stages,
      locale: 'en',
      runner: makeRunner([
        {
          worktreeId: 'repo-other::/workspace/other-app',
          repoId: 'repo-other',
          repo: 'other-app',
          displayName: 'main',
          path: '/workspace/other-app',
          branch: 'main',
          status: 'idle',
          isActive: false,
          isMainWorktree: true,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: []
        },
        {
          worktreeId: 'repo-active::/workspace/active-app',
          repoId: 'repo-active',
          repo: 'active-app',
          displayName: 'main',
          path: '/workspace/active-app',
          branch: 'main',
          status: 'working',
          isActive: true,
          isMainWorktree: true,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-active',
              orcaSessionId: 'sess-active',
              agentType: 'antigravity',
              state: 'working',
              updatedAt: now - 3_000,
              children: []
            }
          ]
        }
      ]),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(isActivePrioritySnap.focusedWorkspaceId, 'repo-active::/workspace/active-app')
    assert.equal(isActivePrioritySnap.workspaces[0]?.worktreeId, 'repo-active::/workspace/active-app')
    assert.equal(isActivePrioritySnap.workspaces[0]?.isFocused, true)

    // Case 1: When no row has isActive, non-empty focusedWorkspaceId missing from worktrees NEVER falls through to unrelated repo's "main"
    clearLiveCollectorCache()
    const missingIdSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-external::/workspace/external-app',
      focusedDisplayName: 'main',
      stages,
      locale: 'en',
      runner: makeRunner([
        {
          worktreeId: 'repo-other::/workspace/other-app',
          repoId: 'repo-other',
          repo: 'other-app',
          displayName: 'main',
          path: '/workspace/other-app',
          branch: 'main',
          status: 'working',
          isActive: false,
          isMainWorktree: true,
          workspaceKind: 'worktree',
          childWorktreeIds: [],
          agents: [
            {
              paneKey: 'pane-other',
              orcaSessionId: 'sess-other',
              agentType: 'antigravity',
              state: 'working',
              updatedAt: now - 3_000,
              children: []
            }
          ]
        }
      ]),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(missingIdSnap.focusedWorkspaceId, null)
    assert.equal(missingIdSnap.focusedDisplayName, null)
    assert.equal(missingIdSnap.workspaces[0]?.isFocused, false)

    // Case 2: Null focusedWorkspaceId + multiple "main" displayNames (even when one is active) -> returns null rather than guessing
    clearLiveCollectorCache()
    const multiMainWorktrees = [
      {
        worktreeId: 'repo-a::/workspace/repo-a',
        repoId: 'repo-a',
        repo: 'repo-a',
        displayName: 'main',
        path: '/workspace/repo-a',
        branch: 'main',
        status: 'working',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: [
          {
            paneKey: 'pane-a',
            orcaSessionId: 'sess-a',
            agentType: 'codex',
            state: 'working',
            updatedAt: now - 2_000,
            children: []
          }
        ]
      },
      {
        worktreeId: 'repo-b::/workspace/repo-b',
        repoId: 'repo-b',
        repo: 'repo-b',
        displayName: 'main',
        path: '/workspace/repo-b',
        branch: 'main',
        status: 'idle',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      }
    ]
    const ambiguousMainSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: null,
      focusedDisplayName: 'main',
      stages,
      locale: 'en',
      runner: makeRunner(multiMainWorktrees),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(ambiguousMainSnap.focusedWorkspaceId, null)
    assert.equal(ambiguousMainSnap.workspaces.some((w) => w.isFocused), false)

    // Case 3: When no row has isActive, normalized trailing-slash path match, child-to-parent match, and same-repoId fallback work
    clearLiveCollectorCache()
    const richWorktrees = [
      {
        worktreeId: 'repo-a::/workspace/repo-a',
        repoId: 'repo-a',
        repo: 'repo-a',
        displayName: 'main',
        path: '/workspace/repo-a',
        branch: 'main',
        status: 'working',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: ['repo-a::/workspace/repo-a/child-listed'],
        agents: []
      },
      {
        worktreeId: 'repo-b::/workspace/repo-b-feat',
        repoId: 'repo-b',
        repo: 'repo-b',
        displayName: 'feat-b',
        path: '/workspace/repo-b-feat',
        branch: 'feat/b',
        status: 'idle',
        isActive: false,
        isMainWorktree: false,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      },
      {
        worktreeId: 'repo-b::/workspace/repo-b',
        repoId: 'repo-b',
        repo: 'repo-b',
        displayName: 'main',
        path: '/workspace/repo-b',
        branch: 'main',
        status: 'idle',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      }
    ]

    const normPathSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: '/workspace/repo-b/',
      stages,
      locale: 'en',
      runner: makeRunner(richWorktrees),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(normPathSnap.focusedWorkspaceId, 'repo-b::/workspace/repo-b')

    clearLiveCollectorCache()
    const sameRepoFallbackSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-b::/workspace/repo-b-unlisted-child',
      stages,
      locale: 'en',
      runner: makeRunner(richWorktrees),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(sameRepoFallbackSnap.focusedWorkspaceId, 'repo-b::/workspace/repo-b')

    clearLiveCollectorCache()
    const childToParentSnap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-a::/workspace/repo-a/child-listed',
      stages,
      locale: 'en',
      runner: makeRunner(richWorktrees),
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })
    assert.equal(childToParentSnap.focusedWorkspaceId, 'repo-a::/workspace/repo-a')
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('v2.4.6 stage-dispatch full-path matching & truncation protection: pure stage-dispatch run ranks above 45 dead historical child worktrees and never false-matches sibling paths', async () => {
  clearLiveCollectorCache()
  const now = 1_800_220_000_000
  const stages = makeSampleStages('en')

  // 1) Pure unit verification of pickActiveStageDispatchRun full-path vs short-name matching
  const pathRun: StageDispatchRunRecord = {
    runId: 'run-alpha-path',
    stage: 'build',
    repo: 'path:/workspace/alpha/',
    status: 'running',
    startedAt: now - 15_000,
    updatedAt: now - 2_000,
    current: { index: 1, model: 'opencode/provider-a/kimi-k3-pro', dispatchId: null }
  }
  const shortRun: StageDispatchRunRecord = {
    runId: 'run-beta-short',
    stage: 'review',
    repo: 'name:beta',
    status: 'running',
    startedAt: now - 12_000,
    updatedAt: now - 1_000,
    current: { index: 1, model: 'codex/gpt-5', dispatchId: null }
  }

  assert.equal(
    pickActiveStageDispatchRun(
      [pathRun],
      { repo: 'alpha', displayName: 'main', path: '/workspace/alpha' },
      now
    )?.runId,
    'run-alpha-path'
  )
  assert.equal(
    pickActiveStageDispatchRun(
      [pathRun],
      { repo: 'alpha-2', displayName: 'main', path: '/workspace/alpha-2' },
      now
    ),
    null
  )
  // Two clones with identical basename ("alpha") at different full paths must never collide
  assert.equal(
    pickActiveStageDispatchRun(
      [pathRun],
      { repo: 'alpha', displayName: 'alpha', path: '/workspace/clone-2/alpha' },
      now
    ),
    null
  )
  assert.equal(
    pickActiveStageDispatchRun(
      [shortRun],
      { repo: 'beta', displayName: 'main', path: '/workspace/beta' },
      now
    )?.runId,
    'run-beta-short'
  )

  // 2) Full collector test: 1 focused idle workspace + 45 dead historical child worktrees (with settled dispatches)
  //    + /workspace/alpha (pure stage-dispatch OpenCode run, 0 Orca agents) + /workspace/alpha-2 (must NOT match)
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-v246-stage-'))
  try {
    fs.writeFileSync(
      path.join(runsDir, 'run-alpha.json'),
      JSON.stringify({
        runId: 'run-alpha-live',
        stage: 'build',
        repo: '/workspace/alpha',
        status: 'running',
        startedAt: now - 20_000,
        updatedAt: now - 1_500,
        current: { index: 1, model: 'opencode/provider-a/kimi-k3-pro', dispatchId: null }
      }),
      'utf8'
    )

    const worktrees: Array<Record<string, unknown>> = [
      {
        worktreeId: 'repo-home::/workspace/home-idle',
        repoId: 'repo-home',
        repo: 'home-idle',
        displayName: 'home-idle',
        path: '/workspace/home-idle',
        branch: 'main',
        status: 'idle',
        isActive: true,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      }
    ]
    const workers: Array<Record<string, unknown>> = []
    for (let i = 1; i <= 45; i += 1) {
      const padded = String(i).padStart(2, '0')
      const wsId = `repo-dead-${padded}::/workspace/aaa-dead-child-${padded}`
      worktrees.push({
        worktreeId: wsId,
        repoId: `repo-dead-${padded}`,
        repo: `aaa-dead-child-${padded}`,
        displayName: `aaa-dead-child-${padded}`,
        path: `/workspace/aaa-dead-child-${padded}`,
        branch: `feat/dead-${padded}`,
        status: 'idle',
        isActive: false,
        isMainWorktree: false,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      })
      workers.push({
        dispatchId: `disp_dead_${padded}`,
        taskId: `task_dead_${padded}`,
        state: 'succeeded',
        liveness: 'exited',
        agent: 'codex/gpt-5',
        workspace: wsId
      })
    }
    worktrees.push(
      {
        worktreeId: 'repo-alpha::/workspace/alpha',
        repoId: 'repo-alpha',
        repo: 'alpha',
        displayName: 'zzz-alpha',
        path: '/workspace/alpha',
        branch: 'main',
        status: 'idle',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      },
      {
        worktreeId: 'repo-alpha2::/workspace/alpha-2',
        repoId: 'repo-alpha2',
        repo: 'alpha-2',
        displayName: 'alpha-2',
        path: '/workspace/alpha-2',
        branch: 'main',
        status: 'idle',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      }
    )

    const runner: LiveCommandRunner = {
      async exec(bin, args) {
        if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return { stdout: JSON.stringify({ ok: true, result: { worktrees } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return { stdout: JSON.stringify({ ok: true, result: { workers } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-show') {
          const dispatchId = args[3]!
          const matched = workers.find((w) => w.dispatchId === dispatchId)
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatchId,
                taskId: matched?.taskId ?? 'task_dead',
                state: 'succeeded',
                stage: 'settled',
                liveness: 'exited',
                workspace: matched?.workspace ?? null
              }
            })
          }
        }
        throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
      }
    }

    const snap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-home::/workspace/home-idle',
      stages,
      locale: 'en',
      runner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })

    assert.equal(snap.workspaces.length, 40)
    const alphaWs = snap.workspaces.find((w) => w.worktreeId === 'repo-alpha::/workspace/alpha')
    assert.ok(alphaWs)
    assert.equal(alphaWs.hasActiveStageDispatch, true)
    assert.equal(alphaWs.activeStageAssessment.stage, 'build')
    assert.equal(alphaWs.activeStageAssessment.stageDispatch, true)
    // Focused is index 0; pure stage-dispatch alpha must outrank all 45 dead historical worktrees at index 1
    assert.equal(snap.workspaces[1]?.worktreeId, 'repo-alpha::/workspace/alpha')

    const alpha2Ws = snap.workspaces.find((w) => w.worktreeId === 'repo-alpha2::/workspace/alpha-2')
    assert.equal(alpha2Ws?.hasActiveStageDispatch, undefined)
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('v2.4.6 parent-child active task deduplication (childActiveCount) & pinnedWorkspaceId truncation and byte-budget protection', async () => {
  clearLiveCollectorCache()
  const now = 1_800_230_000_000
  const stages = makeSampleStages('en')
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-v246-pin-'))

  try {
    // Active unlinked stage-dispatch run specifically targeting child c4
    fs.writeFileSync(
      path.join(runsDir, 'run-c4.json'),
      JSON.stringify({
        runId: 'run-c4-live',
        stage: 'ops',
        repo: '/workspace/parent-a/c4',
        status: 'running',
        startedAt: now - 10_000,
        updatedAt: now - 1_000,
        current: { index: 1, model: 'hermes/provider-b/deepseek-v4-flash', dispatchId: null }
      }),
      'utf8'
    )

    const worktrees: Array<Record<string, unknown>> = [
      {
        worktreeId: 'repo-focus::/workspace/focused-app',
        repoId: 'repo-focus',
        repo: 'focused-app',
        displayName: 'focused-app',
        path: '/workspace/focused-app',
        branch: 'main',
        status: 'idle',
        isActive: true,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      },
      {
        worktreeId: 'repo-parent::/workspace/parent-a',
        repoId: 'repo-parent',
        repo: 'parent-a',
        displayName: 'parent-a',
        path: '/workspace/parent-a',
        branch: 'main',
        status: 'idle',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: ['repo-parent::/workspace/parent-a/c1'],
        agents: []
      },
      // c1: listed in childWorktreeIds -> disp_c1_shared is already counted in parent-a.activeAgentCount,
      //     plus unlinked working agent on c1 -> must NOT double count (+0 extra)
      {
        worktreeId: 'repo-parent::/workspace/parent-a/c1',
        repoId: 'repo-parent',
        repo: 'parent-a',
        displayName: 'c1',
        path: '/workspace/parent-a/c1',
        branch: 'feat/c1',
        status: 'working',
        isActive: false,
        isMainWorktree: false,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: [
          {
            paneKey: 'pane-c1-unlinked',
            orcaSessionId: 'sess-c1-unlinked',
            agentType: 'antigravity',
            state: 'working',
            updatedAt: now - 4_000,
            children: []
          }
        ]
      },
      // c2: linked via reverse parentWorktreeId (different repoId so not auto-matched into parent-a.matchedDispatches)
      //     has live dispatch disp_c2_only + working agent linked to disp_c2_only -> counts ONCE (+1, not +2!)
      {
        worktreeId: 'repo-c2::/workspace/parent-a/c2',
        repoId: 'repo-c2',
        repo: 'parent-a',
        displayName: 'c2',
        path: '/workspace/parent-a/c2',
        branch: 'feat/c2',
        status: 'working',
        isActive: false,
        isMainWorktree: false,
        workspaceKind: 'worktree',
        parentWorktreeId: 'repo-parent::/workspace/parent-a',
        childWorktreeIds: [],
        agents: [
          {
            paneKey: 'pane-c2-linked',
            orcaSessionId: 'sess-c2-linked',
            agentType: 'codex',
            state: 'working',
            prompt: 'Your task ID is: task_c2_only\n=== TASK ===\nImplement c2',
            updatedAt: now - 3_000,
            children: []
          }
        ]
      },
      // c3: same repoId as parent-a, no live dispatches, 1 direct unlinked working agent -> counts ONCE (+1)
      {
        worktreeId: 'repo-parent::/workspace/parent-a/c3',
        repoId: 'repo-parent',
        repo: 'parent-a',
        displayName: 'c3',
        path: '/workspace/parent-a/c3',
        branch: 'feat/c3',
        status: 'working',
        isActive: false,
        isMainWorktree: false,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: [
          {
            paneKey: 'pane-c3-direct',
            orcaSessionId: 'sess-c3-direct',
            agentType: 'antigravity',
            state: 'working',
            updatedAt: now - 2_000,
            children: []
          }
        ]
      },
      // c4: linked via reverse parentWorktreeId, 0 Orca agents, 0 dispatches, 1 unlinked active stageRun -> counts ONCE (+1)
      {
        worktreeId: 'repo-c4::/workspace/parent-a/c4',
        repoId: 'repo-c4',
        repo: 'parent-a',
        displayName: 'c4',
        path: '/workspace/parent-a/c4',
        branch: 'feat/c4',
        status: 'idle',
        isActive: false,
        isMainWorktree: false,
        workspaceKind: 'worktree',
        parentWorktreeId: 'repo-parent::/workspace/parent-a',
        childWorktreeIds: [],
        agents: []
      }
    ]

    // Add 42 extra idle workspaces + 1 idle pinned workspace at the alphabetical tail
    for (let i = 1; i <= 42; i += 1) {
      const padded = String(i).padStart(2, '0')
      worktrees.push({
        worktreeId: `repo-idle-${padded}::/workspace/aaa-idle-${padded}`,
        repoId: `repo-idle-${padded}`,
        repo: `aaa-idle-${padded}`,
        displayName: `aaa-idle-${padded}`,
        path: `/workspace/aaa-idle-${padded}`,
        branch: 'main',
        status: 'idle',
        isActive: false,
        isMainWorktree: true,
        workspaceKind: 'worktree',
        childWorktreeIds: [],
        agents: []
      })
    }
    worktrees.push({
      worktreeId: 'repo-pin::/workspace/zzzz-pinned-project',
      repoId: 'repo-pin',
      repo: 'zzzz-pinned-project',
      displayName: 'zzzz-pinned-project',
      path: '/workspace/zzzz-pinned-project',
      branch: 'main',
      status: 'idle',
      isActive: false,
      isMainWorktree: true,
      workspaceKind: 'worktree',
      childWorktreeIds: [],
      agents: []
    })

    const workers = [
      {
        dispatchId: 'disp_c1_shared',
        taskId: 'task_c1_shared',
        state: 'ready',
        liveness: 'live',
        agent: 'antigravity/gemini-2.5-pro',
        workspace: 'repo-parent::/workspace/parent-a/c1'
      },
      {
        dispatchId: 'disp_c2_only',
        taskId: 'task_c2_only',
        state: 'ready',
        liveness: 'live',
        agent: 'codex/gpt-5',
        terminal: 'pane-c2-linked',
        workspace: 'repo-c2::/workspace/parent-a/c2'
      }
    ]

    const runner: LiveCommandRunner = {
      async exec(bin, args) {
        if (bin === 'ps') return { stdout: 'PID ELAPSED COMMAND\n' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return { stdout: JSON.stringify({ ok: true, result: { worktrees } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return { stdout: JSON.stringify({ ok: true, result: { workers } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-show') {
          const dispatchId = args[3]!
          const base = workers.find((w) => w.dispatchId === dispatchId)!
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatchId,
                taskId: base.taskId,
                state: base.state,
                stage: 'input_accepted',
                liveness: base.liveness,
                terminal: base.terminal ?? null,
                workspace: base.workspace
              }
            })
          }
        }
        throw new Error(`unexpected: ${bin} ${args.join(' ')}`)
      }
    }

    const snap = await collectLiveMonitorSnapshot({
      focusedWorkspaceId: 'repo-focus::/workspace/focused-app',
      pinnedWorkspaceId: 'repo-pin::/workspace/zzzz-pinned-project',
      stages,
      locale: 'en',
      runner,
      orcaBin: 'orca',
      nowMs: now,
      stageRunsDir: runsDir
    })

    assert.equal(snap.workspaces.length, 40)
    assert.equal(snap.focusedWorkspaceId, 'repo-focus::/workspace/focused-app')
    assert.equal(snap.pinnedWorkspaceId, 'repo-pin::/workspace/zzzz-pinned-project')
    // Pinned idle workspace is ranked right after focused and survives slice(0, 40)
    assert.equal(snap.workspaces[0]?.worktreeId, 'repo-focus::/workspace/focused-app')
    assert.equal(snap.workspaces[1]?.worktreeId, 'repo-pin::/workspace/zzzz-pinned-project')

    const parentA = snap.workspaces.find((w) => w.worktreeId === 'repo-parent::/workspace/parent-a')
    assert.ok(parentA)
    assert.equal(parentA.parentWorktreeId, null)
    assert.equal(parentA.activeAgentCount, 1) // disp_c1_shared counted once on parent
    assert.equal(parentA.childActiveCount, 3) // c2 dispatch (+1) + c3 unlinked agent (+1) + c4 stageRun (+1); c1 NOT double-counted

    const c1 = snap.workspaces.find((w) => w.worktreeId === 'repo-parent::/workspace/parent-a/c1')
    const c2 = snap.workspaces.find((w) => w.worktreeId === 'repo-c2::/workspace/parent-a/c2')
    const c3 = snap.workspaces.find((w) => w.worktreeId === 'repo-parent::/workspace/parent-a/c3')
    assert.equal(c1?.parentWorktreeId, 'repo-parent::/workspace/parent-a')
    assert.equal(c2?.parentWorktreeId, 'repo-parent::/workspace/parent-a')
    assert.equal(c3?.parentWorktreeId, 'repo-parent::/workspace/parent-a')

    // Byte-budget protection tests for pinnedWorkspaceId
    const makeRichWorkspace = (
      id: string,
      isFocused: boolean,
      snippetPadLen: number
    ): LiveMonitorSnapshot['workspaces'][number] => ({
      worktreeId: id,
      repo: id,
      displayName: id,
      path: `/workspace/${id}`,
      branch: 'main',
      status: 'working',
      isFocused,
      workspaceKind: 'worktree',
      parentWorktreeId: null,
      agents: [
        {
          paneKey: `pane-${id}`,
          orcaSessionId: `sess-${id}`,
          agentType: 'antigravity',
          state: 'working',
          conversationName: `Chat ${id}`,
          promptSnippet: `Prompt ${'p'.repeat(snippetPadLen)}`,
          toolName: 'patch',
          toolInputSnippet: `Tool ${'t'.repeat(snippetPadLen)}`,
          lastMessageSnippet: `Message ${'m'.repeat(snippetPadLen)}`,
          stateStartedAt: now - 10_000,
          updatedAt: now - 2_000,
          elapsedMs: 10_000,
          idleMs: 2_000,
          stallLevel: 'none',
          stageAssessment: { stage: 'build', confidence: 'exact', reason: 'exact' },
          isChild: false,
          childrenCount: 0
        }
      ],
      dispatches: [
        {
          dispatchId: `disp-${id}`,
          taskId: `task-${id}`,
          runId: null,
          workspace: id,
          workspaceRepo: id,
          state: 'ready',
          stage: 'input_accepted',
          liveness: 'live',
          waitingOnHuman: null,
          model: 'antigravity/gemini-2.5-pro',
          effort: 'high',
          modelSource: 'runtime',
          verdict: null,
          subjectSnippet: `Subject ${'s'.repeat(snippetPadLen)}`,
          progressSnippet: `Progress ${'g'.repeat(snippetPadLen)}`,
          from: null,
          followUpOf: null,
          stageAssessment: { stage: 'build', confidence: 'exact', reason: 'exact' }
        }
      ],
      activeStageAssessment: { stage: 'build', confidence: 'exact', reason: 'exact' },
      activeAgentCount: 1,
      stalledCount: 0,
      waitingCount: 0,
      latestVerdict: null
    })

    // Normal oversize: non-protected workspaces blow past budget, pinned + focused keep 100% of snippets/agents/dispatches
    const normalOversizeSnap: LiveMonitorSnapshot = {
      generatedAt: now,
      focusedWorkspaceId: 'ws-focused',
      focusedDisplayName: 'ws-focused',
      pinnedWorkspaceId: 'ws-pinned',
      cliAvailable: true,
      unavailableReason: null,
      workspaces: [
        makeRichWorkspace('ws-focused', true, 120),
        makeRichWorkspace('ws-pinned', false, 120),
        ...Array.from({ length: 12 }, (_, idx) => makeRichWorkspace(`ws-other-${idx}`, false, 600))
      ],
      hermesProcesses: [],
      statusBarText: 'ws-focused · 2.Build',
      statusBarTone: 'accent',
      statusBarTooltip: 'ws-focused'
    }
    const normalBudget = 8 * 1024
    assert.ok(Buffer.byteLength(JSON.stringify(normalOversizeSnap), 'utf8') > normalBudget)
    const normalTrimmed = enforceSnapshotByteBudget(normalOversizeSnap, normalBudget)
    assert.ok(Buffer.byteLength(JSON.stringify(normalTrimmed), 'utf8') <= normalBudget)
    const keptPinned = normalTrimmed.workspaces.find((w) => w.worktreeId === 'ws-pinned')
    const keptFocused = normalTrimmed.workspaces.find((w) => w.worktreeId === 'ws-focused')
    assert.ok(keptPinned)
    assert.ok(keptFocused)
    assert.ok(keptPinned.agents[0]?.toolInputSnippet?.startsWith('Tool ttt'))
    assert.ok(keptPinned.agents[0]?.promptSnippet?.startsWith('Prompt ppp'))
    assert.ok(keptPinned.agents[0]?.lastMessageSnippet?.startsWith('Message mmm'))
    assert.ok(keptPinned.dispatches[0]?.subjectSnippet?.startsWith('Subject sss'))
    assert.ok(keptPinned.dispatches[0]?.progressSnippet?.startsWith('Progress ggg'))
    assert.ok(keptFocused.agents[0]?.toolInputSnippet?.startsWith('Tool ttt'))

    // Extreme Pass-4 (a): focused + pinned alone exceed budget -> pinned trimmed BEFORE focused, focused stays intact
    const pass4PinFirstSnap: LiveMonitorSnapshot = {
      ...normalOversizeSnap,
      workspaces: [
        makeRichWorkspace('ws-focused', true, 150),
        makeRichWorkspace('ws-pinned', false, 1200)
      ]
    }
    const pass4PinFirstBudget = 5 * 1024
    assert.ok(Buffer.byteLength(JSON.stringify(pass4PinFirstSnap), 'utf8') > pass4PinFirstBudget)
    const pass4PinFirstOut = enforceSnapshotByteBudget(pass4PinFirstSnap, pass4PinFirstBudget)
    assert.ok(Buffer.byteLength(JSON.stringify(pass4PinFirstOut), 'utf8') <= pass4PinFirstBudget)
    const p4Focused = pass4PinFirstOut.workspaces.find((w) => w.worktreeId === 'ws-focused')
    const p4Pinned = pass4PinFirstOut.workspaces.find((w) => w.worktreeId === 'ws-pinned')
    assert.ok(p4Focused)
    assert.ok(p4Pinned)
    assert.ok(p4Focused.agents[0]?.toolInputSnippet?.startsWith('Tool ttt'))
    assert.equal(p4Pinned.agents[0]?.toolInputSnippet ?? null, null)

    // Extreme Pass-4 (b): both focused and pinned huge -> hard <= maxBytes invariant ALWAYS holds
    const pass4ExtremeSnap: LiveMonitorSnapshot = {
      ...normalOversizeSnap,
      workspaces: [
        makeRichWorkspace('ws-focused', true, 4000),
        makeRichWorkspace('ws-pinned', false, 4000)
      ]
    }
    const pass4ExtremeBudget = 2 * 1024
    const pass4ExtremeOut = enforceSnapshotByteBudget(pass4ExtremeSnap, pass4ExtremeBudget)
    assert.ok(Buffer.byteLength(JSON.stringify(pass4ExtremeOut), 'utf8') <= pass4ExtremeBudget)
    assert.equal(pass4ExtremeOut.workspaces.some((w) => w.isFocused), true)
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('pickActiveStageDispatchRun ignores settled dispatches, dead PIDs, and unknown statuses', () => {
  const now = 1_800_300_000_000
  const baseRun: StageDispatchRunRecord = {
    runId: 'run-settled',
    stage: 'review',
    repo: '/workspace/junyao-nas-site',
    pid: 19476,
    status: 'running',
    startedAt: now - 120_000,
    updatedAt: now - 60_000,
    current: { index: 1, model: 'antigravity/claude-opus-5-5', dispatchId: 'ctx_4bb89b34e566' }
  }

  // 1) Settled dispatch must NOT be reported active even if PID is alive
  assert.equal(
    pickActiveStageDispatchRun(
      [baseRun],
      {
        repo: 'junyao-nas-site',
        displayName: 'main',
        path: '/workspace/junyao-nas-site',
        dispatchIds: ['ctx_4bb89b34e566'],
        settledDispatchIds: new Set(['ctx_4bb89b34e566']),
        isPidAlive: () => true
      },
      now
    ),
    null
  )

  // 2) Live dispatch IS still reported active even if launcher PID already exited
  assert.equal(
    pickActiveStageDispatchRun(
      [baseRun],
      {
        repo: 'junyao-nas-site',
        displayName: 'main',
        path: '/workspace/junyao-nas-site',
        dispatchIds: ['ctx_4bb89b34e566'],
        liveDispatchIds: new Set(['ctx_4bb89b34e566']),
        isPidAlive: () => false
      },
      now
    )?.runId,
    'run-settled'
  )

  // 3) Run without dispatchId and dead PID must NOT be reported active
  const deadNoDispatchRun: StageDispatchRunRecord = {
    runId: 'run-dead-nodisp',
    stage: 'plan',
    repo: '/workspace/orca-model-router',
    pid: 17903,
    status: 'running',
    startedAt: now - 120_000,
    updatedAt: now - 60_000,
    current: { index: 1, model: 'opencode/workbuddy/cn:glm-5.4', dispatchId: null }
  }
  assert.equal(
    pickActiveStageDispatchRun(
      [deadNoDispatchRun],
      {
        repo: 'orca-model-router',
        displayName: 'main',
        path: '/workspace/orca-model-router',
        isPidAlive: () => false
      },
      now
    ),
    null
  )
  assert.equal(
    pickActiveStageDispatchRun(
      [deadNoDispatchRun],
      {
        repo: 'orca-model-router',
        displayName: 'main',
        path: '/workspace/orca-model-router',
        isPidAlive: () => true
      },
      now
    )?.runId,
    'run-dead-nodisp'
  )

  // 4) loadStageDispatchRuns parses pid and ignores unrecognized terminal statuses
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-stale-runs-'))
  try {
    fs.writeFileSync(
      path.join(runsDir, 'running.json'),
      JSON.stringify({
        runId: 'r-pid',
        stage: 'plan',
        repo: '/workspace/demo',
        pid: 42424,
        status: 'running',
        startedAt: now - 5_000,
        updatedAt: now - 1_000
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(runsDir, 'unknown.json'),
      JSON.stringify({
        runId: 'r-unknown',
        stage: 'plan',
        repo: '/workspace/demo',
        pid: 42425,
        status: 'cancelled',
        startedAt: now - 5_000,
        updatedAt: now - 1_000
      }),
      'utf8'
    )
    const loaded = loadStageDispatchRuns(now, runsDir)
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]?.runId, 'r-pid')
    assert.equal(loaded[0]?.pid, 42424)
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('parseOrcaDbTimestampMs and loadOrcaTaskTimings compute single-run project and dispatch durations', async () => {
  // 1) Timestamp normalization (SQLite UTC without Z, ISO-8601, epoch ms, invalid)
  assert.equal(
    parseOrcaDbTimestampMs('2026-12-25 12:00:00'),
    Date.parse('2026-12-25T12:00:00Z')
  )
  assert.equal(
    parseOrcaDbTimestampMs('2026-12-25T12:05:30.500Z'),
    Date.parse('2026-12-25T12:05:30.500Z')
  )
  assert.equal(parseOrcaDbTimestampMs(1_800_000_000_123), 1_800_000_000_123)
  assert.equal(parseOrcaDbTimestampMs(''), null)
  assert.equal(parseOrcaDbTimestampMs('not-a-date'), null)
  assert.equal(parseOrcaDbTimestampMs(-10), null)

  // 2) Read-only SQLite lookup + collector single-run aggregation
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-timings-'))
  const dbPath = path.join(tmpDir, 'orchestration.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        task_title TEXT,
        display_name TEXT,
        created_at TEXT,
        completed_at TEXT
      );
      INSERT INTO tasks (id, task_title, display_name, created_at, completed_at) VALUES
        ('task_done_1', 'Build backend', 'Build backend', '2026-12-25 12:00:00', '2026-12-25T12:02:00.000Z'),
        ('task_done_2', 'Review backend', 'Review backend', '2026-12-25 12:01:30', '2026-12-25T12:04:15.000Z'),
        ('task_old_run', 'Old task', 'Old task', '2026-12-24 08:00:00', '2026-12-24T08:10:00.000Z');
    `)
    db.close()

    clearLiveCollectorCache()
    const timingMap = await loadOrcaTaskTimings(dbPath, ['task_done_1', 'task_done_2'])
    assert.equal(timingMap.get('task_done_1')?.startedAt, Date.parse('2026-12-25T12:00:00Z'))
    assert.equal(timingMap.get('task_done_1')?.completedAt, Date.parse('2026-12-25T12:02:00.000Z'))

    const nowMs = Date.parse('2026-12-25T12:10:00.000Z')
    const runner: LiveCommandRunner = {
      async exec(_bin, args) {
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktrees: [
                  {
                    worktreeId: 'repo-a::/tmp/repo-a',
                    repoId: 'repo-a',
                    repo: 'repo-a',
                    displayName: 'main',
                    path: '/tmp/repo-a',
                    branch: 'main',
                    status: 'idle',
                    isActive: true,
                    isMainWorktree: true,
                    agents: []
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
                    dispatchId: 'ctx_1',
                    taskId: 'task_done_1',
                    runId: 'run_latest',
                    state: 'succeeded',
                    liveness: 'exited',
                    workspace: 'repo-a::/tmp/repo-a'
                  },
                  {
                    dispatchId: 'ctx_2',
                    taskId: 'task_done_2',
                    runId: 'run_latest',
                    state: 'succeeded',
                    liveness: 'exited',
                    workspace: 'repo-a::/tmp/repo-a'
                  },
                  {
                    dispatchId: 'ctx_old',
                    taskId: 'task_old_run',
                    runId: 'run_old',
                    state: 'succeeded',
                    liveness: 'exited',
                    workspace: 'repo-a::/tmp/repo-a'
                  }
                ]
              }
            })
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
        }
        return { stdout: '' }
      }
    }

    const snap = await collectLiveMonitorSnapshot({
      runner,
      orcaBin: 'orca',
      nowMs,
      stages: makeSampleStages('en'),
      locale: 'en',
      orcaOrchestrationDbPath: dbPath
    })
    const ws = snap.workspaces.find((w) => w.worktreeId === 'repo-a::/tmp/repo-a')
    assert.ok(ws)
    // Single-run duration for run_latest = 12:04:15 - 12:00:00 = 255_000 ms (4m 15s), NOT including run_old!
    assert.equal(ws.isRunActive, false)
    assert.equal(ws.runStartedAt, Date.parse('2026-12-25T12:00:00Z'))
    assert.equal(ws.runCompletedAt, Date.parse('2026-12-25T12:04:15.000Z'))
    assert.equal(ws.totalDurationMs, 255_000)

    const d1 = ws.dispatches.find((d) => d.dispatchId === 'ctx_1')
    const d2 = ws.dispatches.find((d) => d.dispatchId === 'ctx_2')
    assert.equal(d1?.durationMs, 120_000)
    assert.equal(d2?.durationMs, 165_000)

    // 3) Active stage-dispatch WITHOUT dispatchId must NOT pull in an unrelated older live dispatch's start time
    const stageRunsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-stage-dur-'))
    const prevStageRunsEnv = process.env.MODEL_ROUTER_STAGE_RUNS_DIR
    const liveDbPath = path.join(stageRunsDir, 'orchestration.db')
    const liveDb = new DatabaseSync(liveDbPath)
    try {
      liveDb.exec(`
        CREATE TABLE tasks (id TEXT PRIMARY KEY, task_title TEXT, display_name TEXT, created_at TEXT, completed_at TEXT);
        INSERT INTO tasks (id, task_title, display_name, created_at, completed_at) VALUES
          ('task_live_old', 'Earlier live run', 'Earlier live run', '2026-12-25 09:00:00', NULL);
      `)
      liveDb.close()
      const stageStartMs = Date.parse('2026-12-25T10:00:00.000Z')
      const stageNowMs = Date.parse('2026-12-25T10:05:00.000Z')
      fs.writeFileSync(
        path.join(stageRunsDir, 'stage-nodisp.json'),
        JSON.stringify({
          runId: 'stage-nodisp-1',
          stage: 'plan',
          repo: '/tmp/repo-b',
          status: 'running',
          startedAt: stageStartMs,
          updatedAt: stageNowMs - 5_000,
          current: { index: 1, model: 'opencode/workbuddy/cn:glm-5.4', dispatchId: null }
        }),
        'utf8'
      )
      process.env.MODEL_ROUTER_STAGE_RUNS_DIR = stageRunsDir
      clearLiveCollectorCache()
      const snap2 = await collectLiveMonitorSnapshot({
        runner: {
          async exec(_bin, args) {
            if (args[0] === 'worktree' && args[1] === 'ps') {
              return {
                stdout: JSON.stringify({
                  ok: true,
                  result: {
                    worktrees: [
                      {
                        worktreeId: 'repo-b::/tmp/repo-b',
                        repoId: 'repo-b',
                        repo: 'repo-b',
                        displayName: 'main',
                        path: '/tmp/repo-b',
                        branch: 'main',
                        status: 'idle',
                        isActive: true,
                        isMainWorktree: true,
                        agents: []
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
                        dispatchId: 'ctx_live_old',
                        taskId: 'task_live_old',
                        runId: 'run_other',
                        state: 'running',
                        liveness: 'live',
                        workspace: 'repo-b::/tmp/repo-b'
                      }
                    ]
                  }
                })
              }
            }
            if (args[0] === 'orchestration' && args[1] === 'inbox') {
              return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
            }
            return { stdout: '' }
          }
        },
        orcaBin: 'orca',
        nowMs: stageNowMs,
        stages: makeSampleStages('en'),
        locale: 'en',
        stageRunsDir,
        orcaOrchestrationDbPath: liveDbPath
      })
      const wsB = snap2.workspaces.find((w) => w.worktreeId === 'repo-b::/tmp/repo-b')
      assert.ok(wsB)
      assert.equal(wsB.isRunActive, true)
      assert.equal(wsB.runStartedAt, stageStartMs)
      assert.equal(wsB.totalDurationMs, 300_000) // 5m, NOT 65m
    } finally {
      if (prevStageRunsEnv === undefined) {
        delete process.env.MODEL_ROUTER_STAGE_RUNS_DIR
      } else {
        process.env.MODEL_ROUTER_STAGE_RUNS_DIR = prevStageRunsEnv
      }
      try {
        liveDb.close()
      } catch {
        // already closed
      }
      fs.rmSync(stageRunsDir, { recursive: true, force: true })
    }
  } finally {
    try {
      db.close()
    } catch {
      // already closed
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
    clearLiveCollectorCache()
  }
})

test('trackAgentTurnDuration records working->waiting->done turn duration and updates on next turn', () => {
  clearLiveCollectorCache()
  try {
    const key = 'sess:turn-test-1'
    const t0 = 1_800_600_000_000
    // Initial done with no observed working start -> null
    assert.equal(trackAgentTurnDuration(key, 'done', t0, t0 + 1_000), null)
    // Turn 1 starts
    assert.equal(trackAgentTurnDuration(key, 'working', t0 + 10_000, t0 + 12_000), null)
    // Waiting keeps start
    assert.equal(trackAgentTurnDuration(key, 'waiting', t0 + 40_000, t0 + 42_000), null)
    // Turn 1 finishes at t0 + 95_000 -> 85_000 ms (1m 25s)
    assert.equal(trackAgentTurnDuration(key, 'done', t0 + 95_000, t0 + 96_000), 85_000)
    // Subsequent done polls preserve frozen 85_000 ms (do NOT reset to idle time)
    assert.equal(trackAgentTurnDuration(key, 'done', t0 + 95_000, t0 + 500_000), 85_000)
    // Turn 2 starts and finishes in 30_000 ms
    assert.equal(trackAgentTurnDuration(key, 'working', t0 + 600_000, t0 + 601_000), 85_000)
    assert.equal(trackAgentTurnDuration(key, 'done', t0 + 630_000, t0 + 631_000), 30_000)
  } finally {
    clearLiveCollectorCache()
  }
})

test('trackWorkspaceWorkflowDuration bridges multi-phase idle gaps and freezes at lastBusyAt', () => {
  clearLiveCollectorCache()
  try {
    const ws = 'repo::/tmp/venus'
    const t0 = 1_800_800_000_000
    // Never seen busy -> null
    assert.equal(trackWorkspaceWorkflowDuration(ws, false, t0), null)
    // Phase 1 busy for 60s
    const p1Start = trackWorkspaceWorkflowDuration(ws, true, t0)
    assert.equal(p1Start?.isRunActive, true)
    assert.equal(p1Start?.totalDurationMs, 0)
    const p1Mid = trackWorkspaceWorkflowDuration(ws, true, t0 + 60_000)
    assert.equal(p1Mid?.totalDurationMs, 60_000)
    // Short 15s idle gap between Phase 1 and Phase 2 (< 30s grace) -> SAME timer, stays active!
    const gap = trackWorkspaceWorkflowDuration(ws, false, t0 + 75_000)
    assert.equal(gap?.isRunActive, true)
    assert.equal(gap?.runStartedAt, t0)
    assert.equal(gap?.totalDurationMs, 75_000)
    // Phase 2 resumes and finishes at t0 + 180_000 (total 3m)
    const p2 = trackWorkspaceWorkflowDuration(ws, true, t0 + 80_000)
    assert.equal(p2?.runStartedAt, t0)
    assert.equal(p2?.totalDurationMs, 80_000)
    trackWorkspaceWorkflowDuration(ws, true, t0 + 180_000)
    // Truly idle past 30s grace window -> freezes at lastBusyAt (180_000 ms, NO 30s padding!)
    const frozen = trackWorkspaceWorkflowDuration(ws, false, t0 + 210_000)
    assert.equal(frozen?.isRunActive, false)
    assert.equal(frozen?.runCompletedAt, t0 + 180_000)
    assert.equal(frozen?.totalDurationMs, 180_000)
    // Further idle polls stay frozen at 180_000 ms
    const frozenLater = trackWorkspaceWorkflowDuration(ws, false, t0 + 600_000)
    assert.equal(frozenLater?.isRunActive, false)
    assert.equal(frozenLater?.totalDurationMs, 180_000)

    // 513+ never-busy idle workspaces must NOT evict an active workflow entry
    const busyWs = 'repo::/tmp/busy-parent'
    trackWorkspaceWorkflowDuration(busyWs, true, t0 + 1_000_000)
    for (let i = 0; i < 600; i++) {
      assert.equal(trackWorkspaceWorkflowDuration(`idle::/tmp/ws-${i}`, false, t0 + 1_010_000), null)
    }
    const stillActive = trackWorkspaceWorkflowDuration(busyWs, false, t0 + 1_015_000)
    assert.equal(stillActive?.isRunActive, true)
    assert.equal(stillActive?.runStartedAt, t0 + 1_000_000)
    assert.equal(stillActive?.totalDurationMs, 15_000)
  } finally {
    clearLiveCollectorCache()
  }
})
