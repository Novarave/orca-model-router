// Storage, bilingual rendering, security fences, optimistic locking, and DAG boundary tests.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  BACKUP_SUFFIX,
  CORRUPT_BACKUP_PREFIX,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_KNOWN_HEADER_EN,
  MANAGED_BLOCK_KNOWN_HEADER_ZH,
  MANAGED_BLOCK_SIGNATURE,
  MANAGED_BLOCK_START,
  ModelRouterError,
  collectDiagnostics,
  createSingleFlightCache,
  discoverHermesConfigModels,
  hasStrictSignedBlock,
  inspectMarkers,
  normalizeRoutingInput,
  parseOrcaAccountListOutput,
  parseOrcaAgentModelsOutput,
  readFromDisk,
  removeManagedBlockFromText,
  removeManagedBlocksFromDisk,
  renderManagedRuleBlock,
  renderRoutingMarkdown,
  setBeforeBackupPublishHookForTest,
  syncToDisk,
  upsertManagedBlock,
  validateStoredConfig,
  writeBackupExclusive
} from './storage-sync'
import {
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
print("PY_STAGE_DISPATCH_OK")
`
  const out = execFileSync('python3', ['-B', '-c', pyCheck, scriptPath], {
    encoding: 'utf8',
    timeout: 15_000
  })
  assert.ok(out.includes('PY_STAGE_DISPATCH_OK'))
})
