// On-demand, zero-PII Hermes config.yaml model discovery and generic optional auth health probes
// for novarave.model-router (v1.0.0). Spawns ZERO subprocesses when Hermes is not present or configured.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_LOCALE,
  anyStageUsesHermes,
  inferHermesNativeEfforts,
  inferModelFamily,
  pickText,
  shortModelLabel,
  validateModelId,
  type HermesAccountHealth,
  type HermesReasonCode,
  type ModelOption,
  type RoutingConfig,
  type UiLocale
} from '../types'
import {
  MAX_READ_FILE_BYTES,
  decodeUtf8Strict,
  inspectManagedFilePath,
  isAutomatedTestRuntime,
  isNodeErrno,
  isPluginCheckEnvironment,
  isRecord,
  resolveHomeDir,
  resolvePaths,
  sha256Hex,
  type RouterPaths
} from './fs-safe'
import {
  MAX_DISCOVERED_MODELS,
  createSingleFlightCache,
  peekCliModelsCache,
  sortModelOptions
} from './probes-cli'

const execFileAsync = promisify(execFile)

export const MAX_HERMES_ACCOUNTS = 20
export const HERMES_CLI_CACHE_TTL_MS = 60_000

const HERMES_CLI_TIMEOUT_MS = 2500
const CLI_AGENT_RE = /^[A-Za-z0-9._-]{1,40}$/
const NON_CHAT_MODEL_RE =
  /image|video|kling|sdxl|flux|midjourney|tts|whisper|embedding/i
const RE_SIGN_IN_HINT_RE = /^~\d+[dhms]$/
const RECOVER_HINT_RE = /^~\d+[dhm]$/
const EMAIL_TOKEN_RE = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/
const YAML_BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-]\d*|\d+[+-]?)?(?:\s+#.*)?$/
const YAML_NODE_PROPS_PREFIX_RE = /^(?:(?:&[^\s,[\]{}]+|!(?:<[^>]+>|[^\s,[\]{}]*))\s+)+/

export type HermesCliRunner = (
  args: readonly string[],
  options: { timeout: number }
) => Promise<{ stdout: string; stderr?: string }>

export type HermesAuthDigestResult =
  | { kind: 'ok'; digest: string }
  | { kind: 'missing' }
  | { kind: 'transient_error' }

export interface HermesHealthResult {
  accounts: HermesAccountHealth[]
  truncated: boolean
  quotaSummary: string | null
}

interface ParsedHermesAuthEntry {
  provider: string
  id: string | null
  emailHash: string | null
  status: HermesAccountHealth['status']
  reason: HermesReasonCode
  recoverHint?: string
  expiresAtMs: number | null
}

interface ParsedHermesCliRow {
  provider: string
  idPrefix: string | null
  emailHash: string | null
  active: boolean
  status: HermesAccountHealth['status']
  reason: HermesReasonCode
  explicitFailure: boolean
  reSignInHint?: string
}

interface CachedHermesCliProbe {
  cliRows: ParsedHermesCliRow[]
  truncated: boolean
  fromCli: boolean
}

let customHermesCliRunnerForTest: HermesCliRunner | null = null

export function hasHermesEnvironment(
  paths: RouterPaths,
  config?: RoutingConfig
): boolean {
  if (customHermesCliRunnerForTest !== null) {
    return true
  }
  if (config && anyStageUsesHermes(config.stages)) {
    return true
  }
  if (inspectManagedFilePath(paths.hermesConfigPath).kind === 'file') {
    return true
  }
  if (inspectManagedFilePath(paths.hermesAuthPath).kind === 'file') {
    return true
  }
  return false
}

function parseResetAtMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed)
      if (Number.isFinite(num) && num > 0) {
        return num < 1e11 ? num * 1000 : num
      }
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return null
}

/** Derive a safe relative cooldown recovery hint (strictly matching /^~\d+[dhm]$/). Never returns raw timestamps. */
export function formatRecoverHint(resetAtMs: number, now: number): string | undefined {
  const deltaMs = resetAtMs - now
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
    return undefined
  }
  const MINUTE_MS = 60_000
  const HOUR_MS = 60 * MINUTE_MS
  const DAY_MS = 24 * HOUR_MS
  let hint: string
  if (deltaMs >= DAY_MS) {
    hint = `~${Math.round(deltaMs / DAY_MS)}d`
  } else if (deltaMs >= HOUR_MS) {
    hint = `~${Math.round(deltaMs / HOUR_MS)}h`
  } else {
    const mins = Math.max(1, Math.ceil(deltaMs / MINUTE_MS))
    hint = `~${mins}m`
  }
  return RECOVER_HINT_RE.test(hint) ? hint : undefined
}

