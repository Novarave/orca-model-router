// Storage, bilingual rendering, security fences, optimistic locking, and DAG boundary tests.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, test } from 'orca/testing'
import {
  clearLiveCollectorCache,
  collectLiveMonitorSnapshot,
  loadStageDispatchRuns,
  type LiveCommandRunner
} from './live/collector'
import {
  clearHermesSessionCache,
  loadHermesSessionModels,
  scratchDirHashForOrcaSessionId
} from './live/hermes-sessions'
import {
  clearOrcaDbCache,
  computeSqliteFileFingerprint,
  loadOrcaSessionModels,
  loadOrcaTaskTitles
} from './live/orca-db'
import {
  AGY_STALE_THRESHOLD_MS,
  AUTO_QUOTA_SYNC_INTERVAL_MS,
  CODEX_STALE_THRESHOLD_MS,
  invokeCodexUsageProbe,
  parseCodexWhamUsageOutput,
  refreshAccountQuotas,
  setCodexUsageRunnerForTest
} from './storage/probes-accounts'
import {
  BACKUP_SUFFIX,
  CORRUPT_BACKUP_PREFIX,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_KNOWN_HEADER_EN,
  MANAGED_BLOCK_KNOWN_HEADER_ZH,
  MANAGED_BLOCK_SIGNATURE,
  MANAGED_BLOCK_START,
  ModelRouterError,
  clearAccountQuotaCache,
  clearCliModelsCache,
  clearCliModelsOnlyCache,
  collectAccountQuotas,
  collectDiagnostics,
  createSingleFlightCache,
  discoverHermesConfigModels,
  extractReferencedOrcaProviders,
  findOrcaCliBinary,
  hasStrictSignedBlock,
  inspectMarkers,
  normalizeRoutingInput,
  parseAgyUsageOutput,
  parseOrcaAccountListOutput,
  parseOrcaAgentModelsOutput,
  readFromDisk,
  removeManagedBlockFromText,
  removeManagedBlocksFromDisk,
  renderManagedRuleBlock,
  renderRoutingJson,
  renderRoutingMarkdown,
  setAccountQuotaRunnerForTest,
  setAgyUsageRunnerForTest,
  setBeforeBackupPublishHookForTest,
  setCliModelsRunnerForTest,
  setHermesCliRunnerForTest,
  syncToDisk,
  upsertManagedBlock,
  validateStoredConfig,
  writeBackupExclusive
} from './storage-sync'
import {
  OPENCODE_GPT_EFFORTS,
  buildDispatchMap,
  createEmptyConfig,
  type RoutingConfig
} from './types'

