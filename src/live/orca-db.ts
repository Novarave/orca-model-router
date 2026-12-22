// Strictly read-only SQLite helpers for Orca local databases (agent-session-domain.db & orchestration.db).
// Worker/collector only (imports node:* freely; never imported from src/domain or src/panel).
//
// Security & privacy invariants:
//   1. Strictly read-only SQLite access (`{ readOnly: true, timeout: 500 }`), never mutating any DB.
//   2. Zero PII: `agent_session_records` queries extract ONLY `$.provider`, `$.options.model`, and
//      `$.options.effort` via `json_extract` (never `SELECT record_json` and never touching accountId,
//      email, token, launchedAccount, accountHome, providerHandleChain, resumeCursor, or mcp).
//      `tasks` queries select ONLY `id`, `task_title`, and `display_name` (never `spec` or `result`).
//   3. Dual SQL-injection defense: every lookup ID must match `^[A-Za-z0-9._:-]{1,128}$` BEFORE
//      entering parameterized `?` placeholders.
//   4. Silent degradation: missing files, corrupted DBs, locked DBs, schema changes, or isolated
//      test runtimes without an explicit dbPath always return an empty Map without throwing.
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { isIsolatedCheckOrTestHost, resolveHomeDir } from '../storage/fs-safe'

export const ORCA_SESSION_DB_MODEL_SOURCE = 'orca-session-db'

const SAFE_ORCA_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const SQL_VARIABLE_CHUNK = 500
const SQLITE_READ_TIMEOUT_MS = 500
const MAX_PROVIDER_LENGTH = 60
const MAX_MODEL_LENGTH = 120
const MAX_EFFORT_LENGTH = 32
const MAX_RAW_TASK_TITLE_LENGTH = 512

const ORCA_SESSION_ID_PREFIX = 'orca_session_id:'
const STRUCTURED_SESSION_PREFIX = 'structured-agent-session-'

export interface OrcaSessionModelRecord {
  provider: string | null
  model: string | null
  effort: string | null
}

export type OrcaSessionModelMap = ReadonlyMap<string, OrcaSessionModelRecord>
export type OrcaTaskTitleMap = ReadonlyMap<string, string>

interface SqliteStatement {
  all(...params: unknown[]): unknown[]
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement
  close(): void
}

type SqliteDatabaseSyncConstructor = new (
  path: string,
  options: { readOnly?: boolean; timeout?: number }
) => SqliteDatabase

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function defaultOrcaAppDataDir(homeDir?: string | null): string {
  const explicit = homeDir?.trim()
  const baseHome = explicit ? explicit : resolveHomeDir()
  if (process.platform === 'win32') {
    const appData = !explicit ? process.env.APPDATA?.trim() : ''
    return join(appData || join(baseHome, 'AppData', 'Roaming'), 'orca')
  }
  if (process.platform === 'linux') {
    const xdgConfig = !explicit ? process.env.XDG_CONFIG_HOME?.trim() : ''
    return join(xdgConfig || join(baseHome, '.config'), 'orca')
  }
  return join(baseHome, 'Library', 'Application Support', 'orca')
}

export function defaultOrcaSessionDbPath(homeDir?: string | null): string {
  return join(defaultOrcaAppDataDir(homeDir), 'agent-session-domain.db')
}

export function defaultOrcaOrchestrationDbPath(homeDir?: string | null): string {
  return join(defaultOrcaAppDataDir(homeDir), 'orchestration.db')
}

/** Strict allowlist validation for Orca session/task IDs before any SQLite lookup. */
export function sanitizeSafeOrcaId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !SAFE_ORCA_ID_RE.test(trimmed)) return null
  return trimmed
}

function sanitizeShortToken(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLength) return null
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  return trimmed
}

function sanitizeRawTaskTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.length > MAX_RAW_TASK_TITLE_LENGTH
    ? trimmed.slice(0, MAX_RAW_TASK_TITLE_LENGTH)
    : trimmed
}

function extractCoreSessionId(safeId: string): string {
  let core = safeId
  if (core.startsWith(ORCA_SESSION_ID_PREFIX)) {
    core = core.slice(ORCA_SESSION_ID_PREFIX.length)
  }
  if (core.startsWith(STRUCTURED_SESSION_PREFIX)) {
    core = core.slice(STRUCTURED_SESSION_PREFIX.length)
  }
  return core
}

function isReadableRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function resolveReadableDbPath(
  explicitDbPath: string | null | undefined,
  defaultPathFactory: () => string
): string | null {
  if (explicitDbPath !== undefined) {
    if (explicitDbPath === null) return null
    const trimmed = explicitDbPath.trim()
    if (!trimmed) return null
    return isReadableRegularFile(trimmed) ? trimmed : null
  }
  // Never read the host's real Orca databases during automated test / plugin check runs.
  if (isIsolatedCheckOrTestHost()) {
    return null
  }
  const fallback = defaultPathFactory()
  return isReadableRegularFile(fallback) ? fallback : null
}

async function openReadOnlySqlite(dbPath: string): Promise<SqliteDatabase | null> {
  try {
    const sqlite = (await import('node:sqlite')) as unknown as {
      DatabaseSync?: SqliteDatabaseSyncConstructor
    }
    const DatabaseSync = sqlite.DatabaseSync
    if (typeof DatabaseSync !== 'function') return null
    return new DatabaseSync(dbPath, {
      readOnly: true,
      timeout: SQLITE_READ_TIMEOUT_MS
    })
  } catch {
    return null
  }
}

