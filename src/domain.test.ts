// Domain unit tests + automated privacy & depersonalization repository scanner.
import fs from 'node:fs'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  ALLOWED_STRATEGIES_BY_STAGE,
  BUILTIN_MODEL_OPTIONS,
  CLAUDE_SUPPORTED_EFFORTS,
  DEEPSEEK_V4_EFFORTS,
  GEMINI_XHIGH_EFFORTS,
  GLM52_EFFORTS,
  GLM53_EFFORTS,
  KIMI_K3_EFFORTS,
  OPENCODE_GPT_EFFORTS,
  OPENCODE_SUPPORTED_EFFORTS,
  PLUGIN_VERSION,
  STAGE_META,
  STAGE_ORDER,
  autoFillDraftFromDiscoveredModels,
  buildDecisionTable,
  buildDispatchMap,
  buildDispatchTarget,
  buildStrategyCopy,
  coerceEffortForModel,
  computeHeaderQuotaSummary,
  computeRouteAlerts,
  computeSyncSectionSummary,
  configsEqual,
  createEmptyConfig,
  evaluateConfiguredModelQuota,
  evaluateCrossFamilyWarnings,
  evaluateModelQuota,
  formatAbsoluteDateTime,
  formatModelOptionLabel,
  formatQuotaResetText,
  formatQuotaWindowLabel,
  formatRelativeCountdown,
  generateStageNote,
  getSupportedEffortsForModel,
  inferAntigravityModelGroupKind,
  inferHermesNativeEfforts,
  inferModelFamily,
  inferOpenCodeNativeEfforts,
  isConfigAllEmpty,
  isOpenCodeModel,
  isSameModelFamily,
  matchAntigravityModelBuckets,
  parseFallbackResetTimestamp,
  resolveAntigravityOrcaLaunch,
  resolveL3PlanModel,
  resolveStageRoute,
  summarizeProviderQuotaExhaustion,
  validateModelId,
  withAutoStageNotes,
  type ModelOption,
  type ProviderQuotaInfo,
  type RoutingConfig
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

test('blank config defaults to empty 4 stages, locale en, and zero builtin models', () => {
  assert.equal(BUILTIN_MODEL_OPTIONS.length, 0)
  const blank = createEmptyConfig('en', 1700000000000)
  assert.equal(blank.schemaVersion, 3)
  assert.equal(blank.locale, 'en')
  assert.equal(blank.syncGlobalRules, true)
  assert.equal(isConfigAllEmpty(blank.stages), true)
  assert.equal(blank.stages.plan.models.length, 0)
  assert.equal(blank.stages.build.models.length, 0)
  assert.equal(blank.stages.review.models.length, 0)
  assert.equal(blank.stages.ops.models.length, 0)
  assert.equal(resolveL3PlanModel(blank.stages.plan), null)
  assert.equal(evaluateCrossFamilyWarnings(blank.stages, 'en').length, 0)

  const blankZh = createEmptyConfig('zh', 1700000000000)
  assert.equal(blankZh.locale, 'zh')
  assert.equal(configsEqual(blank, blankZh), false)
  assert.equal(configsEqual(blank, blankZh, { compareLocale: false }), true)
})

test('autoFillDraftFromDiscoveredModels builds cross-family Build/Review draft dynamically', () => {
  const emptyStages = autoFillDraftFromDiscoveredModels([])
  assert.equal(isConfigAllEmpty(emptyStages), true)

  const filled = autoFillDraftFromDiscoveredModels(SAMPLE_DISCOVERED)
  assert.equal(isConfigAllEmpty(filled), false)
  assert.ok(filled.plan.models.length >= 1)
  assert.ok(filled.build.models.length >= 1)
  assert.ok(filled.review.models.length >= 2)
  assert.ok(filled.ops.models.length >= 1)

  const buildPrimary = filled.build.models[0]!.model
  for (const rev of filled.review.models) {
    assert.equal(isSameModelFamily(buildPrimary, rev.model), false)
  }
  assert.equal(evaluateCrossFamilyWarnings(filled, 'en').filter((w) => w.severity === 'error').length, 0)
  assert.equal(filled.ops.models[0]!.model, 'antigravity/gemini-2.5-flash')
})

test('validateModelId enforces strict safe identifiers and rejects injection characters', () => {
  assert.equal(validateModelId('codex/gpt-5').ok, true)
  assert.equal(validateModelId('hermes/openrouter/deepseek-v4:free').ok, true)
  assert.equal(validateModelId('').ok, false)
  assert.equal(validateModelId('  codex/gpt-5').ok, false)
  assert.equal(validateModelId('/codex/gpt-5').ok, false)
  assert.equal(validateModelId('codex//gpt-5').ok, false)
  assert.equal(validateModelId('codex/gpt-5`rm -rf`').ok, false)
  assert.equal(validateModelId('codex/gpt-5<!--x-->').ok, false)
  assert.equal(validateModelId('__custom__').ok, false)
})

test('model family inference prioritizes leaf model slug over relay prefixes', () => {
  assert.equal(inferModelFamily('claude/claude-sonnet-4'), 'claude')
  assert.equal(inferModelFamily('codex/gpt-5'), 'openai')
  assert.equal(inferModelFamily('openai/o3'), 'openai')
  assert.equal(inferModelFamily('antigravity/gemini-2.5-pro'), 'gemini')
  assert.equal(inferModelFamily('hermes/provider/deepseek-v4'), 'deepseek')
  assert.equal(inferModelFamily('hermes/provider/kimi-k2'), 'kimi')
  assert.equal(inferModelFamily('hermes/provider/glm-5.4'), 'glm')
  assert.equal(inferModelFamily('hermes/provider/qwen-3-coder'), 'qwen')
  assert.equal(inferModelFamily('hermes/provider/minimax-m1'), 'minimax')
  assert.equal(inferModelFamily('openrouter/meta-llama-4-70b'), 'llama')
  assert.equal(inferModelFamily('openrouter/mistral-large'), 'mistral')
  assert.equal(inferModelFamily('openrouter/grok-3'), 'grok')
  assert.equal(inferModelFamily('local/my-custom-model'), 'custom')

  // P2-2: relay/channel prefix must not override leaf model family
  assert.equal(inferModelFamily('openai-proxy/claude-sonnet-4'), 'claude')
  assert.equal(inferModelFamily('custom/openai-proxy/claude-sonnet'), 'claude')
  assert.equal(inferModelFamily('hermes/gemini-relay/cn:deepseek-v4-chat'), 'deepseek')
  assert.equal(inferModelFamily('codex/custom-internal-v1'), 'openai')
})