function withTempHome<T>(fn: (homeDir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-router-storage-'))
  return Promise.resolve(fn(dir)).finally(() => {
    setBeforeBackupPublishHookForTest(null)
    fs.rmSync(dir, { recursive: true, force: true })
  })
}

function makeSampleConfig(locale: 'en' | 'zh' = 'en', updatedAt = 1766121600000): RoutingConfig {
  const stages: RoutingConfig['stages'] = {
    plan: {
      strategy: 'primary_fallback',
      models: [{ model: 'claude/claude-opus-4', effort: 'high' }],
      note: ''
    },
    build: {
      strategy: 'parallel_split',
      models: [
        { model: 'antigravity/gemini-2.5-pro', effort: 'high' },
        { model: 'claude/claude-sonnet-4', effort: 'medium' }
      ],
      note: ''
    },
    review: {
      strategy: 'risk_tiered',
      models: [
        { model: 'codex/gpt-5', effort: 'high' },
        { model: 'claude/claude-opus-4', effort: 'high' }
      ],
      note: ''
    },
    ops: {
      strategy: 'primary_fallback',
      models: [],
      note: ''
    }
  }
  return {
    schemaVersion: 3,
    locale,
    syncGlobalRules: true,
    updatedAt,
    stages,
    dispatch: buildDispatchMap(stages)
  }
}

test('bilingual managed rule blocks are <= 20 lines, include fast failover, and switch EN <-> ZH seamlessly', () => {
  const enCfg = makeSampleConfig('en')
  const zhCfg = makeSampleConfig('zh')

  const enBlock = renderManagedRuleBlock(enCfg)
  const zhBlock = renderManagedRuleBlock(zhCfg)

  const enLines = enBlock.split('\n')
  const zhLines = zhBlock.split('\n')
  assert.ok(enLines.length <= 20, `EN managed block exceeded 20 lines: ${enLines.length}`)
  assert.ok(zhLines.length <= 20, `ZH managed block exceeded 20 lines: ${zhLines.length}`)

  assert.ok(enBlock.includes(MANAGED_BLOCK_SIGNATURE))
  assert.ok(enBlock.includes(MANAGED_BLOCK_KNOWN_HEADER_EN))
  assert.ok(enBlock.includes('**0s**') && enBlock.includes('90-120s'))
  assert.ok(enBlock.includes('stage-dispatch.py'))
  assert.ok(enBlock.includes('Unassigned'))

  assert.ok(zhBlock.includes(MANAGED_BLOCK_SIGNATURE))
  assert.ok(zhBlock.includes(MANAGED_BLOCK_KNOWN_HEADER_ZH))
  assert.ok(zhBlock.includes('0 秒等待') && zhBlock.includes('90–120 秒'))
  assert.ok(zhBlock.includes('stage-dispatch.py'))
  assert.ok(zhBlock.includes('未分配'))

  assert.equal(hasStrictSignedBlock(enBlock), true)
  assert.equal(hasStrictSignedBlock(zhBlock), true)

  // Seamless EN -> ZH -> EN upsert without malformed marker error
  const userHeader = '# My Personal Rules\n\nKeep everything concise.\n'
  const withEn = upsertManagedBlock(userHeader, enBlock)
  assert.equal(inspectMarkers(withEn).kind, 'valid')
  const switchedToZh = upsertManagedBlock(withEn, zhBlock)
  assert.equal(inspectMarkers(switchedToZh).kind, 'valid')
  assert.ok(switchedToZh.includes('# My Personal Rules'))
  assert.ok(switchedToZh.includes(MANAGED_BLOCK_KNOWN_HEADER_ZH))
  assert.equal(switchedToZh.includes(MANAGED_BLOCK_KNOWN_HEADER_EN), false)

  const enMd = renderRoutingMarkdown(enCfg)
  const zhMd = renderRoutingMarkdown(zhCfg)
  assert.ok(enMd.includes('## 2.5 Deterministic Dispatch Decision Table'))
  assert.ok(enMd.includes('Primary: agy/gemini-2.5-pro (high)'))
  assert.ok(zhMd.includes('## 2.5 确定性派发决策表'))
  assert.ok(zhMd.includes('主用：agy/gemini-2.5-pro（high）'))
})

test('parseOrcaAccountListOutput discovers active providers dynamically and strips PII/secrets', () => {
  const fakeTok = ['sk', 'syntheticsecret99999'].join('-')
  const fakeEmail = ['hidden', 'example.test'].join('@')
  const raw = JSON.stringify({
    ok: true,
    result: {
      rateLimits: {
        codex: {
          status: 'ok',
          planType: 'plus',
          email: fakeEmail,
          session: { usedPercent: 25, windowMinutes: 300, resetsAt: 1766130000000 },
          weekly: { usedPercent: 100, windowMinutes: 10080 }
        },
        antigravity: {
          status: 'ok',
          buckets: [
            {
              group: 'Gemini Models',
              usedPercent: 40,
              windowMinutes: 300,
              resetDescription: `token=${fakeTok}`
            }
          ]
        },
        customVendor: {
          status: 'unconfigured'
        }
      }
    }
  })

  const parsed = parseOrcaAccountListOutput(raw, { now: 1766121600000, locale: 'en' })
  assert.equal(parsed.fetchState, 'ok')
  assert.equal(parsed.providers.length, 2)
  assert.equal(parsed.hiddenUnconfiguredCount, 1)
  assert.equal(parsed.providers[0]!.providerKey, 'codex')
  assert.equal(parsed.providers[0]!.status, 'rate_limited')
  assert.equal(parsed.providers[0]!.planType, 'Plus')
  assert.equal(parsed.providers[1]!.providerKey, 'antigravity')
  assert.equal(parsed.providers[1]!.buckets[0]!.resetDescription, null)
  const serialized = JSON.stringify(parsed)
  assert.equal(serialized.includes(fakeEmail), false)
  assert.equal(serialized.includes(fakeTok), false)
})

test('syncToDisk enforces 0o600 on canonical files, preserves user rule permissions, and enforces dual optimistic lock', async () => {
  await withTempHome(async (homeDir) => {
    const geminiDir = path.join(homeDir, '.gemini')
    fs.mkdirSync(geminiDir, { recursive: true })
    const geminiMd = path.join(geminiDir, 'GEMINI.md')
    fs.writeFileSync(geminiMd, '# User rules\n', { mode: 0o644 })
    fs.chmodSync(geminiMd, 0o644)

    const cfg1 = makeSampleConfig('en', 1766121600001)
    const res1 = syncToDisk(cfg1, { homeDir, expectedUpdatedAt: null })
    assert.equal(res1.written, true)

    const jsonPath = path.join(homeDir, '.orca', 'model-routing.json')
    const mdPath = path.join(homeDir, '.orca', 'model-routing.md')
    assert.equal(fs.statSync(jsonPath).mode & 0o777, 0o600)
    assert.equal(fs.statSync(mdPath).mode & 0o777, 0o600)
    assert.equal(fs.statSync(geminiMd).mode & 0o777, 0o644)
    assert.equal(fs.existsSync(`${geminiMd}${BACKUP_SUFFIX}`), true)

    const read1 = readFromDisk({ homeDir })
    assert.equal(read1.kind, 'ok')
    if (read1.kind !== 'ok') return

    // Explicit expectedSha256: null must reject when valid disk file exists
    assert.throws(
      () =>
        syncToDisk(makeSampleConfig('zh', 1766121600002), {
          homeDir,
          expectedUpdatedAt: read1.rawUpdatedAt,
          expectedSha256: null
        }),
      (err: unknown) => err instanceof ModelRouterError && err.code === 'conflict'
    )

    // Matching updatedAt + rawSha256 succeeds and switches to ZH cleanly
    const res2 = syncToDisk(makeSampleConfig('zh', 1766121600003), {
      homeDir,
      expectedUpdatedAt: read1.rawUpdatedAt,
      expectedSha256: read1.rawSha256
    })
    assert.equal(res2.written, true)
    assert.ok(fs.readFileSync(geminiMd, 'utf8').includes(MANAGED_BLOCK_KNOWN_HEADER_ZH))

    // Diagnostics on non-Hermes homeDir reports hermesDetected=false and zero Hermes warnings
    const diag = await collectDiagnostics(makeSampleConfig('zh', 1766121600003), {
      homeDir,
      skipCliDiscovery: true
    })
    assert.equal(diag.hermesDetected, false)
    assert.equal(diag.hermesAccounts.length, 0)
    assert.equal(diag.syncState, 'synced_global')
  })
})

test('canonical symlink ban, homeDir fence, and writeBackupExclusive fence reject unsafe targets', async () => {
  await withTempHome((homeDir) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-router-outside-'))
    try {
      const outsideFile = path.join(outsideDir, 'secret.json')
      fs.writeFileSync(outsideFile, '{}')

      // 1. Canonical ~/.orca/model-routing.json symlink rejected
      const orcaDir = path.join(homeDir, '.orca')
      fs.mkdirSync(orcaDir, { recursive: true })
      fs.symlinkSync(outsideFile, path.join(orcaDir, 'model-routing.json'))

      const readRes = readFromDisk({ homeDir })
      assert.equal(readRes.kind, 'error')
      if (readRes.kind === 'error') {
        assert.equal(readRes.code, 'unsafe_path')
      }

      assert.throws(
        () => syncToDisk(createEmptyConfig('en', 1766121600010), { homeDir }),
        (err: unknown) => err instanceof ModelRouterError && err.code === 'unsafe_path'
      )

      // 2. writeBackupExclusive rejects backup leaf symlink and outside-root fence
      const backupLeafLink = path.join(orcaDir, 'target.bak')
      fs.symlinkSync(outsideFile, backupLeafLink)
      assert.throws(
        () =>
          writeBackupExclusive(backupLeafLink, Buffer.from('raw'), 0o600, {
            allowedRootDir: homeDir
          }),
        (err: unknown) => err instanceof ModelRouterError && err.code === 'unsafe_path'
      )

      // 3. removeManagedBlocksFromDisk cleans in-home symlink ONLY with strict SIG v1 + EN/ZH header
      const realRule = path.join(homeDir, 'real-rules.md')
      const block = renderManagedRuleBlock(makeSampleConfig('en'))
      fs.writeFileSync(realRule, `# Custom\n\n${block}\n`)
      const codexDir = path.join(homeDir, '.codex')
      fs.mkdirSync(codexDir, { recursive: true })
      fs.symlinkSync(realRule, path.join(codexDir, 'AGENTS.md'))

      const cleanupRes = removeManagedBlocksFromDisk({ homeDir, locale: 'en' })
      assert.equal(cleanupRes.outcome.ok, true)
      assert.equal(cleanupRes.outcome.removedCount, 1)
      assert.equal(fs.readFileSync(realRule, 'utf8').includes(MANAGED_BLOCK_START), false)
      assert.equal(fs.readFileSync(realRule, 'utf8').includes(MANAGED_BLOCK_END), false)
      assert.ok(fs.readFileSync(realRule, 'utf8').includes('# Custom'))
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})

test('corrupted disk JSON blocks overwrite until explicit forceOverwrite creates raw backup', async () => {
  await withTempHome((homeDir) => {
    const orcaDir = path.join(homeDir, '.orca')
    fs.mkdirSync(orcaDir, { recursive: true })
    const jsonPath = path.join(orcaDir, 'model-routing.json')
    fs.writeFileSync(jsonPath, '{ broken json')

    const readRes = readFromDisk({ homeDir })
    assert.equal(readRes.kind, 'error')
    if (readRes.kind !== 'error') return
    assert.equal(readRes.code, 'corrupted_json')
    assert.ok(readRes.fingerprint)

    assert.throws(
      () => syncToDisk(createEmptyConfig('en', 1766121600020), { homeDir }),
      (err: unknown) => err instanceof ModelRouterError && err.code === 'config_corrupted'
    )

    const recovered = syncToDisk(createEmptyConfig('en', 1766121600020), {
      homeDir,
      forceOverwrite: true,
      expectedCorruptFingerprint: readRes.fingerprint
    })
    assert.equal(recovered.written, true)
    assert.ok(recovered.corruptBackupPath && recovered.corruptBackupPath.includes(CORRUPT_BACKUP_PREFIX))
    assert.equal(fs.readFileSync(recovered.corruptBackupPath!, 'utf8'), '{ broken json')
  })
})

test('Hermes legacy effort folds losslessly and YAML discovery ignores secrets and non-chat models', async () => {
  const storedRaw = {
    schemaVersion: 3,
    locale: 'en',
    syncGlobalRules: true,
    updatedAt: 1766121600000,
    stages: {
      plan: { strategy: 'primary_fallback', models: [], note: '' },
      build: {
        strategy: 'primary_fallback',
        models: [{ model: 'hermes/openrouter/deepseek-v4-chat', effort: 'xhigh' }],
        note: ''
      },
      review: { strategy: 'risk_tiered', models: [], note: '' },
      ops: { strategy: 'primary_fallback', models: [], note: '' }
    }
  }
  const validated = validateStoredConfig(storedRaw)
  assert.equal(validated.ok, true)
  if (validated.ok) {
    assert.equal(validated.config.stages.build.models[0]!.effort, 'max')
    assert.equal(validated.diskDispatchValid, false)
  }

  // Empty stages normalize cleanly
  const normalized = normalizeRoutingInput(createEmptyConfig('zh', 1766121600000), 1766121600000)
  assert.equal(normalized.locale, 'zh')
  assert.equal(normalized.stages.plan.models.length, 0)

  // YAML discovery ignores api_key and image/video/embedding models
  await withTempHome((homeDir) => {
    const hermesDir = path.join(homeDir, '.hermes')
    fs.mkdirSync(hermesDir, { recursive: true })
    fs.writeFileSync(
      path.join(hermesDir, 'config.yaml'),
      [
        'providers:',
        '  openrouter:',
        '    api_key: PLACEHOLDER_API_KEY_VALUE',
        '    models:',
        '      deepseek-v4-chat:',
        '        max_tokens: 8192',
        '      flux-pro-image:',
        '        type: image',
        '      text-embedding-3:',
        '        type: embedding'
      ].join('\n')
    )
    const discovered = discoverHermesConfigModels(homeDir)
    assert.equal(discovered.hasConfigFile, true)
    assert.equal(discovered.models.length, 1)
    assert.equal(discovered.models[0]!.value, 'hermes/openrouter/deepseek-v4-chat')
  })

  // Single-flight cache handles sync throws cleanly
  let calls = 0
  const cache = createSingleFlightCache<number>(() => {
    calls += 1
    if (calls === 1) throw new Error('sync boom')
    return Promise.resolve(42)
  }, 1000)
  await assert.rejects(() => cache.get())
  assert.equal(await cache.get(), 42)

  // CLI JSON parser handles structured output and rejects non-JSON
  assert.equal(parseOrcaAgentModelsOutput('not json').length, 0)
  const parsedCli = parseOrcaAgentModelsOutput(
    JSON.stringify([{ agent: 'codex', models: [{ id: 'gpt-5', efforts: ['low', 'high'] }] }])
  )
  assert.equal(parsedCli.length, 1)
  assert.deepEqual(parsedCli[0]!.supportedEfforts, ['low', 'high'])
})

test('P1-4: in-home unsigned symlink rule target is rejected on sync; signed symlink updates cleanly', async () => {
  await withTempHome((homeDir) => {
    // 1. Unsigned personal file symlinked at ~/.gemini/GEMINI.md MUST be rejected
    const personalNotes = path.join(homeDir, 'personal-notes.md')
    fs.writeFileSync(personalNotes, '# Private Diary\n\nDo not touch.\n')
    const geminiDir = path.join(homeDir, '.gemini')
    fs.mkdirSync(geminiDir, { recursive: true })
    fs.symlinkSync(personalNotes, path.join(geminiDir, 'GEMINI.md'))

    // 2. Signed rule file symlinked at ~/.codex/AGENTS.md IS allowed to update
    const signedTarget = path.join(homeDir, 'shared-agents.md')
    const oldBlock = renderManagedRuleBlock(makeSampleConfig('en', 1766121600001))
    fs.writeFileSync(signedTarget, `# Shared Rules\n\n${oldBlock}\n`)
    const codexDir = path.join(homeDir, '.codex')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.symlinkSync(signedTarget, path.join(codexDir, 'AGENTS.md'))

    const zhCfg = makeSampleConfig('zh', 1766121600002)
    const res = syncToDisk(zhCfg, { homeDir, expectedUpdatedAt: null })
    assert.equal(res.written, true)

    // Unsigned symlinked file was completely untouched and reported as failed
    assert.equal(fs.readFileSync(personalNotes, 'utf8'), '# Private Diary\n\nDo not touch.\n')
    const geminiStatus = res.targets.find((t) => t.path.endsWith('GEMINI.md'))
    assert.ok(geminiStatus && !geminiStatus.synced)

    // Signed symlinked file was updated cleanly to ZH
    assert.ok(fs.readFileSync(signedTarget, 'utf8').includes(MANAGED_BLOCK_KNOWN_HEADER_ZH))
    const codexStatus = res.targets.find((t) => t.path.endsWith('AGENTS.md'))
    assert.ok(codexStatus && codexStatus.synced)
  })
})

test('P2-1 & P2-3: config-only models marked fromConfigFallback and removeManagedBlockFromText preserves user blank lines', async () => {
  // P2-3: preserve extra blank lines before/after/elsewhere in file
  const block = renderManagedRuleBlock(makeSampleConfig('en'))
  const docWithExtraBlanks = `# Header\n\n\nSection A\n\n\n${block}\n\n\nSection B\n\n\nEnd\n`
  const removed = removeManagedBlockFromText(docWithExtraBlanks)
  assert.equal(removed.changed, true)
  assert.equal(removed.nextContent, '# Header\n\n\nSection A\n\n\n\nSection B\n\n\nEnd\n')

  const standardMiddle = `# Top\n\n${block}\n\n# Bottom\n`
  const removedStd = removeManagedBlockFromText(standardMiddle)
  assert.equal(removedStd.nextContent, '# Top\n\n# Bottom\n')

  // Round-trip at file tail preserves trailing/inter-section blank lines elsewhere
  const originalTailDoc = '# Intro\n\n\nParagraph 1\n\nParagraph 2\n'
  const injectedTail = upsertManagedBlock(originalTailDoc, block)
  const roundTripTail = removeManagedBlockFromText(injectedTail)
  assert.equal(roundTripTail.changed, true)
  assert.equal(roundTripTail.nextContent, originalTailDoc)

  // P2-1: collectDiagnostics marks config-only models as fromConfigFallback=true, cleared when CLI discovers them
  await withTempHome(async (homeDir) => {
    const cfg = makeSampleConfig('en')
    const diagNoCli = await collectDiagnostics(cfg, {
      homeDir,
      cliModelsOverride: []
    })
    assert.ok(diagNoCli.discoveredModels.length > 0)
    assert.equal(
      diagNoCli.discoveredModels.every((m) => m.fromConfigFallback === true),
      true
    )

    const diagWithCli = await collectDiagnostics(cfg, {
      homeDir,
      cliModelsOverride: [
        {
          value: 'codex/gpt-5',
          label: 'codex / gpt-5',
          family: 'openai',
          shortName: 'gpt-5',
          supportedEfforts: ['low', 'high']
        }
      ]
    })
    const gpt5 = diagWithCli.discoveredModels.find((m) => m.value === 'codex/gpt-5')
    const gem = diagWithCli.discoveredModels.find((m) => m.value === 'antigravity/gemini-2.5-pro')
    assert.ok(gpt5 && gpt5.fromConfigFallback !== true)
    assert.ok(gem && gem.fromConfigFallback === true)
  })
})

test('dependency DAG boundary scan: domain/i18n/live-pure/panel have zero node:* or storage imports and zero custom JSX tags', () => {
  const srcRoot = path.resolve(process.cwd(), 'src')
  const pureFiles = [
    path.join(srcRoot, 'i18n.ts'),
    path.join(srcRoot, 'version.ts'),
    path.join(srcRoot, 'types.ts'),
    path.join(srcRoot, 'domain', 'schema-catalog.ts'),
    path.join(srcRoot, 'domain', 'stage-note.ts'),
    path.join(srcRoot, 'domain', 'quota.ts'),
    path.join(srcRoot, 'domain', 'presets-rules.ts'),
    path.join(srcRoot, 'domain', 'routing.ts'),
    path.join(srcRoot, 'live', 'types.ts'),
    path.join(srcRoot, 'live', 'classifier.ts'),
    path.join(srcRoot, 'live', 'status-bar.ts'),
    path.join(srcRoot, 'panel.tsx'),
    path.join(srcRoot, 'panel', 'state.ts'),
    path.join(srcRoot, 'panel', 'actions-helpers.ts'),
    path.join(srcRoot, 'panel', 'view-live.tsx'),
    path.join(srcRoot, 'panel', 'view-stages.tsx'),
    path.join(srcRoot, 'panel', 'view-secondary.tsx')
  ]

  for (const file of pureFiles) {
    const text = fs.readFileSync(file, 'utf8')
    assert.equal(/from\s+['"]node:/.test(text), false, `${file} must not import node:*`)
    assert.equal(
      /from\s+['"][.\/]+storage/.test(text),
      false,
      `${file} must not import storage modules`
    )
  }

  // Verify panel TSX files only use Orca built-in PascalCase JSX tags
  const allowedOrcaTags = new Set([
    'Badge',
    'Box',
    'Button',
    'Callout',
    'Card',
    'CodeView',
    'Collapsible',
    'EmptyState',
    'Heading',
    'Input',
    'KeyValue',
    'RelativeTime',
    'Row',
    'Select',
    'Separator',
    'Spinner',
    'Stack',
    'Switch',
    'Tab',
    'Tabs',
    'Text'
  ])
  const panelTsxFiles = [
    path.join(srcRoot, 'panel.tsx'),
    path.join(srcRoot, 'panel', 'view-live.tsx'),
    path.join(srcRoot, 'panel', 'view-stages.tsx'),
    path.join(srcRoot, 'panel', 'view-secondary.tsx')
  ]
  for (const file of panelTsxFiles) {
    const text = fs.readFileSync(file, 'utf8')
    // Match JSX opening tags only (preceded by line start or JSX expression delimiter, never TS generics like Partial<Record>)
    const matches = text.matchAll(/(?:^|[\s({=>?:])<([A-Z][A-Za-z0-9_]*)(?=[\s/>])/gm)
    for (const m of matches) {
      const tag = m[1]!
      assert.ok(allowedOrcaTags.has(tag), `Disallowed custom JSX tag <${tag}> in ${file}`)
    }
  }
})

test('stage-dispatch.py: terminates before failover, aborts on unconfirmed stop, and suppresses verbatim output', () => {
  const scriptPath = path.resolve(process.cwd(), 'bin', 'stage-dispatch.py')
  const pyCheck = `
import importlib.util, io, json, os, sys, tempfile, contextlib
from unittest import mock

script_path = sys.argv[1]
spec = importlib.util.spec_from_file_location("stage_dispatch", script_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Orca timeout where worker-stop + worker-show confirms termination -> terminated=True, abortFailover=False
calls = []
def fake_orca_confirmed(args, timeout=120):
    calls.append(args[:2])
    if args[:2] == ["orchestration", "worker-start"]:
        return {"ok": True, "result": {"dispatchId": "disp_timeout_1"}}
    if args[:2] == ["orchestration", "worker-stop"]:
        return {"ok": True, "result": {"state": "stopped"}}
    if args[:2] == ["orchestration", "worker-show"]:
        if ["orchestration", "worker-stop"] in calls:
            return {"ok": True, "result": {"state": "stopped", "liveness": "exited"}}
        return {"ok": True, "result": {"state": "ready", "liveness": "live"}}
    return {"ok": True, "result": {}}

with mock.patch.object(mod, "_orca_json", side_effect=fake_orca_confirmed):
    out1 = mod._run_orca_target(
        {"model": "codex/gpt-5", "agent": "codex", "targetModel": "gpt-5", "effort": "high"},
        "/tmp/spec.md", "demo", "current", poll=0.02, timeout=0.01, stop_timeout=0.5
    )
assert out1["ok"] is False
assert out1["kind"] == "timeout"
assert out1["terminated"] is True
assert out1["abortFailover"] is False
assert ["orchestration", "worker-stop"] in calls

# 2. Orca timeout where termination CANNOT be confirmed -> abortFailover=True and main() does NOT launch model #2
started_models = []
def fake_orca_stuck(args, timeout=120):
    if args[:2] == ["account", "list"]:
        return {"ok": True, "result": {"rateLimits": {}}}
    if args[:2] == ["orchestration", "worker-start"]:
        started_models.append(args[args.index("--model") + 1])
        return {"ok": True, "result": {"dispatchId": "disp_stuck_1"}}
    if args[:2] == ["orchestration", "worker-stop"]:
        return {"ok": False, "error": "stop failed"}
    if args[:2] == ["orchestration", "worker-show"]:
        return {"ok": True, "result": {"state": "ready", "liveness": "live"}}
    return {"ok": False}

with tempfile.TemporaryDirectory() as td:
    cfg_path = os.path.join(td, "routing.json")
    spec_file = os.path.join(td, "spec.md")
    log_path = os.path.join(td, "dispatch.log")
    runs_dir = os.path.join(td, "runs")
    with open(spec_file, "w", encoding="utf-8") as fh:
        fh.write("demo spec")
    with open(cfg_path, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "build": {
                    "models": [
                        {"model": "codex/gpt-5", "effort": "high"},
                        {"model": "claude/claude-opus-4", "effort": "high"},
                    ]
                }
            },
            "dispatch": {}
        }, fh)
    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    with (
        mock.patch.object(mod, "ROUTING_PATH", mod.Path(cfg_path)),
        mock.patch.object(mod, "LOG_PATH", mod.Path(log_path)),
        mock.patch.object(mod, "RUNS_DIR", mod.Path(runs_dir)),
        mock.patch.object(mod, "_orca_json", side_effect=fake_orca_stuck),
        mock.patch.object(mod, "_stop_and_confirm_orca_worker", return_value=(False, "still live")),
        mock.patch.object(sys, "argv", ["stage-dispatch.py", "--stage", "build", "--spec-file", spec_file, "--worktree", "current", "--timeout", "0.01", "--poll", "0.02", "--json"]),
        contextlib.redirect_stdout(stdout_buf),
        contextlib.redirect_stderr(stderr_buf),
    ):
        rc = mod.main()
    assert rc == 1
    assert started_models == ["gpt-5"], f"expected abort before second candidate, got {started_models}"
    res_json = json.loads(stdout_buf.getvalue())
    assert res_json["ok"] is False
    assert res_json.get("failoverAborted") is True
    assert len(res_json["attempts"]) == 1
    assert res_json["attempts"][0]["kind"] == "timeout_unconfirmed_stop"

# 3. Hermes subprocess timeout terminates/kills + reaps actual child process (including SIGTERM-ignoring child) before returning
with mock.patch.object(
    mod,
    "_build_hermes_command",
    return_value=[sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)"],
):
    out_ht = mod._run_hermes_target(
        {"model": "hermes/provider-a/model-x", "effort": "high"},
        "/tmp/spec.md", timeout=0.1, workdir=None, terminate_grace=0.1
    )
assert out_ht["ok"] is False
assert out_ht["kind"] == "timeout"
assert out_ht["terminated"] is True
assert out_ht["abortFailover"] is False

# 4. Hermes stdout/stderr verbatim output suppression (both ok=True and quota failure)
secret_prose = "VERBATIM_MODEL_OUTPUT_DO_NOT_ECHO"
with mock.patch.object(
    mod,
    "_build_hermes_command",
    return_value=[sys.executable, "-c", f"import sys; print('{secret_prose}'); print('429 rate limit {secret_prose}', file=sys.stderr); sys.exit(1)"],
):
    out_hf = mod._run_hermes_target(
        {"model": "hermes/provider-a/model-x", "effort": "high"},
        "/tmp/spec.md", timeout=5.0, workdir=None
    )
assert out_hf["ok"] is False
assert out_hf["exitCode"] == 1
assert out_hf["kind"] == "quota"
assert secret_prose not in json.dumps(out_hf)

with mock.patch.object(
    mod,
    "_build_hermes_command",
    return_value=[sys.executable, "-c", f"print('{secret_prose}'); print('session_id: local-abcdef12')"],
):
    with mock.patch.object(mod, "_hermes_last_model", return_value="model-x"):
        out_hok = mod._run_hermes_target(
            {"model": "hermes/provider-a/model-x", "effort": "high"},
            "/tmp/spec.md", timeout=5.0, workdir=None
        )
assert out_hok["ok"] is True
assert out_hok["exitCode"] == 0
assert out_hok["sessionId"] == "local-abcdef12"
assert secret_prose not in json.dumps(out_hok)

# 5. Orca failure transcript snippet is classified internally without leaking raw transcript text into detail
def fake_orca_quota_fail(args, timeout=120):
    if args[:2] == ["orchestration", "worker-start"]:
        return {"ok": True, "result": {"dispatchId": "disp_fail_1"}}
    if args[:2] == ["orchestration", "worker-show"]:
        return {"ok": True, "result": {"state": "failed", "liveness": "exited"}}
    if args[:2] == ["orchestration", "worker-read"]:
        return {"ok": True, "result": {"messages": [{"text": f"rate limit hit {secret_prose}"}]}}
    return {"ok": True, "result": {}}

with mock.patch.object(mod, "_orca_json", side_effect=fake_orca_quota_fail):
    out_of = mod._run_orca_target(
        {"model": "codex/gpt-5", "agent": "codex", "targetModel": "gpt-5", "effort": "high"},
        "/tmp/spec.md", "demo", "current", poll=0.02, timeout=5.0, stop_timeout=0.5
    )
assert out_of["ok"] is False
assert out_of["kind"] == "quota"
assert out_of["terminated"] is True
assert secret_prose not in json.dumps(out_of)

# 6. Ambiguous worker-start timeout/unparseable response aborts failover (terminated=False, abortFailover=True, candidate #2 NOT invoked)
start_timeout_models = []
def fake_run_start_timeout(cmd, *, timeout, cwd=None):
    if "account" in cmd:
        return mock.Mock(returncode=0, stdout=json.dumps({"ok": True, "result": {"rateLimits": {}}}), stderr="")
    if "worker-start" in cmd:
        start_timeout_models.append(cmd[cmd.index("--model") + 1])
        raise mod.subprocess.TimeoutExpired(cmd=cmd, timeout=timeout)
    return mock.Mock(returncode=0, stdout="{}", stderr="")

with tempfile.TemporaryDirectory() as td:
    cfg_path = os.path.join(td, "routing.json")
    spec_file = os.path.join(td, "spec.md")
    log_path = os.path.join(td, "dispatch.log")
    runs_dir = os.path.join(td, "runs")
    with open(spec_file, "w", encoding="utf-8") as fh:
        fh.write("demo spec")
    with open(cfg_path, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "build": {
                    "models": [
                        {"model": "codex/gpt-5", "effort": "high"},
                        {"model": "claude/claude-opus-4", "effort": "high"},
                    ]
                }
            },
            "dispatch": {}
        }, fh)
    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    with (
        mock.patch.object(mod, "ROUTING_PATH", mod.Path(cfg_path)),
        mock.patch.object(mod, "LOG_PATH", mod.Path(log_path)),
        mock.patch.object(mod, "RUNS_DIR", mod.Path(runs_dir)),
        mock.patch.object(mod, "_run", side_effect=fake_run_start_timeout),
        mock.patch.object(sys, "argv", ["stage-dispatch.py", "--stage", "build", "--spec-file", spec_file, "--worktree", "current", "--json"]),
        contextlib.redirect_stdout(stdout_buf),
        contextlib.redirect_stderr(stderr_buf),
    ):
        rc = mod.main()
    assert rc == 1
    assert start_timeout_models == ["gpt-5"], f"expected abort before second candidate, got {start_timeout_models}"
    res_json = json.loads(stdout_buf.getvalue())
    assert res_json["ok"] is False
    assert res_json.get("failoverAborted") is True
    assert len(res_json["attempts"]) == 1
    assert res_json["attempts"][0]["kind"] == "start_timeout"
    assert res_json["attempts"][0]["terminated"] is False
    assert res_json["attempts"][0]["abortFailover"] is True

# 7. Unparseable worker-start response also aborts failover; explicit ok=false rejection without dispatchId allows failover
with mock.patch.object(mod, "_run", return_value=mock.Mock(returncode=1, stdout="partial garbage", stderr="")):
    out_unp = mod._run_orca_target(
        {"model": "codex/gpt-5", "agent": "codex", "targetModel": "gpt-5", "effort": "high"},
        "/tmp/spec.md", "demo", "current", poll=0.02, timeout=5.0, stop_timeout=0.5
    )
assert out_unp["ok"] is False
assert out_unp["kind"] == "start_ambiguous"
assert out_unp["terminated"] is False
assert out_unp["abortFailover"] is True

with mock.patch.object(
    mod,
    "_orca_json",
    return_value={"ok": False, "error": {"code": "RATE_LIMITED", "message": "429 quota exceeded"}},
):
    out_rej = mod._run_orca_target(
        {"model": "codex/gpt-5", "agent": "codex", "targetModel": "gpt-5", "effort": "high"},
        "/tmp/spec.md", "demo", "current", poll=0.02, timeout=5.0, stop_timeout=0.5
    )
assert out_rej["ok"] is False
assert out_rej["kind"] == "quota"
assert out_rej["terminated"] is True
assert out_rej["abortFailover"] is False

# 8. Managed antigravityAccounts quota preflight fallback (active > selected > first)
import time as _t_preflight
fresh_ts_ms = int(_t_preflight.time() * 1000)
managed_limits = {
    "antigravity": {"status": "unavailable", "buckets": []},
    "antigravityAccounts": [
        {"active": False, "selected": True, "rateLimits": {"updatedAt": fresh_ts_ms, "buckets": [{"group": "Gemini Models", "usedPercent": 10}]}},
        {"active": True, "selected": False, "rateLimits": {"updatedAt": fresh_ts_ms, "buckets": [{"group": "Gemini Models", "usedPercent": 100}]}},
    ],
}
assert mod._preflight_block("antigravity", "gemini-2.5-pro", managed_limits) is not None
assert mod._preflight_block("antigravity", "claude-opus-4", managed_limits) is None

# 9. _opencode_env preserves user proxy if set and NEVER injects any hardcoded local proxy port when unset
clean_env = {"PATH": "/usr/bin"}
with mock.patch.dict(os.environ, clean_env, clear=True):
    oc_env_none = mod._opencode_env("/opt/bin/opencode")
assert "HTTPS_PROXY" not in oc_env_none and "HTTP_PROXY" not in oc_env_none
assert "/opt/bin" in oc_env_none["PATH"].split(os.pathsep)

with mock.patch.dict(os.environ, {"PATH": "/usr/bin", "HTTPS_PROXY": "http://proxy.example.internal:8080"}, clear=True):
    oc_env_proxy = mod._opencode_env("opencode")
assert oc_env_proxy["HTTP_PROXY"] == "http://proxy.example.internal:8080"
assert oc_env_proxy["HTTPS_PROXY"] == "http://proxy.example.internal:8080"

# 10. OpenCode streaming 0s quota circuit breaker, prose non-false-positive, stall kill, workdir isolation, and fixed-enum log sanitization
with tempfile.TemporaryDirectory() as td:
    caller_dir = os.path.join(td, "caller")
    repo_dir = os.path.join(td, "repo")
    in_dir = os.path.join(td, "explicit-in")
    os.makedirs(caller_dir)
    os.makedirs(repo_dir)
    os.makedirs(in_dir)
    spec_file = os.path.join(td, "spec.md")
    with open(spec_file, "w", encoding="utf-8") as fh:
        fh.write("demo opencode spec\\n")
    cfg_path = os.path.join(td, "routing.json")
    log_path = os.path.join(td, "dispatch.log")
    runs_dir = os.path.join(td, "runs")
    with open(cfg_path, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "ops": {
                    "models": [
                        {"model": "opencode/provider-a/model-1", "effort": "max"},
                        {"model": "opencode/provider-a/model-2", "effort": "high"},
                    ]
                }
            },
            "dispatch": {}
        }, fh)

    # Workdir isolation: --in beats --repo; unresolved --repo & named new-child skip cleanly
    d_in, _, sk_in, _ = mod._resolve_cli_workdir("opencode", in_dir, repo_dir, worktree="new-child", needs_named_worktree=False)
    assert d_in == os.path.realpath(in_dir) and sk_in is None
    d_repo, notice_repo, sk_repo, _ = mod._resolve_cli_workdir("opencode", None, repo_dir, worktree="new-child", needs_named_worktree=False)
    assert d_repo == os.path.realpath(repo_dir) and sk_repo is None and notice_repo is not None
    d_named, _, sk_named, _ = mod._resolve_cli_workdir("opencode", None, repo_dir, worktree="new-child", needs_named_worktree=True)
    assert d_named is None and sk_named == "unisolated_opencode"
    d_bad, _, sk_bad, _ = mod._resolve_cli_workdir("opencode", None, "/nonexistent-dir-v240-check", worktree="new-child", needs_named_worktree=False)
    assert d_bad is None and sk_bad == "unisolated_opencode"

    # Prose mentioning HTTP 429 must NOT trigger streaming circuit breaker and suppresses verbatim output
    prose_secret = "VERBATIM_OPENCODE_PROSE_SECRET"
    with mock.patch.object(
        mod,
        "_build_opencode_command",
        return_value=[sys.executable, "-c", f"print('Test summary: HTTP 429 handled {prose_secret}'); print('- case: HTTP 429 passed')"],
    ):
        out_prose = mod._run_opencode_target(
            {"model": "opencode/provider-a/model-1", "effort": "max"},
            spec_file, timeout=5.0, workdir=repo_dir, stall_timeout=5.0
        )
    assert out_prose["ok"] is True
    assert out_prose["kind"] == "ok"
    assert prose_secret not in json.dumps(out_prose)

    # Real streaming Error: HTTP 429 Too Many Requests + sleep 30 aborts immediately (< 2s) and suppresses verbatim output
    import time as _time
    fake_email = "@".join(["leak", "example.test"])
    fake_sk = "-".join(["sk", "syntheticsecret99999"])
    t0 = _time.monotonic()
    with mock.patch.object(
        mod,
        "_build_opencode_command",
        return_value=[
            sys.executable,
            "-c",
            f"import sys, time; print('Error: HTTP 429 Too Many Requests user={fake_email} key={fake_sk} {prose_secret}', file=sys.stderr, flush=True); time.sleep(30)",
        ],
    ):
        out_cb = mod._run_opencode_target(
            {"model": "opencode/provider-a/model-1", "effort": "max"},
            spec_file, timeout=15.0, workdir=repo_dir, stall_timeout=15.0, terminate_grace=0.5
        )
    assert (_time.monotonic() - t0) < 3.0
    assert out_cb["ok"] is False
    assert out_cb["kind"] == "quota"
    assert out_cb.get("httpCode") == "429"
    assert out_cb["terminated"] is True
    assert out_cb["abortFailover"] is False
    serialized_cb = json.dumps(out_cb)
    assert prose_secret not in serialized_cb
    assert fake_email not in serialized_cb
    assert fake_sk not in serialized_cb

    # OpenCode stall timeout kills hung process group cleanly
    with mock.patch.object(
        mod,
        "_build_opencode_command",
        return_value=[sys.executable, "-c", "import time; time.sleep(30)"],
    ):
        out_stall = mod._run_opencode_target(
            {"model": "opencode/provider-a/model-1", "effort": "max"},
            spec_file, timeout=15.0, workdir=repo_dir, stall_timeout=0.25, terminate_grace=0.5
        )
    assert out_stall["ok"] is False
    assert out_stall["kind"] == "stall"
    assert out_stall["terminated"] is True
    assert out_stall["abortFailover"] is False

    # Fixed-enum sanitized stage-dispatch.log with 0o600 permissions
    with mock.patch.object(mod, "LOG_PATH", mod.Path(log_path)):
        mod._log({
            "stage": "ops",
            "ok": False,
            "usedModel": None,
            "dispatchId": None,
            "attempts": [{
                "index": 1,
                "model": "opencode/provider-a/model-1",
                "ok": False,
                "kind": "quota",
                "httpCode": "429",
                "detail": f"raw {fake_email} {fake_sk} 123e4567-e89b-12d3-a456-426614174000",
            }],
        })
    assert (os.stat(log_path).st_mode & 0o777) == 0o600
    log_raw = open(log_path, encoding="utf-8").read()
    assert fake_email not in log_raw
    assert fake_sk not in log_raw
    assert "123e4567-e89b-12d3-a456-426614174000" not in log_raw
    log_obj = json.loads(log_raw.strip())
    assert log_obj["attempts"][0]["detail"] == "quota_or_auth http=429"

# 11. Orca worker-stop stop_unknown + live liveness blocks failover cleanly
def fake_orca_stop_unknown(args, timeout=120):
    if args[:2] == ["orchestration", "worker-stop"]:
        return {"ok": False, "error": {"code": "stop_unknown", "message": "exit not proven"}}
    if args[:2] == ["orchestration", "worker-show"]:
        return {"ok": True, "result": {"state": "ready", "liveness": "live", "terminalState": "active"}}
    return {"ok": True, "result": {}}

with mock.patch.object(mod, "_orca_json", side_effect=fake_orca_stop_unknown):
    ok_stop, note_stop = mod._stop_and_confirm_orca_worker("disp_unknown_1", confirm_timeout=0.1, poll=0.05)
assert ok_stop is False
assert "stop_unknown" in note_stop

# 12. P1 regression: relative --spec-file resolves against caller cwd (never reads stale same-named spec in --in / target subdir)
with tempfile.TemporaryDirectory() as td:
    caller_dir = os.path.join(td, "caller")
    sub_dir = os.path.join(td, "target-subdir")
    os.makedirs(caller_dir)
    os.makedirs(sub_dir)
    caller_spec = os.path.join(caller_dir, "spec.md")
    stale_spec = os.path.join(sub_dir, "spec.md")
    with open(caller_spec, "w", encoding="utf-8") as fh:
        fh.write("CALLER_SPEC_CONTENT\\n")
    with open(stale_spec, "w", encoding="utf-8") as fh:
        fh.write("STALE_SUBDIR_SPEC_CONTENT\\n")
    expected_abs_spec = os.path.realpath(caller_spec)
    expected_sub_dir = os.path.realpath(sub_dir)
    cfg_path = os.path.join(td, "rel-spec-routing.json")
    log_path = os.path.join(td, "rel-spec-dispatch.log")
    runs_dir = os.path.join(td, "rel-spec-runs")
    with open(cfg_path, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "build": {
                    "models": [
                        {"model": "opencode/provider-a/model-1", "effort": "max"},
                        {"model": "hermes/provider-b/model-2", "effort": "high"},
                        {"model": "codex/gpt-5", "effort": "high"},
                    ]
                }
            },
            "dispatch": {}
        }, fh)

    # (a) --dry-run resolves relative spec.md to absolute caller path across OpenCode, Hermes, and Orca
    dry_proc = mod.subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "build", "--spec-file", "spec.md", "--in", sub_dir, "--dry-run", "--json"],
        cwd=caller_dir,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "ORCA_MODEL_ROUTING_JSON": cfg_path,
            "STAGE_DISPATCH_RUNS_DIR": runs_dir,
            "STAGE_DISPATCH_LOG": log_path,
        },
        check=True,
    )
    dry_plan = json.loads(dry_proc.stdout)["plan"]
    assert len(dry_plan) == 3
    oc_cmd = dry_plan[0]["command"]
    hm_cmd = dry_plan[1]["command"]
    orca_cmd = dry_plan[2]["command"]
    assert oc_cmd[oc_cmd.index("--file") + 1] == expected_abs_spec
    assert "--auto" not in oc_cmd
    assert hm_cmd[hm_cmd.index("--query-file") + 1] == expected_abs_spec
    assert orca_cmd[orca_cmd.index("--spec-file") + 1] == expected_abs_spec
    assert "spec.md" not in oc_cmd and "spec.md" not in hm_cmd and "spec.md" not in orca_cmd

    fake_orca = os.path.join(td, "fake-orca-rel.py")
    with open(fake_orca, "w", encoding="utf-8") as fh:
        fh.write(
            f"#!{sys.executable}\\n"
            "import json\\n"
            "print(json.dumps({'ok': True, 'result': {'rateLimits': {}}}))\\n"
        )
    os.chmod(fake_orca, 0o755)

    # (b) Live OpenCode execution (--auto) in cwd=sub_dir reads caller's absolute spec.md (not sub_dir/spec.md)
    capture_oc = os.path.join(td, "captured-opencode.json")
    fake_oc = os.path.join(td, "fake-opencode-rel.py")
    with open(fake_oc, "w", encoding="utf-8") as fh:
        fh.write(
            f"#!{sys.executable}\\n"
            "import json, os, sys\\n"
            "argv = sys.argv[1:]\\n"
            "spec_arg = argv[argv.index('--file') + 1]\\n"
            "content = open(spec_arg, encoding='utf-8').read().strip()\\n"
            f"open({capture_oc!r}, 'w', encoding='utf-8').write(json.dumps({{'cwd': os.path.realpath(os.getcwd()), 'auto': '--auto' in argv, 'spec': spec_arg, 'content': content}}))\\n"
        )
    os.chmod(fake_oc, 0o755)
    live_oc = mod.subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "build", "--spec-file", "spec.md", "--in", sub_dir, "--json"],
        cwd=caller_dir,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "ORCA_CLI_COMMAND": fake_orca,
            "ORCA_MODEL_ROUTING_JSON": cfg_path,
            "OPENCODE_CLI_COMMAND": fake_oc,
            "STAGE_DISPATCH_RUNS_DIR": runs_dir,
            "STAGE_DISPATCH_LOG": log_path,
        },
        check=True,
    )
    assert json.loads(live_oc.stdout)["ok"] is True
    oc_rec = json.loads(open(capture_oc, encoding="utf-8").read())
    assert oc_rec["cwd"] == expected_sub_dir
    assert oc_rec["auto"] is False
    assert oc_rec["spec"] == expected_abs_spec
    assert oc_rec["content"] == "CALLER_SPEC_CONTENT"

    # (c) Live Hermes execution in cwd=sub_dir also receives caller's absolute spec.md (not sub_dir/spec.md)
    capture_hm = os.path.join(td, "captured-hermes.json")
    fake_bin_dir = os.path.join(td, "fake-bin")
    os.makedirs(fake_bin_dir)
    fake_hm = os.path.join(fake_bin_dir, "hermes")
    with open(fake_hm, "w", encoding="utf-8") as fh:
        fh.write(
            f"#!{sys.executable}\\n"
            "import json, os, sys\\n"
            "argv = sys.argv[1:]\\n"
            "spec_arg = argv[argv.index('--query-file') + 1]\\n"
            "content = open(spec_arg, encoding='utf-8').read().strip()\\n"
            f"open({capture_hm!r}, 'w', encoding='utf-8').write(json.dumps({{'cwd': os.path.realpath(os.getcwd()), 'spec': spec_arg, 'content': content}}))\\n"
        )
    os.chmod(fake_hm, 0o755)
    live_hm = mod.subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "build", "--slot", "2", "--spec-file", "spec.md", "--in", sub_dir, "--json"],
        cwd=caller_dir,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "PATH": f"{fake_bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
            "ORCA_CLI_COMMAND": fake_orca,
            "ORCA_MODEL_ROUTING_JSON": cfg_path,
            "STAGE_DISPATCH_RUNS_DIR": runs_dir,
            "STAGE_DISPATCH_LOG": log_path,
        },
        check=True,
    )
    assert json.loads(live_hm.stdout)["ok"] is True
    hm_rec = json.loads(open(capture_hm, encoding="utf-8").read())
    assert hm_rec["cwd"] == expected_sub_dir
    assert hm_rec["spec"] == expected_abs_spec
    assert hm_rec["content"] == "CALLER_SPEC_CONTENT"

    # (d) Missing --spec-file and directory --spec-file fail fast with exit code 2 before backend launch
    missing_proc = mod.subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "build", "--spec-file", "does-not-exist.md", "--in", sub_dir, "--dry-run"],
        cwd=caller_dir,
        capture_output=True,
        text=True,
        env={**os.environ, "ORCA_MODEL_ROUTING_JSON": cfg_path},
    )
    assert missing_proc.returncode == 2
    assert "spec file not found" in missing_proc.stderr

    dir_proc = mod.subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "build", "--spec-file", sub_dir, "--in", sub_dir, "--dry-run"],
        cwd=caller_dir,
        capture_output=True,
        text=True,
        env={**os.environ, "ORCA_MODEL_ROUTING_JSON": cfg_path},
    )
    assert dir_proc.returncode == 2
    assert "not a regular file" in dir_proc.stderr
print("PY_STAGE_DISPATCH_OK")
`
  const out = execFileSync('python3', ['-B', '-c', pyCheck, scriptPath], {
    encoding: 'utf8',
    timeout: 15_000
  })
  assert.ok(out.includes('PY_STAGE_DISPATCH_OK'))
})

test('v2.4.0 managed antigravityAccounts quota fallback picks active/selected/first usable entry with zero PII and preserves top-level data', () => {
  const now = 1797842400000
  const fakeEmailA = ['managed-active', 'example.test'].join('@')
  const fakeEmailB = ['managed-selected', 'example.test'].join('@')

  // 1) Empty top-level antigravity unavailable -> falls back to active managed account with zero PII
  const managedPayload = JSON.stringify({
    ok: true,
    result: {
      rateLimits: {
        antigravity: {
          provider: 'antigravity',
          status: 'unavailable',
          session: null,
          weekly: null
        },
        antigravityAccounts: [
          {
            accountId: '11111111-1111-4111-8111-111111111111',
            email: fakeEmailB,
            active: false,
            selected: true,
            rateLimits: {
              provider: 'antigravity',
              status: 'ok',
              session: { usedPercent: 40, windowMinutes: 300, resetsAt: 1797853584000 }
            }
          },
          {
            accountId: '22222222-2222-4222-8222-222222222222',
            email: fakeEmailA,
            subject: 'sub-secret-001',
            authProvenance: 'managed-oauth',
            active: true,
            selected: false,
            rateLimits: {
              provider: 'antigravity',
              status: 'ok',
              session: { usedPercent: 10, windowMinutes: 300, resetsAt: 1797853584000 },
              buckets: [
                { group: 'Gemini Models', windowMinutes: 300, usedPercent: 10 },
                { group: 'Claude and GPT models', windowMinutes: 10080, usedPercent: 100 }
              ]
            }
          }
        ]
      }
    }
  })

  const parsed = parseOrcaAccountListOutput(managedPayload, { now, locale: 'en' })
  assert.equal(parsed.fetchState, 'ok')
  assert.equal(parsed.providers.length, 1)
  assert.equal(parsed.providers[0]!.providerKey, 'antigravity')
  // Multi-group aggregation: Gemini Models is still available (10% used), so channel stays 'ok'
  assert.equal(parsed.providers[0]!.status, 'ok')
  assert.equal(parsed.providers[0]!.session?.usedPercent, 10)
  assert.equal(parsed.providers[0]!.buckets.length, 2)
  const serialized = JSON.stringify(parsed)
  for (const leak of [fakeEmailA, fakeEmailB, '22222222-2222-4222-8222-222222222222', 'sub-secret-001', 'antigravityAccounts']) {
    assert.equal(serialized.includes(leak), false)
  }

  // 2) Top-level antigravity with valid data is NEVER overwritten by antigravityAccounts
  const topWins = parseOrcaAccountListOutput(
    JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: {
            provider: 'antigravity',
            status: 'ok',
            session: { usedPercent: 12, windowMinutes: 300 }
          },
          antigravityAccounts: [
            {
              active: true,
              rateLimits: {
                provider: 'antigravity',
                status: 'ok',
                session: { usedPercent: 95, windowMinutes: 300 }
              }
            }
          ]
        }
      }
    }),
    { now, locale: 'en' }
  )
  assert.equal(topWins.providers[0]!.session?.usedPercent, 12)

  // 3) Unusable active entry falls back to usable selected entry
  const fallbackSelected = parseOrcaAccountListOutput(
    JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: { provider: 'antigravity', status: 'unavailable' },
          antigravityAccounts: [
            { active: true, rateLimits: { provider: 'antigravity', status: 'unavailable' } },
            {
              active: false,
              selected: true,
              rateLimits: {
                provider: 'antigravity',
                status: 'ok',
                session: { usedPercent: 25, windowMinutes: 300 }
              }
            }
          ]
        }
      }
    }),
    { now, locale: 'zh' }
  )
  assert.equal(fallbackSelected.providers.length, 1)
  assert.equal(fallbackSelected.providers[0]!.session?.usedPercent, 25)
  assert.equal(fallbackSelected.providers[0]!.statusLabel, '正常')
})

