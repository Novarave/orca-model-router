// Single-flight TTL cache primitive and Orca CLI model discovery for novarave.model-router (v1.0.0).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  BUILTIN_MODEL_OPTIONS,
  VALID_EFFORT_SET,
  inferModelFamily,
  inferOpenCodeNativeEfforts,
  isOpenCodeModel,
  shortModelLabel,
  validateModelId,
  type EffortLevel,
  type ModelOption
} from '../types'
import { isAutomatedTestRuntime, isPluginCheckEnvironment, isRecord } from './fs-safe'

const execFileAsync = promisify(execFile)

export const MAX_DISCOVERED_MODELS = 200
export const CLI_MODELS_CACHE_TTL_MS = 60_000

const CLI_MODELS_TIMEOUT_MS = 2000
const CLI_AGENT_RE = /^[A-Za-z0-9._-]{1,40}$/
const OPENCODE_NOISE_MODEL_RE = /^opencode\/(?:big-pickle|.*-free)$/i

export interface SingleFlightCache<T> {
  get: (options?: { forceRefresh?: boolean; now?: number }) => Promise<T>
  peek: (now?: number) => { value: T; fetchedAt: number; fresh: boolean } | null
  clear: () => void
}

/**
 * Coalesces concurrent `get()` calls into a single in-flight loader invocation,
 * enforces TTL freshness, handles synchronous loader throws cleanly, and increments
 * a monotonic `seq` on every `clear()` / `forceRefresh` so stale completions never win.
 */
export function createSingleFlightCache<T>(
  loader: () => Promise<T>,
  ttlMs: number,
  isCacheable: (value: T) => boolean = () => true
): SingleFlightCache<T> {
  let entry: { fetchedAt: number; value: T } | null = null
  let inFlight: { seq: number; promise: Promise<T> } | null = null
  let seq = 0

  return {
    peek(now = Date.now()) {
      if (entry === null) {
        return null
      }
      return {
        value: entry.value,
        fetchedAt: entry.fetchedAt,
        fresh: now - entry.fetchedAt < ttlMs
      }
    },

    clear() {
      seq += 1
      entry = null
      inFlight = null
    },

    get(options?: { forceRefresh?: boolean; now?: number }): Promise<T> {
      const forceRefresh = options?.forceRefresh === true
      const now = options?.now ?? Date.now()

      if (!forceRefresh) {
        if (entry !== null && now - entry.fetchedAt < ttlMs) {
          return Promise.resolve(entry.value)
        }
        if (inFlight !== null) {
          return inFlight.promise
        }
      }

      const reqSeq = ++seq
      let loaderPromise: Promise<T>
      try {
        loaderPromise = Promise.resolve(loader())
      } catch (syncError) {
        if (reqSeq === seq) {
          entry = null
        }
        if (inFlight?.seq === reqSeq) {
          inFlight = null
        }
        return Promise.reject(syncError)
      }

      const promise = loaderPromise.then(
        (value) => {
          if (reqSeq === seq) {
            if (isCacheable(value)) {
              entry = { fetchedAt: now, value }
            } else {
              entry = null
            }
          }
          if (inFlight?.seq === reqSeq) {
            inFlight = null
          }
          return value
        },
        (error) => {
          if (reqSeq === seq) {
            entry = null
          }
          if (inFlight?.seq === reqSeq) {
            inFlight = null
          }
          throw error
        }
      )

      inFlight = { seq: reqSeq, promise }
      return promise
    }
  }
}

let customCliModelsRunnerForTest: (() => Promise<string>) | null = null
let cachedOrcaCliBinary: { envKey: string; resolved: string } | null = null

export function findOrcaCliBinary(): string {
  const envKey = process.env.ORCA_CLI_COMMAND?.trim() ?? ''
  if (cachedOrcaCliBinary !== null && cachedOrcaCliBinary.envKey === envKey) {
    return cachedOrcaCliBinary.resolved
  }
  if (envKey) {
    cachedOrcaCliBinary = { envKey, resolved: envKey }
    return envKey
  }

  const candidates: string[] = []
  const appMatch = process.execPath.match(/^(.*?\.app)\/Contents\//)
  if (appMatch?.[1]) {
    candidates.push(path.join(appMatch[1], 'Contents', 'Resources', 'bin', 'orca'))
  }
  candidates.push(
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    path.join(os.homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  )

  let resolved = 'orca'
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      resolved = candidate
      break
    }
  }
  cachedOrcaCliBinary = { envKey, resolved }
  return resolved
}

export function shouldSkipCliDiscovery(options?: { skipCliDiscovery?: boolean }): boolean {
  if (options?.skipCliDiscovery === true) return true
  if (isPluginCheckEnvironment()) return true
  if (customCliModelsRunnerForTest !== null) return false
  const skipEnv = process.env.ORCA_MODEL_ROUTER_SKIP_CLI?.trim().toLowerCase()
  if (skipEnv === '1' || skipEnv === 'true') return true
  if (isAutomatedTestRuntime()) return true
  return false
}

function parseSupportedEfforts(
  rawEfforts: unknown
): readonly Exclude<EffortLevel, 'default'>[] | undefined {
  if (!Array.isArray(rawEfforts)) {
    return undefined
  }
  const seen = new Set<string>()
  const out: Exclude<EffortLevel, 'default'>[] = []
  for (const item of rawEfforts) {
    const val =
      typeof item === 'string'
        ? item.trim()
        : isRecord(item) && typeof item.value === 'string'
          ? item.value.trim()
          : ''
    if (!val || val === 'default' || !VALID_EFFORT_SET.has(val) || seen.has(val)) {
      continue
    }
    seen.add(val)
    out.push(val as Exclude<EffortLevel, 'default'>)
  }
  return out
}