test('autoFillDraftFromDiscoveredModels skips fromConfigFallback entries', () => {
  const onlyFallback: ModelOption[] = [
    {
      value: 'custom/old-model',
      label: 'custom/old-model',
      family: 'custom',
      shortName: 'old-model',
      fromConfigFallback: true
    }
  ]
  const filledFromFallback = autoFillDraftFromDiscoveredModels(onlyFallback)
  assert.equal(isConfigAllEmpty(filledFromFallback), true)

  const mixed: ModelOption[] = [
    ...onlyFallback,
    SAMPLE_DISCOVERED[0]!,
    SAMPLE_DISCOVERED[2]!
  ]
  const filledMixed = autoFillDraftFromDiscoveredModels(mixed)
  assert.equal(isConfigAllEmpty(filledMixed), false)
  const allPicked = [
    ...filledMixed.plan.models,
    ...filledMixed.build.models,
    ...filledMixed.review.models,
    ...filledMixed.ops.models
  ].map((m) => m.model)
  assert.equal(allPicked.includes('custom/old-model'), false)
})

test('native effort inference and ladder coercion behave deterministically', () => {
  assert.deepEqual(inferHermesNativeEfforts('hermes/p/gemini-2.5-pro'), GEMINI_XHIGH_EFFORTS)
  assert.deepEqual(inferHermesNativeEfforts('hermes/p/claude-sonnet-4'), CLAUDE_SUPPORTED_EFFORTS)
  assert.deepEqual(inferHermesNativeEfforts('hermes/p/deepseek-v4-chat'), DEEPSEEK_V4_EFFORTS)
  assert.deepEqual(inferHermesNativeEfforts('hermes/p/kimi-k3-pro'), KIMI_K3_EFFORTS)
  assert.deepEqual(inferHermesNativeEfforts('hermes/p/glm-5.2'), GLM52_EFFORTS)

  assert.equal(coerceEffortForModel('xhigh', 'hermes/p/deepseek-v4-chat'), 'max')
  assert.equal(coerceEffortForModel('medium', 'hermes/p/kimi-k3-pro'), 'high')
  assert.equal(coerceEffortForModel('ultra', 'claude/claude-opus-4', SAMPLE_DISCOVERED), 'high')
  assert.equal(
    coerceEffortForModel('high', 'custom/none-only', [
      { value: 'custom/none-only', label: 'none', family: 'custom', shortName: 'none', supportedEfforts: ['none'] }
    ]),
    'default'
  )
  assert.deepEqual(getSupportedEffortsForModel('hermes/p/claude-opus-4'), CLAUDE_SUPPORTED_EFFORTS)
})