function classifyHermesAccount(
  rawStatus: string,
  rawReason: string
): { status: HermesAccountHealth['status']; reason: HermesReasonCode } {
  if (rawReason.length > 0) {
    const isQuotaReason =
      rawReason.includes('quota') ||
      rawReason.includes('rate_limit') ||
      rawReason.includes('ratelimit') ||
      rawReason.includes('resource_exhausted') ||
      rawReason.includes('429') ||
      rawReason.includes('limit')

    if (isQuotaReason) {
      return {
        status: rawStatus === 'ok' ? 'ok' : 'rate_limited',
        reason: 'rate_limited'
      }
    }

    const isExpiredReason =
      rawReason.includes('invalid_grant') ||
      rawReason.includes('expired') ||
      rawReason.includes('revoked') ||
      rawReason.includes('unauthenticated') ||
      rawReason.includes('unauthorized') ||
      rawReason.includes('login') ||
      rawReason.includes('401')

    if (isExpiredReason) {
      return { status: 'expired', reason: 'expired' }
    }

    return { status: 'expired', reason: 'auth_error' }
  }

  if (rawStatus === 'ok') {
    return { status: 'ok', reason: 'ok' }
  }
  if (rawStatus === 'rate_limited' || rawStatus === 'quota_exceeded') {
    return { status: 'rate_limited', reason: 'rate_limited' }
  }
  if (
    rawStatus === 'dead' ||
    rawStatus === 'expired' ||
    rawStatus === 'revoked' ||
    rawStatus === 'disabled'
  ) {
    return { status: 'expired', reason: 'expired' }
  }
  if (
    rawStatus === 'error' ||
    rawStatus === 'failed' ||
    rawStatus.includes('err') ||
    rawStatus.includes('dead')
  ) {
    return { status: 'expired', reason: 'auth_error' }
  }
  return { status: 'unknown', reason: 'unknown' }
}

function extractTransientEmailHash(line: string): string | null {
  const match = EMAIL_TOKEN_RE.exec(line)
  if (!match?.[1]) {
    return null
  }
  return sha256Hex(Buffer.from(match[1].toLowerCase(), 'utf8'))
}

function extractTransientIdPrefix(line: string): string | null {
  const match = /\bid\s*=\s*([A-Za-z0-9._:-]+)/i.exec(line)
  const val = match?.[1]?.trim()
  return val ? val.toLowerCase() : null
}

function extractAuthEntryEmailHash(item: Record<string, unknown>): string | null {
  for (const key of ['email', 'account_email', 'user_email', 'label', 'account']) {
    const val = item[key]
    if (typeof val === 'string') {
      const hash = extractTransientEmailHash(val)
      if (hash) return hash
    }
  }
  return null
}

