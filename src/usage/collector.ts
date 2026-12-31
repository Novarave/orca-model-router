// Strictly read-only local token usage collector across Antigravity, Codex, OpenCode, Grok, and Claude Code.
// Zero PII retention/egress: local log files are scanned in memory solely to extract timestamps,
// normalized project names, model IDs, and numeric token counts. No prompts, replies, emails, or
// API keys are ever stored, logged, or returned.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  computeSqliteFileFingerprint,
  defaultOrcaAppDataDir,
  defaultOrcaSessionDbPath
} from '../live/orca-db'
import { isIsolatedCheckOrTestHost, resolveHomeDir } from '../storage/fs-safe'
import {
  calculateUsageCostUsd,
  computeCacheHitRate,
  isUnpricedModelIdentifier,
  lookupOfficialModelPrice,
  normalizeUsageModelName
} from './pricing'
import {
  USAGE_RANGE_MS,
  type UsageModelBreakdown,
  type UsageProjectSummary,
  type UsageRangeId,
  type UsageSnapshot,
  type UsageTokenBucket
} from './types'

export interface UsageEventRecord {
  timestamp: number
  projectKey: string
  projectName: string
  model: string
  /** Canonical uncached input tokens (never double-counts cacheRead/cacheWrite). */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  turns: number
  /** True when the raw provider/model prefix indicates a local/private/custom unpriced model. */
  unpriced?: boolean
}

interface SqliteStatement {
  all(...params: unknown[]): unknown[]
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement
  close(): void
}

type SqliteDatabaseSyncCtor = new (
  path: string,
  options: { readOnly?: boolean; timeout?: number }
) => SqliteDatabase

let cachedSqliteCtorPromise: Promise<SqliteDatabaseSyncCtor | null> | null = null

async function openReadOnlyDb(dbPath: string): Promise<SqliteDatabase | null> {
  if (!cachedSqliteCtorPromise) {
    cachedSqliteCtorPromise = import('node:sqlite')
      .then((mod) =>
        typeof mod.DatabaseSync === 'function'
          ? (mod.DatabaseSync as unknown as SqliteDatabaseSyncCtor)
          : null
      )
      .catch(() => null)
  }
  const Ctor = await cachedSqliteCtorPromise
  if (!Ctor) return null
  try {
    return new Ctor(dbPath, { readOnly: true, timeout: 500 })
  } catch {
    return null
  }
}

interface CachedFileEvents {
  fingerprint: string
  events: UsageEventRecord[]
}

const fileEventCache = new Map<string, CachedFileEvents>()
const MAX_FILE_CACHE_ENTRIES = 2500
let cachedSnapshotByRange = new Map<string, { at: number; snapshot: UsageSnapshot }>()
const SNAPSHOT_CACHE_TTL_MS = 30_000

export function clearUsageCollectorCache(): void {
  fileEventCache.clear()
  cachedSnapshotByRange.clear()
}

function setFileCache(filePath: string, entry: CachedFileEvents): void {
  if (fileEventCache.size >= MAX_FILE_CACHE_ENTRIES && !fileEventCache.has(filePath)) {
    const oldest = fileEventCache.keys().next().value
    if (oldest !== undefined) fileEventCache.delete(oldest)
  }
  fileEventCache.set(filePath, entry)
}

function nonNegInt(raw: unknown): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

/**
 * Collapse worktree/project paths into a clean canonical project name so child worktrees
 * under `~/.orca/workspaces/<repo>/<branch>` aggregate into `<repo>`.
 */
export function normalizeUsageProjectName(rawPath: string | null | undefined): string {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed) return 'unassigned'
  const norm = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
  const wsMatch = norm.match(/\/orca\/workspaces\/([^/]+)(?:\/|$)/i)
  if (wsMatch?.[1]) return wsMatch[1]
  const projMatch = norm.match(/\/orca\/projects\/([^/]+)(?:\/|$)/i)
  if (projMatch?.[1]) return projMatch[1]
  const botMatch = norm.match(/\/\.orca\/bots\/([^/]+)(?:\/|$)/i)
  if (botMatch?.[1]) return botMatch[1]
  const base = basename(norm)
  return base && base !== '.' && base !== '/' ? base : 'unassigned'
}

function decodeUrlEncodedDirName(name: string): string {
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

function safeReadDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function safeStat(filePath: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(filePath)
  } catch {
    return null
  }
}

function emptyBucket(): UsageTokenBucket {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    turns: 0
  }
}