test('buildDispatchTarget maps orca agents, hermes providers, and custom models accurately', () => {
  const orcaTarget = buildDispatchTarget({ model: 'codex/gpt-5', effort: 'high' })
  assert.equal(orcaTarget.cli, 'orca')
  assert.equal(orcaTarget.executable, true)
  assert.equal(orcaTarget.agent, 'codex')
  assert.equal(orcaTarget.effortFlag, '--effort high')
  assert.ok(orcaTarget.commandTemplate?.includes('--agent codex --model gpt-5 --effort high'))

  const claudeTarget = buildDispatchTarget({ model: 'claude/claude-sonnet-4', effort: 'default' })
  assert.equal(claudeTarget.cli, 'orca')
  assert.equal(claudeTarget.executable, true)
  assert.equal(claudeTarget.effortFlag, null)

  const hermesTarget = buildDispatchTarget({ model: 'hermes/openrouter/deepseek-v4', effort: 'max' })
  assert.equal(hermesTarget.cli, 'hermes')
  assert.equal(hermesTarget.executable, true)
  assert.equal(hermesTarget.provider, 'openrouter')
  assert.equal(hermesTarget.effortFlag, '--reasoning max')
  assert.ok(hermesTarget.commandTemplate?.includes('--provider openrouter -m deepseek-v4 --reasoning max'))

  const customTarget = buildDispatchTarget({ model: 'ollama/qwen3:32b', effort: 'medium' })
  assert.equal(customTarget.cli, 'custom')
  assert.equal(customTarget.executable, false)
  assert.equal(customTarget.commandTemplate, null)

  // Antigravity official effort mapping (v2.3.x): xhigh/none/minimal/max -> composite model ID without --effort
  assert.deepEqual(resolveAntigravityOrcaLaunch('gemini-2.5-pro', 'xhigh'), {
    model: 'gemini-2.5-pro-xhigh',
    effortFlag: null
  })
  assert.deepEqual(resolveAntigravityOrcaLaunch('gemini-2.5-pro', 'max'), {
    model: 'gemini-2.5-pro-max',
    effortFlag: null
  })
  assert.deepEqual(resolveAntigravityOrcaLaunch('gemini-2.5-pro', 'high'), {
    model: 'gemini-2.5-pro',
    effortFlag: '--effort high'
  })
  assert.deepEqual(resolveAntigravityOrcaLaunch('gemini-2.5-pro-xhigh', 'high'), {
    model: 'gemini-2.5-pro',
    effortFlag: '--effort high'
  })
  assert.deepEqual(resolveAntigravityOrcaLaunch('gemini-2.5-pro', 'default'), {
    model: 'gemini-2.5-pro',
    effortFlag: null
  })

  const agyXhigh = buildDispatchTarget({ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' })
  assert.equal(agyXhigh.cli, 'orca')
  assert.equal(agyXhigh.model, 'gemini-2.5-pro-xhigh')
  assert.equal(agyXhigh.effortFlag, null)
  assert.ok(agyXhigh.commandTemplate?.includes('--agent antigravity --model gemini-2.5-pro-xhigh '))
  assert.equal(agyXhigh.commandTemplate?.includes('--effort'), false)
})

test('auto-generated stage notes and bilingual quota summary helpers behave deterministically', () => {
  assert.equal(generateStageNote([], 'en'), '')
  assert.equal(
    generateStageNote([{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }], 'en'),
    'Primary: agy/gemini-2.5-pro (xhigh)'
  )
  assert.equal(
    generateStageNote(
      [
        { model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' },
        { model: 'codex/gpt-5', effort: 'high' }
      ],
      'zh'
    ),
    '主用：agy/gemini-2.5-pro（xhigh）｜兜底：codex/gpt-5（high）'
  )

  // Overflow protection strictly respects MAX_NOTE_LENGTH (200)
  const longPool = [1, 2, 3, 4].map((n) => ({
    model: `provider-${n}/${'m'.repeat(85)}`,
    effort: 'high' as const
  }))
  assert.ok(generateStageNote(longPool, 'en').length <= 200)
  assert.ok(generateStageNote(longPool, 'zh').length <= 200)

  const autoStages = withAutoStageNotes(
    autoFillDraftFromDiscoveredModels(SAMPLE_DISCOVERED),
    'en'
  )
  assert.ok(autoStages.build.note.startsWith('Primary: '))

  // Quota header summary & sync section summary
  const summaryEn = computeHeaderQuotaSummary(
    {
      accountQuotas: {
        fetchState: 'ok',
        hiddenUnconfiguredCount: 0,
        checkedAt: 1700000000000,
        providers: [
          {
            providerKey: 'codex',
            displayName: 'Codex',
            status: 'ok',
            statusLabel: 'OK',
            planType: 'Plus',
            session: { usedPercent: 20, remainingPercent: 80, windowMinutes: 300, resetsAt: null, resetDescription: null },
            weekly: null,
            monthly: null,
            prepaidBalance: null,
            resetCreditsAvailable: null,
            resetCreditsNextExpiresAt: null,
            buckets: [],
            updatedAt: null
          }
        ]
      },
      hermesAccounts: [],
      hermesPoolSummary: null,
      hermesQuotaSummary: null
    },
    'en'
  )
  assert.ok(summaryEn && summaryEn.tone === 'success' && summaryEn.label.includes('1 Quotas OK'))
  assert.equal(formatQuotaWindowLabel('session', 300, 'en'), '5h window')
  assert.equal(formatRelativeCountdown(1_700_003_600_000, 1_700_000_000_000, 'en'), 'Resets in 1h')

  const syncCollapsed = computeSyncSectionSummary(
    {
      syncState: 'synced_global',
      configBlockedReason: null,
      syncTargets: [
        { label: 'JSON', path: 'a', synced: true, exists: true, required: true, detail: 'ok' }
      ]
    },
    'en'
  )
  assert.equal(syncCollapsed.defaultOpen, false)
  const syncExpanded = computeSyncSectionSummary(
    {
      syncState: 'stale_rules',
      configBlockedReason: null,
      syncTargets: [
        { label: 'JSON', path: 'a', synced: false, exists: true, required: true, stale: true, detail: 'stale' }
      ]
    },
    'en'
  )
  assert.equal(syncExpanded.defaultOpen, true)
})

test('resolveStageRoute handles blank stages, L0 skip, L2 parallel split, and L3 arch review gate', () => {
  const blank = createEmptyConfig('en', 1700000000000)
  const blankBuild = resolveStageRoute(blank, { stage: 'build', risk: 'L2' })
  assert.equal(blankBuild.dispatchNow.length, 0)
  assert.ok(blankBuild.blocked && blankBuild.blocked.includes('no models configured'))

  const blankL0 = resolveStageRoute(blank, { stage: 'build', risk: 'L0' })
  assert.equal(blankL0.blocked, null)
  assert.equal(blankL0.dispatchNow.length, 0)

  const stages = autoFillDraftFromDiscoveredModels(SAMPLE_DISCOVERED)
  const cfg: RoutingConfig = {
    schemaVersion: 3,
    locale: 'en',
    syncGlobalRules: true,
    updatedAt: 1700000000000,
    stages,
    dispatch: buildDispatchMap(stages)
  }

  const l3Plan = resolveStageRoute(cfg, { stage: 'plan', risk: 'L3' }, SAMPLE_DISCOVERED)
  assert.equal(l3Plan.blocked, null)
  assert.equal(l3Plan.dispatchNow.length, 2)
  assert.equal(l3Plan.dispatchNow[1]!.role, 'arch_reviewer')

  const l3Review = resolveStageRoute(cfg, { stage: 'review', risk: 'L3' }, SAMPLE_DISCOVERED)
  assert.equal(l3Review.blocked, null)
  assert.equal(l3Review.dispatchNow.length, 2)

  // Same-family review block + L3 plan alert
  const sameFamCfg: RoutingConfig = {
    ...cfg,
    stages: {
      ...cfg.stages,
      plan: { strategy: 'primary_fallback', models: [{ model: 'claude/claude-opus-4', effort: 'high' }], note: '' },
      build: { strategy: 'primary_fallback', models: [{ model: 'claude/claude-sonnet-4', effort: 'high' }], note: '' },
      review: { strategy: 'risk_tiered', models: [{ model: 'claude/claude-opus-4', effort: 'high' }], note: '' }
    }
  }
  const blockedPlanL3 = resolveStageRoute(sameFamCfg, { stage: 'plan', risk: 'L3' })
  assert.ok(blockedPlanL3.blocked !== null)
  const blockedRev = resolveStageRoute(sameFamCfg, { stage: 'review', risk: 'L2' })
  assert.ok(blockedRev.blocked !== null)
  const alerts = computeRouteAlerts(sameFamCfg, { hermesAccounts: [] })
  assert.ok(alerts.some((a) => a.id === 'plan_l3_same_family'))

  const table = buildDecisionTable(cfg, SAMPLE_DISCOVERED)
  assert.ok(table.rows.length >= 5)
})

const HYGIENE_CHECKS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: 'hardcoded OS home path',
    re: new RegExp('(?:\\/Users\\/|\\/home\\/|[A-Za-z]:\\\\Users\\\\)[A-Za-z0-9._-]+')
  },
  {
    name: 'private LAN IP',
    re: new RegExp('\\b(?:192\\.168\\.|10\\.0\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.)\\d{1,3}\\b')
  },
  {
    name: 'email address',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/
  },
  {
    name: 'secret key prefix',
    re: new RegExp(
      '\\b(?:' +
        ['sk', '[A-Za-z0-9_-]{8,}'].join('-') +
        '|' +
        ['ghp', '[A-Za-z0-9]{8,}'].join('_') +
        '|AIza[A-Za-z0-9_-]{8,})\\b'
    )
  },
  {
    name: 'local plugin reference',
    re: new RegExp('local' + '\\.model-router')
  }
]

function scanTextForHygieneViolations(relPath: string, content: string): string[] {
  const hits: string[] = []
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    for (const { name, re } of HYGIENE_CHECKS) {
      if (re.test(line)) {
        // Strictly report path:line [category] only — never echo matched secret/PII text
        hits.push(`${relPath}:${i + 1} [${name}]`)
      }
    }
  }
  return hits
}

test('hygiene scanner reports only path:line [category] and never echoes matched secret text', () => {
  const fakeSecret = ['sk', 'synthetic99999999'].join('-')
  const synthetic = `const ok = true\nconst leaked = "${fakeSecret}"\n`
  const violations = scanTextForHygieneViolations('synthetic.ts', synthetic)
  assert.deepEqual(violations, ['synthetic.ts:2 [secret key prefix]'])
  assert.equal(violations.some((v) => v.includes(fakeSecret)), false)
})