function parseHermesAuthEntriesFromRecord(
  parsed: Record<string, unknown>,
  now = Date.now(),
  maxEntries = MAX_HERMES_ACCOUNTS
): { entries: ParsedHermesAuthEntry[]; truncated: boolean } {
  if (!isRecord(parsed.credential_pool)) {
    return { entries: [], truncated: false }
  }

  const entries: ParsedHermesAuthEntry[] = []
  let truncated = false

  for (const [rawProvider, pool] of Object.entries(parsed.credential_pool)) {
    const provider = rawProvider.trim()
    if (!provider || !CLI_AGENT_RE.test(provider)) continue

    const rawItems: Array<{ keyHint: string | null; item: unknown }> = Array.isArray(pool)
      ? pool.map((item) => ({ keyHint: null, item }))
      : isRecord(pool)
        ? Object.entries(pool).map(([key, item]) => ({ keyHint: key, item }))
        : []

    for (const { keyHint, item } of rawItems) {
      if (!isRecord(item)) continue
      if (entries.length >= maxEntries) {
        truncated = true
        break
      }
      // STRICT SECURITY: NEVER copy raw label/email/id/tokens/reset_at into output.
      const rawId =
        typeof item.id === 'string' && item.id.trim().length > 0
          ? item.id.trim().toLowerCase()
          : keyHint && keyHint.trim().length > 0
            ? keyHint.trim().toLowerCase()
            : null
      const emailHash = extractAuthEntryEmailHash(item)
      const rawStatus =
        item.revoked === true
          ? 'revoked'
          : item.disabled === true
            ? 'disabled'
            : typeof item.last_status === 'string' && item.last_status.trim().length > 0
              ? item.last_status.trim().toLowerCase()
              : typeof item.status === 'string'
                ? item.status.trim().toLowerCase()
                : ''
      const rawReason =
        typeof item.last_error_reason === 'string' && item.last_error_reason.trim().length > 0
          ? item.last_error_reason.trim().toLowerCase()
          : typeof item.last_error === 'string'
            ? item.last_error.trim().toLowerCase()
            : ''
      const expiresAtMs =
        typeof item.expires_at_ms === 'number' && Number.isFinite(item.expires_at_ms)
          ? item.expires_at_ms
          : null
      const resetAtMs = parseResetAtMs(item.last_error_reset_at)

      let classified = classifyHermesAccount(rawStatus, rawReason)
      let recoverHint: string | undefined
      if (classified.status === 'rate_limited' && resetAtMs !== null) {
        if (resetAtMs <= now) {
          classified = { status: 'ok', reason: 'ok' }
        } else {
          recoverHint = formatRecoverHint(resetAtMs, now)
        }
      }

      entries.push({
        provider,
        id: rawId,
        emailHash,
        status: classified.status,
        reason: classified.reason,
        ...(recoverHint ? { recoverHint } : {}),
        expiresAtMs
      })
    }
    if (truncated) break
  }

  return { entries, truncated }
}

function readHermesAuthEntriesInternal(
  hermesAuthPath: string,
  now = Date.now(),
  maxEntries = MAX_HERMES_ACCOUNTS
): { entries: ParsedHermesAuthEntry[]; truncated: boolean } {
  try {
    const identity = inspectManagedFilePath(hermesAuthPath)
    if (identity.kind !== 'file' || identity.size > MAX_READ_FILE_BYTES) {
      return { entries: [], truncated: false }
    }
    const rawBuffer = fs.readFileSync(identity.realPath)
    const decoded = decodeUtf8Strict(rawBuffer)
    if (!decoded.ok) {
      return { entries: [], truncated: false }
    }
    const parsed: unknown = JSON.parse(decoded.text)
    if (!isRecord(parsed)) {
      return { entries: [], truncated: false }
    }
    return parseHermesAuthEntriesFromRecord(parsed, now, maxEntries)
  } catch {
    return { entries: [], truncated: false }
  }
}

function readHermesAuthHealthWithMeta(
  hermesAuthPath: string,
  now = Date.now()
): { accounts: HermesAccountHealth[]; truncated: boolean } {
  const { entries, truncated } = readHermesAuthEntriesInternal(
    hermesAuthPath,
    now,
    MAX_HERMES_ACCOUNTS
  )
  const accounts: HermesAccountHealth[] = entries.map((entry, idx) => ({
    label: `#${idx + 1}`,
    provider: entry.provider,
    status: entry.status,
    reason: entry.reason,
    ...(entry.recoverHint ? { recoverHint: entry.recoverHint } : {})
  }))
  return { accounts, truncated }
}

/**
 * Stable sanitized auth.json digest for external file watcher:
 * zero PII, zero tokens, zero raw timestamps.
 */
