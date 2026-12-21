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

function readScratchHashFromSessionFile(filePath: string): string | null {
  if (statSync(filePath).size > MAX_SESSION_FILE_BYTES) return null
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
  if (!isPlainObject(parsed)) return null
  const scratchDir = parsed.ORCA_CHAT_SCRATCH_DIR
  if (typeof scratchDir !== 'string' || scratchDir.length === 0) return null
  const hash = scratchDir.split(/[\\/]/).filter(Boolean).pop() ?? ''
  return SCRATCH_HASH_RE.test(hash) ? hash : null
}

/**
 * Build `scratchHash -> real model` for every Hermes main chat that Orca launched.
 * Rebuilt on every collection (tiny data, nothing retained across calls).
 */
export async function loadHermesSessionModels(
  options: HermesSessionModelOptions = {}
): Promise<HermesSessionModelMap> {
  const out = new Map<string, string>()
  const explicitHome = options.homeDir?.trim()
  const hermesHome = explicitHome ? explicitHome : join(resolveHomeDir(), '.hermes')

  // 1. orca-sessions: hermesSessionId (file name) -> scratch hash
  const sessionsDir = join(hermesHome, 'orca-sessions')
  let names: string[]
  try {
    names = readdirSync(sessionsDir)
  } catch {
    return out
  }
  const scratchHashBySessionId = new Map<string, string>()
  for (const name of names) {
    if (!name.endsWith('.json') || name.length <= '.json'.length) continue
    const sessionId = name.slice(0, -'.json'.length)
    try {
      const hash = readScratchHashFromSessionFile(join(sessionsDir, name))
      if (hash) scratchHashBySessionId.set(sessionId, hash)
    } catch {
      // `{}` shells / invalid JSON / concurrently replaced files are skipped
    }
  }
  if (scratchHashBySessionId.size === 0) return out

  // 2. state.db (read-only): sessions.model + prompt_cache_clock route
  let db: SqliteDatabase | null = null
  try {
    const sqlite = (await import('node:sqlite')) as unknown as {
      DatabaseSync?: SqliteDatabaseSyncConstructor
    }
    const DatabaseSync = sqlite.DatabaseSync
    if (typeof DatabaseSync !== 'function') return out
    db = new DatabaseSync(join(hermesHome, 'state.db'), { readOnly: true })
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
