// Strictly read-only live route monitor collector for novarave.model-router (v2.3.3).
// Invokes Orca CLI & `ps` via execFile (never shell) with bounded timeouts, concurrency, and settled worker-show LRU cache.
import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { findOrcaCliBinary, isIsolatedCheckOrTestHost, resolveHomeDir } from '../storage-sync'
import {
  DEFAULT_LOCALE,
  pickText,
  type StageConfig,
  type StageId,
  type UiLocale
} from '../types'
import {
  buildSafePromptSummary,
  classifyStageFromModelAndText,
  computeStallLevel,
  extractReviewVerdict,
  isQualifiedReviewVerdict,
  parseHermesPsOutput,
  redactSensitiveText,
  resolveModelToPoolDisplayId,
  stripMarkdownForSnippet,
  stripOrcaMailBoilerplate
} from './classifier'
import {
  HERMES_SESSION_MODEL_SOURCE,
  clearHermesSessionCache,
  loadHermesSessionModels,
  scratchDirHashForOrcaSessionId,
  type HermesSessionModelMap
} from './hermes-sessions'
import {
  ORCA_SESSION_DB_MODEL_SOURCE,
  clearOrcaDbCache,
  defaultOrcaOrchestrationDbPath,
  defaultOrcaSessionDbPath,
  loadOrcaSessionModels,
  loadOrcaTaskTimings,
  loadOrcaTaskTitles,
  type OrcaSessionModelMap,
  type OrcaSessionModelRecord,
  type OrcaTaskTimingMap,
  type OrcaTaskTitleMap
} from './orca-db'
import { formatLiveStatusBar } from './status-bar'
import type {
  LiveAgentSession,
  LiveAgentState,
  LiveDispatchRecord,
  LiveHermesProcess,
  LiveMonitorSnapshot,
  LiveReviewVerdict,
  LiveStageAssessment,
  LiveStallLevel,
  LiveWorkspaceView
} from './types'

const execFileAsync = promisify(execFile)

const ORCA_CMD_TIMEOUT_MS = 4_000
const PS_CMD_TIMEOUT_MS = 2_000
const MAX_CMD_BUFFER_BYTES = 16 * 1024 * 1024
const WORKTREE_PS_INITIAL_LIMIT = 1000
const WORKTREE_PS_MAX_LIMIT = 5000
const MAX_SETTLED_CACHE_ENTRIES = 200
const MAX_WORKERS_PER_WORKSPACE = 8
const MAX_UNCACHED_WORKER_SHOW_PER_CYCLE = 20
const WORKER_SHOW_CONCURRENCY = 4
const MAX_WORKSPACES_IN_SNAPSHOT = 40
const MAX_AGENTS_PER_WORKSPACE = 16
const MAX_DISPATCHES_PER_WORKSPACE = 12
const MAX_HERMES_PROCESSES = 20
export const MAX_LIVE_SNAPSHOT_BYTES = 200 * 1024

export interface StageDispatchRunRecord {
  runId: string
  stage: StageId
  repo: string
  pid?: number
  status: 'running' | 'ok' | 'failed'
  startedAt: number
  updatedAt: number
  current?: { index?: number; model?: string; dispatchId?: string | null }
  usedModel?: string
}

const STAGE_DISPATCH_RUN_STALE_MS = 3 * 3600_000
const STAGE_DISPATCH_RUN_KEEP_MS = 6 * 3600_000
const MAX_STAGE_DISPATCH_RUN_FILE_CACHE = 512

const stageDispatchRunFileCache = new Map<
  string,
  { mtimeMs: number; size: number; parsed: StageDispatchRunRecord | null }
>()

function parseStageDispatchRun(raw: unknown): StageDispatchRunRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const stage = String(obj.stage ?? '')
  if (!['plan', 'build', 'review', 'ops'].includes(stage)) return null
  const updatedAt = Number(obj.updatedAt) || 0
  if (!updatedAt) return null
  const status =
    obj.status === 'ok' || obj.status === 'failed' || obj.status === 'running'
      ? obj.status
      : null
  if (!status) return null
  const rawPid = Number(obj.pid)
  const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : undefined
  const cur =
    obj.current && typeof obj.current === 'object'
      ? (obj.current as Record<string, unknown>)
      : null
  const out: StageDispatchRunRecord = {
    runId: String(obj.runId ?? ''),
    stage: stage as StageId,
    repo: typeof obj.repo === 'string' ? obj.repo : '',
    ...(pid !== undefined ? { pid } : {}),
    status,
    startedAt: Number(obj.startedAt) || updatedAt,
    updatedAt
  }
  if (cur) {
    out.current = {
      ...(Number.isFinite(Number(cur.index)) ? { index: Number(cur.index) } : {}),
      ...(typeof cur.model === 'string' ? { model: cur.model } : {}),
      ...(typeof cur.dispatchId === 'string'
        ? { dispatchId: cur.dispatchId }
        : { dispatchId: null })
    }
  }
  if (typeof obj.usedModel === 'string') out.usedModel = obj.usedModel
  return out
}

export function loadStageDispatchRuns(
  nowMs: number,
  dir: string = process.env.MODEL_ROUTER_STAGE_RUNS_DIR ||
    join(resolveHomeDir(), '.orca', 'stage-dispatch-runs')
): StageDispatchRunRecord[] {
  const dirPrefix = dir.endsWith(sep) ? dir : `${dir}${sep}`
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    for (const key of stageDispatchRunFileCache.keys()) {
      if (key.startsWith(dirPrefix)) {
        stageDispatchRunFileCache.delete(key)
      }
    }
    return []
  }

  if (stageDispatchRunFileCache.size > MAX_STAGE_DISPATCH_RUN_FILE_CACHE) {
    stageDispatchRunFileCache.clear()
  }

  const seenPaths = new Set<string>()
  const out: StageDispatchRunRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const filePath = join(dir, name)
    seenPaths.add(filePath)
    try {
      const st = statSync(filePath)
      const cached = stageDispatchRunFileCache.get(filePath)
      let parsed: StageDispatchRunRecord | null
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        parsed = cached.parsed
      } else {
        parsed = parseStageDispatchRun(JSON.parse(readFileSync(filePath, 'utf8')))
        if (
          stageDispatchRunFileCache.size >= MAX_STAGE_DISPATCH_RUN_FILE_CACHE &&
          !stageDispatchRunFileCache.has(filePath)
        ) {
          stageDispatchRunFileCache.clear()
        }
        stageDispatchRunFileCache.set(filePath, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          parsed
        })
      }
      if (!parsed) continue
      if (nowMs - parsed.updatedAt > STAGE_DISPATCH_RUN_KEEP_MS) continue
      out.push(parsed)
    } catch {
      // ignore malformed / concurrently-replaced run files
    }
  }

  for (const key of stageDispatchRunFileCache.keys()) {
    if (key.startsWith(dirPrefix) && !seenPaths.has(key)) {
      stageDispatchRunFileCache.delete(key)
    }
  }

  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

function normalizeComparePath(p: string | null | undefined): string {
  if (!p) return ''
  const trimmed = p.trim()
  if (!trimmed) return ''
  const normalized = trimmed.replace(/\\/g, '/')
  if (/^\/+$/.test(normalized)) return '/'
  if (/^[a-zA-Z]:\/+$/.test(normalized)) return `${normalized.slice(0, 2)}/`
  return normalized.replace(/\/+$/, '')
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    return code === 'EPERM'
  }
}

export function pickActiveStageDispatchRun(
  runs: readonly StageDispatchRunRecord[],
  target: {
    repo: string
    displayName: string
    path: string
    dispatchIds?: readonly string[]
    liveDispatchIds?: ReadonlySet<string>
    settledDispatchIds?: ReadonlySet<string>
    isPidAlive?: (pid: number) => boolean
  },
  nowMs: number
): StageDispatchRunRecord | null {
  const checkPidAlive = target.isPidAlive ?? defaultIsPidAlive
  const liveIds = target.liveDispatchIds
  const settledIds = target.settledDispatchIds
  const active = runs.filter((r) => {
    if (r.status !== 'running' || nowMs - r.updatedAt > STAGE_DISPATCH_RUN_STALE_MS) {
      return false
    }
    const dispatchId = r.current?.dispatchId ?? null
    if (dispatchId) {
      if (settledIds?.has(dispatchId)) return false
      if (liveIds?.has(dispatchId)) return true
      if (typeof r.pid === 'number' && r.pid > 0 && !checkPidAlive(r.pid)) {
        return false
      }
      return true
    }
    if (typeof r.pid === 'number' && r.pid > 0 && !checkPidAlive(r.pid)) {
      return false
    }
    return true
  })
  if (active.length === 0) return null
  const ids = new Set(target.dispatchIds ?? [])
  for (const r of active) {
    if (r.current?.dispatchId && ids.has(r.current.dispatchId)) return r
  }
  const normTargetPath = normalizeComparePath(target.path)
  const pathBasename = normTargetPath.split('/').filter(Boolean).pop() ?? ''
  const shortKeys = [target.repo, target.displayName, pathBasename]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
  for (const r of active) {
    if (r.current?.dispatchId) continue
    const rRepo = normalizeComparePath(r.repo)
    if (!rRepo) continue
    if (/^path:/i.test(rRepo) || rRepo.includes('/') || rRepo.includes('\\')) {
      const normRunPath = normalizeComparePath(rRepo.replace(/^path:/i, ''))
      if (
        normRunPath &&
        normTargetPath &&
        normRunPath.toLowerCase() === normTargetPath.toLowerCase()
      ) {
        return r
      }
      continue
    }
    const shortRunRepo = rRepo.replace(/^(?:name|id):/i, '').trim().toLowerCase()
    if (shortRunRepo && shortKeys.includes(shortRunRepo)) return r
  }
  return null
}

export interface LiveCommandRunner {
  exec: (
    bin: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number }
  ) => Promise<{ stdout: string; stderr?: string }>
}

const defaultLiveCommandRunner: LiveCommandRunner = {
  async exec(bin, args, options) {
    const res = await execFileAsync(bin, [...args], {
      timeout: options.timeout,
      maxBuffer: options.maxBuffer
    })
    return {
      stdout: typeof res.stdout === 'string' ? res.stdout : String(res.stdout ?? ''),
      stderr: typeof res.stderr === 'string' ? res.stderr : String(res.stderr ?? '')
    }
  }
}

interface RawWorkerShowData {
  dispatchId: string
  taskId: string | null
  runId: string | null
  followUpOf: string | null
  state: string | null
  stage: string | null
  liveness: string | null
  waitingOnHuman: string | null
  terminal: string | null
  sessionId: string | null
  paneKey: string | null
  workspace: string | null
  parentHandles: string[]
  model: string | null
  effort: string | null
  modelSource: string | null
  progressSnippet: string | null
}

interface RawWorkerListItem {
  dispatchId: string
  taskId: string | null
  runId: string | null
  state: string
  liveness: string | null
  agent: string | null
  terminal: string | null
  sessionId: string | null
  workspace: string | null
  parentHandles: string[]
}

interface RawInboxEntry {
  dispatchId: string | null
  taskId: string | null
  type: string | null
  from: string | null
  subject: string | null
  body: string | null
  handled: boolean
  verdict: LiveReviewVerdict | null
  subjectSnippet: string | null
}

interface RawWorktreeEntry {
  worktreeId: string
  repoId: string | null
  repo: string
  displayName: string
  path: string
  branch: string
  status: string
  isActive: boolean
  isMainWorktree: boolean
  workspaceKind: string
  parentWorktreeId: string | null
  childWorktreeIds: string[]
  rawAgents: unknown[]
}

interface ParsedWorktreePsResult {
  worktrees: RawWorktreeEntry[]
  truncated: boolean
  totalCount: number | null
}

const settledWorkerShowCache = new Map<string, RawWorkerShowData>()
let collectorCacheEpoch = 0

interface AgentTurnTrackEntry {
  workingStartedAt: number | null
  lastTurnDurationMs: number | null
}

const MAX_AGENT_TURN_CACHE = 1024
const agentTurnStateCache = new Map<string, AgentTurnTrackEntry>()

export function trackAgentTurnDuration(
  key: string,
  state: LiveAgentState,
  stateStartedAt: number | null,
  nowMs: number
): number | null {
  if (!key) return null
  const validStart =
    typeof stateStartedAt === 'number' && Number.isFinite(stateStartedAt) && stateStartedAt > 0
      ? stateStartedAt
      : null
  let entry = agentTurnStateCache.get(key)
  if (!entry) {
    entry = { workingStartedAt: null, lastTurnDurationMs: null }
    if (agentTurnStateCache.size >= MAX_AGENT_TURN_CACHE) {
      const oldestKey = agentTurnStateCache.keys().next().value
      if (oldestKey !== undefined) agentTurnStateCache.delete(oldestKey)
    }
    agentTurnStateCache.set(key, entry)
  } else {
    // Refresh insertion order for bounded LRU eviction
    agentTurnStateCache.delete(key)
    agentTurnStateCache.set(key, entry)
  }

  if (state === 'working') {
    if (entry.workingStartedAt === null) {
      entry.workingStartedAt = validStart ?? nowMs
    } else if (validStart !== null && validStart > entry.workingStartedAt) {
      // A newer working turn started without an observed done state in between
      entry.workingStartedAt = validStart
    }
    return entry.lastTurnDurationMs
  }

  if (state === 'waiting' || state === 'blocked') {
    // Turn is still in progress while waiting on human confirmation
    return entry.lastTurnDurationMs
  }

  // state === 'done': freeze turn duration if we observed the active start
  if (entry.workingStartedAt !== null) {
    const endedAt =
      validStart !== null && validStart >= entry.workingStartedAt ? validStart : nowMs
    entry.lastTurnDurationMs = Math.max(0, endedAt - entry.workingStartedAt)
    entry.workingStartedAt = null
  }
  return entry.lastTurnDurationMs
}