export function readHermesAuthDigest(
  hermesAuthPath: string,
  now = Date.now()
): HermesAuthDigestResult {
  const identity = inspectManagedFilePath(hermesAuthPath)
  if (identity.kind === 'missing') {
    return { kind: 'missing' }
  }
  if (identity.kind !== 'file' || identity.size > MAX_READ_FILE_BYTES) {
    return { kind: 'transient_error' }
  }

  let rawBuffer: Buffer
  try {
    rawBuffer = fs.readFileSync(identity.realPath)
  } catch (error) {
    if (isNodeErrno(error, 'ENOENT')) {
      return { kind: 'missing' }
    }
    return { kind: 'transient_error' }
  }

  const decoded = decodeUtf8Strict(rawBuffer)
  if (!decoded.ok) {
    return { kind: 'transient_error' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(decoded.text)
  } catch {
    return { kind: 'transient_error' }
  }
  if (!isRecord(parsed)) {
    return { kind: 'transient_error' }
  }

  const { entries } = parseHermesAuthEntriesFromRecord(parsed, now, Infinity)
  const tuples = entries.map((entry, idx) => {
    const idKey = `${entry.provider}:${entry.id ?? String(idx)}`
    const idHash = sha256Hex(Buffer.from(idKey, 'utf8'))
    const recoverHintBucket = entry.recoverHint ?? ''
    return `${idHash}|${entry.status}|${entry.reason}|${recoverHintBucket}`
  })
  tuples.sort()

  return {
    kind: 'ok',
    digest: sha256Hex(Buffer.from(tuples.join('\n'), 'utf8'))
  }
}

export function formatHermesPoolSummary(
  accounts: readonly HermesAccountHealth[],
  locale: UiLocale = DEFAULT_LOCALE
): string | null {
  if (accounts.length === 0) {
    return null
  }
  const okCount = accounts.filter((account) => account.status === 'ok').length
  const total = accounts.length
  if (okCount === total) {
    return pickText(locale, `${okCount}/${total} OK`, `${okCount}/${total} 可用`)
  }
  if (okCount > 0) {
    return pickText(locale, `${okCount}/${total} OK (Degraded)`, `${okCount}/${total} 可用（已降级）`)
  }
  return pickText(locale, `0/${total} Available`, `0/${total} 可用`)
}

function stripIdentifiersForClassification(line: string): string {
  return line
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, ' ')
    .replace(/\bsub\s*:\s*[^,)\s]+/gi, ' ')
    .replace(/\bid\s*=\s*[^\s,)]+/gi, ' ')
    .replace(/\bpriority\s*=\s*\d+/gi, ' ')
    .replace(/re-sign\s+in\s+~\d+[dhms]\b/gi, ' ')
}

function classifyExplicitHermesFailure(
  sanitizedLower: string
): { status: HermesAccountHealth['status']; reason: HermesReasonCode } | null {
  if (/rate[_ -]?limit|cooldown|exhausted|quota|\b429\b/.test(sanitizedLower)) {
    return { status: 'rate_limited', reason: 'rate_limited' }
  }
  if (
    /signed\s+out|not\s+signed\s+in|invalid_grant|\bexpired\b|\brevoked\b|\bdead\b|unauthenticated|\b401\b/.test(
      sanitizedLower
    )
  ) {
    return { status: 'expired', reason: 'expired' }
  }
  if (/\berror\b|\bfailed\b|auth[_ -]?fail/.test(sanitizedLower)) {
    return { status: 'expired', reason: 'auth_error' }
  }
  return null
}

function extractSafeReSignInHint(line: string): string | undefined {
  const match = /re-sign\s+in\s+(~\d+[dhms])\b/i.exec(line)
  const hint = match?.[1]?.trim()
  if (hint && RE_SIGN_IN_HINT_RE.test(hint)) {
    return hint
  }
  return undefined
}

function parseGenericHermesAuthList(stdout: string): { rows: ParsedHermesCliRow[]; truncated: boolean } {
  const rows: ParsedHermesCliRow[] = []
  let currentProvider: string | null = null
  let truncated = false

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    if (!/^\s/.test(rawLine)) {
      const headerToken = rawLine.trim().split(/[\s:(]/)[0] ?? ''
      currentProvider = CLI_AGENT_RE.test(headerToken) ? headerToken : null
      continue
    }
    if (!currentProvider) continue
    const trimmed = rawLine.trim()
    if (!/^#\d+\b/.test(trimmed) && !/^[-*•]\s+/.test(trimmed)) {
      continue
    }
    if (rows.length >= MAX_HERMES_ACCOUNTS) {
      truncated = true
      break
    }
    const idPrefix = extractTransientIdPrefix(trimmed)
    const emailHash = extractTransientEmailHash(trimmed)
    const active = trimmed.includes('[active]') || trimmed.includes('←')
    const reSignInHint = extractSafeReSignInHint(trimmed)
    const sanitizedLower = stripIdentifiersForClassification(trimmed).toLowerCase()
    const explicit = classifyExplicitHermesFailure(sanitizedLower)
    rows.push({
      provider: currentProvider,
      idPrefix,
      emailHash,
      active,
      status: explicit ? explicit.status : 'ok',
      reason: explicit ? explicit.reason : 'ok',
      explicitFailure: explicit !== null,
      reSignInHint
    })
  }

  return { rows, truncated }
}