function addToBucket(target: UsageTokenBucket, ev: UsageEventRecord): void {
  target.inputTokens += ev.inputTokens
  target.outputTokens += ev.outputTokens
  target.cacheReadTokens += ev.cacheReadTokens
  target.cacheWriteTokens += ev.cacheWriteTokens
  target.reasoningTokens += ev.reasoningTokens
  target.totalTokens +=
    ev.inputTokens + ev.cacheReadTokens + ev.cacheWriteTokens + ev.outputTokens
  target.turns += ev.turns
}

/**
 * Load AGY sessionId -> projectName map from Orca's read-only agent-session-domain.db.
 */
async function loadAgySessionProjectMap(sessionDbPath: string): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const db = await openReadOnlyDb(sessionDbPath)
  if (!db) return map
  try {
    const rows = db
      .prepare(
        `SELECT session_id, json_extract(record_json, '$.launchDirectory') AS launch_dir
         FROM agent_session_records
         WHERE json_extract(record_json, '$.provider') = 'antigravity'`
      )
      .all()
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      const sid = typeof r.session_id === 'string' ? r.session_id.trim() : ''
      const dir = typeof r.launch_dir === 'string' ? r.launch_dir.trim() : ''
      if (sid && dir) {
        map.set(sid, normalizeUsageProjectName(dir))
      }
    }
  } catch {
    // silent degradation
  } finally {
    try {
      db.close()
    } catch {
      // ignore
    }
  }
  return map
}

function collectAgyTranscriptFiles(homeDir: string, appDataDir: string): Array<{ file: string; sessionId: string }> {
  const out: Array<{ file: string; sessionId: string }> = []
  const agySessionsDir = join(appDataDir, 'agy-sessions')
  for (const acct of safeReadDir(agySessionsDir)) {
    const brainDir = join(agySessionsDir, acct, 'brain')
    for (const convId of safeReadDir(brainDir)) {
      const logFile = join(brainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl')
      if (safeStat(logFile)?.isFile()) {
        out.push({ file: logFile, sessionId: convId })
      }
    }
  }
  const geminiBrainDir = join(homeDir, '.gemini', 'antigravity', 'brain')
  for (const convId of safeReadDir(geminiBrainDir)) {
    const logFile = join(geminiBrainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl')
    if (safeStat(logFile)?.isFile()) {
      out.push({ file: logFile, sessionId: convId })
    }
  }
  return out
}

function parseAgyTranscriptFile(
  filePath: string,
  sessionId: string,
  projectMap: Map<string, string>,
  cutoffMs: number
): UsageEventRecord[] {
  const st = safeStat(filePath)
  if (!st?.isFile() || st.mtimeMs < cutoffMs) return []
  const fp = `${st.mtimeMs}:${st.size}`
  const cached = fileEventCache.get(filePath)
  if (cached && cached.fingerprint === fp) {
    return cached.events
  }
  const events: UsageEventRecord[] = []
  const projectName = projectMap.get(sessionId) ?? 'antigravity'
  try {
    const content = readFileSync(filePath, 'utf8')
    let lastModel = 'unknown'
    let lastUnpriced = true
    for (const line of content.split('\n')) {
      if (!line.trim() || (!line.includes('input_tokens') && !line.includes('output_tokens'))) {
        continue
      }
      let d: Record<string, unknown>
      try {
        d = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (typeof d.model === 'string' && d.model.trim()) {
        lastUnpriced = isUnpricedModelIdentifier(d.model)
        lastModel = normalizeUsageModelName(d.model)
      }
      const inputTokens = nonNegInt(d.input_tokens)
      const cacheReadTokens = nonNegInt(d.cache_read_tokens)
      const cacheWriteTokens = nonNegInt(d.cache_write_tokens ?? d.cache_creation_tokens)
      const outputTokens = nonNegInt(d.output_tokens)
      if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) continue
      const ts = parseTimestampMs(d.created_at) ?? Math.trunc(st.mtimeMs)
      events.push({
        timestamp: ts,
        projectKey: projectName.toLowerCase(),
        projectName,
        model: lastModel,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens: 0,
        turns: 1,
        ...(lastUnpriced ? { unpriced: true } : {})
      })
    }
  } catch {
    return []
  }
  setFileCache(filePath, { fingerprint: fp, events })
  return events
}

function collectJsonlFilesRecursive(root: string, maxDepth = 4): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return
    for (const name of safeReadDir(dir)) {
      const full = join(dir, name)
      const st = safeStat(full)
      if (!st) continue
      if (st.isDirectory()) walk(full, depth + 1)
      else if (st.isFile() && name.endsWith('.jsonl')) out.push(full)
    }
  }
  walk(root, 0)
  return out
}