test('public repository hygiene scan: zero hardcoded home paths, LAN IPs, emails, secrets, symlinks, or binaries', () => {
  const repoRoot = path.resolve(process.cwd())

  const textFiles: string[] = []
  const symlinks: string[] = []
  const binaries: string[] = []

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.orca' || entry.name === 'node_modules') {
        continue
      }
      const fullPath = path.join(dir, entry.name)
      const relPath = path.relative(repoRoot, fullPath)
      if (entry.isSymbolicLink()) {
        symlinks.push(relPath)
        continue
      }
      if (entry.isDirectory()) {
        walk(fullPath)
        continue
      }
      if (/\.(ts|tsx|md|json|py)$/i.test(entry.name)) {
        textFiles.push(fullPath)
      } else if (!/\.(png|svg|jpg|jpeg|webp)$/i.test(entry.name) && entry.name !== 'LICENSE' && entry.name !== '.gitignore') {
        const stat = fs.statSync(fullPath)
        if ((stat.mode & 0o111) !== 0) {
          binaries.push(relPath)
        }
      }
    }
  }
  walk(repoRoot)
  assert.ok(textFiles.length >= 10, 'Expected at least 10 repo files to scan')
  assert.deepEqual(symlinks, [], 'Repository must not contain symlinks')
  assert.deepEqual(binaries, [], 'Repository must not contain executable binaries')

  const hits: string[] = []
  for (const filePath of textFiles) {
    const content = fs.readFileSync(filePath, 'utf8')
    const relPath = path.relative(repoRoot, filePath)
    hits.push(...scanTextForHygieneViolations(relPath, content))
  }
  assert.deepEqual(hits, [])
})

test('v2.4.0 OpenCode domain support: prefix detection, native effort fallback, dispatch templates, and compact labels', () => {
  assert.equal(isOpenCodeModel('opencode/provider-a/kimi-k3-pro'), true)
  assert.equal(isOpenCodeModel('opencode2/relay-a/gpt-5'), true)
  assert.equal(isOpenCodeModel('hermes/provider-a/kimi-k3-pro'), false)

  assert.deepEqual(inferOpenCodeNativeEfforts('opencode/provider-a/cn:kimi-k3-pro'), KIMI_K3_EFFORTS)
  assert.deepEqual(inferOpenCodeNativeEfforts('opencode/provider-a/glm-5.4'), GLM53_EFFORTS)
  assert.deepEqual(inferOpenCodeNativeEfforts('opencode/provider-a/deepseek-v4-flash'), DEEPSEEK_V4_EFFORTS)
  assert.deepEqual(inferOpenCodeNativeEfforts('opencode/relay-a/gpt-5'), OPENCODE_GPT_EFFORTS)
  assert.deepEqual(inferOpenCodeNativeEfforts('opencode/cloud-a/gemini-2.5-pro'), GEMINI_XHIGH_EFFORTS)
  assert.deepEqual(inferOpenCodeNativeEfforts('opencode/provider-a/claude-sonnet-4'), CLAUDE_SUPPORTED_EFFORTS)
  assert.deepEqual(inferOpenCodeNativeEfforts('opencode/custom/unknown-model'), OPENCODE_SUPPORTED_EFFORTS)

  // Empty CLI supportedEfforts[] on OpenCode falls back to native inferred efforts
  const emptyCliOc: ModelOption[] = [
    {
      value: 'opencode/relay-a/gpt-5',
      label: 'opencode / relay-a / gpt-5',
      family: 'openai',
      shortName: 'gpt-5',
      supportedEfforts: []
    }
  ]
  assert.deepEqual(getSupportedEffortsForModel('opencode/relay-a/gpt-5', emptyCliOc), OPENCODE_GPT_EFFORTS)
  assert.equal(coerceEffortForModel('high', 'opencode/relay-a/gpt-5', emptyCliOc), 'high')

  const ocMax = buildDispatchTarget({ model: 'opencode/provider-a/kimi-k3-pro', effort: 'max' })
  assert.equal(ocMax.cli, 'opencode')
  assert.equal(ocMax.executable, true)
  assert.equal(ocMax.provider, 'provider-a')
  assert.equal(ocMax.model, 'kimi-k3-pro')
  assert.equal(ocMax.effortFlag, '#max')
  assert.equal(ocMax.supervised, false)
  assert.equal(
    ocMax.commandTemplate,
    "opencode run --archived -m provider-a/kimi-k3-pro#max --file '/path/to/spec.md' 'Execute the task described in the attached file.'"
  )

  const oc2Default = buildDispatchTarget({ model: 'opencode2/relay-a/gpt-5', effort: 'default' })
  assert.equal(oc2Default.cli, 'opencode')
  assert.equal(oc2Default.effortFlag, null)
  assert.equal(
    oc2Default.commandTemplate,
    "opencode run --archived -m relay-a/gpt-5 --file '/path/to/spec.md' 'Execute the task described in the attached file.'"
  )

  assert.equal(
    formatModelOptionLabel({ value: 'opencode/provider-a/kimi-k3-pro', label: '' }),
    'oc/provider-a/kimi-k3-pro'
  )
  assert.equal(
    formatModelOptionLabel({ value: 'opencode2/relay-a/gpt-5', label: '' }),
    'oc2/relay-a/gpt-5'
  )
})

