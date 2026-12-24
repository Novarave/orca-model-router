// Worker runtime, RPC handlers, commands, epoch isolation, and external file watcher tests.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveMonitorSnapshot } from './live/types'
import {
  MANAGED_BLOCK_KNOWN_HEADER_EN,
  MANAGED_BLOCK_KNOWN_HEADER_ZH,
  MANAGED_BLOCK_START,
  clearAccountQuotaCache,
  clearCliModelsCache,
  setAccountQuotaRunnerForTest,
  setCliModelsRunnerForTest,
  setHermesCliRunnerForTest
} from './storage-sync'
import { setCodexUsageRunnerForTest } from './storage/probes-accounts'
import { createEmptyConfig, type RouterSnapshot } from './types'
import * as worker from './worker'
import {
  canRunLiveFocusCli,
  computeIdleSnapshotKey,
  createLiveMonitorController,
  getLiveStagesDiskReadCountForTest,
  readCurrentStagesAndLocale,
  resetLiveStagesCacheForTest,
  setLiveFocusCliRunnerForTest,
  setLiveNowForTest,
  snapshotHasActiveWork
} from './worker/live-service'
import { beginActivation, deactivateRuntime } from './worker/runtime'

function createIsolatedEnv(): { homeDir: string; cleanup: () => void } {
  const prevHome = process.env.ORCA_MODEL_ROUTER_HOME
  const prevSkip = process.env.ORCA_MODEL_ROUTER_SKIP_CLI
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-router-worker-'))
  process.env.ORCA_MODEL_ROUTER_HOME = homeDir
  process.env.ORCA_MODEL_ROUTER_SKIP_CLI = '1'
  clearCliModelsCache()

  return {
    homeDir,
    cleanup: () => {
      worker.setOpenPanelRunner(null)
      worker.setWatcherFactoryForTest(null)
      worker.setDiagnosticsCollectorForTest(null)
      worker.setLiveCommandRunnerForTest(null)
      setLiveFocusCliRunnerForTest(null)
      resetLiveStagesCacheForTest()
      setLiveNowForTest(null)
      setAccountQuotaRunnerForTest(null)
      setCodexUsageRunnerForTest(null)
      setCliModelsRunnerForTest(null)
      setHermesCliRunnerForTest(null)
      clearAccountQuotaCache()
      clearCliModelsCache()
      if (prevHome === undefined) {
        delete process.env.ORCA_MODEL_ROUTER_HOME
      } else {
        process.env.ORCA_MODEL_ROUTER_HOME = prevHome
      }
      if (prevSkip === undefined) {
        delete process.env.ORCA_MODEL_ROUTER_SKIP_CLI
      } else {
        process.env.ORCA_MODEL_ROUTER_SKIP_CLI = prevSkip
      }
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  }
}

test('blank routing.get performs zero disk writes and reports uninitialized empty config', async () => {
  const env = createIsolatedEnv()
  try {
    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    try {
      const snap = await mounted.request('routing.get')
      assert.equal(snap.config.schemaVersion, 3)
      assert.equal(snap.config.locale, 'en')
      assert.equal(snap.diagnostics.syncState, 'uninitialized')
      assert.equal(snap.diagnostics.hermesDetected, false)
      assert.equal(snap.config.stages.plan.models.length, 0)
      assert.equal(snap.config.stages.build.models.length, 0)
      assert.equal(snap.config.stages.review.models.length, 0)
      assert.equal(snap.config.stages.ops.models.length, 0)
      assert.equal(fs.existsSync(path.join(env.homeDir, '.orca', 'model-routing.json')), false)
    } finally {
      await mounted.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('partial-stage routing.save, bilingual switch, routing.reset to blank, and removeManagedBlocks work end-to-end', async () => {
  const env = createIsolatedEnv()
  try {
    const geminiDir = path.join(env.homeDir, '.gemini')
    fs.mkdirSync(geminiDir, { recursive: true })
    const geminiPath = path.join(geminiDir, 'GEMINI.md')
    fs.writeFileSync(geminiPath, '# Existing Rules\n')

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    try {
      const initial = await mounted.request('routing.get')
      assert.equal(initial.diagnostics.syncState, 'uninitialized')

      // Save partial config (only Build & Review populated; Plan & Ops left empty!)
      const savedEn = await mounted.request('routing.save', {
        locale: 'en',
        syncGlobalRules: true,
        stages: {
          plan: { strategy: 'primary_fallback', models: [], note: '' },
          build: {
            strategy: 'primary_fallback',
            models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'high' }],
            note: 'Primary coder'
          },
          review: {
            strategy: 'risk_tiered',
            models: [{ model: 'codex/gpt-5', effort: 'high' }],
            note: ''
          },
          ops: { strategy: 'primary_fallback', models: [], note: '' }
        },
        expectedUpdatedAt: null
      })

      assert.equal(savedEn.diagnostics.syncState, 'synced_global')
      assert.equal(savedEn.config.locale, 'en')
      assert.equal(savedEn.config.stages.plan.models.length, 0)
      assert.equal(savedEn.config.stages.build.models.length, 1)
      assert.ok(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_KNOWN_HEADER_EN))

      // Switch to ZH and save with dual optimistic lock
      const savedZh = await mounted.request('routing.save', {
        locale: 'zh',
        syncGlobalRules: true,
        stages: savedEn.config.stages,
        expectedUpdatedAt: savedEn.config.updatedAt,
        expectedSha256: savedEn.diagnostics.configSha256 ?? undefined
      })

      assert.equal(savedZh.config.locale, 'zh')
      assert.ok(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_KNOWN_HEADER_ZH))

      // Reset to blank while preserving locale=zh
      const resetSnap = await mounted.request('routing.reset', {
        expectedUpdatedAt: savedZh.config.updatedAt,
        expectedSha256: savedZh.diagnostics.configSha256 ?? undefined
      })
      assert.equal(resetSnap.config.locale, 'zh')
      assert.equal(resetSnap.config.stages.build.models.length, 0)
      assert.equal(resetSnap.config.stages.review.models.length, 0)

      // Remove managed blocks with disableSync=true
      const removalRes = await mounted.request('routing.removeManagedBlocks', {
        disableSync: true,
        expectedUpdatedAt: resetSnap.config.updatedAt,
        expectedSha256: resetSnap.diagnostics.configSha256 ?? undefined
      })

      assert.equal(removalRes.outcome.ok, true)
      assert.equal(removalRes.outcome.removedCount, 1)
      assert.equal(removalRes.snapshot.config.syncGlobalRules, false)
      assert.equal(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_START), false)
      assert.ok(fs.readFileSync(geminiPath, 'utf8').includes('# Existing Rules'))
    } finally {
      await mounted.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('worker restart produces strictly monotonic hybrid revisions and fresh workerInstanceId', async () => {
  const env = createIsolatedEnv()
  try {
    const host1 = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const m1 = await mountWorker(worker, { host: host1 })
    const snap1 = await m1.request('routing.get')
    await m1.deactivate()

    const host2 = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const m2 = await mountWorker(worker, { host: host2 })
    try {
      const snap2 = await m2.request('routing.get')
      assert.ok(snap2.revision > snap1.revision)
      assert.ok(snap1.workerInstanceId && snap2.workerInstanceId)
      assert.notEqual(snap1.workerInstanceId, snap2.workerInstanceId)
    } finally {
      await m2.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('deactivate drains gracefully and rejects stale epoch mutations before touching disk', async () => {
  const env = createIsolatedEnv()
  try {
    let releaseCli!: () => void
    const cliGate = new Promise<string>((resolve) => {
      releaseCli = () => resolve('[]')
    })
    setCliModelsRunnerForTest(() => cliGate)

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })

    const pendingSave = mounted.request('routing.save', {
      locale: 'en',
      syncGlobalRules: false,
      stages: createEmptyConfig('en').stages,
      expectedUpdatedAt: null
    })

    await new Promise((r) => setTimeout(r, 20))
    const deactivatePromise = mounted.deactivate()
    releaseCli()

    await assert.rejects(() => pendingSave)
    await deactivatePromise

    assert.equal(fs.existsSync(path.join(env.homeDir, '.orca', 'model-routing.json')), false)
  } finally {
    env.cleanup()
  }
})

test('external file watcher suppresses self-writes and broadcasts debounced external edits', async () => {
  const env = createIsolatedEnv()
  try {
    const orcaDir = path.join(env.homeDir, '.orca')
    fs.mkdirSync(orcaDir, { recursive: true })

    const listeners = new Map<string, worker.FsWatcherListener>()
    worker.setWatcherFactoryForTest(
      (dirPath, _opts, listener) => {
        listeners.set(dirPath, listener)
        return { close: () => listeners.delete(dirPath) }
      },
      { debounceMs: 25, maxWaitMs: 60, minIntervalMs: 20, reconcileIntervalMs: 60_000 }
    )

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    try {
      const saved = await mounted.request('routing.save', {
        locale: 'en',
        syncGlobalRules: false,
        stages: createEmptyConfig('en').stages,
        expectedUpdatedAt: null
      })

      const postsAfterSave = mounted.posts.filter((p) => p.event === 'routing.updated').length
      const realOrcaDir = fs.realpathSync(orcaDir)
      const listener = listeners.get(realOrcaDir)
      assert.ok(listener, 'Expected watcher attached to ~/.orca')

      // Echo of our own save must be suppressed by (realPath, sha256)
      listener!('change', 'model-routing.json')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(
        mounted.posts.filter((p) => p.event === 'routing.updated').length,
        postsAfterSave
      )

      // Real external edit triggers a read-only external_change broadcast
      const extCfg = {
        ...saved.config,
        locale: 'zh',
        updatedAt: saved.config.updatedAt + 100
      }
      fs.writeFileSync(path.join(orcaDir, 'model-routing.json'), JSON.stringify(extCfg, null, 2))
      listener!('change', 'model-routing.json')
      await new Promise((r) => setTimeout(r, 120))

      const updatedPosts = mounted.posts.filter((p) => p.event === 'routing.updated')
      assert.ok(updatedPosts.length > postsAfterSave)
      const latest = updatedPosts[updatedPosts.length - 1]!.payload as RouterSnapshot
      assert.equal(latest.trigger, 'external_change')
      assert.equal(latest.config.locale, 'zh')
    } finally {
      await mounted.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('commands openPanel, syncNow, and removeManagedBlocks execute cleanly', async () => {
  const env = createIsolatedEnv()
  try {
    const openCalls: string[][] = []
    worker.setOpenPanelRunner(async (_bin, args) => {
      openCalls.push([...args])
    })

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    try {
      const openResult = await mounted.command('model-router.openPanel')
      assert.equal(openResult, worker.OPEN_PANEL_SUCCESS_MSG)
      assert.equal(openCalls.length, 1)
      assert.ok(openCalls[0]!.includes('novarave.model-router'))

      const syncResult = await mounted.command('model-router.syncNow')
      assert.ok(typeof syncResult === 'string' && syncResult.length > 0)

      const removeResult = await mounted.command('model-router.removeManagedBlocks')
      assert.ok(typeof removeResult === 'string' && removeResult.length > 0)
    } finally {
      await mounted.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('P1-2: deactivate aborts removeManagedBlocks RPC and command before modifying rule files', async () => {
  const env = createIsolatedEnv()
  try {
    const geminiDir = path.join(env.homeDir, '.gemini')
    fs.mkdirSync(geminiDir, { recursive: true })
    const geminiPath = path.join(geminiDir, 'GEMINI.md')

    // First write a valid config + managed block so GEMINI.md has a real block
    const hostInit = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mInit = await mountWorker(worker, { host: hostInit })
    await mInit.request('routing.save', {
      locale: 'en',
      syncGlobalRules: true,
      stages: createEmptyConfig('en').stages,
      expectedUpdatedAt: null
    })
    await mInit.deactivate()
    assert.ok(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_START))

    // Test 1: routing.removeManagedBlocks({ disableSync: false }) suspended inside CLI discovery -> deactivated
    let releaseCli1!: () => void
    setCliModelsRunnerForTest(() => new Promise<string>((r) => { releaseCli1 = () => r('[]') }))
    const m1 = await mountWorker(worker, { host: mockHost({ capabilities: ['storage:own', 'notifications:show'] }) })
    const pendingRpc = m1.request('routing.removeManagedBlocks', { disableSync: false })
    await new Promise((r) => setTimeout(r, 20))
    const d1 = m1.deactivate()
    releaseCli1()
    await assert.rejects(() => pendingRpc)
    await d1
    assert.ok(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_START))

    // Test 2: model-router.removeManagedBlocks command suspended inside CLI discovery -> deactivated
    let releaseCli2!: () => void
    setCliModelsRunnerForTest(() => new Promise<string>((r) => { releaseCli2 = () => r('[]') }))
    const m2 = await mountWorker(worker, { host: mockHost({ capabilities: ['storage:own', 'notifications:show'] }) })
    const pendingCmd = m2.command('model-router.removeManagedBlocks')
    await new Promise((r) => setTimeout(r, 20))
    const d2 = m2.deactivate()
    releaseCli2()
    await assert.rejects(() => pendingCmd)
    await d2
    assert.ok(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_START))
  } finally {
    env.cleanup()
  }
})

test('P1-3: removeManagedBlocks with expectedSha256=null rejects when disk recovered (even with same updatedAt) and cleans when still corrupted', async () => {
  const env = createIsolatedEnv()
  try {
    const geminiDir = path.join(env.homeDir, '.gemini')
    fs.mkdirSync(geminiDir, { recursive: true })
    const geminiPath = path.join(geminiDir, 'GEMINI.md')

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    try {
      const saved = await mounted.request('routing.save', {
        locale: 'en',
        syncGlobalRules: true,
        stages: createEmptyConfig('en').stages,
        expectedUpdatedAt: null
      })
      assert.ok(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_START))

      // Case A: Disk recovered to valid JSON (same updatedAt) while caller sends corrupted-baseline { expectedSha256: null } -> MUST reject with conflict before touching GEMINI.md!
      await assert.rejects(
        () =>
          mounted.request('routing.removeManagedBlocks', {
            disableSync: true,
            expectedSha256: null
          }),
        (err: unknown) =>
          typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'conflict'
      )
      assert.ok(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_START))

      // Case B: Disk is actually corrupted -> { expectedSha256: null } cleans GEMINI.md without modifying corrupted JSON
      const jsonPath = path.join(env.homeDir, '.orca', 'model-routing.json')
      fs.writeFileSync(jsonPath, '{corrupted')
      const cleaned = await mounted.request('routing.removeManagedBlocks', {
        disableSync: true,
        expectedSha256: null
      })
      assert.equal(cleaned.outcome.ok, true)
      assert.equal(cleaned.outcome.removedCount, 1)
      assert.equal(fs.readFileSync(geminiPath, 'utf8').includes(MANAGED_BLOCK_START), false)
      assert.equal(fs.readFileSync(jsonPath, 'utf8'), '{corrupted')
      assert.equal(saved.config.syncGlobalRules, true)
    } finally {
      await mounted.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('v2.4.0 worker OpenCode integration: accepts native efforts on empty CLI efforts[], surfaces openCodeProviders, and syncs OpenCode AGENTS.md', async () => {
  const env = createIsolatedEnv()
  try {
    const ocDir = path.join(env.homeDir, '.config', 'opencode')
    fs.mkdirSync(ocDir, { recursive: true })
    const ocAgentsPath = path.join(ocDir, 'AGENTS.md')
    fs.writeFileSync(ocAgentsPath, '# User OpenCode Policy\n', 'utf8')

    setCliModelsRunnerForTest(async () =>
      JSON.stringify({
        ok: true,
        result: [
          {
            agent: 'opencode',
            models: [
              { id: 'opencode/big-pickle', efforts: [] },
              { id: 'relay-a/gpt-5', efforts: [] },
              { id: 'provider-a/kimi-k3-pro', efforts: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] }
            ]
          }
        ]
      })
    )

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    try {
      const initial = await mounted.request('routing.get')
      assert.deepEqual(initial.diagnostics.openCodeProviders, ['provider-a', 'relay-a'])
      assert.equal(initial.diagnostics.hermesDetected, false)

      const saved = await mounted.request('routing.save', {
        locale: 'en',
        syncGlobalRules: true,
        stages: {
          plan: {
            strategy: 'risk_tiered',
            models: [{ model: 'opencode/provider-a/kimi-k3-pro', effort: 'max' }],
            note: ''
          },
          build: {
            strategy: 'primary_fallback',
            models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }],
            note: ''
          },
          review: {
            strategy: 'risk_tiered',
            models: [{ model: 'opencode/relay-a/gpt-5', effort: 'high' }],
            note: ''
          },
          ops: { strategy: 'primary_fallback', models: [], note: '' }
        },
        expectedUpdatedAt: null
      })

      assert.equal(saved.diagnostics.syncState, 'synced_global')
      assert.deepEqual(saved.diagnostics.openCodeProviders, ['provider-a', 'relay-a'])
      assert.ok(fs.readFileSync(ocAgentsPath, 'utf8').includes(MANAGED_BLOCK_START))
      assert.ok(fs.readFileSync(ocAgentsPath, 'utf8').includes('opencode run --archived'))
      assert.ok(fs.readFileSync(ocAgentsPath, 'utf8').includes('# User OpenCode Policy'))
    } finally {
      await mounted.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('v2.4.3 worker save writes bilingual elastic >=2 concurrency rules (no 2-way hard cap, 2/3/4/5/6/7+, <=20-line managed block) to disk', async () => {
  const env = createIsolatedEnv()
  try {
    const geminiDir = path.join(env.homeDir, '.gemini')
    fs.mkdirSync(geminiDir, { recursive: true })
    const geminiPath = path.join(geminiDir, 'GEMINI.md')
    fs.writeFileSync(geminiPath, '# Personal Rules\n', 'utf8')

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    try {
      const stages = {
        plan: {
          strategy: 'risk_tiered' as const,
          models: [{ model: 'claude/claude-opus-4', effort: 'high' as const }],
          note: ''
        },
        build: {
          strategy: 'primary_fallback' as const,
          models: [
            { model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' as const },
            { model: 'claude/claude-sonnet-4', effort: 'high' as const }
          ],
          note: ''
        },
        review: {
          strategy: 'risk_tiered' as const,
          models: [{ model: 'codex/gpt-5', effort: 'high' as const }],
          note: ''
        },
        ops: { strategy: 'primary_fallback' as const, models: [], note: '' }
      }

      const savedEn = await mounted.request('routing.save', {
        locale: 'en',
        syncGlobalRules: true,
        stages,
        expectedUpdatedAt: null
      })
      const mdPath = path.join(env.homeDir, '.orca', 'model-routing.md')
      const enGemini = fs.readFileSync(geminiPath, 'utf8')
      const enMd = fs.readFileSync(mdPath, 'utf8')
      assert.match(enGemini, /no hard cap/)
      assert.match(enGemini, /no 2-way hard cap/)
      assert.match(enGemini, /2\/3\/4\/5\/6\/7\+/)
      assert.match(enGemini, /--slot 1\/2\/\.\.\./)
      assert.equal(enGemini.includes('`--slot 1/2`'), false)
      assert.match(enMd, /never treat 2 as a ceiling/)
      assert.match(enMd, /2\/3\/4\/5\/6\/7\+/)

      await mounted.request('routing.save', {
        locale: 'zh',
        syncGlobalRules: true,
        stages,
        expectedUpdatedAt: savedEn.config.updatedAt,
        expectedSha256: savedEn.diagnostics.configSha256 ?? undefined
      })
      const zhGemini = fs.readFileSync(geminiPath, 'utf8')
      const zhMd = fs.readFileSync(mdPath, 'utf8')
      assert.match(zhGemini, /不设硬上限/)
      assert.match(zhGemini, /不设 2 路硬上限/)
      assert.match(zhGemini, /2\/3\/4\/5\/6\/7\+/)
      assert.match(zhGemini, /--slot 1\/2\/…/)
      assert.equal(zhGemini.includes('`--slot 1/2`'), false)
      assert.match(zhMd, /② 开发与修复并发硬规则（最低 2 路、不设硬上限，主用与兜底均遵循）/)
      assert.match(zhMd, /严禁误当成限制死 2 路/)
      assert.match(zhMd, /2\/3\/4\/5\/6\/7\+/)
    } finally {
      await mounted.deactivate()
    }
  } finally {
    env.cleanup()
  }
})

test('3-minute periodic quota auto-sync refreshes quotas, broadcasts fresh checkedAt/updatedAt, and no-ops after deactivate', async () => {
  assert.equal(worker.QUOTA_AUTO_SYNC_INTERVAL_MS, 180_000)

  const env = createIsolatedEnv()
  try {
    let codexUsedPercent = 12
    setAccountQuotaRunnerForTest(async () =>
      JSON.stringify({
        ok: true,
        result: {
          rateLimits: {
            codex: {
              provider: 'codex',
              status: 'rate_limited',
              session: { usedPercent: 100, windowMinutes: 300 },
              updatedAt: Date.now() - 600_000
            }
          }
        }
      })
    )
    setCodexUsageRunnerForTest(async () =>
      JSON.stringify({
        plan_type: 'plus',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: codexUsedPercent,
            limit_window_seconds: 18000,
            reset_after_seconds: 18000
          }
        },
        rate_limit_reset_credits: {
          available_count: 0,
          next_expires_at: null
        }
      })
    )

    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    const ctx = worker.getLastActivatedContextForTest()
    assert.ok(ctx, 'Expected activated worker context')

    try {
      await mounted.request('routing.save', {
        locale: 'en',
        syncGlobalRules: false,
        stages: {
          plan: { strategy: 'primary_fallback', models: [], note: '' },
          build: {
            strategy: 'primary_fallback',
            models: [{ model: 'codex/gpt-5', effort: 'high' }],
            note: ''
          },
          review: { strategy: 'risk_tiered', models: [], note: '' },
          ops: { strategy: 'primary_fallback', models: [], note: '' }
        },
        expectedUpdatedAt: null
      })

      const postsBeforeTick = mounted.posts.filter((p) => p.event === 'routing.updated').length
      const firstTick = await worker.runPeriodicQuotaSyncTick(ctx.orca, ctx.epoch)
      assert.equal(firstTick, true)

      const postsAfterFirst = mounted.posts.filter((p) => p.event === 'routing.updated')
      assert.equal(postsAfterFirst.length, postsBeforeTick + 1)
      const firstSnap = postsAfterFirst[postsAfterFirst.length - 1]!.payload as RouterSnapshot
      assert.equal(firstSnap.trigger, 'refresh')
      const firstCodex = firstSnap.diagnostics.accountQuotas.providers.find(
        (p) => p.providerKey === 'codex'
      )
      assert.ok(firstCodex)
      assert.equal(firstCodex.status, 'ok')
      assert.equal(firstCodex.session?.usedPercent, 12)
      assert.ok(typeof firstSnap.diagnostics.accountQuotas.checkedAt === 'number')
      assert.ok(typeof firstCodex.updatedAt === 'number')

      // Even when usage percent stays identical on next 3-minute tick, it still broadcasts fresh timestamps
      await new Promise((r) => setTimeout(r, 10))
      const secondTick = await worker.runPeriodicQuotaSyncTick(ctx.orca, ctx.epoch)
      assert.equal(secondTick, true)
      const postsAfterSecond = mounted.posts.filter((p) => p.event === 'routing.updated')
      assert.equal(postsAfterSecond.length, postsBeforeTick + 2)
      const secondSnap = postsAfterSecond[postsAfterSecond.length - 1]!.payload as RouterSnapshot
      const secondCodex = secondSnap.diagnostics.accountQuotas.providers.find(
        (p) => p.providerKey === 'codex'
      )
      assert.ok(secondCodex && secondCodex.updatedAt! > firstCodex.updatedAt!)
      assert.ok(
        secondSnap.diagnostics.accountQuotas.checkedAt! >
          firstSnap.diagnostics.accountQuotas.checkedAt!
      )

      // Update usage to ensure variable is used cleanly
      codexUsedPercent = 0
    } finally {
      await mounted.deactivate()
    }

    // After deactivate(), runPeriodicQuotaSyncTick must no-op cleanly
    const postsAfterDeactivate = mounted.posts.filter((p) => p.event === 'routing.updated').length
    const tickAfterDeactivate = await worker.runPeriodicQuotaSyncTick(ctx.orca, ctx.epoch)
    assert.equal(tickAfterDeactivate, false)
    assert.equal(
      mounted.posts.filter((p) => p.event === 'routing.updated').length,
      postsAfterDeactivate
    )
  } finally {
    env.cleanup()
  }
})

function createMockLiveWorkerOrca(options: {
  readContext: () => Promise<{ workspaceId?: string | null; displayName?: string | null } | null>
  onStatusBarUpdate?: (payload: unknown) => Promise<void> | void
}): {
  orca: OrcaWorkerApi
  posts: Array<{ event: string; payload: unknown }>
  statusBarUpdates: unknown[]
  emit: (event: string, payload: unknown) => void
} {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const posts: Array<{ event: string; payload: unknown }> = []
  const statusBarUpdates: unknown[] = []

  const orca = {
    grantedCapabilities: ['storage:own', 'notifications:show', 'workspace:read', 'agent:read'],
    log: () => undefined,
    host: {
      has: (method: string) => method === 'workspace.readContext' || method === 'statusBar.update',
      call: async (method: string, payload?: unknown) => {
        if (method === 'workspace.readContext') {
          return options.readContext()
        }
        if (method === 'statusBar.update') {
          statusBarUpdates.push(payload)
          if (options.onStatusBarUpdate) {
            await options.onStatusBarUpdate(payload)
          }
          return undefined
        }
        return undefined
      }
    },
    events: {
      on: (event: string, handler: (payload: unknown) => void): Disposable => {
        let set = listeners.get(event)
        if (!set) {
          set = new Set()
          listeners.set(event, set)
        }
        set.add(handler)
        return {
          dispose: () => {
            set?.delete(handler)
          }
        }
      }
    },
    panels: {
      post: (event: string, payload: unknown) => {
        posts.push({ event, payload })
      }
    }
  } as unknown as OrcaWorkerApi

  return {
    orca,
    posts,
    statusBarUpdates,
    emit(event: string, payload: unknown) {
      for (const handler of listeners.get(event) ?? []) {
        handler(payload)
      }
    }
  }
}

function makeTwoWorkspaceLiveRunner(opts?: {
  onWorktreePs?: () => Promise<void>
  shouldFail?: () => boolean
  workspaceIds?: string[]
}): worker.LiveCommandRunner {
  const worktrees = (opts?.workspaceIds ?? ['ws-a', 'ws-b']).map((id) => {
    const suffix = id.replace(/^ws-/, '')
    const label = suffix.toUpperCase()
    return {
      worktreeId: id,
      repoId: `repo-${suffix}`,
      repo: `repo-${suffix}`,
      displayName: `Repo ${label}`,
      path: `/tmp/repo-${suffix}`,
      branch: 'main',
      status: 'idle',
      isActive: false,
      isMainWorktree: true,
      workspaceKind: 'worktree',
      childWorktreeIds: [],
      agents: []
    }
  })

  return {
    async exec(bin, args) {
      if (bin === 'ps') {
        return { stdout: '  PID ELAPSED COMMAND\n' }
      }
      if (opts?.shouldFail?.()) {
        throw new Error('simulated CLI timeout')
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (opts?.onWorktreePs) {
          await opts.onWorktreePs()
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { worktrees }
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
}

test('v2.4.6 sidebar focus-loss immunity, focusSeq stale-read guard, and workspace.removed clearing', async () => {
  const env = createIsolatedEnv()
  const { epoch } = beginActivation()
  let readContextImpl: () => Promise<{ workspaceId?: string | null; displayName?: string | null } | null> =
    async () => ({ workspaceId: 'ws-a', displayName: 'Repo A' })
  const harness = createMockLiveWorkerOrca({
    readContext: () => readContextImpl()
  })
  worker.setLiveCommandRunnerForTest(makeTwoWorkspaceLiveRunner())
  const controller = createLiveMonitorController(harness.orca, epoch)

  try {
    controller.start()
    // Wait for start()'s initial collection to settle so subsequent calls don't coalesce onto it
    await new Promise((r) => setTimeout(r, 20))

    // 1. Establish initial focus on ws-a
    const initial = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(initial.cliAvailable, true)
    assert.equal(initial.focusedWorkspaceId, 'ws-a')

    // 2. Clicking sidebar panel fires workspace.changed({ context: null }) and readContext returns null -> MUST preserve ws-a
    readContextImpl = async () => null
    harness.emit('workspace.changed', { context: null })
    const afterSidebarClick = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(afterSidebarClick.focusedWorkspaceId, 'ws-a')

    // 3. Out-of-order slow workspace.readContext resolving with stale ws-a AFTER workspace.changed to ws-b MUST NOT overwrite ws-b
    let resolveStaleRead!: (val: { workspaceId?: string | null; displayName?: string | null } | null) => void
    let readStarted!: () => void
    const readStartedPromise = new Promise<void>((r) => {
      readStarted = r
    })
    readContextImpl = () => {
      readStarted()
      return new Promise((resolve) => {
        resolveStaleRead = resolve
      })
    }

    const inFlightGet = controller.handleLiveGet({ forceRefresh: true })
    await readStartedPromise

    // User switches to ws-b while stale readContext is still in flight
    harness.emit('workspace.changed', {
      context: { workspaceId: 'ws-b', displayName: 'Repo B' }
    })

    // Stale readContext finally resolves with ws-a
    resolveStaleRead({ workspaceId: 'ws-a', displayName: 'Repo A' })
    const afterRace = await inFlightGet
    assert.equal(afterRace.focusedWorkspaceId, 'ws-b')

    // Subsequent null readContext still preserves ws-b (never regresses to ws-a)
    readContextImpl = async () => null
    const afterRaceFollowUp = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(afterRaceFollowUp.focusedWorkspaceId, 'ws-b')

    // 4. workspace.removed for a different workspace keeps ws-b; removing ws-b clears cached focus
    harness.emit('workspace.removed', { workspaceId: 'ws-a' })
    const afterRemovingOther = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(afterRemovingOther.focusedWorkspaceId, 'ws-b')

    harness.emit('workspace.removed', { workspaceId: 'ws-b' })
    const afterRemovingFocused = await controller.handleLiveGet({ forceRefresh: true })
    // With cached focus cleared, readContext returning null, and no active worktree flag, focusedWorkspaceId clears to null
    assert.equal(afterRemovingFocused.focusedWorkspaceId, null)
  } finally {
    controller.dispose()
    await deactivateRuntime()
    env.cleanup()
  }
})

test('v2.4.6 pin-aware live.get bypasses unpinned cache/in-flight requests and preserves activePinnedWorkspaceId across background broadcasts', async () => {
  const env = createIsolatedEnv()
  const { epoch } = beginActivation()
  let now = 1_766_200_000_000
  setLiveNowForTest(() => now)

  let worktreePsCalls = 0
  let releaseGate: (() => void) | null = null
  let gateArmed = false
  let gateEntered!: () => void
  let gateEnteredPromise = new Promise<void>((r) => {
    gateEntered = r
  })

  const harness = createMockLiveWorkerOrca({
    readContext: async () => ({ workspaceId: 'ws-a', displayName: 'Repo A' })
  })
  worker.setLiveCommandRunnerForTest(
    makeTwoWorkspaceLiveRunner({
      onWorktreePs: async () => {
        worktreePsCalls += 1
        if (gateArmed) {
          gateArmed = false
          gateEntered()
          await new Promise<void>((resolve) => {
            releaseGate = resolve
          })
        }
      }
    })
  )

  const controller = createLiveMonitorController(harness.orca, epoch)
  try {
    // 1. Prime unpinned cache at t=0
    const unpinned = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(unpinned.pinnedWorkspaceId, null)
    const callsAfterPrime = worktreePsCalls

    // 2. Within MIN_CACHE_AGE_MS (now + 200ms), calling live.get with pinnedWorkspaceId='ws-b' MUST bypass unpinned cache
    now += 200
    const pinnedFromCacheBypass = await controller.handleLiveGet({
      includeAll: true,
      pinnedWorkspaceId: 'ws-b'
    })
    assert.equal(pinnedFromCacheBypass.pinnedWorkspaceId, 'ws-b')
    assert.equal(worktreePsCalls, callsAfterPrime + 1)

    // 3. Reset back to unpinned and test single-flight collision:
    //    An unpinned background refresh is in flight when live.get({ includeAll: true, pinnedWorkspaceId: 'ws-b' }) arrives.
    now += 2_000
    const clearedFirst = await controller.handleLiveGet({
      includeAll: false,
      pinnedWorkspaceId: null
    })
    assert.equal(clearedFirst.pinnedWorkspaceId, null)

    now += 2_000
    gateArmed = true
    gateEnteredPromise = new Promise<void>((r) => {
      gateEntered = r
    })
    controller.triggerRefresh(true)
    await gateEnteredPromise

    // While unpinned refresh is blocked in flight, click project ws-b in All Active
    const pinnedDuringInFlightPromise = controller.handleLiveGet({
      includeAll: true,
      pinnedWorkspaceId: 'ws-b'
    })
    // Release the blocked unpinned in-flight run
    assert.ok(releaseGate, 'Expected in-flight gate to be armed')
    releaseGate!()
    releaseGate = null

    // handleLiveGet MUST NOT return the stale unpinned snapshot; it chains and returns pinnedWorkspaceId='ws-b'
    const pinnedDuringInFlight = await pinnedDuringInFlightPromise
    assert.equal(pinnedDuringInFlight.pinnedWorkspaceId, 'ws-b')

    // 4. Subsequent background broadcast preserves activePinnedWorkspaceId='ws-b'
    now += 5_000
    const postsBeforeBg = harness.posts.filter((p) => p.event === 'live.updated').length
    controller.triggerRefresh(true)
    await new Promise((r) => setTimeout(r, 30))
    const bgPosts = harness.posts.filter((p) => p.event === 'live.updated')
    assert.ok(bgPosts.length > postsBeforeBg)
    const latestBg = bgPosts[bgPosts.length - 1]!.payload as LiveMonitorSnapshot
    assert.equal(latestBg.pinnedWorkspaceId, 'ws-b')

    // 5. Clearing pin via live.get({ includeAll: false, pinnedWorkspaceId: null }) clears activePinnedWorkspaceId for subsequent broadcasts
    now += 5_000
    const unpinnedAgain = await controller.handleLiveGet({
      includeAll: false,
      pinnedWorkspaceId: null
    })
    assert.equal(unpinnedAgain.pinnedWorkspaceId, null)

    now += 5_000
    const postsBeforeClearedBg = harness.posts.filter((p) => p.event === 'live.updated').length
    controller.triggerRefresh(true)
    await new Promise((r) => setTimeout(r, 30))
    const clearedBgPosts = harness.posts.filter((p) => p.event === 'live.updated')
    assert.ok(clearedBgPosts.length > postsBeforeClearedBg)
    const latestClearedBg = clearedBgPosts[clearedBgPosts.length - 1]!.payload as LiveMonitorSnapshot
    assert.equal(latestClearedBg.pinnedWorkspaceId, null)
  } finally {
    controller.dispose()
    await deactivateRuntime()
    env.cleanup()
  }

  // 6. Verify protocol RPC wiring end-to-end via mountWorker
  const envRpc = createIsolatedEnv()
  try {
    worker.setLiveCommandRunnerForTest(makeTwoWorkspaceLiveRunner())
    const host = mockHost({
      capabilities: ['storage:own', 'notifications:show', 'workspace:read', 'agent:read']
    })
    const mounted = await mountWorker(worker, { host })
    try {
      const rpcSnap = await mounted.request('live.get', {
        includeAll: true,
        pinnedWorkspaceId: 'ws-b'
      })
      assert.equal(rpcSnap.cliAvailable, true)
      assert.equal(rpcSnap.pinnedWorkspaceId, 'ws-b')
    } finally {
      await mounted.deactivate()
    }
  } finally {
    envRpc.cleanup()
  }
})

test('v2.4.6 cross-focus CLI timeout safety and stage-dispatch/child-active broadcast keys', async () => {
  const env = createIsolatedEnv()
  const { epoch } = beginActivation()
  let now = 1_766_300_000_000
  setLiveNowForTest(() => now)

  let cliShouldFail = false
  let currentFocus: { workspaceId: string; displayName: string } = {
    workspaceId: 'ws-a',
    displayName: 'Repo A'
  }
  const harness = createMockLiveWorkerOrca({
    readContext: async () => currentFocus
  })
  worker.setLiveCommandRunnerForTest(
    makeTwoWorkspaceLiveRunner({
      shouldFail: () => cliShouldFail
    })
  )

  const controller = createLiveMonitorController(harness.orca, epoch)
  try {
    controller.start()
    // Wait for start()'s initial collection to settle cleanly
    await new Promise((r) => setTimeout(r, 20))

    // 1. Establish healthy snapshot on ws-a at t=0
    const healthyA = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(healthyA.cliAvailable, true)
    assert.equal(healthyA.focusedWorkspaceId, 'ws-a')
    assert.equal(healthyA.workspaces.length, 2)

    // 2. Transient CLI failure at t + 5_000ms (<= 15s) on SAME focus ws-a:
    //    - non-forced live.get preserves last-good snapshot
    //    - background debounced event refresh preserves last-good snapshot
    cliShouldFail = true
    now += 5_000
    const transientSameFocus = await controller.handleLiveGet()
    assert.equal(transientSameFocus.cliAvailable, true)
    assert.equal(transientSameFocus.focusedWorkspaceId, 'ws-a')
    assert.equal(transientSameFocus.workspaces.length, 2)

    const statusBarCountBeforeBgFail = harness.statusBarUpdates.length
    harness.emit('agent.status.changed', {})
    await new Promise((r) => setTimeout(r, 360))
    const bgStatusUpdates = harness.statusBarUpdates.slice(statusBarCountBeforeBgFail) as Array<{
      text?: string
    }>
    assert.equal(
      bgStatusUpdates.some((u) => u.text === 'Live: Unavailable'),
      false,
      'background debounced refresh within 15s on same focus must keep transient last-good snapshot'
    )

    // 3. Explicit live.get({ forceRefresh: true }) during CLI failure on SAME focus ws-a MUST report cliAvailable: false honestly and update status bar
    const forcedFailureSameFocus = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(forcedFailureSameFocus.cliAvailable, false)
    assert.equal(forcedFailureSameFocus.focusedWorkspaceId, 'ws-a')
    const latestBarAfterForcedFail = harness.statusBarUpdates[
      harness.statusBarUpdates.length - 1
    ] as { id: string; text: string; tone: string }
    assert.equal(latestBarAfterForcedFail.id, 'live-route')
    assert.equal(latestBarAfterForcedFail.text, 'Live: Unavailable')
    assert.equal(latestBarAfterForcedFail.tone, 'warning')

    // 4. Recover on ws-a, then switch focus to ws-b during CLI failure (still within 15s!):
    //    Even non-forced live.get MUST drop ws-a immediately instead of replaying stale repo
    cliShouldFail = false
    now += 1_000
    const recoveredA = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(recoveredA.cliAvailable, true)
    assert.equal(recoveredA.focusedWorkspaceId, 'ws-a')

    cliShouldFail = true
    now += 2_000
    currentFocus = { workspaceId: 'ws-b', displayName: 'Repo B' }
    harness.emit('workspace.changed', { context: currentFocus })
    const crossFocusFailure = await controller.handleLiveGet()
    assert.equal(crossFocusFailure.cliAvailable, false)
    assert.equal(crossFocusFailure.focusedWorkspaceId, 'ws-b')
    assert.equal(crossFocusFailure.workspaces.length, 0)

    // 5. Recover on ws-b, then verify same-focus non-forced fallback expires cleanly after > 15_000ms
    cliShouldFail = false
    now += 1_000
    const healthyB = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(healthyB.cliAvailable, true)
    assert.equal(healthyB.focusedWorkspaceId, 'ws-b')

    cliShouldFail = true
    now += 10_000
    const withinWindowB = await controller.handleLiveGet()
    assert.equal(withinWindowB.cliAvailable, true)
    assert.equal(withinWindowB.focusedWorkspaceId, 'ws-b')

    // Advancing past 15s since healthyB (10_000 + 6_000 = 16_000 > 15_000) MUST NOT have been extended by the fallback hit at +10s
    now += 6_000
    const expiredB = await controller.handleLiveGet()
    assert.equal(expiredB.cliAvailable, false)
    assert.equal(expiredB.focusedWorkspaceId, 'ws-b')

    // 5. Verify snapshotHasActiveWork & computeIdleSnapshotKey track childActiveCount, hasActiveStageDispatch, stageDispatch, stage, matchedModel, and pinnedWorkspaceId
    const baseWorkspace = healthyB.workspaces[0]!
    const idleSnap: LiveMonitorSnapshot = {
      ...healthyB,
      pinnedWorkspaceId: null,
      workspaces: [
        {
          ...baseWorkspace,
          activeAgentCount: 0,
          childActiveCount: 0,
          hasActiveStageDispatch: false,
          waitingCount: 0,
          stalledCount: 0,
          activeStageAssessment: { stage: null, confidence: 'unknown', reason: 'idle' }
        }
      ]
    }
    assert.equal(snapshotHasActiveWork(idleSnap), false)
    assert.equal(
      snapshotHasActiveWork({
        ...idleSnap,
        workspaces: [{ ...idleSnap.workspaces[0]!, childActiveCount: 1 }]
      }),
      true
    )
    assert.equal(
      snapshotHasActiveWork({
        ...idleSnap,
        workspaces: [{ ...idleSnap.workspaces[0]!, hasActiveStageDispatch: true }]
      }),
      true
    )
    assert.equal(
      snapshotHasActiveWork({
        ...idleSnap,
        workspaces: [
          {
            ...idleSnap.workspaces[0]!,
            activeStageAssessment: {
              stage: 'build',
              confidence: 'exact',
              reason: 'stage-dispatch',
              stageDispatch: true
            }
          }
        ]
      }),
      true
    )

    const idleKeyBase = computeIdleSnapshotKey(idleSnap)
    assert.notEqual(
      idleKeyBase,
      computeIdleSnapshotKey({ ...idleSnap, pinnedWorkspaceId: 'ws-b' })
    )
    assert.notEqual(
      idleKeyBase,
      computeIdleSnapshotKey({
        ...idleSnap,
        workspaces: [{ ...idleSnap.workspaces[0]!, childActiveCount: 2 }]
      })
    )
    assert.notEqual(
      idleKeyBase,
      computeIdleSnapshotKey({
        ...idleSnap,
        workspaces: [{ ...idleSnap.workspaces[0]!, hasActiveStageDispatch: true }]
      })
    )
    assert.notEqual(
      idleKeyBase,
      computeIdleSnapshotKey({
        ...idleSnap,
        workspaces: [
          {
            ...idleSnap.workspaces[0]!,
            activeStageAssessment: {
              stage: 'review',
              confidence: 'exact',
              reason: 'active',
              matchedModel: 'codex/gpt-5'
            }
          }
        ]
      })
    )
  } finally {
    controller.dispose()
    await deactivateRuntime()
    env.cleanup()
  }
})

test('v2.4.6 P1-1: explicit live.get({ forceRefresh: true }) during in-flight failing background poll does not inherit 15s fallback', async () => {
  const env = createIsolatedEnv()
  const { epoch } = beginActivation()
  let now = 1_766_400_000_000
  setLiveNowForTest(() => now)

  let worktreePsCalls = 0
  let followUpFailedAttempts = 0
  let cliShouldFail = false
  let gateArmed = false
  let failOnRelease = false
  let releaseBgGate: (() => void) | null = null
  let bgEntered!: () => void
  const bgEnteredPromise = new Promise<void>((resolve) => {
    bgEntered = resolve
  })

  const harness = createMockLiveWorkerOrca({
    readContext: async () => ({ workspaceId: 'ws-a', displayName: 'Repo A' })
  })
  worker.setLiveCommandRunnerForTest(
    makeTwoWorkspaceLiveRunner({
      shouldFail: () => {
        if (cliShouldFail && !gateArmed) {
          followUpFailedAttempts += 1
          return true
        }
        return false
      },
      onWorktreePs: async () => {
        worktreePsCalls += 1
        if (gateArmed) {
          gateArmed = false
          bgEntered()
          await new Promise<void>((resolve) => {
            releaseBgGate = resolve
          })
          if (failOnRelease) {
            throw new Error('simulated CLI timeout during background poll')
          }
        }
      }
    })
  )

  const controller = createLiveMonitorController(harness.orca, epoch)
  try {
    // 1. Prime healthy snapshot on ws-a (unpinned) at t=0
    const healthy = await controller.handleLiveGet({ forceRefresh: true })
    assert.equal(healthy.cliAvailable, true)
    assert.equal(healthy.focusedWorkspaceId, 'ws-a')
    assert.equal(healthy.pinnedWorkspaceId, null)
    const callsAfterPrime = worktreePsCalls

    // 2. Within 15s transient fallback window, start a background poll (allowTransientFallback: true, same pin=null)
    now += 5_000
    cliShouldFail = true
    gateArmed = true
    failOnRelease = true
    controller.start()
    await bgEnteredPromise

    // 3. While the failing background poll is in-flight with the SAME pin, invoke explicit forceRefresh: true
    const forcedPromise = controller.handleLiveGet({ forceRefresh: true })

    // 4. Release the background poll so it hits CLI failure (and uses 15s fallback for itself)
    assert.ok(releaseBgGate, 'Expected background poll gate to be armed')
    releaseBgGate!()
    releaseBgGate = null

    // 5. Explicit forceRefresh: true MUST NOT inherit the 15s cached cliAvailable: true fallback
    const forced = await forcedPromise
    assert.equal(forced.cliAvailable, false)
    assert.equal(forced.focusedWorkspaceId, 'ws-a')
    assert.equal(worktreePsCalls, callsAfterPrime + 1)
    assert.ok(
      followUpFailedAttempts >= 1,
      'Expected non-fallback follow-up collection after in-flight background poll'
    )

    const latestBar = harness.statusBarUpdates[harness.statusBarUpdates.length - 1] as {
      id: string
      text: string
      tone: string
    }
    assert.equal(latestBar.id, 'live-route')
    assert.equal(latestBar.text, 'Live: Unavailable')
    assert.equal(latestBar.tone, 'warning')
  } finally {
    controller.dispose()
    await deactivateRuntime()
    env.cleanup()
  }
})

test('v2.4.6 P1-2: focus switch A -> B mid-collection drops stale A commit/broadcast/statusBar and follows up with B', async () => {
  const env = createIsolatedEnv()
  const { epoch } = beginActivation()
  let now = 1_766_500_000_000
  setLiveNowForTest(() => now)

  let currentFocus: { workspaceId: string; displayName: string } = {
    workspaceId: 'ws-a',
    displayName: 'Repo A'
  }
  let worktreePsCalls = 0
  let gateArmed = true
  let releaseCollectA: (() => void) | null = null
  let collectAEntered!: () => void
  const collectAEnteredPromise = new Promise<void>((resolve) => {
    collectAEntered = resolve
  })

  const harness = createMockLiveWorkerOrca({
    readContext: async () => currentFocus
  })
  worker.setLiveCommandRunnerForTest(
    makeTwoWorkspaceLiveRunner({
      onWorktreePs: async () => {
        worktreePsCalls += 1
        if (gateArmed) {
          gateArmed = false
          collectAEntered()
          await new Promise<void>((resolve) => {
            releaseCollectA = resolve
          })
        }
      }
    })
  )

  const controller = createLiveMonitorController(harness.orca, epoch)
  try {
    // 1. Start collection for ws-a and pause inside collectLiveMonitorSnapshot (after readFocusedContext)
    controller.start()
    await collectAEnteredPromise

    // Also attach a handleLiveGet() call while A is in-flight to verify it returns B instead of stale A
    const liveGetPromise = controller.handleLiveGet()

    assert.equal(harness.statusBarUpdates.length, 0)
    assert.equal(harness.posts.length, 0)

    // 2. Switch focus from ws-a to ws-b while ws-a collection is still in-flight
    currentFocus = { workspaceId: 'ws-b', displayName: 'Repo B' }
    harness.emit('workspace.changed', { context: currentFocus })

    // 3. Release stale ws-a collection (resolves with cliAvailable: true for ws-a)
    assert.ok(releaseCollectA, 'Expected ws-a collection gate to be armed')
    releaseCollectA!()
    releaseCollectA = null

    // 4. handleLiveGet resolves with ws-b (never stale ws-a) after automatic follow-up
    const liveGetResult = await liveGetPromise
    assert.equal(liveGetResult.cliAvailable, true)
    assert.equal(liveGetResult.focusedWorkspaceId, 'ws-b')
    assert.equal(worktreePsCalls, 2)

    // 5. Neither live.updated nor statusBar.update ever received stale Repo A; both received Repo B
    const livePosts = harness.posts
      .filter((p) => p.event === 'live.updated')
      .map((p) => p.payload as LiveMonitorSnapshot)
    assert.ok(livePosts.length >= 1, 'Expected follow-up broadcast for ws-b')
    assert.equal(
      livePosts.some((snap) => snap.focusedWorkspaceId === 'ws-a'),
      false,
      'Stale ws-a snapshot must never be broadcast after mid-collection focus switch'
    )
    assert.equal(livePosts[livePosts.length - 1]!.focusedWorkspaceId, 'ws-b')

    const barUpdates = harness.statusBarUpdates as Array<{
      id?: string
      text?: string
      tooltip?: string
    }>
    assert.ok(barUpdates.length >= 1, 'Expected status bar update for ws-b')
    assert.equal(
      barUpdates.some(
        (u) => (u.tooltip ?? '').includes('Repo A') || (u.text ?? '').includes('Repo A')
      ),
      false,
      'Stale Repo A must never be pushed to statusBar.update after mid-collection focus switch'
    )
    assert.ok(
      (barUpdates[barUpdates.length - 1]!.tooltip ?? '').includes('Repo B'),
      'Expected latest statusBar.update to reflect Repo B'
    )

    // 6. latestSnapshot cache holds ws-b (hits cache within MIN_CACHE_AGE_MS without extra CLI call)
    now += 100
    const cached = await controller.handleLiveGet()
    assert.equal(cached.focusedWorkspaceId, 'ws-b')
    assert.equal(worktreePsCalls, 2)
  } finally {
    controller.dispose()
    await deactivateRuntime()
    env.cleanup()
  }
})

test('v2.4.6 R2 P1-2: statusBar.update blocking during ws-a -> ws-b switch blocks stale commit/broadcast in both normal and transient-fallback branches', async () => {
  // Part A: Normal collection branch blocked inside statusBar.update during ws-a -> ws-b switch
  {
    const env = createIsolatedEnv()
    const { epoch } = beginActivation()
    let now = 1_766_600_000_000
    setLiveNowForTest(() => now)

    let currentFocus: { workspaceId: string; displayName: string } = {
      workspaceId: 'ws-a',
      displayName: 'Repo A'
    }
    let worktreePsCalls = 0
    let blockNextStatusBar = true
    let releaseStatusBar: (() => void) | null = null
    let statusBarEntered!: () => void
    const statusBarEnteredPromise = new Promise<void>((resolve) => {
      statusBarEntered = resolve
    })

    let blockSecondWorktreePs = true
    let releaseSecondWorktreePs: (() => void) | null = null
    let secondWorktreePsEntered!: () => void
    const secondWorktreePsEnteredPromise = new Promise<void>((resolve) => {
      secondWorktreePsEntered = resolve
    })

    const harness = createMockLiveWorkerOrca({
      readContext: async () => currentFocus,
      onStatusBarUpdate: async () => {
        if (blockNextStatusBar) {
          blockNextStatusBar = false
          statusBarEntered()
          await new Promise<void>((resolve) => {
            releaseStatusBar = resolve
          })
        }
      }
    })
    worker.setLiveCommandRunnerForTest(
      makeTwoWorkspaceLiveRunner({
        onWorktreePs: async () => {
          worktreePsCalls += 1
          if (worktreePsCalls === 2 && blockSecondWorktreePs) {
            blockSecondWorktreePs = false
            secondWorktreePsEntered()
            await new Promise<void>((resolve) => {
              releaseSecondWorktreePs = resolve
            })
          }
        }
      })
    )

    const controller = createLiveMonitorController(harness.orca, epoch)
    try {
      controller.start()
      await statusBarEnteredPromise

      // Switch focus ws-a -> ws-b while statusBar.update for ws-a is suspended
      currentFocus = { workspaceId: 'ws-b', displayName: 'Repo B' }
      harness.emit('workspace.changed', { context: currentFocus })

      // Release ws-a statusBar.update -> ws-a must NOT commit or broadcast, and must schedule ws-b follow-up
      assert.ok(releaseStatusBar)
      releaseStatusBar!()
      releaseStatusBar = null

      await secondWorktreePsEnteredPromise
      assert.equal(
        harness.posts.filter((p) => p.event === 'live.updated').length,
        0,
        'Stale ws-a must never be broadcast after focus switch during statusBar.update'
      )

      // Attach handleLiveGet while ws-b follow-up is running, then release ws-b
      const liveGetB = controller.handleLiveGet()
      assert.ok(releaseSecondWorktreePs)
      releaseSecondWorktreePs!()
      releaseSecondWorktreePs = null

      const resolvedB = await liveGetB
      assert.equal(resolvedB.cliAvailable, true)
      assert.equal(resolvedB.focusedWorkspaceId, 'ws-b')

      const livePosts = harness.posts
        .filter((p) => p.event === 'live.updated')
        .map((p) => p.payload as LiveMonitorSnapshot)
      assert.ok(livePosts.length >= 1, 'Expected follow-up live.updated broadcast for ws-b')
      assert.equal(
        livePosts.some((s) => s.focusedWorkspaceId === 'ws-a'),
        false,
        'ws-a must never appear in live.updated posts'
      )
      assert.equal(livePosts[livePosts.length - 1]!.focusedWorkspaceId, 'ws-b')

      // Confirm latestSnapshot holds ws-b (cache hit within MIN_CACHE_AGE_MS without extra CLI call)
      const callsAfterB = worktreePsCalls
      now += 100
      const cachedB = await controller.handleLiveGet()
      assert.equal(cachedB.focusedWorkspaceId, 'ws-b')
      assert.equal(worktreePsCalls, callsAfterB)
    } finally {
      controller.dispose()
      await deactivateRuntime()
      env.cleanup()
    }
  }

  // Part B: Transient-fallback branch blocked inside statusBar.update during ws-a -> ws-b switch
  {
    const env = createIsolatedEnv()
    const { epoch } = beginActivation()
    let now = 1_766_650_000_000
    setLiveNowForTest(() => now)

    let currentFocus: { workspaceId: string; displayName: string } = {
      workspaceId: 'ws-a',
      displayName: 'Repo A'
    }
    let cliShouldFail = false
    let failFirstStatusBar = true
    let blockFallbackStatusBar = false
    let releaseFallbackStatusBar: (() => void) | null = null
    let fallbackStatusBarEntered!: () => void
    const fallbackStatusBarEnteredPromise = new Promise<void>((resolve) => {
      fallbackStatusBarEntered = resolve
    })

    const harness = createMockLiveWorkerOrca({
      readContext: async () => currentFocus,
      onStatusBarUpdate: async () => {
        if (failFirstStatusBar) {
          failFirstStatusBar = false
          throw new Error('transient statusBar error so lastStatusBarKey stays unset')
        }
        if (blockFallbackStatusBar) {
          blockFallbackStatusBar = false
          fallbackStatusBarEntered()
          await new Promise<void>((resolve) => {
            releaseFallbackStatusBar = resolve
          })
        }
      }
    })
    worker.setLiveCommandRunnerForTest(
      makeTwoWorkspaceLiveRunner({
        shouldFail: () => cliShouldFail
      })
    )

    const controller = createLiveMonitorController(harness.orca, epoch)
    try {
      // 1. Prime healthy ws-a into latestSnapshot while lastStatusBarKey remains null (statusBar threw once)
      const primedA = await controller.handleLiveGet({ forceRefresh: true })
      assert.equal(primedA.cliAvailable, true)
      assert.equal(primedA.focusedWorkspaceId, 'ws-a')
      assert.equal(harness.posts.length, 0)

      // 2. Within 15s transient fallback window, trigger background collection that fails CLI -> enters fallback branch & blocks in statusBar.update
      now += 5_000
      cliShouldFail = true
      blockFallbackStatusBar = true
      controller.start()
      await fallbackStatusBarEnteredPromise

      // 3. Switch focus ws-a -> ws-b and recover CLI while fallback statusBar.update for ws-a is blocked
      cliShouldFail = false
      currentFocus = { workspaceId: 'ws-b', displayName: 'Repo B' }
      harness.emit('workspace.changed', { context: currentFocus })

      // 4. Release blocked fallback statusBar.update; attach handleLiveGet to wait for settled ws-b
      const liveGetAfterFallback = controller.handleLiveGet()
      assert.ok(releaseFallbackStatusBar)
      releaseFallbackStatusBar!()
      releaseFallbackStatusBar = null

      const settledB = await liveGetAfterFallback
      assert.equal(settledB.cliAvailable, true)
      assert.equal(settledB.focusedWorkspaceId, 'ws-b')

      // 5. Fallback ws-a must never be broadcast; follow-up commits and broadcasts ws-b
      const livePosts = harness.posts
        .filter((p) => p.event === 'live.updated')
        .map((p) => p.payload as LiveMonitorSnapshot)
      assert.ok(livePosts.length >= 1, 'Expected follow-up live.updated broadcast for ws-b')
      assert.equal(
        livePosts.some((s) => s.focusedWorkspaceId === 'ws-a'),
        false,
        'Stale fallback ws-a must never be broadcast after focus switch during statusBar.update'
      )
      assert.equal(livePosts[livePosts.length - 1]!.focusedWorkspaceId, 'ws-b')
    } finally {
      controller.dispose()
      await deactivateRuntime()
      env.cleanup()
    }
  }
})

test('v2.4.6 R2 P1-2: handleLiveGet retries consecutive focus switches (A -> B -> C) and rejects with focus_superseded after >3 retries (A -> B -> C -> D -> E)', async () => {
  // Part A: Consecutive focus switches ws-a -> ws-b -> ws-c during handleLiveGet returns ws-c (never stale ws-b)
  {
    const env = createIsolatedEnv()
    const { epoch } = beginActivation()
    const now = 1_766_700_000_000
    setLiveNowForTest(() => now)

    const switches: Array<{ workspaceId: string; displayName: string }> = [
      { workspaceId: 'ws-b', displayName: 'Repo B' },
      { workspaceId: 'ws-c', displayName: 'Repo C' }
    ]
    let currentFocus: { workspaceId: string; displayName: string } = {
      workspaceId: 'ws-a',
      displayName: 'Repo A'
    }
    let switchIdx = switches.length

    const harness = createMockLiveWorkerOrca({
      readContext: async () => currentFocus
    })
    worker.setLiveCommandRunnerForTest(
      makeTwoWorkspaceLiveRunner({
        workspaceIds: ['ws-a', 'ws-b', 'ws-c'],
        onWorktreePs: async () => {
          if (switchIdx < switches.length) {
            currentFocus = switches[switchIdx]!
            switchIdx += 1
            harness.emit('workspace.changed', { context: currentFocus })
          }
        }
      })
    )

    const controller = createLiveMonitorController(harness.orca, epoch)
    try {
      controller.start()
      await new Promise((r) => setTimeout(r, 20))
      harness.posts.length = 0

      // Arm two consecutive switches (ws-a -> ws-b -> ws-c) triggered during collection
      switchIdx = 0
      const snap = await controller.handleLiveGet({ forceRefresh: true })
      assert.equal(snap.cliAvailable, true)
      assert.equal(snap.focusedWorkspaceId, 'ws-c')

      const livePosts = harness.posts
        .filter((p) => p.event === 'live.updated')
        .map((p) => p.payload as LiveMonitorSnapshot)
      assert.equal(
        livePosts.some((s) => s.focusedWorkspaceId === 'ws-a' || s.focusedWorkspaceId === 'ws-b'),
        false,
        'Stale ws-a and ws-b must never be broadcast during consecutive switches'
      )
      assert.ok(
        livePosts.some((s) => s.focusedWorkspaceId === 'ws-c'),
        'Settled ws-c must be broadcast via live.updated'
      )
    } finally {
      controller.dispose()
      await deactivateRuntime()
      env.cleanup()
    }
  }

  // Part B: Continuous switches across >3 retries (ws-a -> ws-b -> ws-c -> ws-d -> ws-e) rejects with focus_superseded while follow-up settles on ws-e
  {
    const env = createIsolatedEnv()
    const { epoch } = beginActivation()
    const now = 1_766_750_000_000
    setLiveNowForTest(() => now)

    const switches: Array<{ workspaceId: string; displayName: string }> = [
      { workspaceId: 'ws-b', displayName: 'Repo B' },
      { workspaceId: 'ws-c', displayName: 'Repo C' },
      { workspaceId: 'ws-d', displayName: 'Repo D' },
      { workspaceId: 'ws-e', displayName: 'Repo E' }
    ]
    let currentFocus: { workspaceId: string; displayName: string } = {
      workspaceId: 'ws-a',
      displayName: 'Repo A'
    }
    let switchIdx = switches.length

    let resolveWsEBroadcast!: (snap: LiveMonitorSnapshot) => void
    const wsEBroadcastPromise = new Promise<LiveMonitorSnapshot>((resolve) => {
      resolveWsEBroadcast = resolve
    })

    const baseHarness = createMockLiveWorkerOrca({
      readContext: async () => currentFocus
    })
    const origPost = baseHarness.orca.panels.post
    baseHarness.orca.panels.post = ((event: string, payload: unknown) => {
      origPost(event, payload)
      if (event === 'live.updated') {
        const snap = payload as LiveMonitorSnapshot
        if (snap.focusedWorkspaceId === 'ws-e') {
          resolveWsEBroadcast(snap)
        }
      }
    }) as typeof baseHarness.orca.panels.post

    worker.setLiveCommandRunnerForTest(
      makeTwoWorkspaceLiveRunner({
        workspaceIds: ['ws-a', 'ws-b', 'ws-c', 'ws-d', 'ws-e'],
        onWorktreePs: async () => {
          if (switchIdx < switches.length) {
            currentFocus = switches[switchIdx]!
            switchIdx += 1
            baseHarness.emit('workspace.changed', { context: currentFocus })
          }
        }
      })
    )

    const controller = createLiveMonitorController(baseHarness.orca, epoch)
    try {
      controller.start()
      await new Promise((r) => setTimeout(r, 20))
      baseHarness.posts.length = 0

      // Mark open-live intent to verify rejection restores it
      controller.markOpenLiveIntent(now)

      // Arm 4 consecutive focus switches (exceeding MAX_LIVE_GET_FOCUS_RETRIES = 3)
      switchIdx = 0
      await assert.rejects(
        () => controller.handleLiveGet({ forceRefresh: true }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 'focus_superseded'
      )

      // Open-live intent must have been restored upon focus_superseded rejection
      assert.equal(controller.consumeOpenLiveIntent(now), true)

      // Background follow-up must settle and broadcast ws-e (never stale ws-a..ws-d)
      const settledPost = await wsEBroadcastPromise
      assert.equal(settledPost.cliAvailable, true)
      assert.equal(settledPost.focusedWorkspaceId, 'ws-e')

      const livePosts = baseHarness.posts
        .filter((p) => p.event === 'live.updated')
        .map((p) => p.payload as LiveMonitorSnapshot)
      assert.equal(
        livePosts.some(
          (s) =>
            s.focusedWorkspaceId === 'ws-a' ||
            s.focusedWorkspaceId === 'ws-b' ||
            s.focusedWorkspaceId === 'ws-c' ||
            s.focusedWorkspaceId === 'ws-d'
        ),
        false,
        'Stale intermediate workspaces must never be broadcast'
      )

      const settledGet = await controller.handleLiveGet()
      assert.equal(settledGet.focusedWorkspaceId, 'ws-e')
    } finally {
      controller.dispose()
      await deactivateRuntime()
      env.cleanup()
    }
  }
})

function createFocusMockOrca(options: {
  methods?: string[]
  onAgentsList?: (params?: { workspaceId?: string }) => Promise<{
    agents: Array<{
      terminalId: string | null
      title: string | null
      agent: string | null
      state: 'working' | 'blocked' | 'waiting' | 'done'
      stateStartedAt: number
      sessionId?: string | null
    }>
  }>
  onTerminalFocus?: (params: { terminalId: string }) => Promise<{ focused: boolean }>
  onWorkspaceOpen?: (params: { workspaceId: string }) => Promise<{ opened: true }>
  onWorkspaceList?: () => Promise<{
    workspaces: Array<{ id: string; path: string; kind: 'worktree' | 'folder'; name: string; branch: string | null; hostId: string | null }>
    truncated: boolean
  }>
}): {
  orca: OrcaWorkerApi
  calls: Array<{ method: string; params: unknown }>
} {
  const allowed = new Set(options.methods ?? [])
  const calls: Array<{ method: string; params: unknown }> = []

  const orca = {
    grantedCapabilities: [
      'storage:own',
      'notifications:show',
      'workspace:read',
      'workspace:write',
      'agent:read'
    ],
    log: () => undefined,
    host: {
      has: (method: string) => allowed.has(method),
      call: async (method: string, params?: unknown) => {
        calls.push({ method, params })
        if (method === 'agents.list' && options.onAgentsList) {
          return options.onAgentsList(params as { workspaceId?: string } | undefined)
        }
        if (method === 'terminal.focus' && options.onTerminalFocus) {
          return options.onTerminalFocus(params as { terminalId: string })
        }
        if (method === 'workspace.open' && options.onWorkspaceOpen) {
          return options.onWorkspaceOpen(params as { workspaceId: string })
        }
        if (method === 'workspace.list' && options.onWorkspaceList) {
          return options.onWorkspaceList()
        }
        throw Object.assign(new Error(`unexpected host call: ${method}`), {
          code: 'unknown_method'
        })
      }
    },
    events: {
      on: (): Disposable => ({ dispose: () => undefined })
    },
    panels: {
      post: () => undefined
    }
  } as unknown as OrcaWorkerApi

  return { orca, calls }
}

test('v2.4.7 live.focusTarget: terminal.focus direct hit, term_ paneKey, and agents.list (orcaSessionId -> terminalId) resolution', async () => {
  const env = createIsolatedEnv()
  const { epoch } = beginActivation()
  const harness = createFocusMockOrca({
    methods: ['agents.list', 'terminal.focus', 'workspace.open'],
    onAgentsList: async () => ({
      agents: [
        {
          terminalId: 'term_from_agents_list',
          title: 'Main Chat',
          agent: 'antigravity',
          state: 'working',
          stateStartedAt: Date.now(),
          sessionId: 'sess-target-1'
        }
      ]
    }),
    onTerminalFocus: async ({ terminalId }) => ({
      focused:
        terminalId === 'term_direct_1' ||
        terminalId === 'term_from_pane' ||
        terminalId === 'term_from_agents_list'
    }),
    onWorkspaceOpen: async () => ({ opened: true })
  })
  const controller = createLiveMonitorController(harness.orca, epoch)

  try {
    // 1. Direct terminalId hits terminal.focus without calling agents.list or workspace.open
    const directRes = await controller.handleLiveFocusTarget({
      kind: 'chat',
      workspaceId: 'repo1::/tmp/demo',
      terminalId: 'term_direct_1'
    })
    assert.deepEqual(directRes, { ok: true, mode: 'terminal' })
    assert.deepEqual(
      harness.calls.map((c) => c.method),
      ['terminal.focus']
    )

    // 2. paneKey starting with term_ resolves directly without agents.list
    harness.calls.length = 0
    const paneRes = await controller.handleLiveFocusTarget({
      kind: 'chat',
      workspaceId: 'repo1::/tmp/demo',
      paneKey: 'term_from_pane'
    })
    assert.deepEqual(paneRes, { ok: true, mode: 'terminal' })
    assert.deepEqual(
      harness.calls.map((c) => c.method),
      ['terminal.focus']
    )

    // 3. orcaSessionId resolves terminalId via agents.list({ workspaceId }) then calls terminal.focus
    harness.calls.length = 0
    const resolvedRes = await controller.handleLiveFocusTarget({
      kind: 'chat',
      workspaceId: 'repo1::/tmp/demo',
      paneKey: 'pane-non-term',
      orcaSessionId: 'sess-target-1'
    })
    assert.deepEqual(resolvedRes, { ok: true, mode: 'terminal' })
    assert.deepEqual(
      harness.calls.map((c) => c.method),
      ['agents.list', 'terminal.focus']
    )
    assert.deepEqual(harness.calls[0]!.params, { workspaceId: 'repo1::/tmp/demo' })
    assert.deepEqual(harness.calls[1]!.params, { terminalId: 'term_from_agents_list' })

    // 4. Invalid empty workspaceId returns invalid_target
    const invalidRes = await controller.handleLiveFocusTarget({
      kind: 'workspace',
      workspaceId: '   '
    })
    assert.deepEqual(invalidRes, { ok: false, mode: 'none', reason: 'invalid_target' })
  } finally {
    controller.dispose()
    await deactivateRuntime()
    env.cleanup()
  }
})

test('v2.4.7 live.focusTarget: workspace.open direct hit, workspace.list path fallback, capability_denied -> CLI activate fallback, and RPC wiring', async () => {
  const env = createIsolatedEnv()
  const existingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-focus-ws-'))
  try {
    // Part A: Direct workspace.open hit
    {
      const { epoch } = beginActivation()
      const harness = createFocusMockOrca({
        methods: ['workspace.open'],
        onWorkspaceOpen: async () => ({ opened: true })
      })
      const controller = createLiveMonitorController(harness.orca, epoch)
      try {
        const res = await controller.handleLiveFocusTarget({
          kind: 'workspace',
          workspaceId: `repo1::${existingDir}`,
          workspacePath: existingDir
        })
        assert.deepEqual(res, { ok: true, mode: 'workspace' })
        assert.deepEqual(harness.calls, [
          { method: 'workspace.open', params: { workspaceId: `repo1::${existingDir}` } }
        ])
      } finally {
        controller.dispose()
        await deactivateRuntime()
      }
    }

    // Part B: workspace.open fails (non-capability) -> workspace.list matches normalized path -> re-opens matched workspace id
    {
      const { epoch } = beginActivation()
      const openedIds: string[] = []
      const harness = createFocusMockOrca({
        methods: ['workspace.open', 'workspace.list'],
        onWorkspaceOpen: async ({ workspaceId }) => {
          openedIds.push(workspaceId)
          if (workspaceId === 'stale-ws-id') {
            throw Object.assign(new Error('not found'), { code: 'action_failed' })
          }
          return { opened: true }
        },
        onWorkspaceList: async () => ({
          workspaces: [
            {
              id: 'canonical-ws-id',
              path: `${existingDir}/`,
              kind: 'worktree',
              name: 'demo',
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        })
      })
      const controller = createLiveMonitorController(harness.orca, epoch)
      try {
        const res = await controller.handleLiveFocusTarget({
          kind: 'workspace',
          workspaceId: 'stale-ws-id',
          workspacePath: existingDir
        })
        assert.deepEqual(res, { ok: true, mode: 'workspace' })
        assert.deepEqual(openedIds, ['stale-ws-id', 'canonical-ws-id'])
      } finally {
        controller.dispose()
        await deactivateRuntime()
      }
    }

    // Part C: capability_denied on workspace.open -> falls back to orca worktree activate CLI
    {
      const { epoch } = beginActivation()
      const cliCalls: Array<{ bin: string; args: readonly string[]; timeout: number }> = []
      setLiveFocusCliRunnerForTest(async (bin, args, opts) => {
        cliCalls.push({ bin, args: [...args], timeout: opts.timeout })
        return { stdout: JSON.stringify({ ok: true }) }
      })
      const harness = createFocusMockOrca({
        methods: ['workspace.open', 'workspace.list'],
        onWorkspaceOpen: async () => {
          throw Object.assign(new Error('capability denied'), { code: 'capability_denied' })
        },
        onWorkspaceList: async () => {
          throw new Error('workspace.list must not be called on capability_denied')
        }
      })
      const controller = createLiveMonitorController(harness.orca, epoch)
      try {
        const res = await controller.handleLiveFocusTarget({
          kind: 'dispatch',
          workspaceId: `repo1::${existingDir}`,
          workspacePath: existingDir,
          dispatchId: 'disp_123'
        })
        assert.deepEqual(res, { ok: true, mode: 'workspace' })
        assert.equal(cliCalls.length, 1)
        assert.deepEqual(cliCalls[0]!.args, [
          'worktree',
          'activate',
          '--worktree',
          `id:repo1::${existingDir}`,
          '--json'
        ])
        assert.equal(cliCalls[0]!.timeout, 4_000)
      } finally {
        controller.dispose()
        setLiveFocusCliRunnerForTest(null)
        await deactivateRuntime()
      }
    }

    // Part D: End-to-end RPC handler registration via mountWorker
    {
      const cliCalls: string[][] = []
      setLiveFocusCliRunnerForTest(async (_bin, args) => {
        cliCalls.push([...args])
        return { stdout: JSON.stringify({ ok: true }) }
      })
      const host = mockHost({
        capabilities: [
          'storage:own',
          'notifications:show',
          'workspace:read',
          'workspace:write',
          'agent:read'
        ]
      })
      const mounted = await mountWorker(worker, { host })
      try {
        const rpcRes = await mounted.request('live.focusTarget', {
          kind: 'workspace',
          workspaceId: 'ws-rpc-id',
          workspacePath: existingDir
        })
        assert.deepEqual(rpcRes, { ok: true, mode: 'workspace' })
        assert.equal(cliCalls.length, 1)
        assert.deepEqual(cliCalls[0], [
          'worktree',
          'activate',
          '--worktree',
          `path:${existingDir}`,
          '--json'
        ])
      } finally {
        await mounted.deactivate()
        setLiveFocusCliRunnerForTest(null)
      }
    }
  } finally {
    fs.rmSync(existingDir, { recursive: true, force: true })
    env.cleanup()
  }
})

test('v2.4.7 live.focusTarget: deleted local child worktree returns workspace_closed without bogus CLI activation', async () => {
  const env = createIsolatedEnv()
  const missingDir = path.join(os.tmpdir(), `orca-deleted-child-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  try {
    // 1. workspace.open fails + workspace.list (untruncated) has no match -> workspace_closed
    {
      const { epoch } = beginActivation()
      const harness = createFocusMockOrca({
        methods: ['workspace.open', 'workspace.list'],
        onWorkspaceOpen: async () => {
          throw Object.assign(new Error('not found'), { code: 'action_failed' })
        },
        onWorkspaceList: async () => ({ workspaces: [], truncated: false })
      })
      const controller = createLiveMonitorController(harness.orca, epoch)
      try {
        const res = await controller.handleLiveFocusTarget({
          kind: 'dispatch',
          workspaceId: `repo1::${missingDir}`,
          workspacePath: missingDir
        })
        assert.deepEqual(res, { ok: false, mode: 'none', reason: 'workspace_closed' })
      } finally {
        controller.dispose()
        await deactivateRuntime()
      }
    }

    // 2. capability_denied on workspace.open + deleted local path -> returns workspace_closed before invoking CLI
    {
      const { epoch } = beginActivation()
      let cliCalled = false
      setLiveFocusCliRunnerForTest(async () => {
        cliCalled = true
        return { stdout: JSON.stringify({ ok: true }) }
      })
      const harness = createFocusMockOrca({
        methods: ['workspace.open'],
        onWorkspaceOpen: async () => {
          throw Object.assign(new Error('denied'), { code: 'capability_denied' })
        }
      })
      const controller = createLiveMonitorController(harness.orca, epoch)
      try {
        const res = await controller.handleLiveFocusTarget({
          kind: 'workspace',
          workspaceId: `repo1::${missingDir}`
        })
        assert.deepEqual(res, { ok: false, mode: 'none', reason: 'workspace_closed' })
        assert.equal(cliCalled, false)
      } finally {
        controller.dispose()
        setLiveFocusCliRunnerForTest(null)
        await deactivateRuntime()
      }
    }

    // 3. CLI reports not_found on non-path workspaceId -> workspace_closed
    {
      const { epoch } = beginActivation()
      setLiveFocusCliRunnerForTest(async () => ({
        stdout: JSON.stringify({ ok: false, error: 'worktree not_found' })
      }))
      const harness = createFocusMockOrca({ methods: [] })
      const controller = createLiveMonitorController(harness.orca, epoch)
      try {
        const res = await controller.handleLiveFocusTarget({
          kind: 'workspace',
          workspaceId: 'deleted-remote-id'
        })
        assert.deepEqual(res, { ok: false, mode: 'none', reason: 'workspace_closed' })
      } finally {
        controller.dispose()
        setLiveFocusCliRunnerForTest(null)
        await deactivateRuntime()
      }
    }
  } finally {
    env.cleanup()
  }
})

test('v2.4.7 live.focusTarget: concurrent rapid click 2 supersedes slow agents.list of click 1 (click 1 never calls workspace.open)', async () => {
  const env = createIsolatedEnv()
  const { epoch } = beginActivation()
  let agentsListEntered!: () => void
  const agentsListEnteredPromise = new Promise<void>((resolve) => {
    agentsListEntered = resolve
  })
  let releaseAgentsList!: (val: {
    agents: Array<{
      terminalId: string | null
      title: string | null
      agent: string | null
      state: 'working'
      stateStartedAt: number
      sessionId?: string | null
    }>
  }) => void

  const openedWorkspaceIds: string[] = []
  const focusedTerminalIds: string[] = []

  const harness = createFocusMockOrca({
    methods: ['agents.list', 'terminal.focus', 'workspace.open'],
    onAgentsList: () => {
      agentsListEntered()
      return new Promise((resolve) => {
        releaseAgentsList = resolve
      })
    },
    onTerminalFocus: async ({ terminalId }) => {
      focusedTerminalIds.push(terminalId)
      return { focused: true }
    },
    onWorkspaceOpen: async ({ workspaceId }) => {
      openedWorkspaceIds.push(workspaceId)
      return { opened: true }
    }
  })

  const controller = createLiveMonitorController(harness.orca, epoch)
  try {
    // Click 1 starts slow agents.list lookup for ws-1
    const click1Promise = controller.handleLiveFocusTarget({
      kind: 'chat',
      workspaceId: 'repo1::/tmp/ws-1',
      orcaSessionId: 'sess-slow-1'
    })
    await agentsListEnteredPromise

    // Click 2 arrives immediately for ws-2 and wins
    const click2Res = await controller.handleLiveFocusTarget({
      kind: 'workspace',
      workspaceId: 'repo2::/tmp/ws-2'
    })
    assert.deepEqual(click2Res, { ok: true, mode: 'workspace' })

    // Release slow agents.list of click 1 -> MUST return superseded and never call terminal.focus or workspace.open for ws-1
    releaseAgentsList({
      agents: [
        {
          terminalId: 'term_stale_1',
          title: 'Stale Chat',
          agent: 'antigravity',
          state: 'working',
          stateStartedAt: Date.now(),
          sessionId: 'sess-slow-1'
        }
      ]
    })
    const click1Res = await click1Promise
    assert.deepEqual(click1Res, { ok: false, mode: 'none', reason: 'superseded' })
    assert.deepEqual(focusedTerminalIds, [])
    assert.deepEqual(openedWorkspaceIds, ['repo2::/tmp/ws-2'])
  } finally {
    controller.dispose()
    await deactivateRuntime()
    env.cleanup()
  }
})

test('v2.4.7 live.focusTarget: ORCA_MODEL_ROUTER_SKIP_CLI=1 guard blocks CLI invocation even when live collector mock runner is active', async () => {
  const env = createIsolatedEnv()
  const existingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-focus-skip-'))
  const { epoch } = beginActivation()
  try {
    process.env.ORCA_MODEL_ROUTER_SKIP_CLI = '1'
    setLiveFocusCliRunnerForTest(null)
    // Even if live monitor collector has a test runner active, focus CLI guard remains strictly independent
    worker.setLiveCommandRunnerForTest(makeTwoWorkspaceLiveRunner())
    assert.equal(canRunLiveFocusCli(), false)

    // 1. Host without workspace.open/terminal.focus returns skipped_isolated cleanly without spawning CLI
    const isolatedHarness = createFocusMockOrca({ methods: [] })
    const isolatedController = createLiveMonitorController(isolatedHarness.orca, epoch)
    try {
      const res = await isolatedController.handleLiveFocusTarget({
        kind: 'workspace',
        workspaceId: `repo1::${existingDir}`,
        workspacePath: existingDir
      })
      assert.deepEqual(res, { ok: true, mode: 'skipped_isolated' })
    } finally {
      isolatedController.dispose()
    }

    // 2. Host with workspace.open rejecting capability_denied does NOT spawn CLI when SKIP_CLI=1
    const deniedHarness = createFocusMockOrca({
      methods: ['workspace.open'],
      onWorkspaceOpen: async () => {
        throw Object.assign(new Error('denied'), { code: 'capability_denied' })
      }
    })
    const deniedController = createLiveMonitorController(deniedHarness.orca, epoch)
    try {
      const res = await deniedController.handleLiveFocusTarget({
        kind: 'workspace',
        workspaceId: `repo1::${existingDir}`,
        workspacePath: existingDir
      })
      assert.deepEqual(res, { ok: false, mode: 'none', reason: 'unavailable' })
    } finally {
      deniedController.dispose()
    }
  } finally {
    await deactivateRuntime()
    fs.rmSync(existingDir, { recursive: true, force: true })
    env.cleanup()
  }
})

test('v2.4.7 live-service: readCurrentStagesAndLocale caches by mtimeMs/size and invalidates on file change, removal, or dispose', async () => {
  const env = createIsolatedEnv()
  try {
    // Save a valid routing config to disk via mounted worker
    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const mounted = await mountWorker(worker, { host })
    const savedEn = await mounted.request('routing.save', {
      locale: 'en',
      syncGlobalRules: false,
      stages: {
        plan: { strategy: 'primary_fallback', models: [], note: '' },
        build: {
          strategy: 'primary_fallback',
          models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'high' }],
          note: ''
        },
        review: { strategy: 'risk_tiered', models: [], note: '' },
        ops: { strategy: 'primary_fallback', models: [], note: '' }
      },
      expectedUpdatedAt: null
    })
    await mounted.deactivate()

    const routingJsonPath = path.join(env.homeDir, '.orca', 'model-routing.json')
    resetLiveStagesCacheForTest()

    // 1. First read populates cache (1 disk read)
    const first = readCurrentStagesAndLocale()
    assert.equal(first.locale, 'en')
    assert.equal(first.stages.build.models[0]?.model, 'antigravity/gemini-2.5-pro')
    assert.equal(getLiveStagesDiskReadCountForTest(), 1)

    // 2. Repeated reads with unchanged mtimeMs & size hit cache (0 additional disk reads)
    const second = readCurrentStagesAndLocale()
    const third = readCurrentStagesAndLocale()
    assert.equal(second.locale, 'en')
    assert.equal(third.stages.build.models[0]?.model, 'antigravity/gemini-2.5-pro')
    assert.equal(getLiveStagesDiskReadCountForTest(), 1)

    // 3. Modify file content & mtime -> cache invalidates and re-reads from disk (count = 2)
    const updatedCfg = {
      ...savedEn.config,
      locale: 'zh',
      updatedAt: savedEn.config.updatedAt + 1_000
    }
    fs.writeFileSync(routingJsonPath, JSON.stringify(updatedCfg, null, 2) + '\n', 'utf8')
    const statNow = fs.statSync(routingJsonPath)
    const futureSec = statNow.mtimeMs / 1000 + 5
    fs.utimesSync(routingJsonPath, futureSec, futureSec)

    const afterEdit = readCurrentStagesAndLocale()
    assert.equal(afterEdit.locale, 'zh')
    assert.equal(getLiveStagesDiskReadCountForTest(), 2)

    // Subsequent unchanged read hits updated cache (count stays 2)
    const afterEditCached = readCurrentStagesAndLocale()
    assert.equal(afterEditCached.locale, 'zh')
    assert.equal(getLiveStagesDiskReadCountForTest(), 2)

    // 4. controller.dispose() clears cache -> next read hits disk again (count = 3)
    const { epoch } = beginActivation()
    const focusHarness = createFocusMockOrca({ methods: [] })
    const controller = createLiveMonitorController(focusHarness.orca, epoch)
    controller.dispose()
    await deactivateRuntime()

    const afterDispose = readCurrentStagesAndLocale()
    assert.equal(afterDispose.locale, 'zh')
    assert.equal(getLiveStagesDiskReadCountForTest(), 3)

    // 5. Removing routing file invalidates cache and falls back cleanly to empty config
    fs.unlinkSync(routingJsonPath)
    const afterDelete = readCurrentStagesAndLocale()
    assert.equal(afterDelete.locale, 'en')
    assert.equal(afterDelete.stages.build.models.length, 0)
    assert.equal(getLiveStagesDiskReadCountForTest(), 4)
  } finally {
    env.cleanup()
  }
})
