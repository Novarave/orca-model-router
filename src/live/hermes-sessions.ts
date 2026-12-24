// Read-only Hermes main-chat session model lookup for the live monitor (v2.3.3).
// Worker/collector only (imports node:* freely; never imported from src/domain or src/panel).
//
// Lookup chain:
//   agent.orcaSessionId  --sha256[:32]-->  ~/.hermes/orca-sessions/<hermesSessionId>.json
//      (.ORCA_CHAT_SCRATCH_DIR basename is the 32-hex lookup key)
//   ~/.hermes/state.db `sessions` row (id = file name without .json) provides the real model:
//      `prompt_cache_clock` JSON `.route` last item (reflects actual fallbacks)
//      falls back to `sessions.model` when `.route` is empty/invalid.
// Every failure (missing dir/db, malformed JSON, unavailable node:sqlite) degrades to an empty map.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveHomeDir } from '../storage/fs-safe'

export const SCRATCH_DIR_HASH_LENGTH = 32
export const HERMES_SESSION_MODEL_SOURCE = 'hermes-session'

const MAX_SESSION_FILE_BYTES = 64 * 1024
const MAX_MODEL_LENGTH = 120
const SQL_VARIABLE_CHUNK = 500
const MAX_SCRATCH_HASH_CACHE_ENTRIES = 1024
const SCRATCH_HASH_RE = /^[0-9a-f]{32}$/

export type HermesSessionModelMap = ReadonlyMap<string, string>

export interface HermesSessionModelOptions {
  /** Explicit Hermes home directory (defaults to `<resolved home>/.hermes`). */
  homeDir?: string | null
}

interface SqliteStatement {
  all(...params: unknown[]): unknown[]
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement
  close(): void
}

type SqliteDatabaseSyncConstructor = new (
  path: string,
  options: { readOnly?: boolean }
) => SqliteDatabase

let cachedDatabaseSyncPromise: Promise<SqliteDatabaseSyncConstructor | null> | null = null
const scratchHashByFile = new Map<string, { mtimeMs: number; size: number; hash: string | null }>()
let cachedHermesSessionSnapshot: {
  hermesHome: string
  fingerprint: string
  result: HermesSessionModelMap
} | null = null

export function clearHermesSessionCache(): void {
  cachedHermesSessionSnapshot = null
  scratchHashByFile.clear()
}

function getDatabaseSyncConstructor(): Promise<SqliteDatabaseSyncConstructor | null> {
  if (cachedDatabaseSyncPromise === null) {
    cachedDatabaseSyncPromise = import('node:sqlite')
      .then((sqlite) => {
        const DatabaseSync = (sqlite as unknown as { DatabaseSync?: SqliteDatabaseSyncConstructor })
          .DatabaseSync
        return typeof DatabaseSync === 'function' ? DatabaseSync : null
      })
      .catch(() => null)
  }
  return cachedDatabaseSyncPromise
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `sha256(orcaSessionId).hex().slice(0, 32)` — the Orca chat scratch directory basename. */
export function scratchDirHashForOrcaSessionId(orcaSessionId: string): string {
  return createHash('sha256')
    .update(orcaSessionId.trim(), 'utf8')
    .digest('hex')
    .slice(0, SCRATCH_DIR_HASH_LENGTH)
}

function sanitizeModelName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_MODEL_LENGTH) return null
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  return trimmed
}

/**
 * Real request model for one `sessions` row: the last `.route` entry of
 * `prompt_cache_clock` wins (reflecting fallbacks), otherwise `model`.
 */
export function pickHermesSessionModel(row: {
  model?: unknown
  prompt_cache_clock?: unknown
}): string | null {
  const clock = row.prompt_cache_clock
  if (typeof clock === 'string' && clock.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(clock)
      if (isPlainObject(parsed) && Array.isArray(parsed.route) && parsed.route.length > 0) {
        const fromRoute = sanitizeModelName(parsed.route[parsed.route.length - 1])
        if (fromRoute) return fromRoute
      }
    } catch {
      // malformed clock JSON -> fall through to sessions.model
    }
  }
  return sanitizeModelName(row.model)
}

function readScratchHashFromSessionFile(
  filePath: string,
  mtimeMs: number,
  size: number
): string | null {
  const cached = scratchHashByFile.get(filePath)
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.hash
  }

  let hash: string | null = null
  if (size <= MAX_SESSION_FILE_BYTES) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
      if (isPlainObject(parsed)) {
        const scratchDir = parsed.ORCA_CHAT_SCRATCH_DIR
        if (typeof scratchDir === 'string' && scratchDir.length > 0) {
          const candidate = scratchDir.split(/[\\/]/).filter(Boolean).pop() ?? ''
          if (SCRATCH_HASH_RE.test(candidate)) {
            hash = candidate
          }
        }
      }
    } catch {
      // `{}` shells / invalid JSON / concurrently replaced files are skipped
      return null
    }
  }

  if (scratchHashByFile.size >= MAX_SCRATCH_HASH_CACHE_ENTRIES && !scratchHashByFile.has(filePath)) {
    const oldestKey = scratchHashByFile.keys().next().value
    if (oldestKey !== undefined) {
      scratchHashByFile.delete(oldestKey)
    }
  }
  scratchHashByFile.set(filePath, { mtimeMs, size, hash })
  return hash
}