function mergeCliRowsWithAuthJson(
  cliRows: readonly ParsedHermesCliRow[],
  hermesAuthPath: string,
  now: number
): HermesAccountHealth[] {
  const { entries: authEntries } = readHermesAuthEntriesInternal(hermesAuthPath, now, Infinity)

  return cliRows.slice(0, MAX_HERMES_ACCOUNTS).map((row, idx) => {
    let status = row.status
    let reason = row.reason
    let recoverHint: string | undefined

    const matched = authEntries.find(
      (entry) =>
        entry.provider === row.provider &&
        ((row.idPrefix && entry.id && entry.id.startsWith(row.idPrefix)) ||
          (row.emailHash && entry.emailHash === row.emailHash))
    )

    if (matched) {
      if (row.explicitFailure) {
        if (row.status === 'rate_limited' && matched.status === 'rate_limited' && matched.recoverHint) {
          recoverHint = matched.recoverHint
        }
      } else if (matched.status === 'rate_limited' || matched.status === 'expired') {
        status = matched.status
        reason = matched.reason
        recoverHint = matched.recoverHint
      }
    }

    const out: HermesAccountHealth = {
      label: `#${idx + 1}`,
      provider: row.provider,
      status,
      reason
    }
    if (row.active) out.active = true
    if (row.reSignInHint) out.reSignInHint = row.reSignInHint
    if (recoverHint) out.recoverHint = recoverHint
    return out
  })
}

function shouldSkipHermesCli(options?: { skipCliDiscovery?: boolean }): boolean {
  if (options?.skipCliDiscovery === true) return true
  if (isPluginCheckEnvironment()) return true
  if (customHermesCliRunnerForTest !== null) return false
  const skipEnv = process.env.ORCA_MODEL_ROUTER_SKIP_CLI?.trim().toLowerCase()
  if (skipEnv === '1' || skipEnv === 'true') return true
  if (isAutomatedTestRuntime()) return true
  return false
}

let cachedHermesCliBinary: { envKey: string; resolved: string | null } | null = null

function findHermesCliBinary(): string | null {
  const envBin = process.env.HERMES_BIN?.trim() ?? ''
  const pathEnv = process.env.PATH ?? ''
  const envKey = `${process.env.HERMES_BIN ?? ''}|${pathEnv}|${resolveHomeDir()}`
  if (cachedHermesCliBinary !== null && cachedHermesCliBinary.envKey === envKey) {
    return cachedHermesCliBinary.resolved
  }

  let resolved: string | null = null
  if (envBin) {
    try {
      if (fs.existsSync(envBin)) {
        resolved = envBin
      }
    } catch {
      // ignore inaccessible HERMES_BIN path
    }
  }
  if (resolved === null) {
    const dirs = pathEnv.split(path.delimiter).filter(Boolean)
    for (const dir of dirs) {
      const candidate = path.join(dir, 'hermes')
      try {
        if (fs.existsSync(candidate)) {
          resolved = candidate
          break
        }
      } catch {
        // ignore inaccessible PATH entries
      }
    }
  }
  if (resolved === null) {
    for (const fallback of ['/opt/homebrew/bin/hermes', '/usr/local/bin/hermes']) {
      try {
        if (fs.existsSync(fallback)) {
          resolved = fallback
          break
        }
      } catch {
        // ignore
      }
    }
  }
  cachedHermesCliBinary = { envKey, resolved }
  return resolved
}

async function runHermesCliCommand(
  args: readonly string[]
): Promise<{ ok: true; stdout: string } | { ok: false }> {
  try {
    if (customHermesCliRunnerForTest !== null) {
      const res = await customHermesCliRunnerForTest(args, { timeout: HERMES_CLI_TIMEOUT_MS })
      return { ok: true, stdout: res.stdout ?? '' }
    }
    const hermesBin = findHermesCliBinary()
    if (!hermesBin) {
      return { ok: false }
    }
    const res = await execFileAsync(hermesBin, [...args], {
      timeout: HERMES_CLI_TIMEOUT_MS,
      maxBuffer: 256 * 1024
    })
    return { ok: true, stdout: res.stdout ?? '' }
  } catch {
    return { ok: false }
  }
}