test('v2.4.0 strategies & min-2 concurrency rule: all 4 stages unlock risk_tiered/parallel_split, plan notes & bilingual buildStrategyCopy', () => {
  for (const stageId of STAGE_ORDER) {
    assert.equal(ALLOWED_STRATEGIES_BY_STAGE[stageId].includes('risk_tiered'), true)
    assert.equal(ALLOWED_STRATEGIES_BY_STAGE[stageId].includes('parallel_split'), true)
    assert.equal(ALLOWED_STRATEGIES_BY_STAGE[stageId].includes('primary_fallback'), true)
  }
  assert.equal(STAGE_META.plan.defaultStrategy, 'risk_tiered')

  const planModels = [
    { model: 'opencode/provider-a/kimi-k3-pro', effort: 'max' as const },
    { model: 'claude/claude-opus-4', effort: 'high' as const }
  ]
  assert.equal(
    generateStageNote(planModels, 'zh', { stageId: 'plan', strategy: 'risk_tiered' }),
    '交叉配合（按风险分级）：oc/provider-a/kimi-k3-pro（max） ⇄ claude/claude-opus-4（high）'
  )
  assert.equal(
    generateStageNote(planModels, 'en', { stageId: 'plan', strategy: 'risk_tiered' }),
    'Cross-collab (risk-tiered): oc/provider-a/kimi-k3-pro (max) ⇄ claude/claude-opus-4 (high)'
  )
  assert.equal(
    generateStageNote(planModels, 'en', { stageId: 'plan', strategy: 'parallel_split' }),
    'Parallel collab: oc/provider-a/kimi-k3-pro (max) ∥ claude/claude-opus-4 (high)'
  )
  assert.equal(
    generateStageNote([planModels[0]!], 'zh', { stageId: 'plan', strategy: 'risk_tiered' }),
    '按风险分级：oc/provider-a/kimi-k3-pro（max）'
  )

  const planCfg: RoutingConfig = {
    schemaVersion: 3,
    locale: 'en',
    syncGlobalRules: true,
    updatedAt: 1766121600000,
    stages: {
      plan: { strategy: 'parallel_split', models: planModels, note: '' },
      build: { strategy: 'primary_fallback', models: [{ model: 'antigravity/gemini-2.5-pro', effort: 'xhigh' }], note: '' },
      review: { strategy: 'risk_tiered', models: [{ model: 'codex/gpt-5', effort: 'high' }], note: '' },
      ops: { strategy: 'primary_fallback', models: [{ model: 'opencode/provider-a/deepseek-v4-flash', effort: 'medium' }], note: '' }
    }
  }
  const planParallel = resolveStageRoute(planCfg, { stage: 'plan', risk: 'L2', parallelTasks: 2 })
  assert.equal(planParallel.dispatchNow.length, 2)
  assert.equal(planParallel.dispatchNow[1]!.role, 'parallel')

  for (const strategy of ['primary_fallback', 'parallel_split'] as const) {
    const enCopy = buildStrategyCopy(strategy, 'en')
    const zhCopy = buildStrategyCopy(strategy, 'zh')
    assert.ok(enCopy.blockSummary.includes('at least 2 concurrent sub-agents'))
    assert.ok(enCopy.blockSummary.includes('no 2-way hard cap'))
    assert.ok(enCopy.blockSummary.includes('2/3/4/5/6/7+'))
    assert.ok(enCopy.blockSummary.includes('fallback models follow the same min-2 concurrency rule'))
    assert.ok(enCopy.blockSummary.includes('no hard cap'))
    assert.ok(enCopy.blockSummary.includes('omit `--slot`'))
    assert.ok(enCopy.blockSummary.includes('--name'))
    assert.ok(enCopy.blockSummary.includes('parallel_split'))
    assert.ok(enCopy.blockSummary.includes('--slot 1/2/...'))
    assert.equal(enCopy.blockSummary.includes('`--slot 1/2`'), false)
    assert.ok(enCopy.l2BuildCell.includes('min 2 concurrent sub-agents'))
    assert.ok(enCopy.l2BuildCell.includes('no 2-way hard cap'))
    assert.ok(enCopy.l2BuildCell.includes('2/3/4/5/6/7+'))
    assert.ok(enCopy.l3BuildCell.includes('min 2 concurrent sub-agents'))
    assert.ok(enCopy.l3BuildCell.includes('no 2-way hard cap'))
    assert.ok(enCopy.l3BuildCell.includes('2/3/4/5/6/7+'))

    assert.ok(zhCopy.blockSummary.includes('最低并发 2 路'))
    assert.ok(zhCopy.blockSummary.includes('不设 2 路硬上限'))
    assert.ok(zhCopy.blockSummary.includes('不设硬上限'))
    assert.ok(zhCopy.blockSummary.includes('按任务复杂度与可无冲突拆分的模块数自动调配'))
    assert.ok(zhCopy.blockSummary.includes('2/3/4/5/6/7+'))
    assert.ok(zhCopy.blockSummary.includes('兜底同样遵循'))
    assert.ok(zhCopy.blockSummary.includes('默认各路均不传 `--slot`'))
    assert.ok(zhCopy.blockSummary.includes('--name <worktree名>'))
    assert.ok(zhCopy.blockSummary.includes('parallel_split'))
    assert.ok(zhCopy.blockSummary.includes('--slot 1/2/…'))
    assert.equal(zhCopy.blockSummary.includes('`--slot 1/2`'), false)
    assert.ok(zhCopy.l2BuildCell.includes('最低并发 2 路'))
    assert.ok(zhCopy.l2BuildCell.includes('按复杂度弹性 2+ 路'))
    assert.ok(zhCopy.l2BuildCell.includes('不设 2 路硬上限'))
    assert.ok(zhCopy.l2BuildCell.includes('2/3/4/5/6/7+'))
    assert.ok(zhCopy.l3BuildCell.includes('最低并发 2 路'))
    assert.ok(zhCopy.l3BuildCell.includes('按复杂度弹性 2+ 路'))
    assert.ok(zhCopy.l3BuildCell.includes('不设 2 路硬上限'))
    assert.ok(zhCopy.l3BuildCell.includes('2/3/4/5/6/7+'))
    for (const field of [
      enCopy.blockSummary,
      enCopy.l2BuildCell,
      enCopy.l3BuildCell,
      zhCopy.blockSummary,
      zhCopy.l2BuildCell,
      zhCopy.l3BuildCell
    ]) {
      assert.equal(/hermes/i.test(field), false)
      assert.equal(field.includes('`--slot 1/2`'), false)
    }
  }
})

test('v2.4.1 version single source of truth: PLUGIN_VERSION dynamically matches orca-plugin.json without hardcoded duplicate', () => {
  const repoRoot = path.resolve(process.cwd())
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'orca-plugin.json'), 'utf8')) as {
    version: string
  }
  assert.equal(PLUGIN_VERSION, manifest.version)
  assert.equal(PLUGIN_VERSION, '2.4.5')
  assert.match(PLUGIN_VERSION, /^\d+\.\d+\.\d+$/)
  const versionSource = fs.readFileSync(path.join(repoRoot, 'src', 'version.ts'), 'utf8')
  assert.ok(versionSource.includes('orca-plugin.json'))
  assert.equal(versionSource.includes(`'${manifest.version}'`), false)
  assert.equal(versionSource.includes(`"${manifest.version}"`), false)
})