test('v2.4.0 OpenCode CLI discovery, AGENTS.md sync/cleanup, conditional Hermes hiding, and bilingual rule templates', async () => {
  await withTempHome(async (homeDir) => {
    const parsedCli = parseOrcaAgentModelsOutput(
      JSON.stringify({
        ok: true,
        result: [
          {
            agent: 'opencode',
            models: [
              { id: 'opencode/big-pickle', efforts: [] },
              { id: 'opencode/demo-model-free', efforts: [] },
              { id: 'relay-a/gpt-5', efforts: [] },
              { id: 'provider-a/kimi-k3-pro', efforts: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] }
            ]
          }
        ]
      })
    )
    const vals = parsedCli.map((m) => m.value)
    assert.equal(vals.includes('opencode/opencode/big-pickle'), false)
    assert.equal(vals.includes('opencode/opencode/demo-model-free'), false)
    assert.equal(vals.includes('opencode/relay-a/gpt-5'), true)
    assert.deepEqual(
      parsedCli.find((m) => m.value === 'opencode/relay-a/gpt-5')?.supportedEfforts,
      OPENCODE_GPT_EFFORTS
    )

    fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true })
    fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true })
    const ocAgentsPath = path.join(homeDir, '.config', 'opencode', 'AGENTS.md')
    fs.writeFileSync(ocAgentsPath, '# Custom OpenCode Rules\n', 'utf8')

    const ocConfig = normalizeRoutingInput(
      {
        locale: 'en',
        syncGlobalRules: true,
        stages: {
          plan: {
            strategy: 'risk_tiered',
            models: [
              { model: 'opencode/provider-a/kimi-k3-pro', effort: 'max' },
              { model: 'claude/claude-opus-4', effort: 'high' }
            ],
            note: ''
          },
          build: {
            strategy: 'primary_fallback',
            models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }],
            note: ''
          },
          review: {
            strategy: 'risk_tiered',
            models: [
              { model: 'codex/gpt-5', effort: 'high' },
              { model: 'opencode/relay-a/gpt-5', effort: 'high' }
            ],
            note: ''
          },
          ops: {
            strategy: 'primary_fallback',
            models: [{ model: 'opencode/provider-a/deepseek-v4-flash', effort: 'medium' }],
            note: ''
          }
        }
      },
      1797900000000,
      parsedCli,
      { authoritativeModels: parsedCli }
    )

    // Custom opencode/<provider>/* must NOT reference unconfigured opencode-go quota card
    const refs = extractReferencedOrcaProviders(ocConfig)
    assert.equal(refs.has('opencode'), false)
    assert.equal(refs.has('opencodego'), false)
    assert.equal(refs.has('codex'), true)
    assert.equal(refs.has('antigravity'), true)

    const syncRes = syncToDisk(ocConfig, { homeDir, cliModelsOverride: parsedCli })
    assert.equal(syncRes.written, true)
    assert.equal(syncRes.warnings.length, 0)
    assert.equal(syncRes.targets.some((t) => t.path.endsWith('SOUL.md')), false)
    assert.equal(syncRes.targets.some((t) => t.path === ocAgentsPath && t.synced), true)

    const ocAgentsContent = fs.readFileSync(ocAgentsPath, 'utf8')
    assert.ok(ocAgentsContent.includes('# Custom OpenCode Rules'))
    assert.ok(ocAgentsContent.includes('opencode run --archived'))
    assert.ok(ocAgentsContent.includes('at least 2 concurrent sub-agents'))
    assert.equal(/hermes/i.test(ocAgentsContent), false)

    const diag = await collectDiagnostics(ocConfig, { homeDir, cliModelsOverride: parsedCli })
    assert.equal(diag.syncState, 'synced_global')
    assert.equal(diag.hermesDetected, false)
    assert.deepEqual(diag.openCodeProviders, ['provider-a', 'relay-a'])

    // Verify rendered EN & ZH blocks stay <= 20 lines and omit Hermes when unused
    for (const locale of ['en', 'zh'] as const) {
      const localized = { ...ocConfig, locale }
      const block = renderManagedRuleBlock(localized)
      const md = renderRoutingMarkdown(localized)
      assert.ok(block.split('\n').length <= 20)
      assert.ok(block.includes('opencode run --archived'))
      assert.ok(md.includes('opencode run --archived'))
      assert.equal(/hermes/i.test(block), false)
      assert.equal(/hermes/i.test(md), false)
      assert.ok(renderRoutingJson(localized).includes('"cli": "opencode"'))
    }

    const removed = removeManagedBlocksFromDisk({ homeDir, locale: 'en' })
    assert.equal(removed.outcome.ok, true)
    assert.equal(removed.outcome.removedCount, 2)
    assert.equal(fs.readFileSync(ocAgentsPath, 'utf8').includes(MANAGED_BLOCK_START), false)
    assert.ok(fs.readFileSync(ocAgentsPath, 'utf8').includes('# Custom OpenCode Rules'))
  })
})