interface WorkspaceWorkflowTrackEntry {
  startedAt: number | null
  lastBusyAt: number | null
  endedAt: number | null
  frozenDurationMs: number | null
}

export const WORKFLOW_IDLE_GRACE_MS = 30_000
const MAX_WORKSPACE_WORKFLOW_CACHE = 512
const workspaceWorkflowCache = new Map<string, WorkspaceWorkflowTrackEntry>()

export function trackWorkspaceWorkflowDuration(
  worktreeId: string,
  isBusy: boolean,
  nowMs: number,
  graceMs: number = WORKFLOW_IDLE_GRACE_MS,
  initialStartedAt: number | null = null
): {
  runStartedAt: number | null
  runCompletedAt: number | null
  totalDurationMs: number
  isRunActive: boolean
} | null {
  if (!worktreeId) return null
  let entry = workspaceWorkflowCache.get(worktreeId)
  if (!entry) {
    if (!isBusy) {
      // Never cache idle worktrees that have no active or frozen workflow
      return null
    }
    entry = { startedAt: null, lastBusyAt: null, endedAt: null, frozenDurationMs: null }
    if (workspaceWorkflowCache.size >= MAX_WORKSPACE_WORKFLOW_CACHE) {
      // Prefer evicting a frozen (inactive) entry before touching any active/grace-window workflow
      let evictKey: string | undefined
      for (const [k, v] of workspaceWorkflowCache) {
        if (v.startedAt === null) {
          evictKey = k
          break
        }
      }
      if (evictKey === undefined) {
        evictKey = workspaceWorkflowCache.keys().next().value
      }
      if (evictKey !== undefined) workspaceWorkflowCache.delete(evictKey)
    }
    workspaceWorkflowCache.set(worktreeId, entry)
  } else {
    workspaceWorkflowCache.delete(worktreeId)
    workspaceWorkflowCache.set(worktreeId, entry)
  }

  if (isBusy) {
    if (entry.startedAt === null) {
      const validSeed =
        typeof initialStartedAt === 'number' &&
        Number.isFinite(initialStartedAt) &&
        initialStartedAt > 0 &&
        initialStartedAt <= nowMs
          ? initialStartedAt
          : null
      entry.startedAt = validSeed ?? nowMs
      entry.endedAt = null
      entry.frozenDurationMs = null
    }
    entry.lastBusyAt = nowMs
    return {
      runStartedAt: entry.startedAt,
      runCompletedAt: null,
      totalDurationMs: Math.max(0, nowMs - entry.startedAt),
      isRunActive: true
    }
  }

  if (entry.startedAt !== null && entry.lastBusyAt !== null) {
    if (nowMs - entry.lastBusyAt < graceMs) {
      // Multi-phase handoff grace window: keep ONE continuous workflow timer
      return {
        runStartedAt: entry.startedAt,
        runCompletedAt: null,
        totalDurationMs: Math.max(0, nowMs - entry.startedAt),
        isRunActive: true
      }
    }
    // Truly idle past grace window: freeze at lastBusyAt (zero grace padding)
    entry.frozenDurationMs = Math.max(0, entry.lastBusyAt - entry.startedAt)
    entry.endedAt = entry.lastBusyAt
    entry.startedAt = null
    entry.lastBusyAt = null
  }

  if (entry.frozenDurationMs !== null) {
    return {
      runStartedAt: null,
      runCompletedAt: entry.endedAt,
      totalDurationMs: entry.frozenDurationMs,
      isRunActive: false
    }
  }
  return null
}

export function clearLiveCollectorCache(): void {
  collectorCacheEpoch += 1
  settledWorkerShowCache.clear()
  stageDispatchRunFileCache.clear()
  agentTurnStateCache.clear()
  workspaceWorkflowCache.clear()
  clearOrcaDbCache()
  clearHermesSessionCache()
}

export function getSettledWorkerShowCacheSize(): number {
  return settledWorkerShowCache.size
}

const HANDLE_ALIAS_PREFIXES = ['orca_session_id:', 'terminal:', 'pty:', 'pane:'] as const

function normalizeHandleAliases(value: string | null | undefined): string[] {
  if (!value) return []
  const trimmed = value.trim()
  if (!trimmed) return []
  const aliases = [trimmed]
  for (const prefix of HANDLE_ALIAS_PREFIXES) {
    if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
      aliases.push(trimmed.slice(prefix.length))
    }
  }
  return aliases
}