const hermesCliHealthCache = createSingleFlightCache<CachedHermesCliProbe>(
  async () => {
    const listRes = await runHermesCliCommand(['auth', 'list'])
    if (listRes.ok) {
      const parsed = parseGenericHermesAuthList(listRes.stdout)
      if (parsed.rows.length > 0) {
        return {
          cliRows: parsed.rows,
          truncated: parsed.truncated,
          fromCli: true
        }
      }
    }
    return {
      cliRows: [],
      truncated: false,
      fromCli: false
    }
  },
  HERMES_CLI_CACHE_TTL_MS,
  () => true
)

export function clearHermesHealthCache(): void {
  cachedHermesCliBinary = null
  hermesCliHealthCache.clear()
}

export function setHermesCliRunnerForTest(runner: HermesCliRunner | null): void {
  customHermesCliRunnerForTest = runner
  cachedHermesCliBinary = null
  hermesCliHealthCache.clear()
}

export function peekProbeFreshness(now = Date.now()): {
  cliModelsFresh: boolean
  hermesFresh: boolean
} {
  return {
    cliModelsFresh: peekCliModelsCache(now)?.fresh === true,
    hermesFresh: hermesCliHealthCache.peek(now)?.fresh === true
  }
}

export async function collectHermesHealth(
  paths: RouterPaths,
  options?: {
    config?: RoutingConfig
    skipCliDiscovery?: boolean
    forceRefresh?: boolean
    probeMode?: 'full' | 'cached_only' | 'hermes_cached_only'
    now?: number
  }
): Promise<HermesHealthResult> {
  if (!hasHermesEnvironment(paths, options?.config)) {
    return { accounts: [], truncated: false, quotaSummary: null }
  }

  const now = options?.now ?? Date.now()
  const probeMode = options?.probeMode ?? 'full'

  if (probeMode === 'cached_only' || probeMode === 'hermes_cached_only') {
    const cached = hermesCliHealthCache.peek(now)
    if (cached && cached.value.fromCli) {
      return {
        accounts: mergeCliRowsWithAuthJson(cached.value.cliRows, paths.hermesAuthPath, now),
        truncated: cached.value.truncated,
        quotaSummary: null
      }
    }
    const fallback = readHermesAuthHealthWithMeta(paths.hermesAuthPath, now)
    return {
      accounts: fallback.accounts,
      truncated: fallback.truncated,
      quotaSummary: null
    }
  }

  if (!shouldSkipHermesCli(options)) {
    const probe = await hermesCliHealthCache.get({
      forceRefresh: options?.forceRefresh,
      now
    })
    if (probe.fromCli) {
      return {
        accounts: mergeCliRowsWithAuthJson(probe.cliRows, paths.hermesAuthPath, now),
        truncated: probe.truncated,
        quotaSummary: null
      }
    }
    const fallback = readHermesAuthHealthWithMeta(paths.hermesAuthPath, now)
    return {
      accounts: fallback.accounts,
      truncated: fallback.truncated,
      quotaSummary: null
    }
  }

  const fallback = readHermesAuthHealthWithMeta(paths.hermesAuthPath, now)
  return {
    accounts: fallback.accounts,
    truncated: fallback.truncated,
    quotaSummary: null
  }
}

export async function refreshHermesHealth(options?: {
  config?: RoutingConfig
  forceRefresh?: boolean
  homeDir?: string
  now?: number
}): Promise<boolean> {
  const paths = resolvePaths(options?.homeDir)
  if (!hasHermesEnvironment(paths, options?.config)) {
    return false
  }
  const now = options?.now ?? Date.now()
  const before = await collectHermesHealth(paths, {
    config: options?.config,
    probeMode: 'hermes_cached_only',
    now
  })
  const after = await collectHermesHealth(paths, {
    config: options?.config,
    probeMode: 'full',
    forceRefresh: options?.forceRefresh ?? true,
    now
  })
  return JSON.stringify(before) !== JSON.stringify(after)
}

function stripYamlNodePropsPrefix(value: string): string {
  return value.trim().replace(YAML_NODE_PROPS_PREFIX_RE, '').trim()
}