test('v2.4.3 rendered handbooks and <=20-line managed blocks enforce elastic >=2 same-model concurrency (no 2-way hard cap, 2/3/4/5/6/7+, omit --slot, --slot 1/2/...)', () => {
  for (const buildStrategy of ['primary_fallback', 'parallel_split'] as const) {
    const enCfg = makeSampleConfig('en')
    enCfg.stages.build.strategy = buildStrategy
    const zhCfg = makeSampleConfig('zh')
    zhCfg.stages.build.strategy = buildStrategy

    const enBlock = renderManagedRuleBlock(enCfg)
    const zhBlock = renderManagedRuleBlock(zhCfg)
    const enMd = renderRoutingMarkdown(enCfg)
    const zhMd = renderRoutingMarkdown(zhCfg)

    assert.ok(enBlock.split('\n').length <= 20)
    assert.ok(zhBlock.split('\n').length <= 20)

    assert.ok(enMd.includes('Rule 1 (Model Selection)'))
    assert.ok(enMd.includes('Rule 2 (Concurrency)'))
    assert.ok(enMd.includes('same active model'))
    assert.ok(enMd.includes('never treat 2 as a ceiling'))
    for (const doc of [enMd, enBlock]) {
      assert.ok(doc.includes('no 2-way hard cap'))
      assert.ok(doc.includes('no hard cap'))
      assert.ok(doc.includes('2/3/4/5/6/7+'))
      assert.ok(doc.includes('omit `--slot`'))
      assert.ok(doc.includes('distinct `--name'))
      assert.ok(doc.includes('parallel_split'))
      assert.ok(doc.includes('--slot 1/2/...'))
      assert.equal(doc.includes('`--slot 1/2`'), false)
      assert.equal(/hermes/i.test(doc), false)
    }

    assert.ok(zhMd.includes('② 开发与修复并发硬规则（最低 2 路、不设硬上限，主用与兜底均遵循）'))
    assert.ok(zhMd.includes('严禁误当成限制死 2 路'))
    assert.ok(zhMd.includes('规则 1（选模型）'))
    assert.ok(zhMd.includes('规则 2（并发路数）'))
    assert.ok(zhMd.includes('同一当前命中模型'))
    for (const doc of [zhMd, zhBlock]) {
      assert.ok(doc.includes('最低 2 路'))
      assert.ok(doc.includes('最低并发 2 路'))
      assert.ok(doc.includes('不设硬上限'))
      assert.ok(doc.includes('不设 2 路硬上限'))
      assert.ok(doc.includes('2/3/4/5/6/7+'))
      assert.ok(doc.includes('兜底同样遵循'))
      assert.ok(doc.includes('均不传 `--slot`'))
      assert.ok(doc.includes('--name <worktree名>'))
      assert.ok(doc.includes('parallel_split'))
      assert.ok(doc.includes('--slot 1/2/…'))
      assert.equal(doc.includes('`--slot 1/2`'), false)
      assert.equal(/hermes/i.test(doc), false)
    }
  }
})