test('v2.4.4 concrete local date+time quota reset formatting and fallback parsing (timezone-safe)', () => {
  // Reference local time: Tue 2026-12-22 17:11:00
  const now = new Date(2026, 11, 22, 17, 11, 0, 0)
  const nowMs = now.getTime()
  const sameYearTarget = new Date(2026, 11, 28, 7, 36, 0, 0).getTime()
  const sameDayTarget = new Date(2026, 11, 22, 21, 10, 0, 0).getTime()
  const crossYearTarget = new Date(2027, 0, 2, 7, 36, 0, 0).getTime()

  // 1) formatAbsoluteDateTime: same year & cross year in zh / zh-CN / en
  assert.equal(formatAbsoluteDateTime(sameDayTarget, nowMs, 'zh'), '12月22日 21:10')
  assert.equal(formatAbsoluteDateTime(sameYearTarget, nowMs, 'zh'), '12月28日 07:36')
  assert.equal(formatAbsoluteDateTime(sameYearTarget, nowMs, 'zh-CN'), '12月28日 07:36')
  assert.equal(formatAbsoluteDateTime(crossYearTarget, nowMs, 'zh'), '2027年1月2日 07:36')
  assert.equal(formatAbsoluteDateTime(crossYearTarget, nowMs, 'zh-CN'), '2027年1月2日 07:36')

  assert.equal(formatAbsoluteDateTime(sameYearTarget, nowMs, 'en'), 'Dec 28, 07:36')
  assert.equal(formatAbsoluteDateTime(crossYearTarget, nowMs, 'en'), '2027-01-02 07:36')

  // 2) formatQuotaResetText strictly prioritizes resetsAt over English resetDescription
  assert.equal(
    formatQuotaResetText(sameYearTarget, 'Sun 7:36 AM', nowMs, 'zh'),
    '12月28日 07:36 重置'
  )
  assert.equal(
    formatQuotaResetText(sameYearTarget, 'Sun 7:36 AM', nowMs, 'en'),
    'Resets Dec 28, 07:36'
  )
  assert.equal(
    formatQuotaResetText(crossYearTarget, null, nowMs, 'zh', 'expire'),
    '2027年1月2日 07:36 过期'
  )
  assert.equal(
    formatQuotaResetText(crossYearTarget, null, nowMs, 'en', 'expire'),
    'Expires 2027-01-02 07:36'
  )

  // 3) parseFallbackResetTimestamp (a) ISO / 4-digit year
  const isoStr = '2027-01-02T07:36:00Z'
  const parsedIso = parseFallbackResetTimestamp(isoStr, nowMs)
  assert.equal(parsedIso, Date.parse(isoStr))
  const localIsoDate = new Date(parsedIso!)
  const expectedIsoZh = `${localIsoDate.getFullYear()}年${localIsoDate.getMonth() + 1}月${localIsoDate.getDate()}日 ${String(localIsoDate.getHours()).padStart(2, '0')}:${String(localIsoDate.getMinutes()).padStart(2, '0')} 重置`
  assert.equal(formatQuotaResetText(null, isoStr, nowMs, 'zh'), expectedIsoZh)

  // 4) parseFallbackResetTimestamp (b) English relative countdowns
  assert.equal(
    parseFallbackResetTimestamp('in 4d 22h', nowMs),
    nowMs + (4 * 24 + 22) * 3_600_000
  )
  assert.equal(formatQuotaResetText(null, 'in 4d 22h', nowMs, 'zh'), '12月27日 15:11 重置')
  assert.equal(formatQuotaResetText(null, 'in 4d 22h', nowMs, 'en'), 'Resets Dec 27, 15:11')
  assert.equal(formatQuotaResetText(null, '4 days, 23 hours', nowMs, 'zh'), '12月27日 16:11 重置')
  assert.equal(formatQuotaResetText(null, '5h 12m', nowMs, 'zh'), '12月22日 22:23 重置')
  assert.equal(formatQuotaResetText(null, '45m', nowMs, 'zh'), '12月22日 17:56 重置')
  assert.equal(formatQuotaResetText(null, '~6d', nowMs, 'zh'), '12月28日 17:11 重置')

  // 5) parseFallbackResetTimestamp (c) English weekday + 12/24h time & bare time
  assert.equal(formatQuotaResetText(null, '9:10 PM', nowMs, 'zh'), '12月22日 21:10 重置')
  assert.equal(formatQuotaResetText(null, '9:10 PM', nowMs, 'en'), 'Resets Dec 22, 21:10')
  // Already-passed time today rolls over to tomorrow
  assert.equal(formatQuotaResetText(null, '5:00 PM', nowMs, 'zh'), '12月23日 17:00 重置')
  // Tue Dec 22 -> next Sun is Dec 27; next Monday is Dec 28
  assert.equal(formatQuotaResetText(null, 'Sun 7:36 AM', nowMs, 'zh'), '12月27日 07:36 重置')
  assert.equal(formatQuotaResetText(null, 'Sun 7:36 AM', nowMs, 'en'), 'Resets Dec 27, 07:36')
  assert.equal(formatQuotaResetText(null, 'Monday 14:00', nowMs, 'zh'), '12月28日 14:00 重置')

  // Cross-year weekday rollover: Wed 2026-12-30 10:00 -> Sat 7:36 AM is 2027-01-02 07:36
  const lateDecNow = new Date(2026, 11, 30, 10, 0, 0, 0).getTime()
  assert.equal(formatQuotaResetText(null, 'Sat 7:36 AM', lateDecNow, 'zh'), '2027年1月2日 07:36 重置')
  assert.equal(
    formatQuotaResetText(null, 'Sat 7:36 AM', lateDecNow, 'en'),
    'Resets 2027-01-02 07:36'
  )

  // Invalid inputs return null cleanly
  assert.equal(parseFallbackResetTimestamp('', nowMs), null)
  assert.equal(parseFallbackResetTimestamp('unrecognized status', nowMs), null)
  assert.equal(parseFallbackResetTimestamp('42', nowMs), null)
  assert.equal(parseFallbackResetTimestamp('25:00', nowMs), null)
  assert.equal(parseFallbackResetTimestamp('13:00 PM', nowMs), null)
})

