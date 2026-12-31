// Unit & UI tests for Token Usage & Official API Cost analytics (v2.5.0).
// Strictly synthetic fixtures — zero real home paths, emails, tokens, or prompts.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { handleTabChange } from './panel/actions-helpers'
import { createEmptyConfig } from './types'
import {
  aggregateUsageEvents,
  clearUsageCollectorCache,
  collectUsageSnapshot,
  normalizeUsageProjectName,
  type UsageEventRecord
} from './usage/collector'
import {
  calculateUsageCostUsd,
  computeCacheHitRate,
  formatTokenCount,
  formatUsd,
  lookupOfficialModelPrice,
  normalizeUsageModelName
} from './usage/pricing'
import type { UsageSnapshot } from './usage/types'

test('pricing: model normalization, official rates, unpriced guards, and cost math', () => {
  assert.equal(normalizeUsageModelName('antigravity/gemini-4-neon-high'), 'gemini-4-neon')
  assert.equal(normalizeUsageModelName('workbuddy/cn:deepseek-v4.1-flash'), 'deepseek-v4.1-flash')
  assert.equal(normalizeUsageModelName('claude-opus-5-5-thinking'), 'claude-opus-5-5')

  const neonPrice = lookupOfficialModelPrice('antigravity/gemini-4-neon-high')
  assert.ok(neonPrice)
  assert.equal(neonPrice.input, 3)
  assert.equal(neonPrice.output, 15)

  // Private / local / unknown models must NEVER be guessed
  assert.equal(lookupOfficialModelPrice('ollama/qwen2.5'), null)
  assert.equal(lookupOfficialModelPrice('custom/my-relay-model'), null)
  assert.equal(lookupOfficialModelPrice('unknown'), null)
  assert.equal(lookupOfficialModelPrice('<synthetic>'), null)

  // Cost calculation: 1M uncached in ($3) + 2M cache read ($0.30) + 100K out ($1.50) = $4.80
  const cost = calculateUsageCostUsd(
    {
      inputTokens: 1_000_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 0,
      outputTokens: 100_000
    },
    neonPrice
  )
  assert.ok(cost !== null && Math.abs(cost - 4.8) < 1e-6)
  assert.equal(computeCacheHitRate(1_000_000, 3_000_000), 75)
  assert.equal(formatTokenCount(2_500_000), '2.50M')
  assert.equal(formatTokenCount(12_300), '12.3K')
  assert.equal(formatUsd(4.8), '$4.800')
  assert.equal(formatUsd(123.456), '$123.46')
  assert.equal(formatUsd(null), '—')
})

test('collector: normalizeUsageProjectName collapses child worktrees and aggregates multi-model shares', () => {
  assert.equal(normalizeUsageProjectName('/tmp/dev/orca/workspaces/venus/ssd-fix-a4'), 'venus')
  assert.equal(normalizeUsageProjectName('/tmp/dev/Projects/venus'), 'venus')
  assert.equal(normalizeUsageProjectName('/tmp/dev/.orca/bots/bot-2'), 'bot-2')

  const now = Date.parse('2027-01-01T00:00:00.000Z')
  const events: UsageEventRecord[] = [
    {
      timestamp: now - 3600_000, // within 1d
      projectKey: 'venus',
      projectName: 'venus',
      model: 'gemini-4-neon',
      inputTokens: 500_000,
      outputTokens: 100_000,
      cacheReadTokens: 400_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      turns: 2
    },
    {
      timestamp: now - 7200_000, // within 1d
      projectKey: 'venus',
      projectName: 'venus',
      model: 'gpt-6.3-astra',
      inputTokens: 500_000,
      outputTokens: 100_000,
      cacheReadTokens: 400_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      turns: 1
    },
    {
      timestamp: now - 10 * 24 * 3600_000, // 10 days ago (excluded from 7d, included in 30d)
      projectKey: 'venus',
      projectName: 'venus',
      model: 'claude-opus-5-5',
      inputTokens: 100_000,
      outputTokens: 100_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      turns: 1
    }
  ]

  const snap7d = aggregateUsageEvents(events, '7d', now, ['antigravity', 'codex'])
  assert.equal(snap7d.totals.projectCount, 1)
  assert.equal(snap7d.totals.modelCount, 2)
  assert.equal(snap7d.totals.totalTokens, 2_000_000)
  const venus7d = snap7d.projects[0]!
  assert.equal(venus7d.models.length, 2)
  // Each model has exactly 1M / 2M = 50% token share
  assert.equal(Math.round(venus7d.models[0]!.sharePercent), 50)
  assert.equal(Math.round(venus7d.models[1]!.sharePercent), 50)
  // Cost: neon (1.5 + 0.06 + 1.5 = 3.06) + astra (4.0 + 0.16 + 4.0 = 8.16) = 11.22
  assert.ok(venus7d.estimatedCostUsd !== null && Math.abs(venus7d.estimatedCostUsd - 11.22) < 1e-6)

  const snap30d = aggregateUsageEvents(events, '30d', now, ['antigravity', 'codex'])
  assert.equal(snap30d.totals.modelCount, 3)
  assert.equal(snap30d.totals.totalTokens, 2_200_000)
})