test('v2.4.1 stage-dispatch.py hardening: deploy no-auto-retry, privacy=secret, concurrent 9+2 & 8+3 atomic ledger, symlink lock fail-closed, and SECRET_REDACT_RE', () => {
  const scriptPath = path.resolve(process.cwd(), 'bin', 'stage-dispatch.py')
  const pyCheck = `
import concurrent.futures, importlib.util, json, os, stat, subprocess, sys, tempfile, time

script_path = sys.argv[1]
spec = importlib.util.spec_from_file_location("stage_dispatch_v241", script_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. SECRET_REDACT_RE preserves risk- / task- prefixes while still redacting true sk- secrets
assert mod._redact_detail("risk-0123456789 task-0123456789") == "risk-0123456789 task-0123456789"
fake_sk = "-".join(["sk", "realtestkey12345"])
assert "[REDACTED]" in mod._redact_detail(f"key {fake_sk}") and fake_sk not in mod._redact_detail(f"key {fake_sk}")

with tempfile.TemporaryDirectory() as td:
    spec_file = os.path.join(td, "spec.md")
    with open(spec_file, "w", encoding="utf-8") as fh:
        fh.write("# Test spec\\n")
    repo_dir = os.path.join(td, "repo")
    os.makedirs(repo_dir)

    cfg_path = os.path.join(td, "routing.json")
    with open(cfg_path, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "plan": {"models": [{"model": "opencode/workbuddy/model-plan", "effort": "high"}, {"model": "codex/gpt-5", "effort": "high"}]},
                "build": {"models": [{"model": "antigravity/gemini-2.5-pro", "effort": "xhigh"}, {"model": "codex/gpt-5", "effort": "high"}]},
                "review": {"models": [{"model": "codex/gpt-5", "effort": "medium"}, {"model": "claude/claude-opus-4", "effort": "high"}]},
                "ops": {"models": [{"model": "antigravity/gemini-2.5-flash", "effort": "medium"}, {"model": "codex/gpt-5", "effort": "low"}]},
            },
            "dispatch": {},
        }, fh)

    def make_env(orca_cmd, oc_cmd=None, runs_sub="runs", log_name="dispatch.log", extra=None):
        env = {
            **os.environ,
            "ORCA_CLI_COMMAND": orca_cmd,
            "AGY_BIN": os.path.join(td, "no-agy-bin-offline-test"),
            "ORCA_MODEL_ROUTING_JSON": cfg_path,
            "STAGE_DISPATCH_RUNS_DIR": os.path.join(td, runs_sub),
            "STAGE_DISPATCH_LOG": os.path.join(td, log_name),
            "STAGE_DISPATCH_START_TIMEOUT": "0.6",
        }
        if oc_cmd:
            env["OPENCODE_CLI_COMMAND"] = oc_cmd
        if extra:
            env.update(extra)
        return env

    # 2. Four-stage --dry-run succeeds cleanly
    for st in ("plan", "build", "review", "ops"):
        p_dry = subprocess.run(
            [sys.executable, "-B", script_path, "--stage", st, "--spec-file", "spec.md", "--repo", repo_dir, "--dry-run", "--json"],
            cwd=td, capture_output=True, text=True, env=make_env("orca"), check=True,
        )
        dry_obj = json.loads(p_dry.stdout)
        assert dry_obj["dryRun"] is True and dry_obj["stage"] == st and len(dry_obj["plan"]) == 2

    # 3. Path traversal --task-id rejection (exit 2)
    for bad_id in ("../escape", "a/b", "bad slug", "..", "a" * 65):
        p_bad = subprocess.run(
            [sys.executable, "-B", script_path, "--stage", "ops", "--spec-file", spec_file, "--task-id", bad_id, "--dry-run"],
            cwd=td, capture_output=True, text=True, env=make_env("orca"),
        )
        assert p_bad.returncode == 2, f"expected rc=2 for bad task-id {bad_id}, got {p_bad.returncode}"

    # 4. --privacy secret blocks workbuddy/sub2api relays and fails closed when all blocked
    relay_cfg = os.path.join(td, "relay-only.json")
    with open(relay_cfg, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "ops": {"models": [
                    {"model": "opencode/workbuddy/model-a", "effort": "medium"},
                    {"model": "opencode/sub2api/model-b", "effort": "high"},
                ]}
            },
            "dispatch": {},
        }, fh)
    p_priv_all = subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "ops", "--spec-file", spec_file, "--privacy", "secret", "--dry-run", "--json"],
        cwd=td, capture_output=True, text=True,
        env={**make_env("orca"), "ORCA_MODEL_ROUTING_JSON": relay_cfg},
    )
    assert p_priv_all.returncode == 1
    priv_all_obj = json.loads(p_priv_all.stdout)
    assert priv_all_obj["blocked"] is True
    assert "privacy_blocked" in priv_all_obj["blockReason"]

    # Mixed pool: secret skips workbuddy (#1) and plans official codex (#2)
    p_priv_mix = subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "plan", "--spec-file", spec_file, "--repo", repo_dir, "--privacy", "secret", "--dry-run", "--json"],
        cwd=td, capture_output=True, text=True, env=make_env("orca"), check=True,
    )
    mix_plan = json.loads(p_priv_mix.stdout)["plan"]
    assert mix_plan[0].get("skipped") is True and mix_plan[0].get("reason") == "privacy_blocked"
    assert not mix_plan[1].get("skipped") and mix_plan[1]["model"] == "codex/gpt-5"

    # Live failover under privacy=secret: official #1 fails, relay #2 (workbuddy/sub2api) MUST be blocked on failover
    priv_failover_cfg = os.path.join(td, "priv-failover.json")
    with open(priv_failover_cfg, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "ops": {"models": [
                    {"model": "codex/gpt-5", "effort": "high"},
                    {"model": "opencode/workbuddy/model-relay", "effort": "high"},
                    {"model": "opencode/sub2api/model-relay-2", "effort": "high"},
                ]}
            },
            "dispatch": {},
        }, fh)
    oc_should_not_run = os.path.join(td, "oc-must-not-run.txt")
    fake_oc_guard = os.path.join(td, "fake-oc-guard.py")
    with open(fake_oc_guard, "w", encoding="utf-8") as fh:
        fh.write(
            f"#!{sys.executable}\\n"
            f"with open({oc_should_not_run!r}, 'a', encoding='utf-8') as _fh:\\n"
            "    _fh.write('RAN' + chr(10))\\n"
        )
    os.chmod(fake_oc_guard, 0o755)
    fake_orca_fail_1 = os.path.join(td, "fake-orca-fail-1.py")
    with open(fake_orca_fail_1, "w", encoding="utf-8") as fh:
        fh.write(f"""#!{sys.executable}
import json, sys
args = sys.argv[1:]
if args[:2] == ['account', 'list']:
    print(json.dumps({{'ok': True, 'result': {{'rateLimits': {{}}}}}}))
elif 'worker-start' in args:
    print(json.dumps({{'ok': False, 'error': {{'code': 'RATE_LIMITED', 'message': '429 rate limit'}}}}))
""")
    os.chmod(fake_orca_fail_1, 0o755)
    p_priv_fo = subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "ops", "--privacy", "secret", "--spec-file", spec_file, "--in", repo_dir, "--worktree", "current", "--json"],
        cwd=td, capture_output=True, text=True,
        env={**make_env(fake_orca_fail_1, oc_cmd=fake_oc_guard, runs_sub="runs-priv-fo", log_name="log-priv-fo.log"), "ORCA_MODEL_ROUTING_JSON": priv_failover_cfg},
    )
    assert p_priv_fo.returncode == 1
    assert not os.path.exists(oc_should_not_run), "privacy=secret must never fail over to third-party relay"
    fo_res = json.loads(p_priv_fo.stdout)
    assert [a["kind"] for a in fo_res["attempts"]] == ["quota", "privacy_blocked", "privacy_blocked"]

    # 5. --mode deploy forbids auto-retry across hang timeout, non-JSON, missing dispatchId, ok=false, exit 1, 429, stall
    def run_deploy_orca_case(case_name, orca_body):
        counter_file = os.path.join(td, f"calls-{case_name}.txt")
        fake_orca = os.path.join(td, f"fake-orca-{case_name}.py")
        with open(fake_orca, "w", encoding="utf-8") as fh:
            fh.write(f"#!{sys.executable}\\nimport json, sys, time\\nargs = sys.argv[1:]\\n" + orca_body.replace("__COUNTER__", repr(counter_file)))
        os.chmod(fake_orca, 0o755)
        log_name = f"log-{case_name}.log"
        p = subprocess.run(
            [sys.executable, "-B", script_path, "--stage", "ops", "--mode", "deploy", "--spec-file", spec_file, "--worktree", "current", "--poll", "0.02", "--timeout", "1.5", "--json"],
            cwd=td, capture_output=True, text=True,
            env=make_env(fake_orca, runs_sub=f"runs-{case_name}", log_name=log_name),
        )
        assert p.returncode == 1, f"{case_name}: expected rc=1, got {p.returncode}, stderr={p.stderr}"
        call_lines = open(counter_file, encoding="utf-8").read().strip().splitlines() if os.path.exists(counter_file) else []
        assert len(call_lines) == 1, f"{case_name}: expected exactly 1 worker-start call, got {len(call_lines)}"
        res = json.loads(p.stdout)
        assert res["ok"] is False and res.get("blocked") is True
        assert "deploy_no_auto_retry" in res.get("blockReason", "")
        assert len(res["attempts"]) == 1 and res["attempts"][0]["kind"] == "deploy_no_auto_retry"
        log_obj = json.loads(open(os.path.join(td, log_name), encoding="utf-8").read().strip().splitlines()[-1])
        assert log_obj["attempts"][0]["detail"] == "deploy_no_auto_retry"

    run_deploy_orca_case("hang", """
if args[:2] == ['account', 'list']:
    print(json.dumps({'ok': True, 'result': {'rateLimits': {}}}))
elif 'worker-start' in args:
    with open(__COUNTER__, 'a', encoding='utf-8') as _fh:
        _fh.write('start' + chr(10))
        _fh.flush()
    time.sleep(10)
""")
    run_deploy_orca_case("nonjson", """
if args[:2] == ['account', 'list']:
    print(json.dumps({'ok': True, 'result': {'rateLimits': {}}}))
elif 'worker-start' in args:
    with open(__COUNTER__, 'a', encoding='utf-8') as _fh:
        _fh.write('start' + chr(10))
        _fh.flush()
    print('NOT VALID JSON AT ALL')
""")
    run_deploy_orca_case("missing_id", """
if args[:2] == ['account', 'list']:
    print(json.dumps({'ok': True, 'result': {'rateLimits': {}}}))
elif 'worker-start' in args:
    with open(__COUNTER__, 'a', encoding='utf-8') as _fh:
        _fh.write('start' + chr(10))
        _fh.flush()
    print(json.dumps({'ok': True, 'result': {}}))
""")
    run_deploy_orca_case("ok_false", """
if args[:2] == ['account', 'list']:
    print(json.dumps({'ok': True, 'result': {'rateLimits': {}}}))
elif 'worker-start' in args:
    with open(__COUNTER__, 'a', encoding='utf-8') as _fh:
        _fh.write('start' + chr(10))
        _fh.flush()
    print(json.dumps({'ok': False, 'error': {'code': 'LAUNCH_ERR', 'message': 'rejected'}}))
""")
    run_deploy_orca_case("exit1", """
if args[:2] == ['account', 'list']:
    print(json.dumps({'ok': True, 'result': {'rateLimits': {}}}))
elif 'worker-start' in args:
    with open(__COUNTER__, 'a', encoding='utf-8') as _fh:
        _fh.write('start' + chr(10))
        _fh.flush()
    print(json.dumps({'ok': True, 'result': {'dispatchId': 'disp_dep_1'}}))
elif 'worker-show' in args:
    print(json.dumps({'ok': True, 'result': {'state': 'failed', 'liveness': 'exited'}}))
elif 'worker-read' in args:
    print(json.dumps({'ok': True, 'result': {'messages': [{'text': 'deploy exited 1'}]}}))
""")
    run_deploy_orca_case("http429", """
if args[:2] == ['account', 'list']:
    print(json.dumps({'ok': True, 'result': {'rateLimits': {}}}))
elif 'worker-start' in args:
    with open(__COUNTER__, 'a', encoding='utf-8') as _fh:
        _fh.write('start' + chr(10))
        _fh.flush()
    print(json.dumps({'ok': True, 'result': {'dispatchId': 'disp_dep_429'}}))
elif 'worker-show' in args:
    print(json.dumps({'ok': True, 'result': {'state': 'failed', 'liveness': 'exited'}}))
elif 'worker-read' in args:
    print(json.dumps({'ok': True, 'result': {'messages': [{'text': 'HTTP 429 Too Many Requests'}]}}))
""")

    # Uncaught exception in --mode deploy -> 1 call, exit 1, deploy_no_auto_retry
    import contextlib, io
    from unittest import mock
    exc_calls = []
    def boom_orca(*a, **kw):
        exc_calls.append(1)
        raise RuntimeError("boom during deploy")
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    with (
        mock.patch.object(mod, "ROUTING_PATH", mod.Path(cfg_path)),
        mock.patch.object(mod, "LOG_PATH", mod.Path(os.path.join(td, "log-exc.log"))),
        mock.patch.object(mod, "RUNS_DIR", mod.Path(os.path.join(td, "runs-exc"))),
        mock.patch.object(mod, "_orca_json", return_value={"ok": True, "result": {"rateLimits": {}}}),
        mock.patch.object(mod, "_run_orca_target", side_effect=boom_orca),
        mock.patch.object(sys, "argv", ["stage-dispatch.py", "--stage", "ops", "--mode", "deploy", "--spec-file", spec_file, "--worktree", "current", "--json"]),
        contextlib.redirect_stdout(out_buf),
        contextlib.redirect_stderr(err_buf),
    ):
        rc_exc = mod.main()
    assert rc_exc == 1 and len(exc_calls) == 1
    res_exc = json.loads(out_buf.getvalue())
    assert res_exc["blocked"] is True and res_exc["attempts"][0]["kind"] == "deploy_no_auto_retry"
    log_exc = json.loads(open(os.path.join(td, "log-exc.log"), encoding="utf-8").read().strip().splitlines()[-1])
    assert log_exc["attempts"][0]["detail"] == "deploy_no_auto_retry"

    # OpenCode stall in --mode deploy -> 1 call, exit 1, deploy_no_auto_retry
    oc_stall_cfg = os.path.join(td, "oc-deploy.json")
    with open(oc_stall_cfg, "w", encoding="utf-8") as fh:
        json.dump({
            "stages": {
                "ops": {"models": [
                    {"model": "opencode/provider-a/model-1", "effort": "medium"},
                    {"model": "opencode/provider-a/model-2", "effort": "medium"},
                ]}
            },
            "dispatch": {},
        }, fh)
    oc_stall_counter = os.path.join(td, "calls-oc-stall.txt")
    fake_oc_stall = os.path.join(td, "fake-oc-stall.py")
    with open(fake_oc_stall, "w", encoding="utf-8") as fh:
        fh.write(
            f"#!{sys.executable}\\nimport sys, time\\n"
            f"with open({oc_stall_counter!r}, 'a', encoding='utf-8') as _fh:\\n"
            "    _fh.write('oc' + chr(10))\\n    _fh.flush()\\n"
            "print('starting', flush=True)\\n"
            "time.sleep(10)\\n"
        )
    os.chmod(fake_oc_stall, 0o755)
    fake_orca_ok_limits = os.path.join(td, "fake-orca-limits.py")
    with open(fake_orca_ok_limits, "w", encoding="utf-8") as fh:
        fh.write(f"#!{sys.executable}\\nimport json\\nprint(json.dumps({{'ok': True, 'result': {{'rateLimits': {{}}}}}}))\\n")
    os.chmod(fake_orca_ok_limits, 0o755)
    p_oc_stall = subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "ops", "--mode", "deploy", "--spec-file", spec_file, "--in", repo_dir, "--stall-timeout", "0.5", "--timeout", "4.0", "--json"],
        cwd=td, capture_output=True, text=True,
        env={**make_env(fake_orca_ok_limits, oc_cmd=fake_oc_stall, runs_sub="runs-oc-stall", log_name="log-oc-stall.log"), "ORCA_MODEL_ROUTING_JSON": oc_stall_cfg},
    )
    assert p_oc_stall.returncode == 1
    assert len(open(oc_stall_counter, encoding="utf-8").read().strip().splitlines()) == 1
    assert json.loads(p_oc_stall.stdout)["attempts"][0]["kind"] == "deploy_no_auto_retry"

    # 6. --mode write + --worktree current warns mode_warning=dirty_workspace_possible on failover
    fake_orca_dirty = os.path.join(td, "fake-orca-dirty.py")
    with open(fake_orca_dirty, "w", encoding="utf-8") as fh:
        fh.write(f"""#!{sys.executable}
import json, sys
args = sys.argv[1:]
if args[:2] == ['account', 'list']:
    print(json.dumps({{'ok': True, 'result': {{'rateLimits': {{}}}}}}))
elif 'worker-start' in args:
    model = args[args.index('--model') + 1]
    print(json.dumps({{'ok': True, 'result': {{'dispatchId': f'disp-{{model}}'}}}}))
elif 'worker-show' in args:
    did = args[args.index('--dispatch') + 1]
    if 'gemini' in did:
        print(json.dumps({{'ok': True, 'result': {{'state': 'failed', 'liveness': 'exited'}}}}))
    else:
        print(json.dumps({{'ok': True, 'result': {{'state': 'succeeded', 'liveness': 'exited'}}}}))
elif 'worker-read' in args:
    print(json.dumps({{'ok': True, 'result': {{'messages': [{{'text': 'HTTP 429 Too Many Requests'}}]}}}}))
""")
    os.chmod(fake_orca_dirty, 0o755)
    p_dirty = subprocess.run(
        [sys.executable, "-B", script_path, "--stage", "ops", "--mode", "write", "--worktree", "current", "--spec-file", spec_file, "--poll", "0.02", "--json"],
        cwd=td, capture_output=True, text=True,
        env=make_env(fake_orca_dirty, runs_sub="runs-dirty", log_name="log-dirty.log"),
        check=True,
    )
    dirty_res = json.loads(p_dirty.stdout)
    assert dirty_res["ok"] is True and dirty_res.get("mode_warning") == "dirty_workspace_possible"

    # 7. Concurrent ledger tests: 9+2 (1 allowed, 1 rejected, 10 entries, 0o600) and 8+3 (2 allowed, 1 rejected, 10 entries, zero lost updates)
    fake_orca_slow_ok = os.path.join(td, "fake-orca-slow-ok.py")
    with open(fake_orca_slow_ok, "w", encoding="utf-8") as fh:
        fh.write(f"""#!{sys.executable}
import json, sys, time
args = sys.argv[1:]
if args[:2] == ['account', 'list']:
    print(json.dumps({{'ok': True, 'result': {{'rateLimits': {{}}}}}}))
elif 'worker-start' in args:
    time.sleep(0.15)
    print(json.dumps({{'ok': True, 'result': {{'dispatchId': 'disp_ok'}}}}))
elif 'worker-show' in args:
    print(json.dumps({{'ok': True, 'result': {{'state': 'succeeded', 'liveness': 'exited'}}}}))
""")
    os.chmod(fake_orca_slow_ok, 0o755)

    def seed_ledger(runs_sub, slug, initial_round):
        rdir = os.path.join(td, runs_sub)
        os.makedirs(rdir, exist_ok=True)
        lpath = os.path.join(rdir, f"ledger-{slug}.json")
        hist = [{"at": "2026-12-22T00:00:00Z", "stage": "ops", "round": i + 1, "model": "codex/gpt-5", "ok": True, "detail": "ok"} for i in range(initial_round)]
        with open(lpath, "w", encoding="utf-8") as fh:
            json.dump({"taskId": slug, "stage": "ops", "round": initial_round, "history": hist, "acceptedRisks": []}, fh)
        os.chmod(lpath, 0o600)
        return rdir, lpath

    def launch_task(runs_sub, slug, risk_label):
        return subprocess.run(
            [sys.executable, "-B", script_path, "--stage", "ops", "--spec-file", spec_file, "--worktree", "current", "--task-id", slug, "--accept-risk", risk_label, "--poll", "0.02", "--json"],
            cwd=td, capture_output=True, text=True,
            env=make_env(fake_orca_slow_ok, runs_sub=runs_sub, log_name=f"log-{slug}.log"),
        )

    # 9+2 concurrent
    _, lpath_9 = seed_ledger("runs-9plus2", "task-9plus2", 9)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool_ex:
        futs_9 = [pool_ex.submit(launch_task, "runs-9plus2", "task-9plus2", f"risk-9-{i}") for i in range(2)]
        res_9 = [f.result() for f in futs_9]
    rcs_9 = sorted(r.returncode for r in res_9)
    assert rcs_9 == [0, 1], f"9+2 expected [0, 1], got {rcs_9}"
    rejected_9 = [json.loads(r.stdout) for r in res_9 if r.returncode == 1][0]
    assert rejected_9["blockReason"] == "round_limit_exceeded"
    ledger_9 = json.loads(open(lpath_9, encoding="utf-8").read())
    assert ledger_9["round"] == 10 and len(ledger_9["history"]) == 10
    assert all(item.get("status") != "running" for item in ledger_9["history"])
    assert stat.S_IMODE(os.stat(lpath_9).st_mode) == 0o600

    # 8+3 concurrent
    _, lpath_8 = seed_ledger("runs-8plus3", "task-8plus3", 8)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool_ex:
        futs_8 = [pool_ex.submit(launch_task, "runs-8plus3", "task-8plus3", f"risk-8-{i}") for i in range(3)]
        res_8 = [f.result() for f in futs_8]
    rcs_8 = sorted(r.returncode for r in res_8)
    assert rcs_8 == [0, 0, 1], f"8+3 expected [0, 0, 1], got {rcs_8}"
    ledger_8 = json.loads(open(lpath_8, encoding="utf-8").read())
    assert ledger_8["round"] == 10 and len(ledger_8["history"]) == 10
    assert all(item.get("status") != "running" and item.get("ok") is True for item in ledger_8["history"])
    assert stat.S_IMODE(os.stat(lpath_8).st_mode) == 0o600

    # 8. Symlink lock fail-closed
    rdir_sym = os.path.join(td, "runs-symlink")
    os.makedirs(rdir_sym, exist_ok=True)
    decoy = os.path.join(td, "decoy.lock")
    open(decoy, "w", encoding="utf-8").write("x")
    os.symlink(decoy, os.path.join(rdir_sym, ".ledger-sym-task.lock"))
    p_sym = launch_task("runs-symlink", "sym-task", "risk-sym")
    assert p_sym.returncode == 1
    sym_obj = json.loads(p_sym.stdout)
    assert sym_obj["blocked"] is True and sym_obj["blockReason"] == "ledger_lock_failed"

print("PY_STAGE_DISPATCH_V241_OK")
`
  const out = execFileSync('python3', ['-B', '-c', pyCheck, scriptPath], {
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.ok(out.includes('PY_STAGE_DISPATCH_V241_OK'))
})

test('antigravityAccounts fallback optimization: empty top-level ok falls back and prefers concrete data over empty active', () => {
  const now = 1797842400000

  // 1) Top-level status='ok' with NO windows and NO buckets falls back to managed account with real data;
  //    empty active entry must NOT shadow selected entry with concrete buckets.
  const payload = JSON.stringify({
    ok: true,
    result: {
      rateLimits: {
        antigravity: {
          provider: 'antigravity',
          status: 'ok',
          session: null,
          weekly: null,
          monthly: null,
          buckets: []
        },
        antigravityAccounts: [
          {
            active: true,
            selected: false,
            rateLimits: {
              provider: 'antigravity',
              status: 'ok',
              session: null,
              weekly: null,
              buckets: []
            }
          },
          {
            active: false,
            selected: true,
            rateLimits: {
              provider: 'antigravity',
              status: 'ok',
              buckets: [{ group: 'Gemini Models', windowMinutes: 300, usedPercent: 22 }],
              updatedAt: now - 30_000
            }
          }
        ]
      }
    }
  })

  const parsed = parseOrcaAccountListOutput(payload, { now, locale: 'en' })
  assert.equal(parsed.fetchState, 'ok')
  assert.equal(parsed.providers.length, 1)
  assert.equal(parsed.providers[0]!.buckets.length, 1)
  assert.equal(parsed.providers[0]!.buckets[0]!.usedPercent, 22)

  // 2) Both active & selected empty -> picks first managed account with concrete data
  const payloadFirstData = JSON.stringify({
    ok: true,
    result: {
      rateLimits: {
        antigravity: { provider: 'antigravity', status: 'ok' },
        antigravityAccounts: [
          { active: true, selected: false, rateLimits: { provider: 'antigravity', status: 'ok' } },
          { active: false, selected: true, rateLimits: { provider: 'antigravity', status: 'ok' } },
          {
            active: false,
            selected: false,
            rateLimits: {
              provider: 'antigravity',
              status: 'ok',
              weekly: { usedPercent: 45, windowMinutes: 10080 }
            }
          }
        ]
      }
    }
  })

  const parsedFirst = parseOrcaAccountListOutput(payloadFirstData, { now, locale: 'en' })
  assert.equal(parsedFirst.providers.length, 1)
  assert.equal(parsedFirst.providers[0]!.weekly?.usedPercent, 45)
})

test('multi-model-group bucket status aggregation eliminates cross-bucket rate_limited pollution while preserving single-group behavior', () => {
  const now = 1797842400000

  // 1) Two groups: Claude/GPT 100% exhausted, Gemini still healthy -> status MUST be 'ok' (even if raw status='rate_limited')
  const partialExhausted = parseOrcaAccountListOutput(
    JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: {
            provider: 'antigravity',
            status: 'rate_limited',
            buckets: [
              { group: 'Gemini Models', windowMinutes: 300, usedPercent: 10 },
              { group: 'Gemini Models', windowMinutes: 10080, usedPercent: 34 },
              { group: 'Claude and GPT models', windowMinutes: 10080, usedPercent: 100 }
            ]
          }
        }
      }
    }),
    { now, locale: 'en' }
  )
  assert.equal(partialExhausted.providers[0]!.status, 'ok')

  // 2) Two groups: BOTH groups have at least one 100% bucket -> status MUST be 'rate_limited'
  const allExhausted = parseOrcaAccountListOutput(
    JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: {
            provider: 'antigravity',
            status: 'ok',
            buckets: [
              { group: 'Gemini Models', windowMinutes: 300, usedPercent: 100 },
              { group: 'Gemini Models', windowMinutes: 10080, usedPercent: 34 },
              { group: 'Claude and GPT models', windowMinutes: 10080, usedPercent: 100 }
            ]
          }
        }
      }
    }),
    { now, locale: 'en' }
  )
  assert.equal(allExhausted.providers[0]!.status, 'rate_limited')

  // 3) Group inferred from `·` label prefix when `group` is empty
  const labelPrefixMultiGroup = parseOrcaAccountListOutput(
    JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: {
            provider: 'antigravity',
            status: 'ok',
            buckets: [
              { name: 'Pool Alpha', windowMinutes: 300, usedPercent: 20 },
              { name: 'Pool Beta', windowMinutes: 10080, usedPercent: 100 }
            ]
          }
        }
      }
    }),
    { now, locale: 'en' }
  )
  assert.equal(labelPrefixMultiGroup.providers[0]!.status, 'ok')

  // 4) Single model group with 1 exhausted bucket -> stays 'rate_limited'
  const singleGroup = parseOrcaAccountListOutput(
    JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: {
            provider: 'antigravity',
            status: 'ok',
            buckets: [
              { group: 'Gemini Models', windowMinutes: 300, usedPercent: 100 },
              { group: 'Gemini Models', windowMinutes: 10080, usedPercent: 20 }
            ]
          }
        }
      }
    }),
    { now, locale: 'en' }
  )
  assert.equal(singleGroup.providers[0]!.status, 'rate_limited')
})