function parseCodexSessionFile(filePath: string, cutoffMs: number): UsageEventRecord[] {
  const st = safeStat(filePath)
  if (!st?.isFile() || st.mtimeMs < cutoffMs) return []
  const fp = `${st.mtimeMs}:${st.size}`
  const cached = fileEventCache.get(filePath)
  if (cached && cached.fingerprint === fp) {
    return cached.events
  }
  const events: UsageEventRecord[] = []
  try {
    const content = readFileSync(filePath, 'utf8')
    let projectName = 'codex'
    let currentModel = 'unknown'
    let currentUnpriced = true
    let prevTotalIn = 0
    let prevTotalCached = 0
    let prevTotalCacheWrite = 0
    let prevTotalOut = 0
    let prevTotalReason = 0
    for (const line of content.split('\n')) {
      if (!line.trim()) continue
      if (
        !line.includes('session_meta') &&
        !line.includes('turn_context') &&
        !line.includes('token_count')
      ) {
        continue
      }
      let d: Record<string, unknown>
      try {
        d = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const type = d.type
      const payload = (d.payload ?? {}) as Record<string, unknown>
      if (type === 'session_meta' && typeof payload.cwd === 'string') {
        projectName = normalizeUsageProjectName(payload.cwd)
        continue
      }
      if (type === 'turn_context' && typeof payload.model === 'string' && payload.model.trim()) {
        currentUnpriced = isUnpricedModelIdentifier(payload.model)
        currentModel = normalizeUsageModelName(payload.model)
        continue
      }
      if (type === 'event_msg' && payload.type === 'token_count') {
        const info = (payload.info ?? null) as Record<string, unknown> | null
        if (!info) continue
        const totalUsage = (info.total_token_usage ?? null) as Record<string, unknown> | null
        if (!totalUsage) continue
        const tIn = nonNegInt(totalUsage.input_tokens)
        const tCached = nonNegInt(totalUsage.cached_input_tokens)
        const tCacheWrite = nonNegInt(totalUsage.cache_write_input_tokens)
        const tOut = nonNegInt(totalUsage.output_tokens)
        const tReason = nonNegInt(totalUsage.reasoning_output_tokens)
        // Handle counter reset (e.g. session resume/reset): treat post-reset total as delta
        const didReset = tIn < prevTotalIn || tOut < prevTotalOut
        const dIn = didReset ? tIn : tIn - prevTotalIn
        const dCached = didReset ? tCached : tCached - prevTotalCached
        const dCacheWrite = didReset ? tCacheWrite : tCacheWrite - prevTotalCacheWrite
        const dOut = didReset ? tOut : tOut - prevTotalOut
        const dReason = didReset ? tReason : tReason - prevTotalReason
        prevTotalIn = tIn
        prevTotalCached = tCached
        prevTotalCacheWrite = tCacheWrite
        prevTotalOut = tOut
        prevTotalReason = tReason
        if (dIn <= 0 && dOut <= 0 && dCached <= 0) continue
        const uncachedInput = Math.max(0, dIn - Math.max(0, dCached) - Math.max(0, dCacheWrite))
        const ts = parseTimestampMs(d.timestamp) ?? Math.trunc(st.mtimeMs)
        events.push({
          timestamp: ts,
          projectKey: projectName.toLowerCase(),
          projectName,
          model: currentModel,
          inputTokens: uncachedInput,
          outputTokens: Math.max(0, dOut),
          cacheReadTokens: Math.max(0, dCached),
          cacheWriteTokens: Math.max(0, dCacheWrite),
          reasoningTokens: Math.max(0, dReason),
          turns: 1,
          ...(currentUnpriced ? { unpriced: true } : {})
        })
      }
    }
  } catch {
    return []
  }
  setFileCache(filePath, { fingerprint: fp, events })
  return events
}

async function readOpenCodeDbEvents(dbPath: string): Promise<UsageEventRecord[]> {
  const fp = computeSqliteFileFingerprint(dbPath)
  if (!fp) return []
  const cached = fileEventCache.get(dbPath)
  if (cached && cached.fingerprint === fp) {
    return cached.events
  }
  const events: UsageEventRecord[] = []
  const db = await openReadOnlyDb(dbPath)
  if (!db) return events
  try {
    // Prefer per-message timestamps/tokens/models from session_message (zero body text read via json_extract),
    // falling back to session_v2 cumulative totals when session_message is absent.
    const hasMsgTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message'`)
      .all().length > 0
    if (hasMsgTable) {
      const rows = db
        .prepare(
          `SELECT s.directory AS directory,
                  m.time_created AS ts,
                  json_extract(m.data, '$.model.providerID') AS provider_id,
                  json_extract(m.data, '$.model.id') AS model_id,
                  json_extract(m.data, '$.tokens.input') AS t_in,
                  json_extract(m.data, '$.tokens.output') AS t_out,
                  json_extract(m.data, '$.tokens.reasoning') AS t_reason,
                  json_extract(m.data, '$.tokens.cache.read') AS t_cache_read,
                  json_extract(m.data, '$.tokens.cache.write') AS t_cache_write
           FROM session_message m
           LEFT JOIN session_v2 s ON s.id = m.session_id
           WHERE m.type IN ('assistant', 'compaction')
             AND (
               COALESCE(json_extract(m.data, '$.tokens.input'), 0) > 0
               OR COALESCE(json_extract(m.data, '$.tokens.output'), 0) > 0
               OR COALESCE(json_extract(m.data, '$.tokens.reasoning'), 0) > 0
               OR COALESCE(json_extract(m.data, '$.tokens.cache.read'), 0) > 0
             )`
        )
        .all()
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const r = row as Record<string, unknown>
        const projectName = normalizeUsageProjectName(
          typeof r.directory === 'string' ? r.directory : null
        )
        const rawProvider = typeof r.provider_id === 'string' ? r.provider_id.trim() : ''
        const rawModel = typeof r.model_id === 'string' ? r.model_id.trim() : 'unknown'
        const qualifiedRaw = rawProvider ? `${rawProvider}/${rawModel}` : rawModel
        const unpriced = isUnpricedModelIdentifier(qualifiedRaw)
        const ts = nonNegInt(r.ts)
        if (!ts) continue
        // OpenCode reports reasoning separately from output; fold it into billable outputTokens once.
        const reasoningTokens = nonNegInt(r.t_reason)
        const outputTokens = nonNegInt(r.t_out) + reasoningTokens
        events.push({
          timestamp: ts,
          projectKey: projectName.toLowerCase(),
          projectName,
          model: normalizeUsageModelName(qualifiedRaw),
          inputTokens: nonNegInt(r.t_in),
          outputTokens,
          cacheReadTokens: nonNegInt(r.t_cache_read),
          cacheWriteTokens: nonNegInt(r.t_cache_write),
          reasoningTokens,
          turns: 1,
          ...(unpriced ? { unpriced: true } : {})
        })
      }
      setFileCache(dbPath, { fingerprint: fp, events })
      return events
    }

    // Fallback for DBs containing only session_v2 (load ALL non-zero rows, filter by range later)
    const rows = db
      .prepare(
        `SELECT directory, model, tokens_input, tokens_output, tokens_reasoning,
                tokens_cache_read, tokens_cache_write, time_updated, time_created
         FROM session_v2
         WHERE (tokens_input > 0 OR tokens_output > 0 OR tokens_cache_read > 0)`
      )
      .all()
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      const projectName = normalizeUsageProjectName(typeof r.directory === 'string' ? r.directory : null)
      let rawModel = 'unknown'
      let rawProvider = ''
      if (typeof r.model === 'string' && r.model.trim()) {
        try {
          const parsed = JSON.parse(r.model) as Record<string, unknown>
          rawProvider = typeof parsed.providerID === 'string' ? parsed.providerID.trim() : ''
          rawModel =
            typeof parsed.id === 'string'
              ? parsed.id
              : typeof parsed.model === 'string'
                ? parsed.model
                : r.model
        } catch {
          rawModel = r.model
        }
      }
      // Always preserve providerID for unpriced detection, even when id contains a slash (e.g. ollama + qwen/qwen3-coder)
      const qualifiedRaw = rawProvider ? `${rawProvider}/${rawModel}` : rawModel
      const unpriced = isUnpricedModelIdentifier(qualifiedRaw)
      const ts = nonNegInt(r.time_updated) || nonNegInt(r.time_created)
      if (!ts) continue
      const reasoningTokens = nonNegInt(r.tokens_reasoning)
      const outputTokens = nonNegInt(r.tokens_output) + reasoningTokens
      events.push({
        timestamp: ts,
        projectKey: projectName.toLowerCase(),
        projectName,
        model: normalizeUsageModelName(qualifiedRaw),
        inputTokens: nonNegInt(r.tokens_input),
        outputTokens,
        cacheReadTokens: nonNegInt(r.tokens_cache_read),
        cacheWriteTokens: nonNegInt(r.tokens_cache_write),
        reasoningTokens,
        turns: 1,
        ...(unpriced ? { unpriced: true } : {})
      })
    }
  } catch {
    return []
  } finally {
    try {
      db.close()
    } catch {
      // ignore
    }
  }
  setFileCache(dbPath, { fingerprint: fp, events })
  return events
}