function closeSqliteQuietly(db: SqliteDatabase | null): void {
  if (!db) return
  try {
    db.close()
  } catch {
    // ignore close failures
  }
}

/**
 * Look up `{ provider, model, effort }` for Orca main/child sessions from
 * `agent-session-domain.db` (`agent_session_records`), keyed by each valid input `orcaSessionId`.
 * Matches both bare UUID `session_id` rows and `structured-agent-session-<uuid>` rows.
 */
export async function loadOrcaSessionModels(
  dbPath: string | null | undefined,
  orcaSessionIds: readonly string[]
): Promise<OrcaSessionModelMap> {
  const out = new Map<string, OrcaSessionModelRecord>()
  if (!Array.isArray(orcaSessionIds) || orcaSessionIds.length === 0) {
    return out
  }

  // Build candidate DB session_id keys -> input orcaSessionIds (strict allowlist only)
  const candidateToInputs = new Map<string, Set<string>>()
  const registerCandidate = (candidate: string, inputId: string): void => {
    if (!SAFE_ORCA_ID_RE.test(candidate)) return
    let set = candidateToInputs.get(candidate)
    if (!set) {
      set = new Set<string>()
      candidateToInputs.set(candidate, set)
    }
    set.add(inputId)
  }

  for (const rawId of orcaSessionIds) {
    const safeId = sanitizeSafeOrcaId(rawId)
    if (!safeId) continue
    registerCandidate(safeId, safeId)
    const coreId = extractCoreSessionId(safeId)
    if (coreId) {
      registerCandidate(coreId, safeId)
      registerCandidate(`${STRUCTURED_SESSION_PREFIX}${coreId}`, safeId)
    }
  }

  if (candidateToInputs.size === 0) {
    return out
  }

  const resolvedPath = resolveReadableDbPath(dbPath, defaultOrcaSessionDbPath)
  if (!resolvedPath) {
    return out
  }

  let db: SqliteDatabase | null = null
  try {
    db = await openReadOnlySqlite(resolvedPath)
    if (!db) return out

    const candidates = [...candidateToInputs.keys()]
    const exactMatchTargets = new Set<string>()

    for (let offset = 0; offset < candidates.length; offset += SQL_VARIABLE_CHUNK) {
      const chunk = candidates.slice(offset, offset + SQL_VARIABLE_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT session_id, ` +
            `CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.provider') ELSE NULL END AS provider, ` +
            `CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.options.model') ELSE NULL END AS model, ` +
            `CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.options.effort') ELSE NULL END AS effort ` +
            `FROM agent_session_records WHERE session_id IN (${placeholders})`
        )
        .all(...chunk)

      for (const row of rows) {
        if (!isPlainObject(row) || typeof row.session_id !== 'string') continue
        const targets = candidateToInputs.get(row.session_id)
        if (!targets) continue
        const model = sanitizeShortToken(row.model, MAX_MODEL_LENGTH)
        if (!model) continue
        const record: OrcaSessionModelRecord = {
          provider: sanitizeShortToken(row.provider, MAX_PROVIDER_LENGTH),
          model,
          effort: sanitizeShortToken(row.effort, MAX_EFFORT_LENGTH)
        }
        for (const targetId of targets) {
          if (row.session_id === targetId) {
            exactMatchTargets.add(targetId)
            out.set(targetId, record)
          } else if (!exactMatchTargets.has(targetId) && !out.has(targetId)) {
            out.set(targetId, record)
          }
        }
      }
    }
  } catch {
    return out
  } finally {
    closeSqliteQuietly(db)
  }

  return out
}

/**
 * Look up task titles (`task_title` preferred, `display_name` fallback) from
 * `orchestration.db` (`tasks`) for the given task IDs.
 */
export async function loadOrcaTaskTitles(
  dbPath: string | null | undefined,
  taskIds: readonly string[]
): Promise<OrcaTaskTitleMap> {
  const out = new Map<string, string>()
  if (!Array.isArray(taskIds) || taskIds.length === 0) {
    return out
  }

  const uniqueSafeIds: string[] = []
  const seen = new Set<string>()
  for (const rawId of taskIds) {
    const safeId = sanitizeSafeOrcaId(rawId)
    if (!safeId || seen.has(safeId)) continue
    seen.add(safeId)
    uniqueSafeIds.push(safeId)
  }

  if (uniqueSafeIds.length === 0) {
    return out
  }

  const resolvedPath = resolveReadableDbPath(dbPath, defaultOrcaOrchestrationDbPath)
  if (!resolvedPath) {
    return out
  }

  let db: SqliteDatabase | null = null
  try {
    db = await openReadOnlySqlite(resolvedPath)
    if (!db) return out

    for (let offset = 0; offset < uniqueSafeIds.length; offset += SQL_VARIABLE_CHUNK) {
      const chunk = uniqueSafeIds.slice(offset, offset + SQL_VARIABLE_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT id, task_title, display_name FROM tasks WHERE id IN (${placeholders})`
        )
        .all(...chunk)

      for (const row of rows) {
        if (!isPlainObject(row) || typeof row.id !== 'string') continue
        if (!seen.has(row.id)) continue
        const title =
          sanitizeRawTaskTitle(row.task_title) ?? sanitizeRawTaskTitle(row.display_name)
        if (title) {
          out.set(row.id, title)
        }
      }
    }
  } catch {
    return out
  } finally {
    closeSqliteQuietly(db)
  }

  return out
}