test('direct agy usage --json parser & fallback: skips disabled buckets, respects triggers/forceRefresh/stale, upgrades failed orca, and preserves old updatedAt on error', async () => {
  const now = 1797842400000
  const agyPayload = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                name: '3p-5h',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '2026-12-22T18:00:00Z',
                disabled: true
              },
              {
                name: '3p-weekly',
                window: 'weekly',
                remaining_fraction: 0,
                reset_time: '2026-12-28T00:00:00Z',
                disabled: false
              }
            ]
          },
          {
            name: 'Gemini Models',
            buckets: [
              {
                name: '5h',
                window: '5h',
                remaining_fraction: 0.9,
                reset_time: '2026-12-22T15:00:00Z',
                disabled: false
              },
              {
                name: 'weekly',
                window: 'weekly',
                remaining_fraction: 0.66,
                reset_time: '2026-12-28T00:00:00Z'
              }
            ]
          }
        ]
      }
    }
  })

  // 1) Pure parseAgyUsageOutput checks: disabled skipped, windows picked from first non-exhausted group, bilingual labels, planType preserved
  const parsedEn = parseAgyUsageOutput(agyPayload, {
    now,
    locale: 'en',
    existing: {
      providerKey: 'antigravity',
      displayName: 'Antigravity',
      status: 'unavailable',
      statusLabel: 'Unavailable',
      planType: 'Pro',
      session: null,
      weekly: null,
      monthly: null,
      prepaidBalance: null,
      resetCreditsAvailable: null,
      resetCreditsNextExpiresAt: null,
      buckets: [],
      updatedAt: now - 3_600_000
    }
  })
  assert.ok(parsedEn)
  assert.equal(parsedEn.status, 'ok')
  assert.equal(parsedEn.planType, 'Pro')
  assert.equal(parsedEn.updatedAt, now)
  assert.equal(parsedEn.buckets.length, 3)
  assert.equal(parsedEn.buckets.some((b) => b.windowName === '3p-5h'), false)
  assert.equal(parsedEn.session?.usedPercent, 10)
  assert.equal(parsedEn.session?.remainingPercent, 90)
  assert.equal(parsedEn.session?.windowMinutes, 300)
  assert.equal(parsedEn.session?.resetsAt, Date.parse('2026-12-22T15:00:00Z'))
  assert.equal(parsedEn.session?.resetDescription, null)
  assert.equal(parsedEn.weekly?.usedPercent, 34)
  assert.equal(parsedEn.weekly?.remainingPercent, 66)
  assert.equal(parsedEn.weekly?.windowMinutes, 10080)
  assert.equal(parsedEn.buckets[0]!.label, 'Claude and GPT models · 7d')
  assert.equal(parsedEn.buckets[1]!.label, 'Gemini Models · 5h')

  const parsedZh = parseAgyUsageOutput(agyPayload, { now, locale: 'zh' })
  assert.ok(parsedZh)
  assert.equal(parsedZh.buckets[0]!.label, 'Claude / GPT 模型 · 周限')
  assert.equal(parsedZh.buckets[1]!.label, 'Gemini 模型 · 5h')

  // All disabled buckets -> returns null
  const allDisabled = parseAgyUsageOutput(
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [{ name: 'Claude and GPT models', buckets: [{ name: '3p-5h', window: '5h', remaining_fraction: 1, disabled: true }] }]
        }
      }
    }),
    { now }
  )
  assert.equal(allDisabled, null)

  // 2) collectAccountQuotas integration tests with mocked runners
  const cfgWithAgy = makeSampleConfig('zh', now)
  const cfgWithoutAgy: RoutingConfig = {
    ...cfgWithAgy,
    stages: {
      ...cfgWithAgy.stages,
      build: {
        strategy: 'primary_fallback',
        models: [{ model: 'codex/gpt-5', effort: 'high' }],
        note: ''
      }
    }
  }

  try {
    // 2a) Fresh Orca snapshot (< 5m) does NOT call agy unless forceRefresh=true
    let agyCalls = 0
    const freshTs = now - 60_000
    setAccountQuotaRunnerForTest(async () =>
      JSON.stringify({
        ok: true,
        result: {
          rateLimits: {
            antigravity: {
              provider: 'antigravity',
              status: 'ok',
              planType: 'Pro',
              buckets: [{ group: 'Gemini Models', windowMinutes: 300, usedPercent: 55 }],
              updatedAt: freshTs
            }
          }
        }
      })
    )
    setAgyUsageRunnerForTest(async () => {
      agyCalls += 1
      return agyPayload
    })

    const snapFresh = await collectAccountQuotas(cfgWithAgy, { now })
    assert.equal(agyCalls, 0)
    assert.equal(snapFresh.providers[0]!.buckets[0]!.usedPercent, 55)
    assert.equal(snapFresh.providers[0]!.updatedAt, freshTs)

    // Manual forceRefresh penetrates fresh Orca cache and invokes agy live
    const snapForced = await collectAccountQuotas(cfgWithAgy, { now: now + 5000, forceRefresh: true })
    assert.equal(agyCalls, 1)
    assert.equal(snapForced.providers[0]!.updatedAt, now + 5000)
    assert.equal(snapForced.providers[0]!.planType, 'Pro')
    assert.equal(snapForced.providers[0]!.session?.usedPercent, 10)
    assert.equal(snapForced.providers[0]!.status, 'ok')
    assert.equal(snapForced.providers[0]!.buckets[0]!.label, 'Claude / GPT 模型 · 周限')

    // 2b) Stale Orca snapshot (> 5m) automatically triggers agy fallback
    clearAccountQuotaCache()
    agyCalls = 0
    const staleTs = now - 6 * 60 * 1000
    setAccountQuotaRunnerForTest(async () =>
      JSON.stringify({
        ok: true,
        result: {
          rateLimits: {
            antigravity: {
              provider: 'antigravity',
              status: 'ok',
              planType: 'Ultra',
              buckets: [{ group: 'Gemini Models', windowMinutes: 300, usedPercent: 80 }],
              updatedAt: staleTs
            }
          }
        }
      })
    )
    const snapStaleRecovered = await collectAccountQuotas(cfgWithAgy, { now })
    assert.equal(agyCalls, 1)
    assert.equal(snapStaleRecovered.providers[0]!.updatedAt, now)
    assert.equal(snapStaleRecovered.providers[0]!.planType, 'Ultra')
    assert.equal(snapStaleRecovered.providers[0]!.session?.usedPercent, 10)

    // 2c) Fail-safe fallback: agy throws -> retains Orca snapshot AND original stale updatedAt untouched!
    clearAccountQuotaCache()
    setAgyUsageRunnerForTest(async () => {
      throw new Error('ENOENT agy not installed')
    })
    const snapFallbackOld = await collectAccountQuotas(cfgWithAgy, { now })
    assert.equal(snapFallbackOld.fetchState, 'ok')
    assert.equal(snapFallbackOld.providers[0]!.buckets[0]!.usedPercent, 80)
    assert.equal(snapFallbackOld.providers[0]!.updatedAt, staleTs)

    // 2d) orca account list fails + agy succeeds -> upgrades fetchState to 'ok' with antigravity entry
    clearAccountQuotaCache()
    setAccountQuotaRunnerForTest(async () => {
      throw new Error('orca cli error')
    })
    setAgyUsageRunnerForTest(async () => agyPayload)
    const snapOrcaFail = await collectAccountQuotas(cfgWithAgy, { now })
    assert.equal(snapOrcaFail.fetchState, 'ok')
    assert.equal(snapOrcaFail.providers.length, 1)
    assert.equal(snapOrcaFail.providers[0]!.providerKey, 'antigravity')
    assert.equal(snapOrcaFail.providers[0]!.updatedAt, now)

    // 2e) Unreferenced antigravity / skipCliDiscovery / cached_only NEVER invoke agy
    clearAccountQuotaCache()
    agyCalls = 0
    setAccountQuotaRunnerForTest(async () =>
      JSON.stringify({ ok: true, result: { rateLimits: { codex: { status: 'ok', session: { usedPercent: 5, windowMinutes: 300 } } } } })
    )
    setAgyUsageRunnerForTest(async () => {
      agyCalls += 1
      return agyPayload
    })
    await collectAccountQuotas(cfgWithoutAgy, { now, forceRefresh: true })
    assert.equal(agyCalls, 0)

    await collectAccountQuotas(cfgWithAgy, { now, skipCliDiscovery: true })
    assert.equal(agyCalls, 0)

    clearAccountQuotaCache()
    const snapCachedOnly = await collectAccountQuotas(cfgWithAgy, { now, probeMode: 'cached_only' })
    assert.equal(snapCachedOnly.fetchState, 'skipped')
    assert.equal(agyCalls, 0)
  } finally {
    setAccountQuotaRunnerForTest(null)
    setAgyUsageRunnerForTest(null)
    clearAccountQuotaCache()
  }
})

test('stage-dispatch.py Antigravity preflight: stale/missing fallback to agy usage --json, disabled bucket skip, and full Gemini/Claude/GPT model matching', () => {
  const scriptPath = path.resolve(process.cwd(), 'bin', 'stage-dispatch.py')
  const pyCheck = `
import importlib.util, json, os, sys, tempfile, time
from unittest import mock

script_path = sys.argv[1]
spec = importlib.util.spec_from_file_location("stage_dispatch_agy", script_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

now_ms = int(time.time() * 1000)

agy_json = json.dumps({
    "status": "SUCCESS",
    "command": {
        "data": {
            "groups": [
                {
                    "name": "Claude and GPT models",
                    "buckets": [
                        {"name": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "disabled": True},
                        {"name": "3p-weekly", "window": "weekly", "remaining_fraction": 0.0, "disabled": False},
                    ],
                },
                {
                    "name": "Gemini Models",
                    "buckets": [
                        {"name": "5h", "window": "5h", "remaining_fraction": 0.9, "disabled": False},
                        {"name": "weekly", "window": "weekly", "remaining_fraction": 0.66, "disabled": False},
                    ],
                },
            ]
        }
    },
})

with tempfile.TemporaryDirectory() as td:
    call_log = os.path.join(td, "agy-calls.txt")
    fake_agy = os.path.join(td, "fake-agy.py")
    with open(fake_agy, "w", encoding="utf-8") as fh:
        fh.write(
            f"#!{sys.executable}\\n"
            "import sys\\n"
            f"with open({call_log!r}, 'a', encoding='utf-8') as _f: _f.write(' '.join(sys.argv[1:]) + chr(10))\\n"
            f"print({agy_json!r})\\n"
        )
    os.chmod(fake_agy, 0o755)

    with mock.patch.dict(os.environ, {"AGY_BIN": fake_agy}):
        # 1. Fresh Orca buckets (< 5m) -> uses Orca without calling agy
        fresh_limits = {
            "antigravity": {
                "status": "ok",
                "updatedAt": now_ms - 60_000,
                "buckets": [
                    {"group": "Gemini Models", "usedPercent": 100},
                    {"group": "Claude and GPT models", "usedPercent": 15},
                ],
            }
        }
        for gem_model in ("gemini-4-neon", "gemini-4-carbon", "neon", "carbon", "helium", "hydrogen", "orchestrator", "orchestrator-neon"):
            assert mod._preflight_block("antigravity", gem_model, fresh_limits) is not None, f"expected Gemini block for {gem_model}"
        for cl_model in ("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4", "opus", "sonnet", "haiku", "gpt-5"):
            assert mod._preflight_block("antigravity", cl_model, fresh_limits) is None, f"unexpected block for {cl_model}"
        assert not os.path.exists(call_log), "fresh Orca snapshot must not invoke agy"

        # 2. Stale Orca snapshot (> 5m) -> triggers agy usage --json fallback;
        #    disabled 3p-5h skipped, Claude/GPT weekly 100% blocks all Claude/GPT models, Gemini models pass
        stale_limits = {
            "antigravity": {"status": "unavailable", "buckets": []},
            "antigravityAccounts": [
                {"active": True, "selected": False, "rateLimits": {"updatedAt": now_ms - 60_000, "buckets": []}},
                {
                    "active": False,
                    "selected": True,
                    "rateLimits": {
                        "updatedAt": now_ms - 400_000,
                        "buckets": [{"group": "Gemini Models", "usedPercent": 100}],
                    },
                },
            ],
        }
        buckets_from_agy = mod._antigravity_buckets(stale_limits)
        assert len(buckets_from_agy) == 3, f"expected 3 non-disabled buckets, got {len(buckets_from_agy)}"
        assert all(b.get("windowName") != "3p-5h" for b in buckets_from_agy)
        for gem_model in ("gemini-4-neon", "gemini-4-carbon", "neon", "carbon", "helium", "hydrogen", "orchestrator"):
            assert mod._preflight_block("antigravity", gem_model, stale_limits) is None, f"unexpected block for {gem_model}"
        for cl_model in ("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4", "opus", "sonnet", "haiku", "gpt-6.3-astra"):
            assert mod._preflight_block("antigravity", cl_model, stale_limits) is not None, f"expected Claude/GPT block for {cl_model}"
        assert os.path.exists(call_log)
        assert "usage --json" in open(call_log, encoding="utf-8").read()

        # 3. Missing limits (None / {}) also falls back to agy usage --json
        assert mod._preflight_block("antigravity", "claude-sonnet-5-5", None) is not None
        assert mod._preflight_block("antigravity", "gemini-4-neon", {}) is None

    # 4. Missing/broken agy binary falls back gracefully to Orca's stale buckets without crashing
    with mock.patch.dict(os.environ, {"AGY_BIN": os.path.join(td, "nonexistent-agy")}):
        assert mod._preflight_block("antigravity", "gemini-4-neon", stale_limits) is not None
        assert mod._preflight_block("antigravity", "gemini-4-neon", None) is None

print("PY_STAGE_DISPATCH_AGY_OK")
`
  const out = execFileSync('python3', ['-B', '-c', pyCheck, scriptPath], {
    encoding: 'utf8',
    timeout: 15_000
  })
  assert.ok(out.includes('PY_STAGE_DISPATCH_AGY_OK'))
})