function collectGrokUsageEvents(grokSessionsDir: string, cutoffMs: number): UsageEventRecord[] {
  const events: UsageEventRecord[] = []
  for (const encodedCwd of safeReadDir(grokSessionsDir)) {
    const cwdDir = join(grokSessionsDir, encodedCwd)
    if (!safeStat(cwdDir)?.isDirectory()) continue
    const projectName = normalizeUsageProjectName(decodeUrlEncodedDirName(encodedCwd))
    for (const sessId of safeReadDir(cwdDir)) {
      const usageFile = join(cwdDir, sessId, 'usage.json')
      const st = safeStat(usageFile)
      if (!st?.isFile() || st.mtimeMs < cutoffMs) continue
      const fp = `${st.mtimeMs}:${st.size}`
      const cached = fileEventCache.get(usageFile)
      if (cached && cached.fingerprint === fp) {
        events.push(...cached.events)
        continue
      }
      const fileEvents: UsageEventRecord[] = []
      try {
        const d = JSON.parse(readFileSync(usageFile, 'utf8')) as Record<string, unknown>
        const updatedAt = parseTimestampMs(d.updatedAt) ?? Math.trunc(st.mtimeMs)
        const sessionObj = (d.session ?? null) as Record<string, unknown> | null
        const turnsArr = Array.isArray(d.turns) ? (d.turns as Array<Record<string, unknown>>) : null
        let usedPerTurn = false
        if (turnsArr && turnsArr.length > 0) {
          for (const turn of turnsArr) {
            if (!turn || typeof turn !== 'object') continue
            const turnTs = parseTimestampMs(turn.endedAt) ?? updatedAt
            const tModelUsage = (turn.modelUsage ?? null) as Record<string, Record<string, unknown>> | null
            if (tModelUsage && typeof tModelUsage === 'object') {
              for (const [rawModel, u] of Object.entries(tModelUsage)) {
                if (!u || typeof u !== 'object') continue
                const rawIn = nonNegInt(u.inputTokens)
                const cachedRead = nonNegInt(u.cachedReadTokens)
                const cacheCreate = nonNegInt(u.cacheCreationTokens)
                const uncachedInput = Math.max(0, rawIn - cachedRead - cacheCreate)
                const output = nonNegInt(u.outputTokens)
                const reasoning = nonNegInt(u.reasoningTokens)
                if (uncachedInput === 0 && cachedRead === 0 && output === 0) continue
                usedPerTurn = true
                fileEvents.push({
                  timestamp: turnTs,
                  projectKey: projectName.toLowerCase(),
                  projectName,
                  model: normalizeUsageModelName(rawModel),
                  inputTokens: uncachedInput,
                  outputTokens: output,
                  cacheReadTokens: cachedRead,
                  cacheWriteTokens: cacheCreate,
                  reasoningTokens: reasoning,
                  turns: Math.max(1, nonNegInt(u.modelCalls)),
                  ...(isUnpricedModelIdentifier(rawModel) ? { unpriced: true } : {})
                })
              }
            }
          }
        }
        if (!usedPerTurn) {
          const modelUsage = (sessionObj?.modelUsage ?? null) as Record<string, Record<string, unknown>> | null
          if (modelUsage && typeof modelUsage === 'object') {
            for (const [rawModel, u] of Object.entries(modelUsage)) {
              if (!u || typeof u !== 'object') continue
              const rawIn = nonNegInt(u.inputTokens)
              const cachedRead = nonNegInt(u.cachedReadTokens)
              const cacheCreate = nonNegInt(u.cacheCreationTokens)
              const uncachedInput = Math.max(0, rawIn - cachedRead - cacheCreate)
              const output = nonNegInt(u.outputTokens)
              const reasoning = nonNegInt(u.reasoningTokens)
              if (uncachedInput === 0 && cachedRead === 0 && output === 0) continue
              fileEvents.push({
                timestamp: updatedAt,
                projectKey: projectName.toLowerCase(),
                projectName,
                model: normalizeUsageModelName(rawModel),
                inputTokens: uncachedInput,
                outputTokens: output,
                cacheReadTokens: cachedRead,
                cacheWriteTokens: cacheCreate,
                reasoningTokens: reasoning,
                turns: Math.max(1, nonNegInt(u.modelCalls) || nonNegInt(sessionObj?.turnCount)),
                ...(isUnpricedModelIdentifier(rawModel) ? { unpriced: true } : {})
              })
            }
          }
        }
      } catch {
        continue
      }
      setFileCache(usageFile, { fingerprint: fp, events: fileEvents })
      events.push(...fileEvents)
    }
  }
  return events
}