function parseYamlMappingLine(trimmedLine: string): { key: string; value: string } | null {
  if (!trimmedLine || trimmedLine.startsWith('#')) return null
  const dq = /^"([^"]+)"\s*:(.*)$/.exec(trimmedLine)
  if (dq?.[1]) {
    return { key: dq[1], value: (dq[2] ?? '').trim() }
  }
  const sq = /^'([^']+)'\s*:(.*)$/.exec(trimmedLine)
  if (sq?.[1]) {
    return { key: sq[1], value: (sq[2] ?? '').trim() }
  }
  const uq = /^([^\s#,{}[\]]+):(?:\s+(.*)|\s*$|(?=[{\[])(.*)$)/.exec(trimmedLine)
  if (uq?.[1]) {
    return { key: uq[1], value: (uq[2] ?? uq[3] ?? '').trim() }
  }
  return null
}

function extractYamlMappingKey(trimmedLine: string): string | null {
  return parseYamlMappingLine(trimmedLine)?.key ?? null
}

function extractYamlListItemKey(trimmedLine: string): string | null {
  const m = /^-\s+(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(trimmedLine)
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? null
}

function isYamlBlockScalarLine(trimmedLine: string): boolean {
  const mapping = parseYamlMappingLine(trimmedLine)
  if (mapping) {
    return YAML_BLOCK_SCALAR_HEADER_RE.test(stripYamlNodePropsPrefix(mapping.value))
  }
  const listMatch = /^-\s+(.*)$/.exec(trimmedLine)
  if (listMatch?.[1]) {
    return YAML_BLOCK_SCALAR_HEADER_RE.test(stripYamlNodePropsPrefix(listMatch[1]))
  }
  return false
}

function parseInlineYamlFlowModelKeys(value: string): string[] {
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return []
  }

  const isFlowMap = trimmed.startsWith('{')
  const openChar = isFlowMap ? '{' : '['
  const closeChar = isFlowMap ? '}' : ']'

  let braceDepth = 0
  let bracketDepth = 0
  let quote: '"' | "'" | null = null
  let escaped = false
  let segmentStart = 1
  const rawSegments: string[] = []
  let closed = false

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (quote !== null) {
      if (quote === '"' && escaped) {
        escaped = false
        continue
      }
      if (quote === '"' && ch === '\\') {
        escaped = true
        continue
      }
      if (quote === "'" && ch === "'" && trimmed[i + 1] === "'") {
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
      }
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }

    if (ch === '{') {
      braceDepth += 1
      continue
    }
    if (ch === '}') {
      braceDepth -= 1
      if (isFlowMap && braceDepth === 0) {
        rawSegments.push(trimmed.slice(segmentStart, i))
        closed = true
        break
      }
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      continue
    }
    if (ch === ']') {
      bracketDepth -= 1
      if (!isFlowMap && bracketDepth === 0) {
        rawSegments.push(trimmed.slice(segmentStart, i))
        closed = true
        break
      }
      continue
    }

    if (
      ch === ',' &&
      ((isFlowMap && braceDepth === 1 && bracketDepth === 0) ||
        (!isFlowMap && bracketDepth === 1 && braceDepth === 0))
    ) {
      rawSegments.push(trimmed.slice(segmentStart, i))
      segmentStart = i + 1
    }
  }

  if (!closed && trimmed.startsWith(openChar) && !trimmed.includes(closeChar)) {
    return []
  }

  const keys: string[] = []
  for (const segment of rawSegments) {
    const item = segment.trim()
    if (!item) continue
    if (isFlowMap) {
      const key = extractYamlMappingKey(item)
      if (key) keys.push(key)
    } else {
      const dq = /^"([^"]+)"$/.exec(item)
      const sq = /^'([^']+)'$/.exec(item)
      const val = dq?.[1] ?? sq?.[1] ?? item
      if (val) keys.push(val)
    }
  }
  return keys
}

/**
 * Safely reads text model keys under `providers.<provider>.models` from ~/.hermes/config.yaml.
 * Strictly ignores api_key, token, base_url, and block-scalar values; filters out non-chat models.
 */