test('parseCodexWhamUsageOutput parses 5h/7d windows, clears spent reset credits, resolves rate_limited, and strips PII', () => {
  assert.equal(AUTO_QUOTA_SYNC_INTERVAL_MS, 180_000)
  assert.equal(CODEX_STALE_THRESHOLD_MS, 180_000)
  assert.equal(AGY_STALE_THRESHOLD_MS, 180_000)

  const now = 1797938877000
  const fakeEmail = ['codex-user', 'example.test'].join('@')
  const fakeAccountId = 'acct_synthetic_99999'
  const fakeUserId = 'user_synthetic_88888'

  const whamPayload = JSON.stringify({
    user_id: fakeUserId,
    account_id: fakeAccountId,
    email: fakeEmail,
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: {
        used_percent: 5,
        limit_window_seconds: 18000,
        reset_after_seconds: 17669,
        reset_at: 1797956546
      },
      secondary_window: {
        used_percent: 1,
        limit_window_seconds: 604800,
        reset_after_seconds: 604469,
        reset_at: 1798543346
      }
    },
    rate_limit_reset_credits: {
      available_count: 0,
      next_expires_at: null
    }
  })

  const existingWithCredits = {
    providerKey: 'codex',
    displayName: 'Codex',
    status: 'rate_limited' as const,
    statusLabel: 'Rate Limited',
    planType: 'Pro',
    session: {
      usedPercent: 100,
      remainingPercent: 0,
      windowMinutes: 300,
      resetsAt: now + 60_000,
      resetDescription: null
    },
    weekly: null,
    monthly: null,
    prepaidBalance: null,
    resetCreditsAvailable: 2,
    resetCreditsNextExpiresAt: now + 86_400_000,
    buckets: [],
    updatedAt: now - 600_000
  }

  const parsed = parseCodexWhamUsageOutput(whamPayload, 'en', now, existingWithCredits)
  assert.ok(parsed)
  assert.equal(parsed.providerKey, 'codex')
  assert.equal(parsed.status, 'ok')
  assert.equal(parsed.statusLabel, 'OK')
  assert.equal(parsed.planType, 'Plus')
  assert.equal(parsed.updatedAt, now)
  assert.equal(parsed.session?.usedPercent, 5)
  assert.equal(parsed.session?.remainingPercent, 95)
  assert.equal(parsed.session?.windowMinutes, 300)
  assert.equal(parsed.session?.resetsAt, 1797956546 * 1000)
  assert.equal(parsed.weekly?.usedPercent, 1)
  assert.equal(parsed.weekly?.remainingPercent, 99)
  assert.equal(parsed.weekly?.windowMinutes, 10080)
  assert.equal(parsed.weekly?.resetsAt, 1798543346 * 1000)
  // Reset card spent (available_count === 0) must clear stale existing.resetCreditsAvailable
  assert.equal(parsed.resetCreditsAvailable, null)
  assert.equal(parsed.resetCreditsNextExpiresAt, null)

  // Strict PII stripping
  const serialized = JSON.stringify(parsed)
  assert.equal(serialized.includes(fakeEmail), false)
  assert.equal(serialized.includes(fakeAccountId), false)
  assert.equal(serialized.includes(fakeUserId), false)

  // limit_reached: true -> rate_limited with localized label, reset_after_seconds fallback, and positive reset credits
  const limitedPayload = JSON.stringify({
    plan_type: 'pro',
    rate_limit: {
      allowed: false,
      limit_reached: true,
      primary_window: {
        used_percent: 42,
        limit_window_seconds: 18000,
        reset_after_seconds: 1200
      }
    },
    rate_limit_reset_credits: {
      available_count: 3,
      next_expires_at: 1799000000
    }
  })
  const parsedLimitedZh = parseCodexWhamUsageOutput(limitedPayload, 'zh', now)
  assert.ok(parsedLimitedZh)
  assert.equal(parsedLimitedZh.status, 'rate_limited')
  assert.equal(parsedLimitedZh.statusLabel, '限流')
  assert.equal(parsedLimitedZh.session?.resetsAt, now + 1200 * 1000)
  assert.equal(parsedLimitedZh.resetCreditsAvailable, 3)
  assert.equal(parsedLimitedZh.resetCreditsNextExpiresAt, 1799000000 * 1000)
})

test('Codex live fallback recovers stale rate_limited snapshot in collectAccountQuotas and refreshAccountQuotas', async () => {
  const now = 1797938877000
  const cfgWithCodex = makeSampleConfig('en', now)
  const staleRateLimitedOrca = JSON.stringify({
    ok: true,
    result: {
      rateLimits: {
        codex: {
          provider: 'codex',
          status: 'rate_limited',
          planType: 'plus',
          session: { usedPercent: 100, windowMinutes: 300 },
          weekly: { usedPercent: 100, windowMinutes: 10080 },
          rateLimitResetCredits: { availableCount: 1, nextExpiresAt: now + 86_400_000 },
          updatedAt: now - 30_000
        }
      }
    }
  })
  const liveRecoveredWham = JSON.stringify({
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: {
        used_percent: 0,
        limit_window_seconds: 18000,
        reset_after_seconds: 18000
      },
      secondary_window: {
        used_percent: 0,
        limit_window_seconds: 604800,
        reset_after_seconds: 604800
      }
    },
    rate_limit_reset_credits: {
      available_count: 0,
      next_expires_at: null
    }
  })

  try {
    let codexCalls = 0
    setAccountQuotaRunnerForTest(async () => staleRateLimitedOrca)
    setCodexUsageRunnerForTest(async () => {
      codexCalls += 1
      return liveRecoveredWham
    })

    // 1) Even without forceRefresh, rate_limited status triggers live Codex fallback immediately
    const snap = await collectAccountQuotas(cfgWithCodex, { now })
    assert.equal(codexCalls, 1)
    assert.equal(snap.fetchState, 'ok')
    const codex = snap.providers.find((p) => p.providerKey === 'codex')
    assert.ok(codex)
    assert.equal(codex.status, 'ok')
    assert.equal(codex.session?.usedPercent, 0)
    assert.equal(codex.session?.remainingPercent, 100)
    assert.equal(codex.resetCreditsAvailable, null)
    assert.equal(codex.updatedAt, now)

    // 2) refreshAccountQuotas({ forceRefresh: true }) re-invokes live Codex runner and recovers cache
    clearAccountQuotaCache()
    const refreshed = await refreshAccountQuotas({ forceRefresh: true, now: now + 10_000 })
    assert.equal(codexCalls, 2)
    assert.equal(refreshed, true)

    // 3) When orca account list fails but live Codex succeeds, fetchState upgrades to 'ok'
    clearAccountQuotaCache()
    setAccountQuotaRunnerForTest(async () => {
      throw new Error('orca cli unavailable')
    })
    const upgraded = await collectAccountQuotas(cfgWithCodex, { now: now + 20_000 })
    assert.equal(upgraded.fetchState, 'ok')
    assert.equal(upgraded.providers.length, 1)
    assert.equal(upgraded.providers[0]!.providerKey, 'codex')
    assert.equal(upgraded.providers[0]!.status, 'ok')
  } finally {
    setAccountQuotaRunnerForTest(null)
    setCodexUsageRunnerForTest(null)
    clearAccountQuotaCache()
  }
})

test('invokeCodexUsageProbe without ~/.codex/auth.json avoids sync TDZ ReferenceError across consecutive calls', async () => {
  const prevRouterHome = process.env.ORCA_MODEL_ROUTER_HOME
  const prevHome = process.env.HOME
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-router-codex-tdz-'))
  try {
    process.env.ORCA_MODEL_ROUTER_HOME = tempHome
    process.env.HOME = tempHome
    setCodexUsageRunnerForTest(null)
    clearAccountQuotaCache()

    const first = await invokeCodexUsageProbe()
    assert.equal(first, null)

    const second = await invokeCodexUsageProbe()
    assert.equal(second, null)

    const [c1, c2] = await Promise.all([invokeCodexUsageProbe(), invokeCodexUsageProbe()])
    assert.equal(c1, null)
    assert.equal(c2, null)
  } finally {
    if (prevRouterHome === undefined) delete process.env.ORCA_MODEL_ROUTER_HOME
    else process.env.ORCA_MODEL_ROUTER_HOME = prevRouterHome
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    setCodexUsageRunnerForTest(null)
    clearAccountQuotaCache()
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
})

test('stage-dispatch.py: fast 0s escalation failover stops live worker on inbox failure and fails over in <2s', () => {
  const scriptPath = path.resolve(process.cwd(), 'bin', 'stage-dispatch.py')
  const td = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-router-esc-failover-'))
  try {
    const specPath = path.join(td, 'spec.md')
    const routingPath = path.join(td, 'routing.json')
    const runsDir = path.join(td, 'runs')
    const logPath = path.join(td, 'dispatch.log')
    const stateDir = path.join(td, 'mock-state')
    const callLog = path.join(stateDir, 'calls.log')
    const startCountFile = path.join(stateDir, 'start-count.txt')
    const stoppedFlag = path.join(stateDir, 'ctx_esc_1.stopped')
    const fakeOrca = path.join(td, 'fake-orca.sh')

    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(specPath, '# escalation failover test spec\n', 'utf8')
    fs.writeFileSync(
      routingPath,
      JSON.stringify({
        stages: {
          build: {
            models: [
              { model: 'antigravity/gemini-2.5-pro', effort: 'high' },
              { model: 'antigravity/gemini-2.5-flash', effort: 'medium' }
            ]
          }
        },
        dispatch: {}
      }),
      'utf8'
    )

    const freshNow = Date.now()
    fs.writeFileSync(
      fakeOrca,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'sub="${1:-} ${2:-}"',
        'if [[ "$sub" == "account list" ]]; then',
        `  echo '{"ok":true,"result":{"rateLimits":{"antigravity":{"status":"ok","updatedAt":${freshNow},"buckets":[{"group":"Gemini Models","usedPercent":10}]}}}}'`,
        '  exit 0',
        'fi',
        'if [[ "$sub" == "orchestration worker-start" ]]; then',
        `  count=0`,
        `  if [[ -f "${startCountFile}" ]]; then count=$(cat "${startCountFile}"); fi`,
        `  count=$((count + 1))`,
        `  echo "$count" > "${startCountFile}"`,
        `  echo "start:ctx_esc_\${count}" >> "${callLog}"`,
        `  echo "{\\"ok\\":true,\\"result\\":{\\"dispatchId\\":\\"ctx_esc_\${count}\\"}}"`,
        '  exit 0',
        'fi',
        'if [[ "$sub" == "orchestration worker-stop" ]]; then',
        '  did=""',
        '  while [[ $# -gt 0 ]]; do',
        '    if [[ "$1" == "--dispatch" ]]; then did="${2:-}"; shift 2; continue; fi',
        '    shift',
        '  done',
        `  echo "stop:\${did}" >> "${callLog}"`,
        '  if [[ "$did" == "ctx_esc_1" ]]; then',
        `    touch "${stoppedFlag}"`,
        '  fi',
        '  echo \'{"ok":true,"result":{"state":"stopped"}}\'',
        '  exit 0',
        'fi',
        'if [[ "$sub" == "orchestration worker-show" ]]; then',
        '  did=""',
        '  while [[ $# -gt 0 ]]; do',
        '    if [[ "$1" == "--dispatch" ]]; then did="${2:-}"; shift 2; continue; fi',
        '    shift',
        '  done',
        '  if [[ "$did" == "ctx_esc_1" ]]; then',
        `    if [[ -f "${stoppedFlag}" ]]; then`,
        '      echo \'{"ok":true,"result":{"dispatchId":"ctx_esc_1","state":"stopped","liveness":"exited"}}\'',
        '    else',
        '      echo \'{"ok":true,"result":{"dispatchId":"ctx_esc_1","state":"ready","liveness":"live"}}\'',
        '    fi',
        '    exit 0',
        '  fi',
        '  echo \'{"ok":true,"result":{"dispatchId":"ctx_esc_2","state":"succeeded","liveness":"exited"}}\'',
        '  exit 0',
        'fi',
        'if [[ "$sub" == "orchestration inbox" ]]; then',
        '  echo \'{"ok":true,"result":{"messages":[{"type":"escalation","subject":"Worker has made no progress","body":"Waiting on model","payload":{"dispatchId":"ctx_esc_1","modelWait":"waiting"}},{"type":"escalation","subject":"Worker stopped on an error without reporting","body":"Error: FAILED_PRECONDITION (code 400): User location is not supported for the API use.","payload":{"dispatchId":"ctx_esc_1","turnOutcome":"failure","error":"FAILED_PRECONDITION (code 400): User location is not supported for the API use."}}]}}\'',
        '  exit 0',
        'fi',
        'echo \'{"ok":true,"result":{}}\''
      ].join('\n'),
      { mode: 0o755 }
    )

    const t0 = Date.now()
    const stdout = execFileSync(
      'python3',
      [
        '-B',
        scriptPath,
        '--stage',
        'build',
        '--spec-file',
        specPath,
        '--worktree',
        'current',
        '--timeout',
        '60',
        '--poll',
        '5',
        '--json'
      ],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: '1',
          ORCA_CLI_COMMAND: fakeOrca,
          ORCA_MODEL_ROUTING_JSON: routingPath,
          STAGE_DISPATCH_RUNS_DIR: runsDir,
          STAGE_DISPATCH_LOG: logPath,
          STAGE_DISPATCH_SKIP_CODEX_LIVE: '1',
          AGY_BIN: path.join(td, 'nonexistent-agy')
        }
      }
    )
    const elapsedMs = Date.now() - t0
    assert.ok(elapsedMs < 2000, `expected <2000ms escalation failover, took ${elapsedMs}ms`)

    const res = JSON.parse(stdout) as {
      ok: boolean
      usedModel: string
      dispatchId: string
      attempts: Array<{
        model: string
        ok: boolean
        kind: string
        stopConfirmed?: boolean
        dispatchId?: string
      }>
    }
    assert.equal(res.ok, true)
    assert.equal(res.usedModel, 'antigravity/gemini-2.5-flash')
    assert.equal(res.dispatchId, 'ctx_esc_2')
    assert.equal(res.attempts.length, 2)
    assert.equal(res.attempts[0]?.ok, false)
    assert.equal(res.attempts[0]?.kind, 'quota')
    assert.equal(res.attempts[0]?.stopConfirmed, true)
    assert.equal(res.attempts[0]?.dispatchId, 'ctx_esc_1')
    assert.equal(res.attempts[1]?.ok, true)
    assert.equal(res.attempts[1]?.kind, 'ok')
    assert.equal(res.attempts[1]?.dispatchId, 'ctx_esc_2')

    const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n')
    assert.ok(calls.includes('stop:ctx_esc_1'), `expected worker-stop on ctx_esc_1, got ${calls.join(', ')}`)
    assert.ok(
      calls.indexOf('stop:ctx_esc_1') < calls.indexOf('start:ctx_esc_2'),
      `expected worker-stop on ctx_esc_1 before launching target #2, got ${calls.join(', ')}`
    )

    // Direct helper checks: progress-only stall ignored, usage limit matched, fail-open on bad inbox
    const pyCheck = `
import importlib.util, sys
from unittest import mock
spec = importlib.util.spec_from_file_location("sd_esc", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

with mock.patch.object(mod, "_orca_json", return_value={
    "ok": True,
    "result": {"messages": [
        {"type": "escalation", "subject": "Worker has made no progress", "body": "Still waiting", "payload": {"dispatchId": "ctx_a", "modelWait": "waiting"}},
        {"type": "escalation", "subject": "Worker stopped on an error without reporting", "body": "boom", "payload": {"dispatchId": "ctx_other", "turnOutcome": "failure", "error": "other worker error"}},
    ]},
}):
    assert mod._check_orca_worker_escalation("ctx_a") == (False, "")

with mock.patch.object(mod, "_orca_json", return_value={
    "ok": True,
    "result": {"messages": [
        {"type": "escalation", "subject": "Worker hit its usage limit", "body": "The worker reached its usage limit.", "payload": {"dispatchId": "ctx_u"}},
    ]},
}):
    hit, detail = mod._check_orca_worker_escalation("ctx_u")
    assert hit is True
    assert mod.FAILED_WORKER_QUOTA_RE.search(detail) is not None

with mock.patch.object(mod, "_orca_json", return_value=None):
    assert mod._check_orca_worker_escalation("ctx_a") == (False, "")

print("PY_ESCALATION_HELPER_OK")
`
    const pyOut = execFileSync('python3', ['-B', '-c', pyCheck, scriptPath], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    })
    assert.ok(pyOut.includes('PY_ESCALATION_HELPER_OK'))
  } finally {
    fs.rmSync(td, { recursive: true, force: true })
  }
})