test('collector: reads synthetic AGY, Codex, OpenCode DB, and Grok usage.json without double-counting cache', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-usage-'))
  const tmpAppData = path.join(tmpHome, 'appdata')
  const now = Date.parse('2027-01-01T12:00:00.000Z')
  try {
    // 1. Codex session JSONL (input_tokens includes cached_input_tokens!)
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2027', '01', '01')
    fs.mkdirSync(codexDir, { recursive: true })
    const codexFile = path.join(codexDir, 'sess.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/dev/orca/workspaces/alpha/fix-1' } }),
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2027-01-01T11:00:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 800,
                cache_write_input_tokens: 0,
                output_tokens: 100,
                reasoning_output_tokens: 20
              }
            }
          }
        })
      ].join('\n'),
      'utf8'
    )

    // 2. Grok usage.json (inputTokens includes cachedReadTokens!)
    const grokSessDir = path.join(tmpHome, '.grok', 'sessions', encodeURIComponent('/tmp/dev/Projects/alpha'), 's1')
    fs.mkdirSync(grokSessDir, { recursive: true })
    fs.writeFileSync(
      path.join(grokSessDir, 'usage.json'),
      JSON.stringify({
        sessionId: 's1',
        updatedAt: '2027-01-01T11:30:00.000Z',
        session: {
          turnCount: 1,
          modelUsage: {
            'grok-4.7-build-fast': {
              inputTokens: 500,
              cachedReadTokens: 300,
              cacheCreationTokens: 0,
              outputTokens: 50,
              reasoningTokens: 10,
              modelCalls: 2
            }
          }
        }
      }),
      'utf8'
    )

    // 3. OpenCode SQLite session_v2
    const ocDir = path.join(tmpHome, '.local', 'share', 'opencode')
    fs.mkdirSync(ocDir, { recursive: true })
    const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'))
    ocDb.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        directory TEXT,
        model TEXT,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER,
        time_updated INTEGER,
        time_created INTEGER
      );
      INSERT INTO session_v2 VALUES (
        'oc1', '/tmp/dev/Projects/alpha',
        '{"id":"cn:deepseek-v4.1-flash","providerID":"workbuddy"}',
        200, 50, 0, 1000, 0, ${now - 600_000}, ${now - 700_000}
      );
    `)
    ocDb.close()

    clearUsageCollectorCache()
    const snap = await collectUsageSnapshot({
      range: '1d',
      forceRefresh: true,
      nowMs: now,
      homeDir: tmpHome,
      appDataDir: tmpAppData
    })

    assert.equal(snap.totals.projectCount, 1)
    assert.equal(snap.projects[0]?.projectName, 'alpha')
    assert.equal(snap.totals.modelCount, 3)
    // Uncached input: codex (200) + grok (200) + opencode (200) = 600
    assert.equal(snap.totals.inputTokens, 600)
    // Cache read: codex (800) + grok (300) + opencode (1000) = 2100
    assert.equal(snap.totals.cacheReadTokens, 2100)
    // Output: codex (100) + grok (50) + opencode (50) = 200
    assert.equal(snap.totals.outputTokens, 200)
    // Total: 600 + 2100 + 200 = 2900
    assert.equal(snap.totals.totalTokens, 2900)
    assert.ok(snap.totals.estimatedCostUsd !== null && snap.totals.estimatedCostUsd > 0)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
    clearUsageCollectorCache()
  }
})

test('panel: Usage tab sits between Status and Guide and switches ranges cleanly (EN & ZH)', async () => {
  const now = Date.parse('2027-01-01T12:00:00.000Z')
  const requestedRanges: string[] = []
  const makeUsageSnap = (range: '1d' | '3d' | '7d' | '30d' | '365d'): UsageSnapshot => ({
    generatedAt: now,
    range,
    rangeStartAt: now - 86_400_000,
    totals: {
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 300_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 420_000,
      turns: 5,
      estimatedCostUsd: 1.25,
      unpricedTokens: 0,
      cacheHitRate: 75,
      projectCount: 1,
      modelCount: 1
    },
    projects: [
      {
        projectKey: 'venus',
        projectName: 'venus',
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 300_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 420_000,
        turns: 5,
        cacheHitRate: 75,
        estimatedCostUsd: 1.25,
        unpricedTokens: 0,
        sharePercent: 100,
        costSharePercent: 100,
        models: [
          {
            model: 'gemini-4-neon',
            inputTokens: 100_000,
            outputTokens: 20_000,
            cacheReadTokens: 300_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 420_000,
            turns: 5,
            unitPrice: { input: 3, cached: 0.15, cacheWrite: 3, output: 15 },
            estimatedCostUsd: 1.25,
            sharePercent: 100,
            costSharePercent: 100,
            cacheHitRate: 75
          }
        ]
      }
    ],
    models: [
      {
        model: 'gemini-4-neon',
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 300_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 420_000,
        turns: 5,
        unitPrice: { input: 3, cached: 0.15, cacheWrite: 3, output: 15 },
        estimatedCostUsd: 1.25,
        sharePercent: 100,
        costSharePercent: 100,
        cacheHitRate: 75
      }
    ],
    sourcesScanned: ['antigravity']
  })

  const config = createEmptyConfig('zh')
  const routingSnap = {
    revision: 1,
    workerInstanceId: 'w-1',
    trigger: 'request' as const,
    config,
    markdownPreview: '# Preview\n',
    jsonPreview: '{}\n',
    diagnostics: {
      checkedAt: now,
      routingJsonPath: '~/.orca/model-routing.json',
      routingMdPath: '~/.orca/model-routing.md',
      syncState: 'uninitialized' as const,
      configBlockedReason: null,
      corruptFingerprint: null,
      configSha256: null,
      configSource: 'default' as const,
      hermesDetected: false,
      hermesAccounts: [],
      hermesPoolSummary: null,
      hermesQuotaSummary: null,
      syncTargets: [],
      discoveredModels: [],
      warnings: [],
      routeAlerts: [],
      unavailablePrefixes: []
    }
  }

  const host = mockHost({
    requests: {
      'routing.get': () => routingSnap,
      'live.get': () => ({
        generatedAt: now,
        focusedWorkspaceId: null,
        focusedDisplayName: null,
        cliAvailable: false,
        unavailableReason: null,
        workspaces: [],
        hermesProcesses: [],
        statusBarText: 'Live: Idle',
        statusBarTone: 'neutral' as const,
        statusBarTooltip: 'Idle'
      }),
      'live.consumeOpenIntent': () => ({ openLive: false }),
      'usage.get': (input) => {
        const r = (input?.range ?? '7d') as '1d' | '3d' | '7d' | '30d' | '365d'
        requestedRanges.push(r)
        return makeUsageSnap(r)
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    const tabsNode = ui.find({ type: 'Tabs' })
    assert.ok(tabsNode)
    const tabLabels = ui.findAll({ type: 'Tab' }).map((t) => String(t.props?.label ?? t.label ?? ''))
    const statusIdx = tabLabels.indexOf('状态')
    const usageIdx = tabLabels.indexOf('用量')
    const memoryIdx = tabLabels.indexOf('规则')
    assert.ok(statusIdx >= 0 && usageIdx > statusIdx && memoryIdx > usageIdx, JSON.stringify(tabLabels))

    handleTabChange('usage')
    await ui.settled()
    assert.ok(ui.find({ type: 'Text', text: '$1.250' }))
    assert.ok(ui.find({ type: 'Text', text: 'venus' }))
    assert.ok(ui.find({ type: 'Button', text: '1天' }))
    assert.ok(ui.find({ type: 'Button', text: '3天' }))
    assert.ok(ui.find({ type: 'Button', text: '1周' }))
    assert.ok(ui.find({ type: 'Button', text: '1月' }))
    assert.ok(ui.find({ type: 'Button', text: '1年' }))

    await ui.press({ type: 'Button', text: '1月' })
    await ui.settled()
    assert.deepEqual(requestedRanges, ['7d', '30d'])
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})

test('collector R2 regressions: 1d->365d OpenCode cache, ollama unpriced, Codex reset, Claude dedup, Grok per-turn', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mr-usage-r2-'))
  const tmpAppData = path.join(tmpHome, 'appdata')
  const now = Date.parse('2027-01-01T12:00:00.000Z')
  try {
    // 1. OpenCode DB with 1 recent row (100 tok) + 1 old row (200 tok, 100d ago) + 1 ollama row (must stay unpriced!)
    const ocDir = path.join(tmpHome, '.local', 'share', 'opencode')
    fs.mkdirSync(ocDir, { recursive: true })
    const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'))
    ocDb.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        directory TEXT,
        model TEXT,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER,
        time_updated INTEGER,
        time_created INTEGER
      );
      INSERT INTO session_v2 VALUES (
        'oc_recent', '/tmp/dev/Projects/beta',
        '{"id":"cn:deepseek-v4.1-flash","providerID":"workbuddy"}',
        80, 20, 0, 0, 0, ${now - 3600_000}, ${now - 3700_000}
      );
      INSERT INTO session_v2 VALUES (
        'oc_old', '/tmp/dev/Projects/beta',
        '{"id":"cn:deepseek-v4.1-flash","providerID":"workbuddy"}',
        150, 50, 0, 0, 0, ${now - 100 * 86_400_000}, ${now - 100 * 86_400_000}
      );
      INSERT INTO session_v2 VALUES (
        'oc_ollama', '/tmp/dev/Projects/beta',
        '{"id":"qwen2.5","providerID":"ollama"}',
        500, 100, 0, 0, 0, ${now - 1800_000}, ${now - 1900_000}
      );
    `)
    ocDb.close()

    // 2. Codex reset (1000 -> 1000 -> 200 -> 500) + missing model must stay unknown/unpriced
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2027', '01', '01')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.writeFileSync(
      path.join(codexDir, 'reset.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/dev/Projects/gamma' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2027-01-01T10:00:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 0 } } } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2027-01-01T10:05:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 0 } } } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2027-01-01T10:10:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 0 } } } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2027-01-01T10:15:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 0 } } } })
      ].join('\n'),
      'utf8'
    )

    // 3. Claude Code duplicate requestId+message.id rows (text + tool_use block) must dedup to 120, not 240
    const claudeDir = path.join(tmpHome, '.claude', 'projects', '-tmp-dev-Projects-delta')
    fs.mkdirSync(claudeDir, { recursive: true })
    fs.writeFileSync(
      path.join(claudeDir, 'sess.jsonl'),
      [
        JSON.stringify({ requestId: 'req_1', timestamp: '2027-01-01T11:00:00.000Z', message: { id: 'msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 20 } } }),
        JSON.stringify({ requestId: 'req_1', timestamp: '2027-01-01T11:00:01.000Z', message: { id: 'msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 20 } } })
      ].join('\n'),
      'utf8'
    )

    // 4. Grok per-turn timestamps: turn 1 (40d ago) excluded from 1d, turn 2 (1h ago) included in 1d
    const grokDir = path.join(tmpHome, '.grok', 'sessions', encodeURIComponent('/tmp/dev/Projects/epsilon'), 'gs1')
    fs.mkdirSync(grokDir, { recursive: true })
    fs.writeFileSync(
      path.join(grokDir, 'usage.json'),
      JSON.stringify({
        sessionId: 'gs1',
        updatedAt: '2027-01-01T11:00:00.000Z',
        turns: [
          { endedAt: new Date(now - 40 * 86_400_000).toISOString(), modelUsage: { 'grok-4.7-build-fast': { inputTokens: 900, cachedReadTokens: 0, outputTokens: 100, modelCalls: 1 } } },
          { endedAt: new Date(now - 3600_000).toISOString(), modelUsage: { 'grok-4.7-build-fast': { inputTokens: 200, cachedReadTokens: 0, outputTokens: 50, modelCalls: 1 } } }
        ]
      }),
      'utf8'
    )

    clearUsageCollectorCache()
    const snap1d = await collectUsageSnapshot({ range: '1d', forceRefresh: true, nowMs: now, homeDir: tmpHome, appDataDir: tmpAppData })
    const snap365d = await collectUsageSnapshot({ range: '365d', forceRefresh: true, nowMs: now, homeDir: tmpHome, appDataDir: tmpAppData })

    // OpenCode: 1d must NOT cache-poison 365d!
    const beta1d = snap1d.projects.find((p) => p.projectName === 'beta')!
    const beta365d = snap365d.projects.find((p) => p.projectName === 'beta')!
    assert.equal(beta1d.totalTokens, 700) // 100 recent + 600 ollama
    assert.equal(beta365d.totalTokens, 900) // 100 recent + 200 old + 600 ollama
    // ollama/qwen2.5 must be strictly unpriced!
    const ollamaModel = beta1d.models.find((m) => m.model === 'qwen2.5')!
    assert.equal(ollamaModel.estimatedCostUsd, null)
    assert.equal(ollamaModel.unitPrice, null)

    // Codex: reset total = 1000 + 200 + 300 = 1500, model = unknown (unpriced!)
    const gamma = snap1d.projects.find((p) => p.projectName === 'gamma')!
    assert.equal(gamma.totalTokens, 1500)
    assert.equal(gamma.models[0]?.model, 'unknown')
    assert.equal(gamma.estimatedCostUsd, null)

    // Claude: deduplicated to 120, not 240
    const delta = snap1d.projects.find((p) => p.projectName === 'delta')!
    assert.equal(delta.totalTokens, 120)

    // Grok: 1d includes only turn 2 (250), 365d includes both (1250)
    const eps1d = snap1d.projects.find((p) => p.projectName === 'epsilon')!
    const eps365d = snap365d.projects.find((p) => p.projectName === 'epsilon')!
    assert.equal(eps1d.totalTokens, 250)
    assert.equal(eps365d.totalTokens, 1250)

    // 5. Mixed paid + unpriced same model name must NEVER poison the paid bucket
    const mixedSnap = aggregateUsageEvents(
      [
        {
          timestamp: now - 1000,
          projectKey: 'paid-proj',
          projectName: 'paid-proj',
          model: 'qwen2.5',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          turns: 1
        },
        {
          timestamp: now - 1000,
          projectKey: 'local-proj',
          projectName: 'local-proj',
          model: 'qwen2.5',
          inputTokens: 100,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          turns: 1,
          unpriced: true
        }
      ],
      '1d',
      now,
      ['opencode']
    )
    assert.ok(mixedSnap.totals.estimatedCostUsd !== null && Math.abs(mixedSnap.totals.estimatedCostUsd - 0.4) < 1e-6)
    assert.equal(mixedSnap.totals.unpricedTokens, 100)
    assert.equal(mixedSnap.models.length, 2)

    // 6. OpenCode session_message folds separate reasoning into output once and includes compaction rows
    const ocMsgHome = path.join(tmpHome, 'oc-msg-home')
    const ocMsgDir = path.join(ocMsgHome, '.local', 'share', 'opencode')
    fs.mkdirSync(ocMsgDir, { recursive: true })
    const ocMsgDb = new DatabaseSync(path.join(ocMsgDir, 'opencode.db'))
    ocMsgDb.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session_v2 VALUES ('s1', '/tmp/dev/Projects/zeta');
      INSERT INTO session_message VALUES ('m1', 's1', 'assistant', ${now - 3600_000}, '{"model":{"providerID":"workbuddy","id":"cn:deepseek-v4.1-flash"},"tokens":{"input":100,"output":20,"reasoning":200,"cache":{"read":0,"write":0}}}');
      INSERT INTO session_message VALUES ('m2', 's1', 'compaction', ${now - 1800_000}, '{"model":{"providerID":"workbuddy","id":"cn:deepseek-v4.1-flash"},"tokens":{"input":50,"output":10,"reasoning":0,"cache":{"read":40,"write":0}}}');
    `)
    ocMsgDb.close()
    clearUsageCollectorCache()
    const ocMsgSnap = await collectUsageSnapshot({
      range: '1d',
      forceRefresh: true,
      nowMs: now,
      homeDir: ocMsgHome,
      appDataDir: path.join(ocMsgHome, 'appdata')
    })
    assert.equal(ocMsgSnap.totals.inputTokens, 150)
    assert.equal(ocMsgSnap.totals.outputTokens, 230) // 20 + 200 reasoning + 10 compaction
    assert.equal(ocMsgSnap.totals.cacheReadTokens, 40)
    assert.equal(ocMsgSnap.totals.reasoningTokens, 200)
    assert.equal(ocMsgSnap.totals.totalTokens, 420)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
    clearUsageCollectorCache()
  }
})