export function discoverHermesConfigModels(
  homeDirInput?: string
): { models: ModelOption[]; hasConfigFile: boolean } {
  const paths = resolvePaths(homeDirInput)
  const identity = inspectManagedFilePath(paths.hermesConfigPath)
  if (identity.kind !== 'file' || identity.size > MAX_READ_FILE_BYTES) {
    return { models: [], hasConfigFile: false }
  }

  let rawBuffer: Buffer
  try {
    rawBuffer = fs.readFileSync(identity.realPath)
  } catch {
    return { models: [], hasConfigFile: true }
  }

  const decoded = decodeUtf8Strict(rawBuffer)
  if (!decoded.ok) {
    return { models: [], hasConfigFile: true }
  }

  const lines = decoded.text.split(/\r?\n/)
  let inProviders = false
  let providerIndent: number | null = null
  let currentProvider: string | null = null
  let providerPropIndent: number | null = null
  let modelsIndent: number | null = null
  let modelItemIndent: number | null = null
  let blockScalarIndent: number | null = null

  const seen = new Set<string>()
  const models: ModelOption[] = []

  const addDiscoveredModelKey = (provider: string, modelKey: string): void => {
    if (!modelKey || NON_CHAT_MODEL_RE.test(modelKey)) {
      return
    }
    const canonical = `hermes/${provider}/${modelKey}`
    if (!validateModelId(canonical).ok || seen.has(canonical)) {
      return
    }
    seen.add(canonical)
    models.push({
      value: canonical,
      label: `hermes / ${provider} / ${modelKey}`,
      family: inferModelFamily(canonical),
      shortName: shortModelLabel(canonical),
      supportedEfforts: inferHermesNativeEfforts(canonical)
    })
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const indent = rawLine.length - rawLine.trimStart().length

    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) {
        continue
      }
      blockScalarIndent = null
    }

    if (trimmed.startsWith('#')) {
      continue
    }

    const lineStartsBlockScalar = isYamlBlockScalarLine(trimmed)

    if (indent === 0) {
      const topKey = extractYamlMappingKey(trimmed)
      inProviders = topKey === 'providers' && !lineStartsBlockScalar
      providerIndent = null
      currentProvider = null
      providerPropIndent = null
      modelsIndent = null
      modelItemIndent = null
      if (lineStartsBlockScalar) {
        blockScalarIndent = indent
      }
      continue
    }

    if (!inProviders) {
      if (lineStartsBlockScalar) {
        blockScalarIndent = indent
      }
      continue
    }

    if (providerIndent === null || indent <= providerIndent) {
      if (providerIndent === null) {
        providerIndent = indent
      }
      if (indent === providerIndent) {
        const provKey = extractYamlMappingKey(trimmed)
        currentProvider =
          !lineStartsBlockScalar && provKey && CLI_AGENT_RE.test(provKey) ? provKey : null
        providerPropIndent = null
        modelsIndent = null
        modelItemIndent = null
      } else {
        currentProvider = null
        providerPropIndent = null
        modelsIndent = null
        modelItemIndent = null
      }
      if (lineStartsBlockScalar) {
        blockScalarIndent = indent
      }
      continue
    }

    if (!currentProvider) {
      if (lineStartsBlockScalar) {
        blockScalarIndent = indent
      }
      continue
    }

    if (modelsIndent !== null && indent <= modelsIndent) {
      modelsIndent = null
      modelItemIndent = null
    }

    if (modelsIndent === null) {
      if (providerPropIndent === null) {
        providerPropIndent = indent
      }
      if (indent !== providerPropIndent) {
        if (lineStartsBlockScalar) {
          blockScalarIndent = indent
        }
        continue
      }
      const prop = parseYamlMappingLine(trimmed)
      if (prop?.key === 'models' && !lineStartsBlockScalar) {
        const inlineVal = stripYamlNodePropsPrefix(prop.value)
        if (inlineVal.startsWith('{') || inlineVal.startsWith('[')) {
          for (const key of parseInlineYamlFlowModelKeys(inlineVal)) {
            addDiscoveredModelKey(currentProvider, key)
          }
          modelsIndent = null
          modelItemIndent = null
        } else {
          modelsIndent = indent
          modelItemIndent = null
        }
      } else if (lineStartsBlockScalar) {
        blockScalarIndent = indent
      }
      // STRICT SECURITY: NEVER inspect api_key, token, base_url, or key_env values!
      continue
    }

    if (modelItemIndent === null) {
      modelItemIndent = indent
    }
    if (indent !== modelItemIndent) {
      if (lineStartsBlockScalar) {
        blockScalarIndent = indent
      }
      continue
    }

    const modelKey = extractYamlMappingKey(trimmed) ?? extractYamlListItemKey(trimmed)
    if (modelKey) {
      addDiscoveredModelKey(currentProvider, modelKey)
    }
    if (lineStartsBlockScalar) {
      blockScalarIndent = indent
    }
  }

  return {
    models: sortModelOptions(models).slice(0, MAX_DISCOVERED_MODELS),
    hasConfigFile: true
  }
}
