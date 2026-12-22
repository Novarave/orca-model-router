// Worker runtime, RPC handlers, commands, epoch isolation, and external file watcher tests.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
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