function collectClaudeCodeEvents(claudeProjectsDir: string, cutoffMs: number): UsageEventRecord[] {
  const events: UsageEventRecord[] = []
  for (const projDir of safeReadDir(claudeProjectsDir)) {
    const fullProjDir = join(claudeProjectsDir, projDir)
    if (!safeStat(fullProjDir)?.isDirectory()) continue
    const projectName = normalizeUsageProjectName(projDir.replace(/^-/, '/').replace(/-/g, '/'))
    for (const file of safeReadDir(fullProjDir)) {
      if (!file.endsWith('.jsonl')) continue
      const filePath = join(fullProjDir, file)
      const st = safeStat(filePath)
      if (!st?.isFile() || st.mtimeMs < cutoffMs) continue
      const fp = `${st.mtimeMs}:${st.size}`
      const cached = fileEventCache.get(filePath)
      if (cached && cached.fingerprint === fp) {
        events.push(...cached.events)
        continue
      }
      const dedupById = new Map<string, UsageEventRecord>()
      const anonEvents: UsageEventRecord[] = []
      try {
        const content = readFileSync(filePath, 'utf8')
        for (const line of content.split('\n')) {
          if (!line.trim() || !line.includes('"usage"')) continue
          let d: Record<string, unknown>
          try {
            d = JSON.parse(line) as Record<string, unknown>
          } catch {
            continue
          }
          const msg = (d.message ?? null) as Record<string, unknown> | null
          const usage = (msg?.usage ?? null) as Record<string, unknown> | null
          if (!usage) continue
          const inputTokens = nonNegInt(usage.input_tokens)
          const cacheReadTokens = nonNegInt(usage.cache_read_input_tokens)
          const cacheWriteTokens = nonNegInt(usage.cache_creation_input_tokens)
          const outputTokens = nonNegInt(usage.output_tokens)
          if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) continue
          const rawModel = typeof msg?.model === 'string' ? msg.model : 'unknown'
          const ts = parseTimestampMs(d.timestamp) ?? Math.trunc(st.mtimeMs)
          const rec: UsageEventRecord = {
            timestamp: ts,
            projectKey: projectName.toLowerCase(),
            projectName,
            model: normalizeUsageModelName(rawModel),
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            reasoningTokens: 0,
            turns: 1,
            ...(isUnpricedModelIdentifier(rawModel) ? { unpriced: true } : {})
          }
          const reqId = typeof d.requestId === 'string' ? d.requestId.trim() : ''
          const msgId = typeof msg?.id === 'string' ? msg.id.trim() : ''
          const dedupKey = reqId && msgId ? `${reqId}:${msgId}` : msgId || reqId
          if (dedupKey) {
            const prev = dedupById.get(dedupKey)
            const curTotal = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
            const prevTotal = prev
              ? prev.inputTokens + prev.cacheReadTokens + prev.cacheWriteTokens + prev.outputTokens
              : -1
            if (!prev || curTotal >= prevTotal) {
              dedupById.set(dedupKey, rec)
            }
          } else {
            anonEvents.push(rec)
          }
        }
      } catch {
        continue
      }
      const fileEvents = [...dedupById.values(), ...anonEvents]
      setFileCache(filePath, { fingerprint: fp, events: fileEvents })
      events.push(...fileEvents)
    }
  }
  return events
}