/**
 * Build `scratchHash -> real model` for every Hermes main chat that Orca launched.
 * Memoized by directory + JSON file + `state.db` (`+ -wal`) `(mtimeMs, size)` fingerprint.
 */
export async function loadHermesSessionModels(
  options: HermesSessionModelOptions = {}
): Promise<HermesSessionModelMap> {
  const out = new Map<string, string>()
  const explicitHome = options.homeDir?.trim()
  const hermesHome = explicitHome ? explicitHome : join(resolveHomeDir(), '.hermes')

  const sessionsDir = join(hermesHome, 'orca-sessions')
  let dirStat: ReturnType<typeof statSync>
  let names: string[]
  try {
    dirStat = statSync(sessionsDir)
    if (!dirStat.isDirectory()) return out
    names = readdirSync(sessionsDir)
  } catch {
    return out
  }

  const jsonNames = names
    .filter((name) => name.endsWith('.json') && name.length > '.json'.length)
    .sort()
  if (jsonNames.length === 0) return out

  const fileEntries: Array<{
    name: string
    sessionId: string
    filePath: string
    mtimeMs: number
    size: number
  }> = []
  const fileFpParts: string[] = []
  for (const name of jsonNames) {
    const filePath = join(sessionsDir, name)
    try {
      const st = statSync(filePath)
      if (!st.isFile()) continue
      fileEntries.push({
        name,
        sessionId: name.slice(0, -'.json'.length),
        filePath,
        mtimeMs: st.mtimeMs,
        size: st.size
      })
      fileFpParts.push(`${name}:${st.mtimeMs}:${st.size}`)
    } catch {
      // ignore concurrently deleted session files
    }
  }
  if (fileEntries.length === 0) return out

  const stateDbPath = join(hermesHome, 'state.db')
  let dbStat: ReturnType<typeof statSync>
  try {
    dbStat = statSync(stateDbPath)
    if (!dbStat.isFile()) return out
  } catch {
    return out
  }

  let walPart = 'no-wal'
  try {
    const walStat = statSync(`${stateDbPath}-wal`)
    if (walStat.isFile()) {
      walPart = `${walStat.mtimeMs}:${walStat.size}`
    }
  } catch {
    // no active WAL file
  }

  const fingerprint = `${dirStat.mtimeMs}:${fileEntries.length}|db:${dbStat.mtimeMs}:${dbStat.size}|wal:${walPart}|files:${fileFpParts.join(',')}`
  if (
    cachedHermesSessionSnapshot !== null &&
    cachedHermesSessionSnapshot.hermesHome === hermesHome &&
    cachedHermesSessionSnapshot.fingerprint === fingerprint
  ) {
    return cachedHermesSessionSnapshot.result
  }

  // 1. orca-sessions: hermesSessionId (file name) -> scratch hash (cached per file mtimeMs/size)
  const scratchHashBySessionId = new Map<string, string>()
  for (const entry of fileEntries) {
    const hash = readScratchHashFromSessionFile(entry.filePath, entry.mtimeMs, entry.size)
    if (hash) {
      scratchHashBySessionId.set(entry.sessionId, hash)
    }
  }
  if (scratchHashBySessionId.size === 0) {
    cachedHermesSessionSnapshot = { hermesHome, fingerprint, result: out }
    return out
  }

  // 2. state.db (read-only): sessions.model + prompt_cache_clock route
  let db: SqliteDatabase | null = null
  try {
    const DatabaseSync = await getDatabaseSyncConstructor()
    if (typeof DatabaseSync !== 'function') return out
    db = new DatabaseSync(stateDbPath, { readOnly: true })
    const sessionIds = [...scratchHashBySessionId.keys()]
    for (let offset = 0; offset < sessionIds.length; offset += SQL_VARIABLE_CHUNK) {
      const chunk = sessionIds.slice(offset, offset + SQL_VARIABLE_CHUNK)
      const rows = db
        .prepare(
          `SELECT id, model, prompt_cache_clock FROM sessions WHERE id IN (${chunk.map(() => '?').join(', ')})`
        )
        .all(...chunk)
      for (const row of rows) {
        if (!isPlainObject(row) || typeof row.id !== 'string') continue
        const hash = scratchHashBySessionId.get(row.id)
        if (!hash) continue
        const model = pickHermesSessionModel(row)
        if (model) out.set(hash, model)
      }
    }
    cachedHermesSessionSnapshot = { hermesHome, fingerprint, result: out }
  } catch {
    return out
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // ignore close failures
      }
    }
  }
  return out
}
