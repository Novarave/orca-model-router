// Pure live-monitoring domain types for novarave.model-router (v2.3.3).
// Strictly zero node:* or storage imports — shared identically by worker and panel.
import type { StageId } from '../types'

export type LiveConfidence = 'exact' | 'inferred' | 'unknown'
export type LiveStageId = StageId
export type LiveStallLevel = 'none' | 'warning' | 'danger'
export type LiveAgentState = 'working' | 'waiting' | 'blocked' | 'done'
export type LiveReviewVerdict = 'APPROVED' | 'PASS' | 'NEEDS_FIX' | 'BLOCK' | 'ESCALATION'
export type LiveStatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface LiveStageAssessment {
  stage: LiveStageId | null
  confidence: LiveConfidence
  reason: string
  matchedModel?: string
  matchedEffort?: string
  /** True when stage/model comes directly from an active stage-dispatch.py run record. */
  stageDispatch?: boolean
}

export interface LiveAgentSession {
  paneKey: string
  orcaSessionId: string | null
  terminalId?: string | null
  agentType: string
  state: LiveAgentState
  conversationName: string | null
  promptSnippet: string | null
  toolName: string | null
  toolInputSnippet: string | null
  lastMessageSnippet: string | null
  stateStartedAt: number | null
  updatedAt: number | null
  elapsedMs: number | null
  /** Frozen duration (ms) of the most recently completed turn observed by the live collector. */
  lastTurnDurationMs?: number | null
  idleMs: number | null
  stallLevel: LiveStallLevel
  /** True when a working parent chat crossed the idle threshold while waiting on healthy active live child dispatches. */
  waitingOnChildren?: boolean
  /** Count of healthy active live child dispatches that this working parent chat is waiting on. */
  waitingChildCount?: number
  stageAssessment: LiveStageAssessment
  /** Real model when known: linked dispatch model, Hermes session DB, or Orca session DB (orca-session-db). */
  model?: string | null
  effort?: string | null
  modelSource?: string | null
  linkedDispatchId?: string | null
  isChild: boolean
  childrenCount: number
}

export interface LiveDispatchRecord {
  dispatchId: string
  taskId: string | null
  runId: string | null
  workspace: string | null
  workspaceRepo: string | null
  state: string
  stage: string | null
  liveness: string | null
  waitingOnHuman: string | null
  model: string | null
  effort: string | null
  modelSource: string | null
  verdict: LiveReviewVerdict | null
  subjectSnippet: string | null
  progressSnippet?: string | null
  from: string | null
  followUpOf: string | null
  stageAssessment: LiveStageAssessment
  startedAt?: number | null
  completedAt?: number | null
  durationMs?: number | null
}

export interface LiveHermesProcess {
  pid: number
  elapsed: string
  provider: string | null
  model: string | null
  reasoning: string | null
  source: string | null
  queryFileName: string | null
  stageAssessment: LiveStageAssessment
}

export interface LiveWorkspaceView {
  worktreeId: string
  repo: string
  displayName: string
  path: string
  branch: string
  status: string
  isFocused: boolean
  workspaceKind: string
  parentWorktreeId?: string | null
  /** Count of active child-worktree tasks owned by this project (deduplicated by dispatchId, excluding tasks already counted in activeAgentCount). */
  childActiveCount?: number
  /** True when an active stage-dispatch.py run (e.g. OpenCode/Hermes) is running for this workspace. */
  hasActiveStageDispatch?: boolean
  agents: LiveAgentSession[]
  dispatches: LiveDispatchRecord[]
  activeStageAssessment: LiveStageAssessment
  activeAgentCount: number
  stalledCount: number
  waitingCount: number
  latestVerdict: LiveReviewVerdict | null
  runStartedAt?: number | null
  runCompletedAt?: number | null
  totalDurationMs?: number | null
  isRunActive?: boolean
}

export interface LiveMonitorSnapshot {
  generatedAt: number
  focusedWorkspaceId: string | null
  focusedDisplayName: string | null
  cliAvailable: boolean
  unavailableReason: string | null
  workspaces: LiveWorkspaceView[]
  hermesProcesses: LiveHermesProcess[]
  statusBarText: string
  statusBarTone: LiveStatusBarTone
  statusBarTooltip: string
  pinnedWorkspaceId?: string | null
  worktreeTruncated?: boolean
  pendingOpenLiveTab?: boolean
}

export type LiveFocusTargetKind = 'workspace' | 'chat' | 'dispatch'

export interface LiveFocusTargetInput {
  kind: LiveFocusTargetKind
  workspaceId: string
  workspacePath?: string | null
  paneKey?: string | null
  orcaSessionId?: string | null
  terminalId?: string | null
  dispatchId?: string | null
}

export interface LiveFocusTargetResult {
  ok: boolean
  mode: 'terminal' | 'workspace' | 'skipped_isolated' | 'none'
  reason?: 'workspace_closed' | 'superseded' | 'invalid_target' | 'unavailable'
}