interface ModelAggEntry {
  model: string
  forceUnpriced: boolean
  bucket: UsageTokenBucket
}

function finalizeModelBreakdowns(
  modelBuckets: Map<string, ModelAggEntry>,
  scopeTotalTokens: number
): { breakdowns: UsageModelBreakdown[]; totalCostUsd: number | null; unpricedTokens: number } {
  const raw: Array<{
    model: string
    bucket: UsageTokenBucket
    unitPrice: ReturnType<typeof lookupOfficialModelPrice>
    estimatedCostUsd: number | null
  }> = []
  let pricedCostSum = 0
  let hasAnyPriced = false
  let unpricedTokens = 0

  for (const item of modelBuckets.values()) {
    const unitPrice = item.forceUnpriced ? null : lookupOfficialModelPrice(item.model)
    const estimatedCostUsd = calculateUsageCostUsd(item.bucket, unitPrice)
    if (estimatedCostUsd !== null) {
      pricedCostSum += estimatedCostUsd
      hasAnyPriced = true
    } else {
      unpricedTokens += item.bucket.totalTokens
    }
    raw.push({ model: item.model, bucket: item.bucket, unitPrice, estimatedCostUsd })
  }

  raw.sort((a, b) => {
    const costDiff = (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1)
    if (costDiff !== 0) return costDiff
    return b.bucket.totalTokens - a.bucket.totalTokens
  })

  const breakdowns: UsageModelBreakdown[] = raw.map((item) => ({
    model: item.model,
    ...item.bucket,
    unitPrice: item.unitPrice,
    estimatedCostUsd: item.estimatedCostUsd,
    sharePercent: scopeTotalTokens > 0 ? (item.bucket.totalTokens / scopeTotalTokens) * 100 : 0,
    costSharePercent:
      item.estimatedCostUsd !== null && pricedCostSum > 0
        ? (item.estimatedCostUsd / pricedCostSum) * 100
        : null,
    cacheHitRate: computeCacheHitRate(item.bucket.inputTokens, item.bucket.cacheReadTokens)
  }))

  return {
    breakdowns,
    totalCostUsd: hasAnyPriced ? pricedCostSum : null,
    unpricedTokens
  }
}