function setSettledCache(dispatchId: string, data: RawWorkerShowData): void {
  if (settledWorkerShowCache.has(dispatchId)) {
    settledWorkerShowCache.delete(dispatchId)
  }
  settledWorkerShowCache.set(dispatchId, data)
  if (settledWorkerShowCache.size > MAX_SETTLED_CACHE_ENTRIES) {
    const oldestKey = settledWorkerShowCache.keys().next().value
    if (oldestKey !== undefined) {
      settledWorkerShowCache.delete(oldestKey)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function readTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return null
}

function safeJsonParse(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

function isSettledWorker(
  state: string | null,
  liveness: string | null,
  stage?: string | null
): boolean {
  const livenessLower = (liveness ?? '').toLowerCase()
  const stateLower = (state ?? '').toLowerCase()
  const stageLower = (stage ?? '').toLowerCase()
  if (livenessLower === 'exited' || stageLower === 'settled') {
    return true
  }
  return (
    stateLower === 'succeeded' ||
    stateLower === 'failed' ||
    stateLower === 'stopped' ||
    stateLower === 'cancelled' ||
    stateLower === 'completed'
  )
}

function isLiveWorker(state: string | null, liveness: string | null): boolean {
  const livenessLower = (liveness ?? '').toLowerCase()
  if (livenessLower === 'live') {
    return !isSettledWorker(state, 'unknown')
  }
  if (livenessLower === 'exited') {
    return false
  }
  const stateLower = (state ?? '').toLowerCase()
  return (
    stateLower === 'ready' ||
    stateLower === 'running' ||
    stateLower === 'working' ||
    stateLower === 'starting'
  )
}

const TERMINAL_DISPATCH_STATES = new Set([
  'succeeded',
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'stopped',
  'error',
  'done',
  'exited'
])

const SHELL_EXECUTE_TOOLS = new Set([
  'execute',
  'shell',
  'bash',
  'terminal',
  'run_command',
  'exec_command',
  'exec'
])

const DISPATCH_WAIT_COMMAND_RE = /\bstage-dispatch\.py\b|\borca\s+orchestration\b/i

function isActiveLiveChildDispatch(d: LiveDispatchRecord): boolean {
  const livenessLower = (d.liveness ?? '').trim().toLowerCase()
  if (livenessLower !== 'live') {
    return false
  }
  const stageLower = (d.stage ?? '').trim().toLowerCase()
  if (stageLower === 'settled') {
    return false
  }
  const stateLower = (d.state ?? '').trim().toLowerCase()
  if (!stateLower || stateLower === 'unknown' || TERMINAL_DISPATCH_STATES.has(stateLower)) {
    return false
  }
  return true
}

function isDispatchWaitToolActivity(
  toolName: string | null,
  rawToolInput: unknown,
  toolInputSnippet: string | null
): boolean {
  const lower = (toolName ?? '').trim().toLowerCase()
  if (!SHELL_EXECUTE_TOOLS.has(lower)) {
    return false
  }
  const rawStr =
    readString(rawToolInput) ??
    (isRecord(rawToolInput)
      ? (readString(rawToolInput.command) ?? readString(rawToolInput.cmd))
      : null)
  return (
    (rawStr !== null && DISPATCH_WAIT_COMMAND_RE.test(rawStr)) ||
    (toolInputSnippet !== null && DISPATCH_WAIT_COMMAND_RE.test(toolInputSnippet))
  )
}

function extractExplicitParentHandles(
  obj: Record<string, unknown>,
  ownWorkerHandles: ReadonlySet<string>
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const addCandidate = (value: string | null, rejectOwnOverlap: boolean): void => {
    const aliases = normalizeHandleAliases(value)
    if (aliases.length === 0) return
    if (rejectOwnOverlap && aliases.some((a) => ownWorkerHandles.has(a))) {
      return
    }
    for (const alias of aliases) {
      if (!seen.has(alias)) {
        seen.add(alias)
        out.push(alias)
      }
    }
  }
  for (const key of [
    'parentSessionId',
    'parentConversationId',
    'callerSessionId',
    'coordinatorSessionId',
    'coordinatorHandle',
    'parentHandle',
    'parentPaneKey',
    'requestedBy'
  ]) {
    addCandidate(readString(obj[key]), false)
  }
  addCandidate(readString(obj.from), true)
  return out
}

function hasAnyHandleOverlap(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined
): boolean {
  if (!a || !b || a.size === 0 || b.size === 0) return false
  for (const h of a) {
    if (b.has(h)) return true
  }
  return false
}

function normalizeAgentState(rawState: unknown): LiveAgentState {
  const lower = typeof rawState === 'string' ? rawState.trim().toLowerCase() : ''
  if (
    lower === 'working' ||
    lower === 'running' ||
    lower === 'in-progress' ||
    lower === 'in_progress'
  ) {
    return 'working'
  }
  if (lower === 'blocked') {
    return 'blocked'
  }
  if (lower === 'waiting' || lower === 'permission' || lower === 'waiting_on_human') {
    return 'waiting'
  }
  return 'done'
}

function parseWorktreePsResult(stdout: string): ParsedWorktreePsResult | null {
  const parsed = safeJsonParse(stdout)
  if (!isRecord(parsed)) return null

  let container: Record<string, unknown> | null = null
  let list: unknown[] | null = null
  if (parsed.ok === true && isRecord(parsed.result) && Array.isArray(parsed.result.worktrees)) {
    container = parsed.result
    list = parsed.result.worktrees
  } else if (Array.isArray(parsed.worktrees)) {
    container = parsed
    list = parsed.worktrees
  }
  if (!list || !container) return null

  const truncated = container.truncated === true
  const totalCount =
    typeof container.totalCount === 'number' && Number.isFinite(container.totalCount)
      ? container.totalCount
      : null

  const out: RawWorktreeEntry[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const worktreeId = readString(item.worktreeId)
    if (!worktreeId) continue
    const displayName =
      readString(item.displayName) ??
      readString(item.repo) ??
      worktreeId.split(/[\\/]/).pop() ??
      worktreeId
    const childIds = Array.isArray(item.childWorktreeIds)
      ? item.childWorktreeIds.filter(
          (c): c is string => typeof c === 'string' && c.trim().length > 0
        )
      : []

    out.push({
      worktreeId,
      repoId: readString(item.repoId),
      repo: readString(item.repo) ?? displayName,
      displayName,
      path: typeof item.path === 'string' ? item.path : '',
      branch: typeof item.branch === 'string' ? item.branch : '',
      status: readString(item.status) ?? readString(item.workspaceStatus) ?? 'idle',
      isActive: item.isActive === true,
      isMainWorktree: item.isMainWorktree === true,
      workspaceKind: readString(item.workspaceKind) ?? 'worktree',
      parentWorktreeId: readString(item.parentWorktreeId),
      childWorktreeIds: childIds,
      rawAgents: Array.isArray(item.agents) ? item.agents : []
    })
  }
  return { worktrees: out, truncated, totalCount }
}

function parseWorkerList(stdout: string): RawWorkerListItem[] | null {
  const parsed = safeJsonParse(stdout)
  if (!isRecord(parsed)) return null

  let list: unknown[] | null = null
  if (parsed.ok === true && isRecord(parsed.result) && Array.isArray(parsed.result.workers)) {
    list = parsed.result.workers
  } else if (Array.isArray(parsed.workers)) {
    list = parsed.workers
  }
  if (!list) return null

  const out: RawWorkerListItem[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const dispatchId = readString(item.dispatchId)
    if (!dispatchId) continue
    const terminal = readString(item.terminal)
    const sessionId = readString(item.orcaSessionId) ?? readString(item.sessionId)
    const ownHandles = new Set([
      ...normalizeHandleAliases(terminal),
      ...normalizeHandleAliases(sessionId)
    ])
    out.push({
      dispatchId,
      taskId: readString(item.taskId),
      runId: readString(item.runId),
      state: readString(item.state) ?? 'unknown',
      liveness: readString(item.liveness),
      agent: readString(item.agent),
      terminal,
      sessionId,
      workspace: readString(item.workspace),
      parentHandles: extractExplicitParentHandles(item, ownHandles)
    })
  }
  return out
}

function parseWorkerShow(stdout: string, fallbackDispatchId: string): RawWorkerShowData | null {
  const parsed = safeJsonParse(stdout)
  if (!isRecord(parsed)) return null
  const result = parsed.ok === true && isRecord(parsed.result) ? parsed.result : parsed
  const dispatchId = readString(result.dispatchId) ?? fallbackDispatchId

  let model: string | null = null
  let effort: string | null = null
  let modelSource: string | null = null

  if (isRecord(result.settings)) {
    const runtime = isRecord(result.settings.runtime) ? result.settings.runtime : null
    const configured = isRecord(result.settings.configured) ? result.settings.configured : null
    if (runtime && readString(runtime.model)) {
      model = readString(runtime.model)
      effort = readString(runtime.effort)
      modelSource = readString(runtime.source) ?? 'runtime'
    } else if (configured && readString(configured.model)) {
      model = readString(configured.model)
      effort = readString(configured.effort)
      modelSource = 'configured'
    }
  }

  const terminal = readString(result.terminal)
  const sessionId = readString(result.orcaSessionId) ?? readString(result.sessionId)
  const paneKey = readString(result.paneKey) ?? readString(result.address)
  const ownHandles = new Set([
    ...normalizeHandleAliases(terminal),
    ...normalizeHandleAliases(sessionId),
    ...normalizeHandleAliases(paneKey)
  ])

  return {
    dispatchId,
    taskId: readString(result.taskId),
    runId: readString(result.runId),
    followUpOf: readString(result.followUpOf),
    state: readString(result.state),
    stage: readString(result.stage),
    liveness: readString(result.liveness),
    waitingOnHuman: readString(result.waitingOnHuman),
    terminal,
    sessionId,
    paneKey,
    workspace: readString(result.workspace),
    parentHandles: extractExplicitParentHandles(result, ownHandles),
    model,
    effort,
    modelSource,
    progressSnippet: redactSensitiveText(readString(result.progress), 160)
  }
}

function parseInbox(stdout: string): RawInboxEntry[] | null {
  const parsed = safeJsonParse(stdout)
  if (!isRecord(parsed)) return null

  let list: unknown[] | null = null
  if (parsed.ok === true && isRecord(parsed.result) && Array.isArray(parsed.result.messages)) {
    list = parsed.result.messages
  } else if (Array.isArray(parsed.messages)) {
    list = parsed.messages
  }
  if (!list) return null

  const out: RawInboxEntry[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const payload = isRecord(item.payload) ? item.payload : null
    const dispatchId = payload ? readString(payload.dispatchId) : null
    const taskId = payload ? readString(payload.taskId) : null
    const type = readString(item.type)
    const subject = readString(item.subject)
    const body = readString(item.body)
    const handled = item.handled === true
    const verdict = extractReviewVerdict(subject, body, type)
    if (handled && verdict === 'ESCALATION') {
      continue
    }
    out.push({
      dispatchId,
      taskId,
      type,
      from: readString(item.from),
      subject,
      body,
      handled,
      verdict,
      subjectSnippet: redactSensitiveText(subject, 160)
    })
  }
  return out
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const poolSize = Math.max(1, Math.min(limit, items.length))

  const workers = Array.from({ length: poolSize }, async () => {
    while (nextIdx < items.length) {
      const current = nextIdx
      nextIdx += 1
      results[current] = await worker(items[current]!)
    }
  })

  await Promise.all(workers)
  return results
}

function inferRepoFromWorkspaceKey(workspace: string | null): string | null {
  if (!workspace) return null
  const pathPart = workspace.includes('::')
    ? workspace.split('::').slice(1).join('::')
    : workspace
  const segments = pathPart.split(/[\\/]/).filter(Boolean)
  if (segments.length === 0) return null
  const workspacesIdx = segments.lastIndexOf('workspaces')
  if (workspacesIdx >= 0 && workspacesIdx + 1 < segments.length) {
    return segments[workspacesIdx + 1] ?? null
  }
  return segments[segments.length - 1] ?? null
}

const KNOWN_AGENT_PREFIXES = new Set([
  'antigravity',
  'codex',
  'claude',
  'hermes',
  'opencode',
  'opencode2'
])

function combineAgentAndModel(
  agentField: string | null,
  showModel: string | null
): {
  agentType: string | null
  fullModel: string | null
} {
  let agentType: string | null = null
  let listModel: string | null = null
  if (agentField) {
    const slashIdx = agentField.indexOf('/')
    if (slashIdx > 0) {
      agentType = agentField.slice(0, slashIdx)
      listModel = agentField
    } else {
      agentType = agentField
    }
  }

  if (showModel) {
    const agentLower = agentType?.toLowerCase() ?? null
    if (showModel.includes('/')) {
      const firstSegment = showModel.split('/')[0]!.toLowerCase()
      if (KNOWN_AGENT_PREFIXES.has(firstSegment)) {
        return { agentType: agentType ?? firstSegment, fullModel: showModel }
      }
      if (agentLower && KNOWN_AGENT_PREFIXES.has(agentLower)) {
        return { agentType, fullModel: `${agentType}/${showModel}` }
      }
      return { agentType: agentType ?? firstSegment, fullModel: showModel }
    }
    if (agentLower && KNOWN_AGENT_PREFIXES.has(agentLower)) {
      return { agentType, fullModel: `${agentType}/${showModel}` }
    }
    return { agentType, fullModel: showModel }
  }

  return { agentType, fullModel: listModel }
}

function formatOrcaSessionModel(
  record: OrcaSessionModelRecord,
  fallbackAgentType: string | null,
  stages: Record<StageId, StageConfig> | null
): string | null {
  const rawModel = record.model?.trim()
  if (!rawModel) return null
  const provider = record.provider?.trim() || fallbackAgentType?.trim() || null
  const providerLower = provider?.toLowerCase() ?? ''

  if (providerLower === 'hermes') {
    if (rawModel.includes('/')) {
      return combineAgentAndModel('hermes', rawModel).fullModel
    }
    // Orca's agent-session-domain.db can store Hermes models as colon-delimited strings
    // such as `<channel>:<model>` or `custom:<channel>:<model>`.
    let normalized = rawModel
    if (normalized.toLowerCase().startsWith('custom:')) {
      normalized = normalized.slice('custom:'.length)
    }
    const colonIdx = normalized.indexOf(':')
    if (colonIdx > 0 && !normalized.toLowerCase().startsWith('cn:')) {
      const channel = normalized.slice(0, colonIdx)
      const leaf = normalized.slice(colonIdx + 1)
      if (channel && leaf) {
        return `hermes/${channel}/${leaf}`
      }
    }
    return resolveModelToPoolDisplayId(normalized, stages)
  }

  return combineAgentAndModel(provider, rawModel).fullModel
}

function collectRawAgentLookupIds(
  rawAgents: readonly unknown[],
  sessionIds: Set<string>,
  taskIds: Set<string>
): void {
  for (const raw of rawAgents) {
    if (!isRecord(raw)) continue
    const sessionId = readString(raw.orcaSessionId)
    if (sessionId) {
      sessionIds.add(sessionId)
    }
    const rawTaskId = readString(raw.taskId) ?? extractTaskIdFromPrompt(readString(raw.prompt))
    if (rawTaskId) {
      taskIds.add(rawTaskId)
    }
    if (Array.isArray(raw.children) && raw.children.length > 0) {
      collectRawAgentLookupIds(raw.children, sessionIds, taskIds)
    }
  }
}

const ORCA_EXPLICIT_TASK_ID_RE = /\bYour task ID is:\s*(task_[a-zA-Z0-9_-]+)/i
const ORCA_FALLBACK_TASK_ID_RE = /\btask_[a-f0-9]{6,}\b/
const ORCA_TASK_MARKER_RE = /===\s*TASK\s*===/i
const ORCA_WORKER_PREAMBLE_RE =
  /You are working inside Orca|Your task ID is:|You are a dispatched worker|=== CLI COMMANDS ===/i

export function extractTaskIdFromPrompt(rawPrompt: string | null | undefined): string | null {
  if (typeof rawPrompt !== 'string' || !rawPrompt) {
    return null
  }
  const explicit = ORCA_EXPLICIT_TASK_ID_RE.exec(rawPrompt)
  if (explicit?.[1]) {
    return explicit[1]
  }
  const fallback = ORCA_FALLBACK_TASK_ID_RE.exec(rawPrompt)
  return fallback ? fallback[0] : null
}

export function stripOrcaWorkerBoilerplate(rawPrompt: string): string {
  const trimmed = rawPrompt.trim()
  if (!trimmed) {
    return ''
  }
  const markerMatch = ORCA_TASK_MARKER_RE.exec(trimmed)
  if (markerMatch) {
    const beforeMarker = trimmed.slice(0, markerMatch.index)
    if (ORCA_WORKER_PREAMBLE_RE.test(beforeMarker) || beforeMarker.trim().length === 0) {
      const after = trimmed.slice(markerMatch.index + markerMatch[0].length).trimStart()
      if (after.length > 0) {
        return after
      }
    }
  }
  return trimmed
}

function cleanRedactedSnippet(raw: string | null | undefined, maxLen = 160): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const mailStripped = stripOrcaMailBoilerplate(raw)
  const redacted = redactSensitiveText(mailStripped, Math.max(maxLen, 240))
  if (!redacted) {
    return null
  }
  const cleaned = stripMarkdownForSnippet(redacted)
  if (!cleaned) {
    return null
  }
  const safeLimit = Math.max(8, Math.floor(maxLen))
  if (cleaned.length > safeLimit) {
    return `${cleaned.slice(0, safeLimit - 1).trimEnd()}…`
  }
  return cleaned
}

function parseAgentEntry(
  raw: unknown,
  isChild: boolean,
  nowMs: number,
  stages: Record<StageId, StageConfig> | null,
  locale: UiLocale,
  workspaceDisplayName: string,
  dispatchByHandle: ReadonlyMap<string, LiveDispatchRecord>,
  workspaceDispatchByTaskId: ReadonlyMap<string, LiveDispatchRecord>,
  fallbackKeyPrefix: string,
  workspaceAgentHandles: Set<string>,
  representedDispatchIds: Set<string>,
  agentHandlesMap: Map<LiveAgentSession, Set<string>>,
  agentRunIdMap: Map<LiveAgentSession, string>,
  dispatchWaitAgents: Set<LiveAgentSession>,
  hermesSessionModels: HermesSessionModelMap | null,
  orcaSessionModels: OrcaSessionModelMap | null,
  orcaTaskTitles: OrcaTaskTitleMap | null
): LiveAgentSession[] {
  if (!isRecord(raw)) return []
  const orcaSessionId = readString(raw.orcaSessionId)
  const rawAddress = readString(raw.address)
  const terminalId = readString(raw.terminalId)
  const rawTerminal = readString(raw.terminal) ?? terminalId
  const rawConversationId = readString(raw.conversationId)
  const rawRunId = readString(raw.runId)
  const paneKey = readString(raw.paneKey) ?? rawAddress ?? orcaSessionId ?? fallbackKeyPrefix
  const agentType = readString(raw.agentType) ?? 'unknown'
  const state = normalizeAgentState(raw.state)

  const rawPrompt = readString(raw.prompt)
  const extractedTaskId = readString(raw.taskId) ?? extractTaskIdFromPrompt(rawPrompt)
  const isDispatchedPrompt =
    rawPrompt !== null &&
    (ORCA_WORKER_PREAMBLE_RE.test(rawPrompt) || ORCA_EXPLICIT_TASK_ID_RE.test(rawPrompt))
  const isSubworker = isChild || readString(raw.parentPaneKey) !== null || isDispatchedPrompt

  const wsNameLower = workspaceDisplayName.trim().toLowerCase()
  const rawConversationName = readString(raw.conversationName)
  const rawDisplayName = readString(raw.displayName)
  const rawTaskTitle = readString(raw.taskTitle)
  const distinctConvName =
    rawConversationName && rawConversationName.toLowerCase() !== wsNameLower
      ? rawConversationName
      : null
  const distinctDisplayName =
    rawDisplayName && rawDisplayName.toLowerCase() !== wsNameLower ? rawDisplayName : null

  const strippedPrompt = rawPrompt ? stripOrcaWorkerBoilerplate(rawPrompt) : null
  // Keep redacted prompt text strictly local for stage keyword inference; never surface raw prompt text in snapshots.
  const classificationPrompt = cleanRedactedSnippet(strippedPrompt, 160)
  const promptSnippet = buildSafePromptSummary({
    rawPrompt: strippedPrompt,
    taskId: extractedTaskId,
    locale
  })
  const toolName = readString(raw.toolName)
  const toolInputSnippet = redactSensitiveText(readString(raw.toolInput), 160)
  const lastMessageSnippet = cleanRedactedSnippet(readString(raw.lastAssistantMessage), 160)

  const mainAgent = isRecord(raw.mainAgent) ? raw.mainAgent : null
  const stateStartedAt =
    readTimestamp(raw.stateStartedAt) ?? readTimestamp(mainAgent?.stateStartedAt)
  const updatedAt = readTimestamp(raw.updatedAt) ?? readTimestamp(mainAgent?.updatedAt)

  const elapsedMs = stateStartedAt !== null ? Math.max(0, nowMs - stateStartedAt) : null
  const idleMs = updatedAt !== null ? Math.max(0, nowMs - updatedAt) : null
  const stallLevel = computeStallLevel(state, updatedAt, nowMs)

  const rawChildren = Array.isArray(raw.children) ? raw.children : []

  const ownHandles = [
    ...normalizeHandleAliases(paneKey),
    ...normalizeHandleAliases(rawAddress),
    ...normalizeHandleAliases(orcaSessionId),
    ...normalizeHandleAliases(rawTerminal),
    ...normalizeHandleAliases(rawConversationId)
  ]
  for (const h of ownHandles) {
    workspaceAgentHandles.add(h)
  }

  let linkedDispatch: LiveDispatchRecord | null = null
  for (const h of ownHandles) {
    const found = dispatchByHandle.get(h)
    if (found) {
      linkedDispatch = found
      representedDispatchIds.add(found.dispatchId)
      break
    }
  }
  if (!linkedDispatch && extractedTaskId) {
    const foundByTask = workspaceDispatchByTaskId.get(extractedTaskId)
    if (foundByTask) {
      linkedDispatch = foundByTask
      representedDispatchIds.add(foundByTask.dispatchId)
    }
  }

  const effectiveTaskId = extractedTaskId ?? linkedDispatch?.taskId ?? null
  const dbTaskTitle = effectiveTaskId ? (orcaTaskTitles?.get(effectiveTaskId) ?? null) : null
  const effectiveRawTaskTitle = rawTaskTitle ?? dbTaskTitle
  const preferredConversationName =
    distinctConvName ?? effectiveRawTaskTitle ?? distinctDisplayName ?? rawConversationName

  const conversationName = cleanRedactedSnippet(preferredConversationName, 80)
  const taskTitle = cleanRedactedSnippet(effectiveRawTaskTitle, 120)

  const combinedText = [
    taskTitle,
    classificationPrompt,
    linkedDispatch?.subjectSnippet,
    linkedDispatch?.progressSnippet
  ]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')

  // Look up real session models for chats that carry no linked dispatch model:
  // 1) Hermes state.db route (reflects runtime fallbacks for Hermes main chats)
  // 2) Orca agent-session-domain.db (covers Antigravity / Codex / Claude / OpenCode and Hermes fallback)
  let sessionModel: string | null = null
  let sessionEffort: string | null = null
  let sessionModelSource: string | null = null
  if (!linkedDispatch?.model && orcaSessionId) {
    if (hermesSessionModels) {
      const rawSessionModel = hermesSessionModels.get(
        scratchDirHashForOrcaSessionId(orcaSessionId)
      )
      if (rawSessionModel) {
        sessionModel = resolveModelToPoolDisplayId(rawSessionModel, stages)
        sessionModelSource = HERMES_SESSION_MODEL_SOURCE
      }
    }
    if (!sessionModel && orcaSessionModels) {
      const orcaRec = orcaSessionModels.get(orcaSessionId)
      if (orcaRec?.model) {
        const formatted = formatOrcaSessionModel(orcaRec, agentType, stages)
        if (formatted) {
          sessionModel = formatted
          sessionEffort = orcaRec.effort
          sessionModelSource = ORCA_SESSION_DB_MODEL_SOURCE
        }
      }
    }
  }

  const resolvedModel = linkedDispatch?.model ?? sessionModel
  const resolvedEffort = linkedDispatch?.model
    ? (linkedDispatch.effort ?? null)
    : sessionEffort
  const resolvedModelSource = linkedDispatch?.model
    ? (linkedDispatch.modelSource ?? null)
    : sessionModelSource

  const computedAssessment = classifyStageFromModelAndText({
    agentType,
    model: resolvedModel,
    effort: resolvedEffort,
    text: combinedText,
    toolName,
    verdict: linkedDispatch?.verdict ?? null,
    stages,
    isSubworker,
    locale
  })
  const stageAssessment =
    linkedDispatch &&
    linkedDispatch.stageAssessment.confidence === 'exact' &&
    linkedDispatch.stageAssessment.stage !== null &&
    computedAssessment.confidence !== 'exact'
      ? linkedDispatch.stageAssessment
      : computedAssessment

  const turnTrackKey = orcaSessionId ? `sess:${orcaSessionId}` : `pane:${paneKey}`
  const lastTurnDurationMs = trackAgentTurnDuration(turnTrackKey, state, stateStartedAt, nowMs)

  const currentSession = {
    paneKey,
    orcaSessionId,
    agentType,
    state,
    conversationName: conversationName ?? taskTitle,
    promptSnippet,
    toolName,
    toolInputSnippet,
    lastMessageSnippet,
    stateStartedAt,
    updatedAt,
    elapsedMs,
    ...(lastTurnDurationMs !== null ? { lastTurnDurationMs } : {}),
    idleMs,
    stallLevel,
    stageAssessment,
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(resolvedModelSource ? { modelSource: resolvedModelSource } : {}),
    ...(linkedDispatch ? { linkedDispatchId: linkedDispatch.dispatchId } : {}),
    ...(terminalId ? { terminalId } : {}),
    isChild: isSubworker,
    childrenCount: rawChildren.length
  } as LiveAgentSession

  agentHandlesMap.set(currentSession, new Set(ownHandles))
  if (rawRunId) {
    agentRunIdMap.set(currentSession, rawRunId)
  }
  if (isDispatchWaitToolActivity(toolName, raw.toolInput, toolInputSnippet)) {
    dispatchWaitAgents.add(currentSession)
  }

  const out: LiveAgentSession[] = [currentSession]
  for (let childIdx = 0; childIdx < rawChildren.length; childIdx += 1) {
    out.push(
      ...parseAgentEntry(
        rawChildren[childIdx],
        true,
        nowMs,
        stages,
        locale,
        workspaceDisplayName,
        dispatchByHandle,
        workspaceDispatchByTaskId,
        `${paneKey}#${childIdx}`,
        workspaceAgentHandles,
        representedDispatchIds,
        agentHandlesMap,
        agentRunIdMap,
        dispatchWaitAgents,
        hermesSessionModels,
        orcaSessionModels,
        orcaTaskTitles
      )
    )
  }
  return out
}

function agentSortRank(agent: LiveAgentSession): number {
  if (agent.state === 'working' && agent.stallLevel === 'danger') return 0
  if (agent.state === 'working' && agent.stallLevel === 'warning') return 1
  if (agent.state === 'blocked') return 2
  if (agent.state === 'waiting') return 3
  if (agent.state === 'working') return 4
  return 5
}

function selectActiveWorkspaceAssessment(
  agents: readonly LiveAgentSession[],
  dispatches: readonly LiveDispatchRecord[],
  locale: UiLocale
): LiveStageAssessment {
  const workingAgents = agents.filter((a) => a.state === 'working')
  const waitingAgents = agents.filter((a) => a.state === 'blocked' || a.state === 'waiting')
  const liveDispatches = dispatches.filter((d) => isLiveWorker(d.state, d.liveness))

  const exactLiveDispatch = liveDispatches.find(
    (d) => d.stageAssessment.stage !== null && d.stageAssessment.confidence === 'exact'
  )
  const bestWorkingAgent =
    workingAgents.find((a) => a.stageAssessment.confidence === 'exact') ??
    workingAgents.find((a) => a.stageAssessment.stage !== null) ??
    workingAgents[0] ??
    null

  if (
    exactLiveDispatch &&
    (!bestWorkingAgent || bestWorkingAgent.stageAssessment.confidence !== 'exact')
  ) {
    return exactLiveDispatch.stageAssessment
  }
  if (bestWorkingAgent) {
    return bestWorkingAgent.stageAssessment
  }

  const bestWaitingAgent =
    waitingAgents.find((a) => a.stageAssessment.stage !== null) ?? waitingAgents[0] ?? null
  if (bestWaitingAgent) {
    return bestWaitingAgent.stageAssessment
  }

  const anyLiveDispatch = liveDispatches[0] ?? null
  if (anyLiveDispatch) {
    return anyLiveDispatch.stageAssessment
  }

  return {
    stage: null,
    confidence: 'unknown',
    reason: pickText(locale, 'No active tasks in this project (idle)', '当前项目暂无活跃运行任务（空闲）')
  }
}

function resolveFocusedWorktreeIndex(
  worktrees: readonly RawWorktreeEntry[],
  focusedWorkspaceId?: string | null,
  focusedDisplayName?: string | null
): number {
  // Priority 1: Active worktree flag from un-truncated `worktree ps`
  const activeIdx = worktrees.findIndex((wt) => wt.isActive)
  if (activeIdx >= 0) return activeIdx

  // Priority 2: Explicit focusedWorkspaceId when no wt.isActive row is marked
  const targetId = focusedWorkspaceId?.trim() || null
  if (targetId) {
    const exactIdx = worktrees.findIndex((wt) => wt.worktreeId === targetId)
    if (exactIdx >= 0) return exactIdx

    let targetRepoPrefix: string | null = null
    let rawTargetPath: string | null = null
    const sepIdx = targetId.indexOf('::')
    if (sepIdx >= 0) {
      targetRepoPrefix = targetId.slice(0, sepIdx).trim() || null
      rawTargetPath = targetId.slice(sepIdx + 2)
    } else if (
      targetId.startsWith('/') ||
      targetId.startsWith('~') ||
      /^[a-zA-Z]:[\\/]/.test(targetId)
    ) {
      rawTargetPath = targetId
    }
    const normTargetPath = normalizeComparePath(rawTargetPath)

    if (normTargetPath) {
      const pathIdx = worktrees.findIndex((wt) => {
        if (normalizeComparePath(wt.path) === normTargetPath) return true
        const wtSepIdx = wt.worktreeId.indexOf('::')
        if (wtSepIdx >= 0) {
          const normWtSuffix = normalizeComparePath(wt.worktreeId.slice(wtSepIdx + 2))
          if (normWtSuffix === normTargetPath) return true
        }
        return rawTargetPath ? wt.worktreeId.endsWith(`::${rawTargetPath}`) : false
      })
      if (pathIdx >= 0) return pathIdx
    }

    const parentIdx = worktrees.findIndex((wt) => wt.childWorktreeIds.includes(targetId))
    if (parentIdx >= 0) return parentIdx

    if (targetRepoPrefix) {
      const sameRepoIndices: number[] = []
      for (let i = 0; i < worktrees.length; i += 1) {
        if (worktrees[i]!.repoId === targetRepoPrefix) {
          sameRepoIndices.push(i)
        }
      }
      if (sameRepoIndices.length > 0) {
        const mainSameRepo = sameRepoIndices.find((idx) => worktrees[idx]!.isMainWorktree)
        if (mainSameRepo !== undefined) return mainSameRepo
        return sameRepoIndices[0]!
      }
    }

    // Strict anti-cross-repo contagion: non-empty focusedWorkspaceId NEVER falls through to focusedDisplayName
    return -1
  }

  // Priority 3: Fallback focusedDisplayName ONLY when targetId is null/empty and strictly unique
  const targetName = focusedDisplayName?.trim() || null
  if (targetName) {
    const matchingIndices: number[] = []
    for (let i = 0; i < worktrees.length; i += 1) {
      if (worktrees[i]!.displayName === targetName) {
        matchingIndices.push(i)
      }
    }
    if (matchingIndices.length === 1) {
      return matchingIndices[0]!
    }
  }

  return -1
}

function workspaceEffectiveActiveScore(w: LiveWorkspaceView): number {
  return w.activeAgentCount + (w.childActiveCount ?? 0) + (w.hasActiveStageDispatch ? 1 : 0)
}

function measureSnapshotBytes(snapshot: LiveMonitorSnapshot): number {
  return Buffer.byteLength(JSON.stringify(snapshot), 'utf8')
}

export function enforceSnapshotByteBudget(
  snapshot: LiveMonitorSnapshot,
  maxBytes = MAX_LIVE_SNAPSHOT_BYTES
): LiveMonitorSnapshot {
  if (measureSnapshotBytes(snapshot) <= maxBytes) {
    return snapshot
  }

  const next: LiveMonitorSnapshot = {
    ...snapshot,
    workspaces: snapshot.workspaces.map((ws) => ({
      ...ws,
      agents: ws.agents.map((a) => ({ ...a })),
      dispatches: ws.dispatches.map((d) => ({ ...d }))
    })),
    hermesProcesses: snapshot.hermesProcesses.map((p) => ({ ...p }))
  }

  const pinnedId = next.pinnedWorkspaceId?.trim() || null
  const isPinned = (ws: LiveWorkspaceView): boolean =>
    Boolean(pinnedId && ws.worktreeId === pinnedId)
  const isProtected = (ws: LiveWorkspaceView): boolean => ws.isFocused || isPinned(ws)

  const trimProtectedWorkspaceDetail = (ws: LiveWorkspaceView, isFocusedWs: boolean): void => {
    for (const agent of ws.agents) {
      agent.lastMessageSnippet = null
      agent.toolInputSnippet = null
      agent.promptSnippet = null
    }
    for (const dispatch of ws.dispatches) {
      dispatch.subjectSnippet = null
      delete dispatch.progressSnippet
    }
    while (ws.dispatches.length > 0 && measureSnapshotBytes(next) > maxBytes) {
      ws.dispatches.pop()
    }
    while (ws.agents.length > 1 && measureSnapshotBytes(next) > maxBytes) {
      ws.agents.pop()
    }

    if (measureSnapshotBytes(next) > maxBytes && ws.agents.length === 1) {
      const primary = ws.agents[0]!
      primary.conversationName = primary.conversationName
        ? primary.conversationName.slice(0, 48)
        : null
      primary.toolName = primary.toolName ? primary.toolName.slice(0, 48) : null
      primary.paneKey = primary.paneKey.slice(0, 64)
      primary.stageAssessment = {
        ...primary.stageAssessment,
        reason: primary.stageAssessment.reason.slice(0, 64),
        ...(primary.stageAssessment.matchedModel
          ? { matchedModel: primary.stageAssessment.matchedModel.slice(0, 64) }
          : {})
      }
    }
    if (measureSnapshotBytes(next) > maxBytes && ws.agents.length > 0) {
      ws.agents = []
    }
    if (measureSnapshotBytes(next) > maxBytes) {
      ws.path = ws.path.slice(0, 80)
      ws.branch = ws.branch.slice(0, 64)
      ws.repo = ws.repo.slice(0, 64)
      ws.displayName = ws.displayName.slice(0, 64)
      ws.activeStageAssessment = {
        ...ws.activeStageAssessment,
        reason: ws.activeStageAssessment.reason.slice(0, 80)
      }
      if (isFocusedWs) {
        next.focusedDisplayName = next.focusedDisplayName
          ? next.focusedDisplayName.slice(0, 64)
          : null
        next.statusBarTooltip = next.statusBarTooltip.slice(0, 120)
        next.statusBarText = next.statusBarText.slice(0, 64)
        next.unavailableReason = next.unavailableReason
          ? next.unavailableReason.slice(0, 120)
          : null
      }
    }
    if (measureSnapshotBytes(next) > maxBytes) {
      ws.path = ''
      ws.branch = ''
      ws.repo = ws.repo.slice(0, 32)
      ws.displayName = ws.displayName.slice(0, 32)
      ws.activeStageAssessment = {
        stage: ws.activeStageAssessment.stage,
        confidence: ws.activeStageAssessment.confidence,
        reason: 'Snapshot trimmed'
      }
      if (isFocusedWs) {
        next.focusedDisplayName = ws.displayName
        next.statusBarTooltip = 'Live Monitor (trimmed)'
        next.statusBarText = next.statusBarText.slice(0, 32)
        next.unavailableReason = next.unavailableReason ? 'Live data trimmed' : null
      }
    }
    if (measureSnapshotBytes(next) > maxBytes) {
      ws.worktreeId = ws.worktreeId.slice(0, 128)
      ws.status = ws.status.slice(0, 32)
      ws.workspaceKind = ws.workspaceKind.slice(0, 32)
      if (isFocusedWs) {
        next.focusedWorkspaceId = ws.worktreeId
      } else {
        next.pinnedWorkspaceId = ws.worktreeId
      }
    }
  }

  // Pass 1: strip verbose snippets on non-protected workspaces (preserving focused + pinned)
  for (const ws of next.workspaces) {
    if (isProtected(ws)) continue
    for (const agent of ws.agents) {
      agent.lastMessageSnippet = null
      agent.toolInputSnippet = null
      agent.promptSnippet = null
    }
    for (const dispatch of ws.dispatches) {
      dispatch.subjectSnippet = null
      delete dispatch.progressSnippet
    }
  }
  if (measureSnapshotBytes(next) <= maxBytes) {
    return next
  }

  // Pass 2: trim non-protected workspaces' dispatches & agents
  for (const ws of next.workspaces) {
    if (isProtected(ws)) continue
    if (ws.dispatches.length > 2) ws.dispatches = ws.dispatches.slice(0, 2)
    if (ws.agents.length > 2) ws.agents = ws.agents.slice(0, 2)
  }
  if (measureSnapshotBytes(next) <= maxBytes) {
    return next
  }

  for (const ws of next.workspaces) {
    if (isProtected(ws)) continue
    ws.dispatches = []
    ws.agents = []
  }
  if (measureSnapshotBytes(next) <= maxBytes) {
    return next
  }

  // Pass 3: drop non-protected workspaces from tail (never drop focused or pinned)
  while (measureSnapshotBytes(next) > maxBytes) {
    let dropIdx = -1
    for (let i = next.workspaces.length - 1; i >= 0; i -= 1) {
      if (!isProtected(next.workspaces[i]!)) {
        dropIdx = i
        break
      }
    }
    if (dropIdx < 0) break
    next.workspaces.splice(dropIdx, 1)
  }
  if (measureSnapshotBytes(next) <= maxBytes) {
    return next
  }

  // Pass 4: trim Hermes processes, then non-focused pinned workspace, then focused workspace
  while (next.hermesProcesses.length > 0 && measureSnapshotBytes(next) > maxBytes) {
    next.hermesProcesses.pop()
  }
  if (measureSnapshotBytes(next) <= maxBytes) {
    return next
  }

  const pinnedNonFocused = next.workspaces.find((ws) => !ws.isFocused && isPinned(ws))
  if (pinnedNonFocused) {
    trimProtectedWorkspaceDetail(pinnedNonFocused, false)
    if (measureSnapshotBytes(next) <= maxBytes) {
      return next
    }
  }

  const focused = next.workspaces.find((ws) => ws.isFocused)
  if (focused) {
    trimProtectedWorkspaceDetail(focused, true)
  } else if (measureSnapshotBytes(next) > maxBytes) {
    next.focusedWorkspaceId = next.focusedWorkspaceId ? next.focusedWorkspaceId.slice(0, 128) : null
    next.focusedDisplayName = next.focusedDisplayName ? next.focusedDisplayName.slice(0, 64) : null
    next.statusBarText = next.statusBarText.slice(0, 64)
    next.statusBarTooltip = next.statusBarTooltip.slice(0, 120)
    next.unavailableReason = next.unavailableReason ? next.unavailableReason.slice(0, 120) : null
  }

  // Last-resort safeguard: if focused + non-focused pinned still exceed maxBytes, drop non-focused pinned
  if (measureSnapshotBytes(next) > maxBytes && pinnedNonFocused && focused) {
    const idx = next.workspaces.indexOf(pinnedNonFocused)
    if (idx >= 0) {
      next.workspaces.splice(idx, 1)
      next.pinnedWorkspaceId = null
    }
  }

  return next
}

export interface CollectLiveSnapshotOptions {
  focusedWorkspaceId?: string | null
  focusedDisplayName?: string | null
  pinnedWorkspaceId?: string | null
  stages?: Record<StageId, StageConfig> | null
  locale?: UiLocale
  runner?: LiveCommandRunner
  orcaBin?: string
  nowMs?: number
  shouldCommit?: () => boolean
  /** Explicit Hermes home (test isolation). Omit to resolve `<home>/.hermes`; isolated check/test hosts skip it. */
  hermesHomeDir?: string | null
  /** Explicit stage-dispatch runs dir (test isolation). */
  stageRunsDir?: string | null
  /** Explicit path to Orca agent-session-domain.db (test isolation). Omit for default; isolated test hosts skip it. */
  orcaSessionDbPath?: string | null
  /** Explicit path to Orca orchestration.db (test isolation). Omit for default; isolated test hosts skip it. */
  orcaOrchestrationDbPath?: string | null
}

function hasHermesRawAgent(rawAgents: readonly unknown[]): boolean {
  for (const raw of rawAgents) {
    if (!isRecord(raw)) continue
    const agentType = readString(raw.agentType)
    if (agentType && agentType.toLowerCase().includes('hermes')) {
      return true
    }
    if (Array.isArray(raw.children) && raw.children.length > 0 && hasHermesRawAgent(raw.children)) {
      return true
    }
  }
  return false
}

async function resolveHermesSessionModelsForCollection(
  options: CollectLiveSnapshotOptions,
  worktrees: readonly RawWorktreeEntry[]
): Promise<HermesSessionModelMap | null> {
  if (options.hermesHomeDir !== undefined) {
    if (options.hermesHomeDir === null) return null
    return loadHermesSessionModels({ homeDir: options.hermesHomeDir })
  }
  if (isIsolatedCheckOrTestHost()) {
    return null
  }
  if (!worktrees.some((wt) => hasHermesRawAgent(wt.rawAgents))) {
    return null
  }
  return loadHermesSessionModels()
}

async function resolveOrcaSessionModelsForCollection(
  options: CollectLiveSnapshotOptions,
  orcaSessionIds: readonly string[]
): Promise<OrcaSessionModelMap | null> {
  if (orcaSessionIds.length === 0) {
    return null
  }
  if (options.orcaSessionDbPath !== undefined) {
    if (options.orcaSessionDbPath === null) return null
    return loadOrcaSessionModels(options.orcaSessionDbPath, orcaSessionIds)
  }
  if (isIsolatedCheckOrTestHost()) {
    return null
  }
  return loadOrcaSessionModels(defaultOrcaSessionDbPath(), orcaSessionIds)
}

async function resolveOrcaTaskTitlesForCollection(
  options: CollectLiveSnapshotOptions,
  taskIds: readonly string[]
): Promise<OrcaTaskTitleMap | null> {
  if (taskIds.length === 0) {
    return null
  }
  if (options.orcaOrchestrationDbPath !== undefined) {
    if (options.orcaOrchestrationDbPath === null) return null
    return loadOrcaTaskTitles(options.orcaOrchestrationDbPath, taskIds)
  }
  if (isIsolatedCheckOrTestHost()) {
    return null
  }
  return loadOrcaTaskTitles(defaultOrcaOrchestrationDbPath(), taskIds)
}

async function resolveOrcaTaskTimingsForCollection(
  options: CollectLiveSnapshotOptions,
  taskIds: readonly string[]
): Promise<OrcaTaskTimingMap | null> {
  if (taskIds.length === 0) {
    return null
  }
  if (options.orcaOrchestrationDbPath !== undefined) {
    if (options.orcaOrchestrationDbPath === null) return null
    return loadOrcaTaskTimings(options.orcaOrchestrationDbPath, taskIds)
  }
  if (isIsolatedCheckOrTestHost()) {
    return null
  }
  return loadOrcaTaskTimings(defaultOrcaOrchestrationDbPath(), taskIds)
}

function computeWorkspaceRunTiming(
  agents: readonly LiveAgentSession[],
  dispatches: readonly LiveDispatchRecord[],
  stageRun: StageDispatchRunRecord | null,
  nowMs: number
): {
  runStartedAt: number
  runCompletedAt: number | null
  totalDurationMs: number
  isRunActive: boolean
} | null {
  // 1) Active stage-dispatch run anchors an active single run.
  if (stageRun && Number.isFinite(stageRun.startedAt) && stageRun.startedAt > 0) {
    let minStart = stageRun.startedAt
    const activeRunId = stageRun.current?.dispatchId
      ? (dispatches.find((d) => d.dispatchId === stageRun.current?.dispatchId)?.runId ?? null)
      : null
    if (activeRunId) {
      for (const d of dispatches) {
        if (d.startedAt == null || d.startedAt <= 0) continue
        if (d.runId === activeRunId && d.startedAt < minStart) {
          minStart = d.startedAt
        }
      }
    }
    return {
      runStartedAt: minStart,
      runCompletedAt: null,
      totalDurationMs: Math.max(0, nowMs - minStart),
      isRunActive: true
    }
  }

  // 2) Latest dispatched run (grouped by runId when present) gives single-run total duration.
  const timedDispatches = dispatches.filter(
    (d) => typeof d.startedAt === 'number' && Number.isFinite(d.startedAt) && d.startedAt > 0
  )
  if (timedDispatches.length > 0) {
    const liveTimed = timedDispatches.filter((d) => isLiveWorker(d.state, d.liveness))
    const pool = liveTimed.length > 0 ? liveTimed : timedDispatches
    let anchor = pool[0]!
    let anchorTs = anchor.completedAt ?? anchor.startedAt!
    for (let i = 1; i < pool.length; i++) {
      const candidate = pool[i]!
      const ts = candidate.completedAt ?? candidate.startedAt!
      if (ts > anchorTs) {
        anchor = candidate
        anchorTs = ts
      }
    }
    const group = anchor.runId
      ? timedDispatches.filter((d) => d.runId === anchor.runId)
      : [anchor]
    let minStart = group[0]!.startedAt!
    let maxCompleted: number | null = null
    let groupActive = false
    for (const d of group) {
      if (d.startedAt! < minStart) minStart = d.startedAt!
      if (isLiveWorker(d.state, d.liveness)) {
        groupActive = true
      } else if (typeof d.completedAt === 'number' && Number.isFinite(d.completedAt)) {
        if (maxCompleted === null || d.completedAt > maxCompleted) {
          maxCompleted = d.completedAt
        }
      }
    }
    if (groupActive) {
      return {
        runStartedAt: minStart,
        runCompletedAt: null,
        totalDurationMs: Math.max(0, nowMs - minStart),
        isRunActive: true
      }
    }
    if (maxCompleted !== null && maxCompleted >= minStart) {
      return {
        runStartedAt: minStart,
        runCompletedAt: maxCompleted,
        totalDurationMs: maxCompleted - minStart,
        isRunActive: false
      }
    }
  }

  // 3) Fallback for active plain chat with no dispatch timing records.
  let minAgentStart: number | null = null
  for (const a of agents) {
    if (a.state !== 'working') continue
    if (
      typeof a.stateStartedAt === 'number' &&
      Number.isFinite(a.stateStartedAt) &&
      a.stateStartedAt > 0
    ) {
      if (minAgentStart === null || a.stateStartedAt < minAgentStart) {
        minAgentStart = a.stateStartedAt
      }
    }
  }
  if (minAgentStart !== null) {
    return {
      runStartedAt: minAgentStart,
      runCompletedAt: null,
      totalDurationMs: Math.max(0, nowMs - minAgentStart),
      isRunActive: true
    }
  }
  return null
}

export async function collectLiveMonitorSnapshot(
  options: CollectLiveSnapshotOptions = {}
): Promise<LiveMonitorSnapshot> {
  const runner = options.runner ?? defaultLiveCommandRunner
  const orcaBin = options.orcaBin ?? findOrcaCliBinary()
  const nowMs = options.nowMs ?? Date.now()
  const stages = options.stages ?? null
  const locale: UiLocale = options.locale ?? DEFAULT_LOCALE
  const startCacheEpoch = collectorCacheEpoch

  const [worktreeRes, workerListRes, inboxRes, psRes] = await Promise.allSettled([
    runner.exec(
      orcaBin,
      ['worktree', 'ps', '--limit', String(WORKTREE_PS_INITIAL_LIMIT), '--json'],
      {
        timeout: ORCA_CMD_TIMEOUT_MS,
        maxBuffer: MAX_CMD_BUFFER_BYTES
      }
    ),
    runner.exec(orcaBin, ['orchestration', 'worker-list', '--json'], {
      timeout: ORCA_CMD_TIMEOUT_MS,
      maxBuffer: MAX_CMD_BUFFER_BYTES
    }),
    runner.exec(orcaBin, ['orchestration', 'inbox', '--json'], {
      timeout: ORCA_CMD_TIMEOUT_MS,
      maxBuffer: MAX_CMD_BUFFER_BYTES
    }),
    runner.exec('ps', ['-axo', 'pid,etime,command'], {
      timeout: PS_CMD_TIMEOUT_MS,
      maxBuffer: MAX_CMD_BUFFER_BYTES
    })
  ])

  const initialWorktreeParsed =
    worktreeRes.status === 'fulfilled' ? parseWorktreePsResult(worktreeRes.value.stdout) : null
  let worktrees = initialWorktreeParsed ? initialWorktreeParsed.worktrees : null
  let worktreeTruncated = initialWorktreeParsed ? initialWorktreeParsed.truncated : false

  if (initialWorktreeParsed && initialWorktreeParsed.truncated) {
    const nextLimit = Math.min(
      WORKTREE_PS_MAX_LIMIT,
      Math.max(
        WORKTREE_PS_INITIAL_LIMIT * 2,
        initialWorktreeParsed.totalCount ?? WORKTREE_PS_MAX_LIMIT
      )
    )
    if (nextLimit > initialWorktreeParsed.worktrees.length) {
      try {
        const followUpRes = await runner.exec(
          orcaBin,
          ['worktree', 'ps', '--limit', String(nextLimit), '--json'],
          {
            timeout: ORCA_CMD_TIMEOUT_MS,
            maxBuffer: MAX_CMD_BUFFER_BYTES
          }
        )
        const followUpParsed = parseWorktreePsResult(followUpRes.stdout)
        if (
          followUpParsed &&
          followUpParsed.worktrees.length > initialWorktreeParsed.worktrees.length
        ) {
          worktrees = followUpParsed.worktrees
          worktreeTruncated = followUpParsed.truncated
        }
      } catch {
        // Retain initial worktrees and keep worktreeTruncated = true
      }
    }
  }
  const workers =
    workerListRes.status === 'fulfilled' ? parseWorkerList(workerListRes.value.stdout) : null
  const inboxEntries =
    inboxRes.status === 'fulfilled' ? parseInbox(inboxRes.value.stdout) : null
  const psStdout = psRes.status === 'fulfilled' ? psRes.value.stdout : ''
  const hermesProcesses: LiveHermesProcess[] =
    psStdout && psStdout.toLowerCase().includes('hermes')
      ? parseHermesPsOutput(psStdout, stages, locale)
      : []

  const anyOrcaSucceeded = worktrees !== null || workers !== null || inboxEntries !== null
  if (!anyOrcaSucceeded || worktrees === null) {
    const unavailableReason = !anyOrcaSucceeded
      ? pickText(
          locale,
          'Could not connect to Orca CLI (service not ready or timed out); click Refresh to retry.',
          '未能连接到 Orca CLI（服务未就绪或命令超时），请稍后点击刷新重试'
        )
      : pickText(
          locale,
          'Workspace live scan failed (orca worktree ps timed out or returned invalid JSON); click Refresh to retry.',
          '工作区实时状态采集失败（orca worktree ps 超时或返回异常），暂无法判断项目是否空闲，请稍后点击刷新重试'
        )
    const unavailableSnapshot: LiveMonitorSnapshot = {
      generatedAt: nowMs,
      focusedWorkspaceId: options.focusedWorkspaceId ?? null,
      focusedDisplayName: options.focusedDisplayName ?? null,
      cliAvailable: false,
      unavailableReason,
      workspaces: [],
      hermesProcesses,
      statusBarText: pickText(locale, 'Live: Unavailable', '实时: 不可用'),
      statusBarTone: 'warning',
      statusBarTooltip: unavailableReason
    }
    const bar = formatLiveStatusBar(unavailableSnapshot, locale)
    return enforceSnapshotByteBudget({
      ...unavailableSnapshot,
      statusBarText: bar.text,
      statusBarTone: bar.tone,
      statusBarTooltip: bar.tooltip
    })
  }

  const inboxByDispatchId = new Map<string, RawInboxEntry>()
  const inboxByTaskId = new Map<string, RawInboxEntry>()
  for (const msg of inboxEntries ?? []) {
    if (msg.dispatchId && !inboxByDispatchId.has(msg.dispatchId)) {
      inboxByDispatchId.set(msg.dispatchId, msg)
    }
    if (msg.taskId && !inboxByTaskId.has(msg.taskId)) {
      inboxByTaskId.set(msg.taskId, msg)
    }
  }

  const workerList = workers ?? []
  const perWorkspaceCount = new Map<string, number>()
  const eligibleWorkers: RawWorkerListItem[] = []
  const seenDispatchIds = new Set<string>()

  for (const w of workerList) {
    if (seenDispatchIds.has(w.dispatchId)) continue
    const settled = isSettledWorker(w.state, w.liveness)
    const wsKey = w.workspace ?? '__global__'
    const currentCount = perWorkspaceCount.get(wsKey) ?? 0
    if (!settled || currentCount < MAX_WORKERS_PER_WORKSPACE) {
      seenDispatchIds.add(w.dispatchId)
      eligibleWorkers.push(w)
      perWorkspaceCount.set(wsKey, currentCount + 1)
    }
  }

  const toFetch: RawWorkerListItem[] = []
  for (const w of eligibleWorkers) {
    const settled = isSettledWorker(w.state, w.liveness)
    if (settled && settledWorkerShowCache.has(w.dispatchId)) {
      continue
    }
    if (toFetch.length < MAX_UNCACHED_WORKER_SHOW_PER_CYCLE) {
      toFetch.push(w)
    }
  }

  const fetchedShows = await runWithConcurrency(toFetch, WORKER_SHOW_CONCURRENCY, async (item) => {
    try {
      const res = await runner.exec(
        orcaBin,
        ['orchestration', 'worker-show', '--dispatch', item.dispatchId, '--json'],
        { timeout: ORCA_CMD_TIMEOUT_MS, maxBuffer: MAX_CMD_BUFFER_BYTES }
      )
      const parsed = parseWorkerShow(res.stdout, item.dispatchId)
      if (
        parsed &&
        isSettledWorker(parsed.state ?? item.state, parsed.liveness ?? item.liveness, parsed.stage) &&
        collectorCacheEpoch === startCacheEpoch &&
        (options.shouldCommit?.() ?? true)
      ) {
        setSettledCache(item.dispatchId, parsed)
      }
      return parsed
    } catch {
      return null
    }
  })

  const showMap = new Map<string, RawWorkerShowData>()
  for (const data of fetchedShows) {
    if (data) {
      showMap.set(data.dispatchId, data)
    }
  }

  // Collect session & task IDs across worktrees and workers for batched read-only Orca DB lookups
  const lookupSessionIds = new Set<string>()
  const lookupTaskIds = new Set<string>()
  for (const wt of worktrees ?? []) {
    collectRawAgentLookupIds(wt.rawAgents, lookupSessionIds, lookupTaskIds)
  }
  for (const w of eligibleWorkers) {
    const show = showMap.get(w.dispatchId) ?? settledWorkerShowCache.get(w.dispatchId) ?? null
    const inbox =
      inboxByDispatchId.get(w.dispatchId) ??
      (w.taskId ? inboxByTaskId.get(w.taskId) : undefined) ??
      null
    const candidateTaskId = show?.taskId ?? w.taskId ?? inbox?.taskId ?? null
    if (candidateTaskId) {
      lookupTaskIds.add(candidateTaskId)
    }
    const candidateSessionId = show?.sessionId ?? w.sessionId ?? null
    if (candidateSessionId) {
      lookupSessionIds.add(candidateSessionId)
    }
  }

  const [hermesSessionModels, orcaSessionModels, orcaTaskTitles, orcaTaskTimings] =
    await Promise.all([
      resolveHermesSessionModelsForCollection(options, worktrees),
      resolveOrcaSessionModelsForCollection(options, [...lookupSessionIds]),
      resolveOrcaTaskTitlesForCollection(options, [...lookupTaskIds]),
      resolveOrcaTaskTimingsForCollection(options, [...lookupTaskIds])
    ])

  const worktreeRepoById = new Map<string, string>()
  for (const wt of worktrees ?? []) {
    worktreeRepoById.set(wt.worktreeId, wt.repo)
  }

  const allDispatches: LiveDispatchRecord[] = []
  const dispatchByHandle = new Map<string, LiveDispatchRecord>()
  const dispatchHandlesById = new Map<string, Set<string>>()
  const dispatchParentHandlesById = new Map<string, Set<string>>()

  for (const w of eligibleWorkers) {
    const show = showMap.get(w.dispatchId) ?? settledWorkerShowCache.get(w.dispatchId) ?? null
    const inbox =
      inboxByDispatchId.get(w.dispatchId) ??
      (w.taskId ? inboxByTaskId.get(w.taskId) : undefined) ??
      null

    const workspace = show?.workspace ?? w.workspace
    const resolvedTaskId = show?.taskId ?? w.taskId ?? inbox?.taskId ?? null
    const combined = combineAgentAndModel(w.agent, show?.model ?? null)
    const agentType = combined.agentType
    let fullModel = combined.fullModel
    let effort = show?.effort ?? null
    let modelSource = show?.modelSource ?? (w.agent?.includes('/') ? 'worker-list' : null)

    if (!fullModel && orcaSessionModels) {
      const dispatchSessionId = show?.sessionId ?? w.sessionId ?? null
      const orcaRec = dispatchSessionId ? orcaSessionModels.get(dispatchSessionId) : undefined
      if (orcaRec?.model) {
        const formatted = formatOrcaSessionModel(orcaRec, agentType, stages)
        if (formatted) {
          fullModel = formatted
          effort = effort ?? orcaRec.effort
          modelSource = ORCA_SESSION_DB_MODEL_SOURCE
        }
      }
    }

    const state = show?.state ?? w.state
    const liveness = show?.liveness ?? w.liveness
    const rawVerdict = inbox?.verdict ?? null
    const dbTaskTitle = resolvedTaskId
      ? cleanRedactedSnippet(orcaTaskTitles?.get(resolvedTaskId) ?? null, 120)
      : null
    const subjectSnippet = inbox?.subjectSnippet ?? dbTaskTitle
    const progressSnippet = show?.progressSnippet ?? null

    const combinedText = [
      subjectSnippet,
      dbTaskTitle && dbTaskTitle !== subjectSnippet ? dbTaskTitle : null,
      progressSnippet
    ]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' ')
    const verdictCheckText = [inbox?.subject, progressSnippet, dbTaskTitle]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' ')
    const verdict: LiveReviewVerdict | null =
      rawVerdict === 'PASS' &&
      !isQualifiedReviewVerdict({
        verdict: rawVerdict,
        agentType,
        model: fullModel,
        text: verdictCheckText,
        stages
      })
        ? null
        : rawVerdict

    const stageAssessment = classifyStageFromModelAndText({
      agentType,
      model: fullModel,
      effort,
      text: combinedText,
      verdict,
      stages,
      locale
    })

    const timing = resolvedTaskId ? (orcaTaskTimings?.get(resolvedTaskId) ?? null) : null
    const startedAt = timing?.startedAt ?? null
    const dispatchLive = isLiveWorker(state, liveness)
    const completedAt = !dispatchLive ? (timing?.completedAt ?? null) : null
    const durationMs =
      startedAt !== null
        ? dispatchLive
          ? Math.max(0, nowMs - startedAt)
          : completedAt !== null && completedAt >= startedAt
            ? completedAt - startedAt
            : null
        : null

    const record: LiveDispatchRecord = {
      dispatchId: w.dispatchId,
      taskId: resolvedTaskId,
      runId: show?.runId ?? w.runId ?? null,
      workspace,
      workspaceRepo:
        (workspace ? worktreeRepoById.get(workspace) : undefined) ??
        inferRepoFromWorkspaceKey(workspace),
      state,
      stage: show?.stage ?? null,
      liveness,
      waitingOnHuman: show?.waitingOnHuman ?? null,
      model: fullModel,
      effort,
      modelSource,
      verdict,
      subjectSnippet,
      ...(progressSnippet ? { progressSnippet } : {}),
      from: inbox?.from ?? show?.terminal ?? w.terminal,
      followUpOf: show?.followUpOf ?? null,
      stageAssessment,
      ...(startedAt !== null ? { startedAt } : {}),
      ...(completedAt !== null ? { completedAt } : {}),
      ...(durationMs !== null ? { durationMs } : {})
    }
    allDispatches.push(record)

    const handleSet = new Set<string>()
    for (const candidate of [
      show?.terminal,
      w.terminal,
      show?.sessionId,
      w.sessionId,
      show?.paneKey,
      inbox?.from
    ]) {
      for (const alias of normalizeHandleAliases(candidate)) {
        handleSet.add(alias)
        if (!dispatchByHandle.has(alias)) {
          dispatchByHandle.set(alias, record)
        }
      }
    }
    dispatchHandlesById.set(record.dispatchId, handleSet)

    const parentHandleSet = new Set<string>()
    for (const alias of [...(show?.parentHandles ?? []), ...w.parentHandles]) {
      if (!handleSet.has(alias)) {
        parentHandleSet.add(alias)
      }
    }
    if (parentHandleSet.size > 0) {
      dispatchParentHandlesById.set(record.dispatchId, parentHandleSet)
    }
  }

  const rawWorktrees = worktrees
  const focusedIndex = resolveFocusedWorktreeIndex(
    rawWorktrees,
    options.focusedWorkspaceId,
    options.focusedDisplayName
  )
  const existingWorktreeIds = new Set(rawWorktrees.map((wt) => wt.worktreeId))
  const stageDispatchRuns =
    options.stageRunsDir !== undefined && options.stageRunsDir !== null
      ? loadStageDispatchRuns(nowMs, options.stageRunsDir)
      : isIsolatedCheckOrTestHost()
        ? []
        : loadStageDispatchRuns(nowMs)

  interface WorkspaceDraft {
    wt: RawWorktreeEntry
    isFocused: boolean
    matchedDispatches: LiveDispatchRecord[]
    agents: LiveAgentSession[]
    workspaceAgentHandles: Set<string>
    representedDispatchIds: Set<string>
    agentHandlesMap: Map<LiveAgentSession, Set<string>>
    agentRunIdMap: Map<LiveAgentSession, string>
    dispatchWaitAgents: Set<LiveAgentSession>
  }

  const knownChildWorktreeIds = new Set<string>()
  for (const wt of rawWorktrees) {
    for (const childId of wt.childWorktreeIds) {
      knownChildWorktreeIds.add(childId)
    }
  }

  const rawStallByAgent = new Map<LiveAgentSession, LiveStallLevel>()
  const draftByWorktreeId = new Map<string, WorkspaceDraft>()

  // Pre-index allDispatches once in O(D) to avoid O(W * D * C) nested linear scans.
  interface IndexedDispatch {
    index: number
    dispatch: LiveDispatchRecord
  }
  const dispatchesByWorkspace = new Map<string, IndexedDispatch[]>()
  const dispatchesByRepoId = new Map<string, IndexedDispatch[]>()
  for (let i = 0; i < allDispatches.length; i += 1) {
    const d = allDispatches[i]!
    if (!d.workspace) continue
    const entry: IndexedDispatch = { index: i, dispatch: d }
    let byWs = dispatchesByWorkspace.get(d.workspace)
    if (!byWs) {
      byWs = []
      dispatchesByWorkspace.set(d.workspace, byWs)
    }
    byWs.push(entry)
    const sepIdx = d.workspace.indexOf('::')
    if (sepIdx > 0) {
      const repoPrefix = d.workspace.slice(0, sepIdx)
      let byRepo = dispatchesByRepoId.get(repoPrefix)
      if (!byRepo) {
        byRepo = []
        dispatchesByRepoId.set(repoPrefix, byRepo)
      }
      byRepo.push(entry)
    }
  }

  // Pass 1: match dispatches per workspace and parse agents with raw stall levels.
  const workspaceDrafts: WorkspaceDraft[] = rawWorktrees.map((wt, index) => {
    const isFocused = index === focusedIndex
    const matchedEntries: IndexedDispatch[] = []
    const matchedDispatchIds = new Set<string>()
    const addIndexedDispatch = (entry: IndexedDispatch): void => {
      const d = entry.dispatch
      if (!matchedDispatchIds.has(d.dispatchId)) {
        matchedDispatchIds.add(d.dispatchId)
        matchedEntries.push(entry)
        if (d.workspace && d.workspace !== wt.worktreeId) {
          knownChildWorktreeIds.add(d.workspace)
        }
      }
    }

    const directMatches = dispatchesByWorkspace.get(wt.worktreeId)
    if (directMatches) {
      for (const entry of directMatches) {
        addIndexedDispatch(entry)
      }
    }
    for (const childId of wt.childWorktreeIds) {
      const childMatches = dispatchesByWorkspace.get(childId)
      if (childMatches) {
        for (const entry of childMatches) {
          addIndexedDispatch(entry)
        }
      }
    }
    if (wt.repoId && !wt.repoId.startsWith('folder-workspace:')) {
      const repoMatches = dispatchesByRepoId.get(wt.repoId)
      if (repoMatches) {
        for (const entry of repoMatches) {
          const ws = entry.dispatch.workspace
          if (ws && (wt.isMainWorktree || !existingWorktreeIds.has(ws))) {
            addIndexedDispatch(entry)
          }
        }
      }
    }
    if (matchedEntries.length > 1) {
      matchedEntries.sort((a, b) => a.index - b.index)
    }
    const matchedDispatches: LiveDispatchRecord[] = matchedEntries.map((entry) => entry.dispatch)

    const workspaceDispatchByTaskId = new Map<string, LiveDispatchRecord>()
    for (const d of matchedDispatches) {
      if (!d.taskId) continue
      const existing = workspaceDispatchByTaskId.get(d.taskId)
      if (
        !existing ||
        (!isLiveWorker(existing.state, existing.liveness) && isLiveWorker(d.state, d.liveness))
      ) {
        workspaceDispatchByTaskId.set(d.taskId, d)
      }
    }

    const agents: LiveAgentSession[] = []
    const workspaceAgentHandles = new Set<string>()
    const representedDispatchIds = new Set<string>()
    const agentHandlesMap = new Map<LiveAgentSession, Set<string>>()
    const agentRunIdMap = new Map<LiveAgentSession, string>()
    const dispatchWaitAgents = new Set<LiveAgentSession>()
    for (let agentIdx = 0; agentIdx < wt.rawAgents.length; agentIdx += 1) {
      agents.push(
        ...parseAgentEntry(
          wt.rawAgents[agentIdx],
          false,
          nowMs,
          stages,
          locale,
          wt.displayName,
          dispatchByHandle,
          workspaceDispatchByTaskId,
          `${wt.worktreeId}#${agentIdx}`,
          workspaceAgentHandles,
          representedDispatchIds,
          agentHandlesMap,
          agentRunIdMap,
          dispatchWaitAgents,
          hermesSessionModels,
          orcaSessionModels,
          orcaTaskTitles
        )
      )
    }

    for (const agent of agents) {
      rawStallByAgent.set(agent, agent.stallLevel)
    }

    const draft: WorkspaceDraft = {
      wt,
      isFocused,
      matchedDispatches,
      agents,
      workspaceAgentHandles,
      representedDispatchIds,
      agentHandlesMap,
      agentRunIdMap,
      dispatchWaitAgents
    }
    draftByWorktreeId.set(wt.worktreeId, draft)
    return draft
  })

  const isDispatchLinkedToAgent = (
    dispatch: LiveDispatchRecord,
    agent: LiveAgentSession,
    agentHandlesMap: ReadonlyMap<LiveAgentSession, Set<string>>
  ): boolean => {
    if (agent.linkedDispatchId && agent.linkedDispatchId === dispatch.dispatchId) {
      return true
    }
    return hasAnyHandleOverlap(dispatchHandlesById.get(dispatch.dispatchId), agentHandlesMap.get(agent))
  }

  const isChildWorkerAgent = (draft: WorkspaceDraft, agent: LiveAgentSession): boolean => {
    if (agent.isChild || Boolean(agent.linkedDispatchId)) {
      return true
    }
    if (
      draft.matchedDispatches.some((d) =>
        isDispatchLinkedToAgent(d, agent, draft.agentHandlesMap)
      )
    ) {
      return true
    }
    if (
      knownChildWorktreeIds.has(draft.wt.worktreeId) &&
      draft.matchedDispatches.some(
        (d) =>
          d.workspace === draft.wt.worktreeId &&
          isActiveLiveChildDispatch(d) &&
          !draft.agents.some(
            (other) => other !== agent && isDispatchLinkedToAgent(d, other, draft.agentHandlesMap)
          )
      )
    ) {
      return true
    }
    return false
  }

  const attributeActiveChildrenByOwner = (
    draft: WorkspaceDraft
  ): Map<LiveAgentSession, LiveDispatchRecord[]> => {
    const out = new Map<LiveAgentSession, LiveDispatchRecord[]>()
    const assign = (owner: LiveAgentSession, dispatch: LiveDispatchRecord): void => {
      let list = out.get(owner)
      if (!list) {
        list = []
        out.set(owner, list)
      }
      list.push(dispatch)
    }

    const nonChildWorkingAgents = draft.agents.filter(
      (a) => a.state === 'working' && !isChildWorkerAgent(draft, a)
    )
    if (nonChildWorkingAgents.length === 0) {
      return out
    }

    const dispatchWaitWorkingAgents = nonChildWorkingAgents.filter((a) =>
      draft.dispatchWaitAgents.has(a)
    )
    const anyAgentHasRunId = draft.agents.some((a) => draft.agentRunIdMap.has(a))
    const allNonChildWorkingHaveRunId = nonChildWorkingAgents.every((a) =>
      draft.agentRunIdMap.has(a)
    )

    for (const d of draft.matchedDispatches) {
      if (!isActiveLiveChildDispatch(d)) continue

      // 1) Explicit parent attribution via parentSessionId / parentConversationId / callerSessionId / from / etc.
      const explicitParentHandles = dispatchParentHandlesById.get(d.dispatchId)
      if (explicitParentHandles && explicitParentHandles.size > 0) {
        for (const owner of nonChildWorkingAgents) {
          if (isDispatchLinkedToAgent(d, owner, draft.agentHandlesMap)) continue
          if (hasAnyHandleOverlap(draft.agentHandlesMap.get(owner), explicitParentHandles)) {
            assign(owner, d)
          }
        }
        continue
      }

      // 2) Explicit runId attribution when workspace agents carry matching or authoritative runIds.
      if (d.runId && anyAgentHasRunId) {
        const anyMatchesRun = draft.agents.some((a) => draft.agentRunIdMap.get(a) === d.runId)
        if (anyMatchesRun || allNonChildWorkingHaveRunId) {
          for (const owner of nonChildWorkingAgents) {
            if (isDispatchLinkedToAgent(d, owner, draft.agentHandlesMap)) continue
            if (draft.agentRunIdMap.get(owner) === d.runId) {
              assign(owner, d)
            }
          }
          continue
        }
      }

      // 3) Unattributed dispatch fallback: strictly require either sole non-child working agent
      //    (with no waiting/blocked non-child chat claiming a dispatch command) OR a single
      //    non-child working agent actively executing stage-dispatch / orca orchestration.
      //    When >=2 unrelated non-child working agents exist and ownership is ambiguous, fail safe.
      const otherActiveClaimerExists = (candidate: LiveAgentSession): boolean =>
        draft.agents.some(
          (other) =>
            other !== candidate &&
            (other.state === 'working' || other.state === 'waiting' || other.state === 'blocked') &&
            !isChildWorkerAgent(draft, other) &&
            draft.dispatchWaitAgents.has(other)
        )

      if (nonChildWorkingAgents.length === 1) {
        const soleOwner = nonChildWorkingAgents[0]!
        if (
          !isDispatchLinkedToAgent(d, soleOwner, draft.agentHandlesMap) &&
          !otherActiveClaimerExists(soleOwner)
        ) {
          assign(soleOwner, d)
        }
      } else if (dispatchWaitWorkingAgents.length === 1) {
        const soleWaiter = dispatchWaitWorkingAgents[0]!
        if (
          !isDispatchLinkedToAgent(d, soleWaiter, draft.agentHandlesMap) &&
          !otherActiveClaimerExists(soleWaiter)
        ) {
          assign(soleWaiter, d)
        }
      }
    }

    return out
  }

  const isChildDispatchDangerStalled = (
    dispatch: LiveDispatchRecord,
    draft: WorkspaceDraft,
    parentAgent: LiveAgentSession
  ): boolean => {
    if (dispatch.workspace && dispatch.workspace !== draft.wt.worktreeId) {
      const childDraft = draftByWorktreeId.get(dispatch.workspace)
      if (!childDraft) {
        return false
      }
      return childDraft.agents.some((childAgent) => rawStallByAgent.get(childAgent) === 'danger')
    }
    const linkedOthers = draft.agents.filter(
      (other) => other !== parentAgent && isDispatchLinkedToAgent(dispatch, other, draft.agentHandlesMap)
    )
    if (linkedOthers.length > 0) {
      return linkedOthers.some((other) => rawStallByAgent.get(other) === 'danger')
    }
    return draft.agents.some(
      (other) =>
        other !== parentAgent && other.isChild && rawStallByAgent.get(other) === 'danger'
    )
  }

  interface WorkspaceViewMeta {
    view: LiveWorkspaceView
    draft: WorkspaceDraft
    stageRun: StageDispatchRunRecord | null
    countedDispatchIds: Set<string>
  }

  // Pass 2: suppress false parent stall alarms strictly for the owning non-child parent agent.
  const viewMetas: WorkspaceViewMeta[] = workspaceDrafts.map((draft) => {
    const { wt, isFocused, matchedDispatches, agents, workspaceAgentHandles, representedDispatchIds } =
      draft
    const attributedChildrenByOwner = attributeActiveChildrenByOwner(draft)

    for (const agent of agents) {
      const rawStall = rawStallByAgent.get(agent) ?? agent.stallLevel
      if (agent.state !== 'working' || (rawStall !== 'warning' && rawStall !== 'danger')) {
        continue
      }
      if (isChildWorkerAgent(draft, agent)) {
        continue
      }
      const activeChildren = attributedChildrenByOwner.get(agent) ?? []
      if (activeChildren.length === 0) {
        continue
      }
      const hasDangerStalledChild = activeChildren.some((d) =>
        isChildDispatchDangerStalled(d, draft, agent)
      )
      if (!hasDangerStalledChild) {
        agent.stallLevel = 'none'
        agent.waitingOnChildren = true
        agent.waitingChildCount = activeChildren.length
      }
    }

    agents.sort((a, b) => {
      const rankDiff = agentSortRank(a) - agentSortRank(b)
      if (rankDiff !== 0) return rankDiff
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })

    const workingAgents = agents.filter((a) => a.state === 'working')
    const workingAgentCount = workingAgents.length
    const isDispatchRepresentedByAgent = (d: LiveDispatchRecord): boolean => {
      if (representedDispatchIds.has(d.dispatchId)) {
        return true
      }
      const handles = dispatchHandlesById.get(d.dispatchId)
      if (handles) {
        for (const h of handles) {
          if (workspaceAgentHandles.has(h)) {
            return true
          }
        }
      }
      return false
    }
    const unrepresentedLiveDispatchList = matchedDispatches.filter(
      (d) => isLiveWorker(d.state, d.liveness) && !isDispatchRepresentedByAgent(d)
    )
    const activeAgentCount = workingAgentCount + unrepresentedLiveDispatchList.length
    const countedDispatchIds = new Set<string>()
    for (const a of workingAgents) {
      if (a.linkedDispatchId) {
        countedDispatchIds.add(a.linkedDispatchId)
      }
      for (const d of matchedDispatches) {
        if (isDispatchLinkedToAgent(d, a, draft.agentHandlesMap)) {
          countedDispatchIds.add(d.dispatchId)
        }
      }
    }
    for (const d of unrepresentedLiveDispatchList) {
      countedDispatchIds.add(d.dispatchId)
    }

    const stalledCount = agents.filter((a) => a.stallLevel !== 'none').length
    const waitingCount = agents.filter(
      (a) => a.state === 'waiting' || a.state === 'blocked'
    ).length
    const latestVerdict = matchedDispatches.find((d) => d.verdict !== null)?.verdict ?? null
    let activeStageAssessment = selectActiveWorkspaceAssessment(agents, matchedDispatches, locale)
    const workspaceDispatches = matchedDispatches.filter((d) => d.workspace === wt.worktreeId)
    const liveDispatchIds = new Set<string>()
    const settledDispatchIds = new Set<string>()
    for (const d of matchedDispatches) {
      if (isLiveWorker(d.state, d.liveness)) {
        liveDispatchIds.add(d.dispatchId)
      } else if (isSettledWorker(d.state, d.liveness)) {
        settledDispatchIds.add(d.dispatchId)
      }
    }
    const stageRun = pickActiveStageDispatchRun(
      stageDispatchRuns,
      {
        repo: wt.repo,
        displayName: wt.displayName,
        path: wt.path,
        dispatchIds: workspaceDispatches.map((d) => d.dispatchId),
        liveDispatchIds,
        settledDispatchIds
      },
      nowMs
    )
    if (stageRun) {
      const runModel = stageRun.current?.model || stageRun.usedModel || ''
      activeStageAssessment = {
        stage: stageRun.stage,
        confidence: 'exact',
        stageDispatch: true,
        reason: runModel
          ? pickText(
              locale,
              `stage-dispatch active stage (${runModel})`,
              `stage-dispatch 实际派发阶段（${runModel}）`
            )
          : pickText(locale, 'stage-dispatch active stage', 'stage-dispatch 实际派发阶段'),
        ...(runModel ? { matchedModel: runModel.slice(0, 64) } : {})
      }
      const runDispatchId = stageRun.current?.dispatchId
      if (runDispatchId) {
        for (const a of agents) {
          if (a.linkedDispatchId === runDispatchId) {
            a.stageAssessment = { ...activeStageAssessment }
          }
        }
      }
    }

    const runTiming = computeWorkspaceRunTiming(agents, matchedDispatches, stageRun, nowMs)
    const view: LiveWorkspaceView = {
      worktreeId: wt.worktreeId,
      repo: wt.repo,
      displayName: wt.displayName,
      path: wt.path,
      branch: wt.branch,
      status: wt.status,
      isFocused,
      workspaceKind: wt.workspaceKind,
      parentWorktreeId: wt.parentWorktreeId ?? null,
      ...(stageRun ? { hasActiveStageDispatch: true } : {}),
      agents: agents.slice(0, MAX_AGENTS_PER_WORKSPACE),
      dispatches: matchedDispatches.slice(0, MAX_DISPATCHES_PER_WORKSPACE),
      activeStageAssessment,
      activeAgentCount,
      stalledCount,
      waitingCount,
      latestVerdict,
      ...(runTiming
        ? {
            runStartedAt: runTiming.runStartedAt,
            runCompletedAt: runTiming.runCompletedAt,
            totalDurationMs: runTiming.totalDurationMs,
            isRunActive: runTiming.isRunActive
          }
        : {})
    }
    return { view, draft, stageRun, countedDispatchIds }
  })

  // Pre-truncation parent-child active task aggregation (deduplicated strictly by dispatchId)
  const viewMetaById = new Map<string, WorkspaceViewMeta>()
  for (const meta of viewMetas) {
    viewMetaById.set(meta.draft.wt.worktreeId, meta)
  }

  const parentToChildIds = new Map<string, Set<string>>()
  const inferredParentByChildId = new Map<string, string>()
  const addParentChildEdge = (parentId: string, childId: string): void => {
    if (!parentId || !childId || parentId === childId) return
    let set = parentToChildIds.get(parentId)
    if (!set) {
      set = new Set<string>()
      parentToChildIds.set(parentId, set)
    }
    set.add(childId)
    if (!inferredParentByChildId.has(childId)) {
      inferredParentByChildId.set(childId, parentId)
    }
  }

  for (const wt of rawWorktrees) {
    for (const childId of wt.childWorktreeIds) {
      addParentChildEdge(wt.worktreeId, childId)
    }
    if (wt.parentWorktreeId) {
      addParentChildEdge(wt.parentWorktreeId, wt.worktreeId)
    }
  }

  const mainWorktreeByRepoId = new Map<string, RawWorktreeEntry>()
  for (const wt of rawWorktrees) {
    if (
      wt.isMainWorktree &&
      wt.repoId &&
      !wt.repoId.startsWith('folder-workspace:') &&
      !mainWorktreeByRepoId.has(wt.repoId)
    ) {
      mainWorktreeByRepoId.set(wt.repoId, wt)
    }
  }
  for (const wt of rawWorktrees) {
    if (wt.isMainWorktree || !wt.repoId || wt.repoId.startsWith('folder-workspace:')) continue
    const mainWt = mainWorktreeByRepoId.get(wt.repoId)
    if (!mainWt || mainWt.worktreeId === wt.worktreeId) continue
    if (!wt.parentWorktreeId || wt.parentWorktreeId === mainWt.worktreeId) {
      addParentChildEdge(mainWt.worktreeId, wt.worktreeId)
    }
  }

  for (const meta of viewMetas) {
    const parentId = meta.draft.wt.worktreeId
    meta.view.parentWorktreeId =
      meta.draft.wt.parentWorktreeId ?? inferredParentByChildId.get(parentId) ?? null

    const childIds = parentToChildIds.get(parentId)
    if (!childIds || childIds.size === 0) continue

    const seenDispatchIds = new Set<string>(meta.countedDispatchIds)
    const seenStageRunIds = new Set<string>()
    if (meta.stageRun?.runId) {
      seenStageRunIds.add(meta.stageRun.runId)
    }
    let extraChildActive = 0

    for (const childId of childIds) {
      const childMeta = viewMetaById.get(childId)
      if (!childMeta) continue

      const childLiveDispatches = childMeta.draft.matchedDispatches.filter(
        (d) => d.workspace === childId && isLiveWorker(d.state, d.liveness)
      )
      let childHasCountedLiveDispatch = false
      for (const d of childLiveDispatches) {
        if (seenDispatchIds.has(d.dispatchId)) {
          childHasCountedLiveDispatch = true
        } else {
          seenDispatchIds.add(d.dispatchId)
          extraChildActive += 1
          childHasCountedLiveDispatch = true
        }
      }

      for (const agent of childMeta.draft.agents) {
        if (agent.state !== 'working') continue
        if (agent.linkedDispatchId) {
          if (!seenDispatchIds.has(agent.linkedDispatchId)) {
            seenDispatchIds.add(agent.linkedDispatchId)
            extraChildActive += 1
          }
          continue
        }
        if (!childHasCountedLiveDispatch) {
          extraChildActive += 1
        }
      }

      const childStageRun = childMeta.stageRun
      if (childStageRun) {
        const runDispatchId = childStageRun.current?.dispatchId ?? null
        const dispatchAlreadySeen = Boolean(runDispatchId && seenDispatchIds.has(runDispatchId))
        const runAlreadySeen = Boolean(
          childStageRun.runId && seenStageRunIds.has(childStageRun.runId)
        )
        if (!dispatchAlreadySeen && !runAlreadySeen) {
          if (runDispatchId) seenDispatchIds.add(runDispatchId)
          if (childStageRun.runId) seenStageRunIds.add(childStageRun.runId)
          extraChildActive += 1
        }
      }
    }

    if (extraChildActive > 0) {
      meta.view.childActiveCount = extraChildActive
    }
  }

  for (const meta of viewMetas) {
    const v = meta.view
    const isBusy =
      v.activeAgentCount > 0 ||
      (v.childActiveCount ?? 0) > 0 ||
      v.waitingCount > 0 ||
      v.hasActiveStageDispatch === true
    const seedStart = v.isRunActive === true ? (v.runStartedAt ?? null) : null
    const wf = trackWorkspaceWorkflowDuration(
      v.worktreeId,
      isBusy,
      nowMs,
      WORKFLOW_IDLE_GRACE_MS,
      seedStart
    )
    if (wf) {
      v.runStartedAt = wf.runStartedAt
      v.runCompletedAt = wf.runCompletedAt
      v.totalDurationMs = wf.totalDurationMs
      v.isRunActive = wf.isRunActive
    }
  }

  const workspaceViews: LiveWorkspaceView[] = viewMetas.map((m) => m.view)
  const requestedPinnedId = options.pinnedWorkspaceId?.trim() || null

  workspaceViews.sort((a, b) => {
    if (a.isFocused !== b.isFocused) return a.isFocused ? -1 : 1
    const aPinned = requestedPinnedId !== null && a.worktreeId === requestedPinnedId
    const bPinned = requestedPinnedId !== null && b.worktreeId === requestedPinnedId
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    if (a.stalledCount !== b.stalledCount) return b.stalledCount - a.stalledCount
    if (a.waitingCount !== b.waitingCount) return b.waitingCount - a.waitingCount
    const aScore = workspaceEffectiveActiveScore(a)
    const bScore = workspaceEffectiveActiveScore(b)
    if (aScore !== bScore) return bScore - aScore
    if (a.dispatches.length !== b.dispatches.length) return b.dispatches.length - a.dispatches.length
    return a.displayName.localeCompare(b.displayName, locale === 'zh' ? 'zh-Hans' : 'en')
  })

  const boundedWorkspaces = workspaceViews.slice(0, MAX_WORKSPACES_IN_SNAPSHOT)
  const focusedView = boundedWorkspaces.find((w) => w.isFocused) ?? null
  const pinnedView = requestedPinnedId
    ? (boundedWorkspaces.find((w) => w.worktreeId === requestedPinnedId) ?? null)
    : null
  const draftSnapshot: LiveMonitorSnapshot = {
    generatedAt: nowMs,
    focusedWorkspaceId: focusedView?.worktreeId ?? null,
    focusedDisplayName: focusedView?.displayName ?? null,
    pinnedWorkspaceId: pinnedView?.worktreeId ?? null,
    ...(worktreeTruncated ? { worktreeTruncated: true } : {}),
    cliAvailable: true,
    unavailableReason: null,
    workspaces: boundedWorkspaces,
    hermesProcesses: hermesProcesses.slice(0, MAX_HERMES_PROCESSES),
    statusBarText: pickText(locale, 'Live: Idle', '实时: 待机'),
    statusBarTone: 'neutral',
    statusBarTooltip: pickText(
      locale,
      'Multi-Model Dynamic Router — click to open Live Monitor',
      '多模型动态路由 — 点击打开实时监控'
    )
  }

  const bar = formatLiveStatusBar(draftSnapshot, locale)
  return enforceSnapshotByteBudget({
    ...draftSnapshot,
    statusBarText: bar.text,
    statusBarTone: bar.tone,
    statusBarTooltip: bar.tooltip
  })
}