test('v2.4.4 Antigravity model-family bucket matching isolates Gemini from exhausted Claude/GPT buckets and distinguishes partial vs full exhaustion', () => {
  assert.equal(inferAntigravityModelGroupKind('antigravity/claude-opus-5-5'), 'claude_gpt')
  assert.equal(inferAntigravityModelGroupKind('antigravity/claude-sonnet-5-5'), 'claude_gpt')
  assert.equal(inferAntigravityModelGroupKind('antigravity/claude-haiku-4'), 'claude_gpt')
  assert.equal(inferAntigravityModelGroupKind('antigravity/gpt-5'), 'claude_gpt')
  assert.equal(inferAntigravityModelGroupKind('antigravity/gemini-4-neon'), 'gemini')
  assert.equal(inferAntigravityModelGroupKind('antigravity/gemini-4-carbon'), 'gemini')
  assert.equal(inferAntigravityModelGroupKind('antigravity/gemini-helium'), 'gemini')
  assert.equal(inferAntigravityModelGroupKind('antigravity/gemini-hydrogen'), 'gemini')
  assert.equal(inferAntigravityModelGroupKind('antigravity/orchestrator'), 'gemini')

  const nowMs = new Date(2026, 11, 22, 17, 11, 0, 0).getTime()
  const resetMs = new Date(2026, 11, 28, 7, 36, 0, 0).getTime()

  const agyPartial: ProviderQuotaInfo = {
    providerKey: 'antigravity',
    displayName: 'Antigravity',
    status: 'ok',
    statusLabel: 'OK',
    planType: 'Pro',
    // Even if a polluted top-level window reports 100%, matched model buckets must stay isolated
    session: {
      usedPercent: 100,
      remainingPercent: 0,
      windowMinutes: 300,
      resetsAt: resetMs,
      resetDescription: 'Sun 7:36 AM'
    },
    weekly: null,
    monthly: null,
    prepaidBalance: null,
    resetCreditsAvailable: null,
    resetCreditsNextExpiresAt: null,
    buckets: [
      {
        label: 'Claude / GPT 模型 · 5h',
        group: 'Claude and GPT models',
        windowName: '5h',
        usedPercent: 100,
        remainingPercent: 0,
        windowMinutes: 300,
        resetsAt: resetMs,
        resetDescription: 'Sun 7:36 AM'
      },
      {
        label: 'Gemini 模型 · 5h',
        group: 'Gemini Models',
        windowName: '5h',
        usedPercent: 34,
        remainingPercent: 66,
        windowMinutes: 300,
        resetsAt: resetMs,
        resetDescription: 'Sun 7:36 AM'
      }
    ],
    updatedAt: nowMs
  }

  // Gemini models match ONLY Gemini Models bucket (66% left, healthy, zero pollution!)
  assert.equal(matchAntigravityModelBuckets(agyPartial.buckets, 'antigravity/gemini-4-neon').length, 1)
  for (const geminiModel of [
    'antigravity/gemini-4-neon',
    'antigravity/gemini-4-carbon',
    'antigravity/gemini-helium',
    'antigravity/gemini-hydrogen',
    'antigravity/orchestrator'
  ]) {
    const evalGemini = evaluateModelQuota(agyPartial, geminiModel)
    assert.equal(evalGemini.bucketScoped, true)
    assert.equal(evalGemini.remainingPercent, 66)
    assert.equal(evalGemini.usedPercent, 34)
    assert.equal(evalGemini.isExhausted, false)
    assert.equal(evalGemini.isLow, false)
    assert.equal(evalGemini.tone, 'success')
  }

  // Claude / GPT models match ONLY Claude and GPT models bucket (0% left, exhausted)
  for (const claudeModel of [
    'antigravity/claude-sonnet-5-5',
    'antigravity/claude-opus-5-5',
    'antigravity/claude-haiku-4',
    'antigravity/gpt-5'
  ]) {
    const evalClaude = evaluateModelQuota(agyPartial, claudeModel)
    assert.equal(evalClaude.bucketScoped, true)
    assert.equal(evalClaude.remainingPercent, 0)
    assert.equal(evalClaude.usedPercent, 100)
    assert.equal(evalClaude.isExhausted, true)
    assert.equal(evalClaude.tone, 'danger')
  }

  // Channel-level partial exhaustion vs full exhaustion
  const partialSummary = summarizeProviderQuotaExhaustion(agyPartial)
  assert.equal(partialSummary.state, 'partial_exhausted')
  assert.deepEqual(partialSummary.exhaustedGroupNames, ['Claude and GPT models'])
  assert.equal(partialSummary.targetLabel, 'Antigravity (Claude and GPT models)')

  const headerPartialZh = computeHeaderQuotaSummary(
    {
      checkedAt: nowMs,
      accountQuotas: {
        fetchState: 'ok',
        hiddenUnconfiguredCount: 0,
        checkedAt: nowMs,
        providers: [agyPartial]
      },
      hermesAccounts: [],
      hermesPoolSummary: null,
      hermesQuotaSummary: null
    },
    'zh',
    nowMs
  )
  assert.ok(headerPartialZh)
  assert.equal(headerPartialZh.tone, 'warning')
  assert.equal(headerPartialZh.exhaustedCount, 0)
  assert.equal(headerPartialZh.partialExhaustedCount, 1)
  assert.ok(headerPartialZh.tooltip.includes('Antigravity (Claude and GPT models)'))
  assert.ok(headerPartialZh.tooltip.includes('12月28日 07:36 重置'))
  assert.equal(headerPartialZh.tooltip.includes('Sun 7:36 AM'), false)

  // Full exhaustion (all buckets 100%)
  const agyFull: ProviderQuotaInfo = {
    ...agyPartial,
    status: 'rate_limited',
    buckets: agyPartial.buckets.map((bucket) => ({
      ...bucket,
      usedPercent: 100,
      remainingPercent: 0
    }))
  }
  const fullSummary = summarizeProviderQuotaExhaustion(agyFull)
  assert.equal(fullSummary.state, 'all_exhausted')
  assert.equal(fullSummary.targetLabel, 'Antigravity (Claude and GPT models, Gemini Models)')

  const headerFullEn = computeHeaderQuotaSummary(
    {
      checkedAt: nowMs,
      accountQuotas: {
        fetchState: 'ok',
        hiddenUnconfiguredCount: 0,
        checkedAt: nowMs,
        providers: [agyFull]
      },
      hermesAccounts: [],
      hermesPoolSummary: null,
      hermesQuotaSummary: null
    },
    'en',
    nowMs
  )
  assert.ok(headerFullEn)
  assert.equal(headerFullEn.tone, 'danger')
  assert.equal(headerFullEn.exhaustedCount, 1)
})