export function aggregateUsageEvents(
  events: readonly UsageEventRecord[],
  range: UsageRangeId,
  nowMs: number,
  sourcesScanned: string[]
): UsageSnapshot {
  const rangeStartAt = nowMs - USAGE_RANGE_MS[range]
  const totalsBucket = emptyBucket()
  const overallModelBuckets = new Map<string, ModelAggEntry>()
  const projectMap = new Map<
    string,
    {
      projectName: string
      bucket: UsageTokenBucket
      modelBuckets: Map<string, ModelAggEntry>
    }
  >()

  for (const ev of events) {
    if (ev.timestamp < rangeStartAt || ev.timestamp > nowMs + 60_000) continue
    addToBucket(totalsBucket, ev)

    // Keep paid and local/unpriced entries with the same display name strictly separate!
    const forceUnpriced = ev.unpriced === true
    const bucketKey = forceUnpriced ? `${ev.model}\u0000unpriced` : `${ev.model}\u0000priced`

    let om = overallModelBuckets.get(bucketKey)
    if (!om) {
      om = { model: ev.model, forceUnpriced, bucket: emptyBucket() }
      overallModelBuckets.set(bucketKey, om)
    }
    addToBucket(om.bucket, ev)

    let proj = projectMap.get(ev.projectKey)
    if (!proj) {
      proj = {
        projectName: ev.projectName,
        bucket: emptyBucket(),
        modelBuckets: new Map()
      }
      projectMap.set(ev.projectKey, proj)
    }
    addToBucket(proj.bucket, ev)
    let pm = proj.modelBuckets.get(bucketKey)
    if (!pm) {
      pm = { model: ev.model, forceUnpriced, bucket: emptyBucket() }
      proj.modelBuckets.set(bucketKey, pm)
    }
    addToBucket(pm.bucket, ev)
  }

  const overall = finalizeModelBreakdowns(overallModelBuckets, totalsBucket.totalTokens)
  const rawProjects: Array<{
    projectKey: string
    projectName: string
    bucket: UsageTokenBucket
    models: UsageModelBreakdown[]
    estimatedCostUsd: number | null
    unpricedTokens: number
  }> = []

  for (const [projectKey, p] of projectMap) {
    const fin = finalizeModelBreakdowns(p.modelBuckets, p.bucket.totalTokens)
    rawProjects.push({
      projectKey,
      projectName: p.projectName,
      bucket: p.bucket,
      models: fin.breakdowns,
      estimatedCostUsd: fin.totalCostUsd,
      unpricedTokens: fin.unpricedTokens
    })
  }

  rawProjects.sort((a, b) => {
    const costDiff = (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1)
    if (costDiff !== 0) return costDiff
    return b.bucket.totalTokens - a.bucket.totalTokens
  })

  const projects: UsageProjectSummary[] = rawProjects.map((p) => ({
    projectKey: p.projectKey,
    projectName: p.projectName,
    ...p.bucket,
    estimatedCostUsd: p.estimatedCostUsd,
    unpricedTokens: p.unpricedTokens,
    sharePercent:
      totalsBucket.totalTokens > 0 ? (p.bucket.totalTokens / totalsBucket.totalTokens) * 100 : 0,
    costSharePercent:
      p.estimatedCostUsd !== null && overall.totalCostUsd !== null && overall.totalCostUsd > 0
        ? (p.estimatedCostUsd / overall.totalCostUsd) * 100
        : null,
    cacheHitRate: computeCacheHitRate(p.bucket.inputTokens, p.bucket.cacheReadTokens),
    models: p.models
  }))

  return {
    generatedAt: nowMs,
    range,
    rangeStartAt,
    totals: {
      ...totalsBucket,
      estimatedCostUsd: overall.totalCostUsd,
      unpricedTokens: overall.unpricedTokens,
      cacheHitRate: computeCacheHitRate(totalsBucket.inputTokens, totalsBucket.cacheReadTokens),
      projectCount: projects.length,
      modelCount: overall.breakdowns.length
    },
    projects,
    models: overall.breakdowns,
    sourcesScanned
  }
}