function modelProviderRank(value: string): number {
  const lower = value.toLowerCase()
  if (lower.startsWith('antigravity/')) return 1
  if (lower.startsWith('codex/')) return 2
  if (lower.startsWith('claude/')) return 3
  if (lower.startsWith('opencode/') || lower.startsWith('opencode2/')) return 4
  if (lower.startsWith('hermes/')) return 5
  return 6
}

export function sortModelOptions(options: readonly ModelOption[]): ModelOption[] {
  return [...options].sort((a, b) => {
    const rankA = modelProviderRank(a.value)
    const rankB = modelProviderRank(b.value)
    if (rankA !== rankB) {
      return rankA - rankB
    }
    return a.value.localeCompare(b.value, 'en')
  })
}

export function parseOrcaAgentModelsOutput(stdout: string): ModelOption[] {
  const trimmed = stdout.trim()
  if (!trimmed) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }

  let groups: unknown[]
  if (Array.isArray(parsed)) {
    groups = parsed
  } else if (isRecord(parsed) && parsed.ok === true && Array.isArray(parsed.result)) {
    groups = parsed.result
  } else {
    return []
  }

  const seen = new Set<string>()
  const discovered: ModelOption[] = []

  for (const group of groups) {
    if (!isRecord(group) || typeof group.agent !== 'string' || !Array.isArray(group.models)) {
      continue
    }
    const agent = group.agent.trim()
    if (!agent || agent !== group.agent || !CLI_AGENT_RE.test(agent)) {
      continue
    }
    for (const model of group.models) {
      if (!isRecord(model) || typeof model.id !== 'string') {
        continue
      }
      const modelId = model.id
      if (!validateModelId(modelId).ok) {
        continue
      }
      if (
        (agent.toLowerCase() === 'opencode' || agent.toLowerCase() === 'opencode2') &&
        OPENCODE_NOISE_MODEL_RE.test(modelId)
      ) {
        continue
      }
      const value = `${agent}/${modelId}`
      if (!validateModelId(value).ok || seen.has(value)) {
        continue
      }
      seen.add(value)
      const parsedEfforts = parseSupportedEfforts(model.efforts)
      const supportedEfforts = isOpenCodeModel(value)
        ? parsedEfforts !== undefined && parsedEfforts.length > 0
          ? parsedEfforts
          : inferOpenCodeNativeEfforts(value)
        : parsedEfforts
      const option: ModelOption = {
        value,
        label: `${agent} / ${modelId}`,
        family: inferModelFamily(value),
        shortName: shortModelLabel(value)
      }
      if (supportedEfforts !== undefined) {
        option.supportedEfforts = supportedEfforts
      }
      discovered.push(option)
    }
  }

  return sortModelOptions(discovered).slice(0, MAX_DISCOVERED_MODELS)
}

export function mergeKnownModelsWithCli(
  cliModels?: readonly ModelOption[]
): readonly ModelOption[] {
  if (!cliModels || cliModels.length === 0) {
    return BUILTIN_MODEL_OPTIONS
  }
  const byValue = new Map<string, ModelOption>()
  for (const builtin of BUILTIN_MODEL_OPTIONS) {
    byValue.set(builtin.value, { ...builtin })
  }
  for (const item of cliModels) {
    const existing = byValue.get(item.value)
    if (existing) {
      if (
        item.supportedEfforts !== undefined &&
        (!isOpenCodeModel(item.value) || item.supportedEfforts.length > 0)
      ) {
        byValue.set(item.value, { ...existing, supportedEfforts: item.supportedEfforts })
      }
    } else {
      byValue.set(item.value, item)
    }
  }
  return Array.from(byValue.values())
}

const cliModelsCache = createSingleFlightCache<ModelOption[]>(
  async () => {
    try {
      let stdout: string
      if (customCliModelsRunnerForTest !== null) {
        stdout = await customCliModelsRunnerForTest()
      } else {
        const orcaBin = findOrcaCliBinary()
        const result = await execFileAsync(orcaBin, ['agent', 'models', '--json'], {
          timeout: CLI_MODELS_TIMEOUT_MS,
          maxBuffer: 1024 * 1024
        })
        stdout = result.stdout
      }
      return parseOrcaAgentModelsOutput(stdout)
    } catch {
      return []
    }
  },
  CLI_MODELS_CACHE_TTL_MS,
  (models) => models.length > 0
)

export function clearCliModelsOnlyCache(): void {
  cachedOrcaCliBinary = null
  cliModelsCache.clear()
}

export function setCliModelsRunnerForTest(runner: (() => Promise<string>) | null): void {
  customCliModelsRunnerForTest = runner
  cliModelsCache.clear()
}

export function peekCliModelsCache(
  now = Date.now()
): { value: ModelOption[]; fetchedAt: number; fresh: boolean } | null {
  return cliModelsCache.peek(now)
}

export function getKnownModelsSnapshot(now = Date.now()): readonly ModelOption[] {
  const cached = cliModelsCache.peek(now)
  if (!cached || !cached.fresh || cached.value.length === 0) {
    return BUILTIN_MODEL_OPTIONS
  }
  return mergeKnownModelsWithCli(cached.value)
}

export async function discoverCliModelsSnapshot(options?: {
  forceRefresh?: boolean
  skipCliDiscovery?: boolean
  now?: number
}): Promise<readonly ModelOption[]> {
  if (shouldSkipCliDiscovery(options)) {
    return []
  }
  return cliModelsCache.get({
    forceRefresh: options?.forceRefresh,
    now: options?.now
  })
}