test('v2.4.5 non-contagious header quota summary and per-model evaluateConfiguredModelQuota isolation (EN & ZH)', () => {
  const nowMs = new Date(2026, 11, 22, 19, 0, 0, 0).getTime()

  const codexExhausted: ProviderQuotaInfo = {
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
  }

  const agyMixed: ProviderQuotaInfo = {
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

  const claudeOkNoBreakdown: ProviderQuotaInfo = {
    providerKey: 'claude',
    displayName: 'Claude',
    status: 'ok',
    statusLabel: 'OK',
    planType: 'Max',
    session: null,
    weekly: null,
    monthly: null,
    prepaidBalance: null,
    resetCreditsAvailable: null,
    resetCreditsNextExpiresAt: null,
    buckets: [],
    updatedAt: nowMs
  }

  const openCodeGoOk: ProviderQuotaInfo = {
    providerKey: 'opencode-go',
    displayName: 'OpenCode Go',
    status: 'ok',
    statusLabel: 'OK',
    planType: 'Go',
    session: {
      usedPercent: 25,
      remainingPercent: 75,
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
  }

  const mixedDiag = {
    checkedAt: nowMs,
    accountQuotas: {
      fetchState: 'ok' as const,
      hiddenUnconfiguredCount: 0,
      checkedAt: nowMs,
      providers: [codexExhausted, agyMixed, claudeOkNoBreakdown, openCodeGoOk]
    },
    hermesAccounts: [
      { label: 'acct #1', provider: 'google-ai-ultra', status: 'ok' as const, active: true }
    ],
    hermesPoolSummary: '1/1 OK',
    hermesQuotaSummary: '85% left'
  }

  // 1) Header summary: Codex exhausted while Antigravity/others remain available
  const headerEn = computeHeaderQuotaSummary(mixedDiag, 'en', nowMs)
  assert.ok(headerEn)
  assert.equal(headerEn.tone, 'danger')
  assert.equal(headerEn.exhaustedCount, 1)
  assert.equal(headerEn.label, '● Codex Exhausted · Others OK')

  const headerZh = computeHeaderQuotaSummary(mixedDiag, 'zh', nowMs)
  assert.ok(headerZh)
  assert.equal(headerZh.tone, 'danger')
  assert.equal(headerZh.exhaustedCount, 1)
  assert.equal(headerZh.label, '● Codex 耗尽 · 其余可用')

  // 2) Multiple exhausted + others available
  const headerMultiWithOthersEn = computeHeaderQuotaSummary(
    {
      ...mixedDiag,
      accountQuotas: {
        ...mixedDiag.accountQuotas,
        providers: [
          codexExhausted,
          { ...claudeOkNoBreakdown, status: 'rate_limited' },
          agyMixed
        ]
      },
      hermesAccounts: [],
      hermesQuotaSummary: null
    },
    'en',
    nowMs
  )
  assert.equal(headerMultiWithOthersEn?.label, '● 2 Exhausted · Others OK')
  const headerMultiWithOthersZh = computeHeaderQuotaSummary(
    {
      ...mixedDiag,
      accountQuotas: {
        ...mixedDiag.accountQuotas,
        providers: [
          codexExhausted,
          { ...claudeOkNoBreakdown, status: 'rate_limited' },
          agyMixed
        ]
      },
      hermesAccounts: [],
      hermesQuotaSummary: null
    },
    'zh',
    nowMs
  )
  assert.equal(headerMultiWithOthersZh?.label, '● 2 项耗尽 · 其余可用')

  // 3) All providers exhausted: single vs multiple
  const onlyCodexDiag = {
    checkedAt: nowMs,
    accountQuotas: {
      fetchState: 'ok' as const,
      hiddenUnconfiguredCount: 0,
      checkedAt: nowMs,
      providers: [codexExhausted]
    },
    hermesAccounts: [],
    hermesPoolSummary: null,
    hermesQuotaSummary: null
  }
  assert.equal(computeHeaderQuotaSummary(onlyCodexDiag, 'en', nowMs)?.label, '● Codex Exhausted')
  assert.equal(computeHeaderQuotaSummary(onlyCodexDiag, 'zh', nowMs)?.label, '● Codex 已耗尽')

  const allTwoExhaustedDiag = {
    checkedAt: nowMs,
    accountQuotas: {
      fetchState: 'ok' as const,
      hiddenUnconfiguredCount: 0,
      checkedAt: nowMs,
      providers: [codexExhausted, { ...claudeOkNoBreakdown, status: 'rate_limited' }]
    },
    hermesAccounts: [],
    hermesPoolSummary: null,
    hermesQuotaSummary: null
  }
  assert.equal(
    computeHeaderQuotaSummary(allTwoExhaustedDiag, 'en', nowMs)?.label,
    '● All 2 Exhausted'
  )
  assert.equal(
    computeHeaderQuotaSummary(allTwoExhaustedDiag, 'zh', nowMs)?.label,
    '● 2 项全部耗尽'
  )

  // 4) Per-model quota isolation via evaluateConfiguredModelQuota
  assert.deepEqual(evaluateConfiguredModelQuota('codex/gpt-5', mixedDiag, 'en'), {
    label: 'Exhausted',
    tone: 'danger',
    isExhausted: true,
    remainingPercent: 0
  })
  assert.deepEqual(evaluateConfiguredModelQuota('codex/gpt-5', mixedDiag, 'zh'), {
    label: '已耗尽',
    tone: 'danger',
    isExhausted: true,
    remainingPercent: 0
  })

  // Antigravity Gemini stays green 56% left despite Codex & Antigravity Claude/GPT exhaustion
  assert.deepEqual(evaluateConfiguredModelQuota('antigravity/gemini-2.5-pro', mixedDiag, 'en'), {
    label: '56% left',
    tone: 'success',
    isExhausted: false,
    remainingPercent: 56
  })
  assert.deepEqual(evaluateConfiguredModelQuota('antigravity/gemini-2.5-pro', mixedDiag, 'zh'), {
    label: '余 56%',
    tone: 'success',
    isExhausted: false,
    remainingPercent: 56
  })

  // Antigravity Claude/GPT matches its exhausted bucket
  assert.deepEqual(evaluateConfiguredModelQuota('antigravity/claude-opus-4', mixedDiag, 'en'), {
    label: 'Exhausted',
    tone: 'danger',
    isExhausted: true,
    remainingPercent: 0
  })

  // OpenCode relay models NEVER inherit Codex/Antigravity exhaustion
  assert.equal(evaluateConfiguredModelQuota('opencode/provider-alpha/glm-5', mixedDiag, 'en'), null)
  assert.equal(evaluateConfiguredModelQuota('opencode/relay-beta/gpt-5', mixedDiag, 'en'), null)

  // OpenCode Go maps strictly to opencode-go provider
  assert.deepEqual(evaluateConfiguredModelQuota('opencode/opencode-go/model-x', mixedDiag, 'en'), {
    label: '75% left',
    tone: 'success',
    isExhausted: false,
    remainingPercent: 75
  })

  // Claude signed-in with no breakdown -> Available / 可用
  assert.deepEqual(evaluateConfiguredModelQuota('claude/claude-opus-4', mixedDiag, 'en'), {
    label: 'Available',
    tone: 'success',
    isExhausted: false,
    remainingPercent: null
  })
  assert.deepEqual(evaluateConfiguredModelQuota('claude/claude-opus-4', mixedDiag, 'zh'), {
    label: '可用',
    tone: 'success',
    isExhausted: false,
    remainingPercent: null
  })

  // Hermes google-ai-ultra uses Hermes pool; other hermes relays return null
  assert.deepEqual(
    evaluateConfiguredModelQuota('hermes/google-ai-ultra/gemini-pro', mixedDiag, 'en'),
    {
      label: '85% left',
      tone: 'success',
      isExhausted: false,
      remainingPercent: 85
    }
  )
  assert.equal(evaluateConfiguredModelQuota('hermes/provider-alpha/glm-5', mixedDiag, 'en'), null)

  // Unavailable provider returns null cleanly
  assert.equal(
    evaluateConfiguredModelQuota(
      'codex/gpt-5',
      {
        ...mixedDiag,
        accountQuotas: {
          ...mixedDiag.accountQuotas,
          providers: [{ ...codexExhausted, status: 'unavailable' }]
        }
      },
      'en'
    ),
    null
  )
})