export interface CollectUsageOptions {
  range: UsageRangeId
  forceRefresh?: boolean
  nowMs?: number
  homeDir?: string
  appDataDir?: string
}

export async function collectUsageSnapshot(options: CollectUsageOptions): Promise<UsageSnapshot> {
  const nowMs = options.nowMs ?? Date.now()
  const range: UsageRangeId = options.range
  const cacheKey = `${range}:${options.homeDir ?? ''}`
  if (!options.forceRefresh) {
    const cached = cachedSnapshotByRange.get(cacheKey)
    if (cached && nowMs - cached.at < SNAPSHOT_CACHE_TTL_MS) {
      return cached.snapshot
    }
  }

  if (isIsolatedCheckOrTestHost() && !options.homeDir) {
    return aggregateUsageEvents([], range, nowMs, [])
  }

  const homeDir = options.homeDir ?? resolveHomeDir()
  const appDataDir = options.appDataDir ?? defaultOrcaAppDataDir(homeDir)
  const cutoffMs = nowMs - USAGE_RANGE_MS[range]
  const events: UsageEventRecord[] = []
  const sourcesScanned: string[] = []

  // 1. Antigravity
  const agyFiles = collectAgyTranscriptFiles(homeDir, appDataDir)
  if (agyFiles.length > 0) {
    sourcesScanned.push('antigravity')
    const agyProjMap = await loadAgySessionProjectMap(defaultOrcaSessionDbPath(homeDir))
    for (const item of agyFiles) {
      events.push(...parseAgyTranscriptFile(item.file, item.sessionId, agyProjMap, cutoffMs))
    }
  }

  // 2. Codex
  const codexDir = join(homeDir, '.codex', 'sessions')
  const codexFiles = collectJsonlFilesRecursive(codexDir, 4)
  if (codexFiles.length > 0) {
    sourcesScanned.push('codex')
    for (const file of codexFiles) {
      events.push(...parseCodexSessionFile(file, cutoffMs))
    }
  }

  // 3. OpenCode
  const opencodeDb = join(homeDir, '.local', 'share', 'opencode', 'opencode.db')
  if (safeStat(opencodeDb)?.isFile()) {
    sourcesScanned.push('opencode')
    events.push(...(await readOpenCodeDbEvents(opencodeDb)))
  }

  // 4. Grok
  const grokDir = join(homeDir, '.grok', 'sessions')
  if (safeStat(grokDir)?.isDirectory()) {
    sourcesScanned.push('grok')
    events.push(...collectGrokUsageEvents(grokDir, cutoffMs))
  }

  // 5. Claude Code
  const claudeDir = join(homeDir, '.claude', 'projects')
  if (safeStat(claudeDir)?.isDirectory()) {
    sourcesScanned.push('claude')
    events.push(...collectClaudeCodeEvents(claudeDir, cutoffMs))
  }

  const snapshot = aggregateUsageEvents(events, range, nowMs, sourcesScanned)
  cachedSnapshotByRange.set(cacheKey, { at: nowMs, snapshot })
  return snapshot
}