test('v2.4.7 collectDiagnostics runs hermes health, account quotas, and CLI model discovery concurrently', async () => {
  await withTempHome(async (homeDir) => {
    const config = makeSampleConfig('en')
    const events: string[] = []
    let activeCount = 0
    let maxConcurrent = 0

    const runDelayed = async <T>(name: string, delayMs: number, result: T): Promise<T> => {
      activeCount += 1
      if (activeCount > maxConcurrent) maxConcurrent = activeCount
      events.push(`start:${name}`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      events.push(`end:${name}`)
      activeCount -= 1
      return result
    }

    clearCliModelsCache()
    setHermesCliRunnerForTest(async () =>
      runDelayed('hermes', 45, { stdout: 'provider-a\n  #1 ok\n' })
    )
    setAccountQuotaRunnerForTest(async () =>
      runDelayed(
        'quotas',
        45,
        JSON.stringify({
          ok: true,
          result: {
            rateLimits: {
              codex: {
                status: 'ok',
                session: { usedPercent: 10, windowMinutes: 300 }
              }
            }
          }
        })
      )
    )
    setCliModelsRunnerForTest(async () =>
      runDelayed(
        'models',
        45,
        JSON.stringify({
          ok: true,
          result: [{ agent: 'codex', models: [{ id: 'gpt-5', efforts: ['low', 'medium', 'high'] }] }]
        })
      )
    )

    try {
      const diag = await collectDiagnostics(config, {
        homeDir,
        forceRefresh: true,
        now: 1_766_121_600_000
      })
      assert.equal(maxConcurrent, 3, `expected all 3 probes concurrent, got maxConcurrent=${maxConcurrent} (${events.join(', ')})`)
      assert.ok(diag.discoveredModels.some((m) => m.value === 'codex/gpt-5'))
      assert.equal(diag.hermesAccounts.length, 1)
      assert.equal(diag.accountQuotas?.fetchState, 'ok')
    } finally {
      setHermesCliRunnerForTest(null)
      setAccountQuotaRunnerForTest(null)
      setCliModelsRunnerForTest(null)
      clearCliModelsCache()
    }
  })
})

test('v2.4.7 findOrcaCliBinary memoizes by ORCA_CLI_COMMAND and clears on cache reset', () => {
  const prevEnv = process.env.ORCA_CLI_COMMAND
  try {
    clearCliModelsOnlyCache()
    process.env.ORCA_CLI_COMMAND = '/custom/bin/orca-one'
    assert.equal(findOrcaCliBinary(), '/custom/bin/orca-one')
    assert.equal(findOrcaCliBinary(), '/custom/bin/orca-one')

    process.env.ORCA_CLI_COMMAND = '/custom/bin/orca-two'
    assert.equal(findOrcaCliBinary(), '/custom/bin/orca-two')

    clearCliModelsOnlyCache()
    delete process.env.ORCA_CLI_COMMAND
    const fallback = findOrcaCliBinary()
    assert.ok(typeof fallback === 'string' && fallback.length > 0)
  } finally {
    if (prevEnv === undefined) {
      delete process.env.ORCA_CLI_COMMAND
    } else {
      process.env.ORCA_CLI_COMMAND = prevEnv
    }
    clearCliModelsOnlyCache()
  }
})

test('v2.4.7 orca-db fingerprint memoization caches hits/misses until DB mtime/size or WAL changes', async () => {
  await withTempHome(async (homeDir) => {
    clearOrcaDbCache()
    const sessionDbPath = path.join(homeDir, 'agent-session-domain.db')
    const orchDbPath = path.join(homeDir, 'orchestration.db')

    const sdb = new DatabaseSync(sessionDbPath)
    sdb.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT)')
    sdb
      .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      .run(
        '11111111-2222-4333-8444-555555555555',
        JSON.stringify({ provider: 'codex', options: { model: 'gpt-5', effort: 'high' } })
      )
    sdb.close()

    const odb = new DatabaseSync(orchDbPath)
    odb.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, task_title TEXT, display_name TEXT)')
    odb
      .prepare('INSERT INTO tasks (id, task_title, display_name) VALUES (?, ?, ?)')
      .run('task_cache_1', 'TitleAlpha', 'FallbackAlpha')
    odb.close()

    try {
      const fixedTime = new Date(1_766_121_600_000)
      fs.utimesSync(sessionDbPath, fixedTime, fixedTime)
      fs.utimesSync(orchDbPath, fixedTime, fixedTime)
      const origSStat = fs.statSync(sessionDbPath)
      const origOStat = fs.statSync(orchDbPath)
      assert.ok(computeSqliteFileFingerprint(sessionDbPath))

      // 1. Initial read populates cache (including miss for unknown ID)
      const firstSessions = await loadOrcaSessionModels(sessionDbPath, [
        'orca_session_id:11111111-2222-4333-8444-555555555555',
        'orca_session_id:99999999-2222-4333-8444-555555555555'
      ])
      assert.equal(
        firstSessions.get('orca_session_id:11111111-2222-4333-8444-555555555555')?.model,
        'gpt-5'
      )
      assert.equal(
        firstSessions.has('orca_session_id:99999999-2222-4333-8444-555555555555'),
        false
      )

      const firstTitles = await loadOrcaTaskTitles(orchDbPath, ['task_cache_1', 'task_missing'])
      assert.equal(firstTitles.get('task_cache_1'), 'TitleAlpha')
      assert.equal(firstTitles.has('task_missing'), false)

      // 2. Mutate same-length values in-place & restore exact mtimeMs (same size + same mtimeMs -> cache hit, no DB read)
      const sdb2 = new DatabaseSync(sessionDbPath)
      sdb2
        .prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?')
        .run(
          JSON.stringify({ provider: 'codex', options: { model: 'gpt-6', effort: 'high' } }),
          '11111111-2222-4333-8444-555555555555'
        )
      sdb2.close()
      fs.utimesSync(sessionDbPath, fixedTime, fixedTime)

      const odb2 = new DatabaseSync(orchDbPath)
      odb2
        .prepare('UPDATE tasks SET task_title = ? WHERE id = ?')
        .run('TitleBravo', 'task_cache_1')
      odb2.close()
      fs.utimesSync(orchDbPath, fixedTime, fixedTime)

      assert.equal(fs.statSync(sessionDbPath).size, origSStat.size)
      assert.equal(fs.statSync(orchDbPath).size, origOStat.size)

      const cachedSessions = await loadOrcaSessionModels(sessionDbPath, [
        'orca_session_id:11111111-2222-4333-8444-555555555555'
      ])
      assert.equal(
        cachedSessions.get('orca_session_id:11111111-2222-4333-8444-555555555555')?.model,
        'gpt-5',
        'unchanged (mtimeMs, size) must serve cached session model without re-reading SQLite'
      )

      const cachedTitles = await loadOrcaTaskTitles(orchDbPath, ['task_cache_1'])
      assert.equal(
        cachedTitles.get('task_cache_1'),
        'TitleAlpha',
        'unchanged (mtimeMs, size) must serve cached task title without re-reading SQLite'
      )

      // 3. Bump mtimeMs -> immediate cache invalidation
      const bumpedTime = new Date(origSStat.mtimeMs + 3_000)
      fs.utimesSync(sessionDbPath, bumpedTime, bumpedTime)
      fs.utimesSync(orchDbPath, bumpedTime, bumpedTime)

      const refreshedSessions = await loadOrcaSessionModels(sessionDbPath, [
        'orca_session_id:11111111-2222-4333-8444-555555555555'
      ])
      assert.equal(
        refreshedSessions.get('orca_session_id:11111111-2222-4333-8444-555555555555')?.model,
        'gpt-6'
      )

      const refreshedTitles = await loadOrcaTaskTitles(orchDbPath, ['task_cache_1'])
      assert.equal(refreshedTitles.get('task_cache_1'), 'TitleBravo')

      // 4. WAL file creation/change also invalidates fingerprint immediately
      const walBefore = computeSqliteFileFingerprint(sessionDbPath)
      fs.writeFileSync(`${sessionDbPath}-wal`, Buffer.alloc(16, 1))
      const walAfter = computeSqliteFileFingerprint(sessionDbPath)
      assert.notEqual(walBefore, walAfter)
    } finally {
      clearOrcaDbCache()
    }
  })
})

test('v2.4.7 hermes-sessions fingerprint memoization returns cached map and invalidates on state.db or session file change', async () => {
  await withTempHome(async (homeDir) => {
    clearHermesSessionCache()
    const hermesHome = path.join(homeDir, '.hermes')
    const sessionsDir = path.join(hermesHome, 'orca-sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })

    const orcaId = 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const scratchHash = scratchDirHashForOrcaSessionId(orcaId)
    const sessionJsonPath = path.join(sessionsDir, 'hermes_s1.json')
    fs.writeFileSync(
      sessionJsonPath,
      JSON.stringify({ ORCA_CHAT_SCRATCH_DIR: `/tmp/scratch/${scratchHash}` }),
      'utf8'
    )

    const stateDbPath = path.join(hermesHome, 'state.db')
    const db = new DatabaseSync(stateDbPath)
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT, prompt_cache_clock TEXT)')
    db.prepare('INSERT INTO sessions (id, model, prompt_cache_clock) VALUES (?, ?, ?)').run(
      'hermes_s1',
      'model-alpha',
      ''
    )
    db.close()

    try {
      const fixedTime = new Date(1_766_121_600_000)
      fs.utimesSync(stateDbPath, fixedTime, fixedTime)
      const origDbStat = fs.statSync(stateDbPath)
      const first = await loadHermesSessionModels({ homeDir: hermesHome })
      assert.equal(first.get(scratchHash), 'model-alpha')

      // Mutate same-length model in-place & restore exact mtimeMs -> must return cached map without re-reading DB
      const db2 = new DatabaseSync(stateDbPath)
      db2.prepare('UPDATE sessions SET model = ? WHERE id = ?').run('model-bravo', 'hermes_s1')
      db2.close()
      fs.utimesSync(stateDbPath, fixedTime, fixedTime)
      assert.equal(fs.statSync(stateDbPath).size, origDbStat.size)

      const cached = await loadHermesSessionModels({ homeDir: hermesHome })
      assert.equal(cached, first, 'unchanged fingerprint should return the exact cached ReadonlyMap')
      assert.equal(cached.get(scratchHash), 'model-alpha')

      // Bump state.db mtime -> invalidates immediately
      const bumpedTime = new Date(origDbStat.mtimeMs + 3_000)
      fs.utimesSync(stateDbPath, bumpedTime, bumpedTime)
      const afterDbChange = await loadHermesSessionModels({ homeDir: hermesHome })
      assert.equal(afterDbChange.get(scratchHash), 'model-bravo')

      // Updating session JSON file -> invalidates immediately
      const orcaId2 = 'orca_session_id:11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      const scratchHash2 = scratchDirHashForOrcaSessionId(orcaId2)
      fs.writeFileSync(
        sessionJsonPath,
        JSON.stringify({ ORCA_CHAT_SCRATCH_DIR: `/tmp/scratch/${scratchHash2}`, v: 2 }),
        'utf8'
      )
      const afterFileChange = await loadHermesSessionModels({ homeDir: hermesHome })
      assert.equal(afterFileChange.get(scratchHash2), 'model-bravo')
      assert.equal(afterFileChange.has(scratchHash), false)
    } finally {
      clearHermesSessionCache()
    }
  })
})

test('v2.4.7 collector extracts terminalId, indexes dispatches in order, and caches loadStageDispatchRuns', async () => {
  await withTempHome(async (homeDir) => {
    clearLiveCollectorCache()
    const runsDir = path.join(homeDir, 'stage-runs')
    fs.mkdirSync(runsDir, { recursive: true })

    const runFile = path.join(runsDir, 'run1.json')
    const nowMs = 1_766_121_600_000
    fs.writeFileSync(
      runFile,
      JSON.stringify({
        runId: 'r1',
        stage: 'build',
        repo: 'alpha',
        status: 'running',
        startedAt: nowMs - 1000,
        updatedAt: nowMs - 500,
        usedModel: 'codex/gpt-5'
      }),
      'utf8'
    )
    const fixedTime = new Date(1_766_121_600_000)
    fs.utimesSync(runFile, fixedTime, fixedTime)
    const origRunStat = fs.statSync(runFile)
    const runs1 = loadStageDispatchRuns(nowMs, runsDir)
    assert.equal(runs1.length, 1)
    assert.equal(runs1[0]?.usedModel, 'codex/gpt-5')

    // Same size & restored mtime -> served from file cache
    fs.writeFileSync(
      runFile,
      JSON.stringify({
        runId: 'r1',
        stage: 'build',
        repo: 'alpha',
        status: 'running',
        startedAt: nowMs - 1000,
        updatedAt: nowMs - 500,
        usedModel: 'codex/gpt-6'
      }),
      'utf8'
    )
    fs.utimesSync(runFile, fixedTime, fixedTime)
    const runsCached = loadStageDispatchRuns(nowMs, runsDir)
    assert.equal(runsCached[0]?.usedModel, 'codex/gpt-5')

    // Bump mtime -> invalidates immediately
    const bumped = new Date(origRunStat.mtimeMs + 2000)
    fs.utimesSync(runFile, bumped, bumped)
    const runsRefreshed = loadStageDispatchRuns(nowMs, runsDir)
    assert.equal(runsRefreshed[0]?.usedModel, 'codex/gpt-6')

    // Verify terminalId extraction + indexed workspace dispatch order preservation
    const runner: LiveCommandRunner = {
      async exec(bin, args) {
        if (bin === 'ps') {
          return { stdout: 'PID ELAPSED COMMAND\n100 00:05 /usr/bin/node server.js\n' }
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktrees: [
                  {
                    worktreeId: 'repoA::/tmp/repoA',
                    repoId: 'repoA',
                    repo: 'repoA',
                    displayName: 'repoA',
                    path: '/tmp/repoA',
                    branch: 'main',
                    status: 'working',
                    isActive: true,
                    isMainWorktree: true,
                    childWorktreeIds: ['repoA::/tmp/repoA-child'],
                    agents: [
                      {
                        paneKey: 'pane-1',
                        orcaSessionId: 'orca_session_id:aaaa',
                        terminalId: 'term_abc123',
                        agentType: 'codex',
                        state: 'working',
                        updatedAt: nowMs - 5000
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
                    dispatchId: 'ctx_1',
                    taskId: 'task_1',
                    state: 'working',
                    liveness: 'live',
                    agent: 'codex/gpt-5',
                    workspace: 'repoA::/tmp/repoA-orphan'
                  },
                  {
                    dispatchId: 'ctx_2',
                    taskId: 'task_2',
                    state: 'working',
                    liveness: 'live',
                    agent: 'codex/gpt-5',
                    workspace: 'repoA::/tmp/repoA'
                  },
                  {
                    dispatchId: 'ctx_3',
                    taskId: 'task_3',
                    state: 'working',
                    liveness: 'live',
                    agent: 'codex/gpt-5',
                    workspace: 'repoA::/tmp/repoA-child'
                  }
                ]
              }
            })
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-show') {
          const idx = args.indexOf('--dispatch')
          const dispatchId = idx >= 0 ? args[idx + 1] : 'ctx_1'
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { dispatchId, state: 'working', liveness: 'live' }
            })
          }
        }
        return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
      }
    }

    const snap = await collectLiveMonitorSnapshot({
      runner,
      orcaBin: 'orca',
      nowMs,
      stageRunsDir: runsDir
    })
    assert.equal(snap.workspaces.length, 1)
    const ws = snap.workspaces[0]!
    assert.equal(
      (ws.agents[0] as unknown as { terminalId?: string })?.terminalId,
      'term_abc123'
    )
    assert.deepEqual(
      ws.dispatches.map((d) => d.dispatchId),
      ['ctx_1', 'ctx_2', 'ctx_3']
    )
    assert.equal(snap.hermesProcesses.length, 0)
    clearLiveCollectorCache()
  })
})
