// Pure bilingual bottom status bar formatter for live route monitoring (v2.3.3).
// Strictly zero IO, zero node:* imports, and zero storage imports.
import {
  DEFAULT_LOCALE,
  getStageTitle,
  pickText,
  shortModelLabel,
  type StageId,
  type UiLocale
} from '../types'
import type {
  LiveAgentSession,
  LiveMonitorSnapshot,
  LiveStatusBarTone,
  LiveWorkspaceView
} from './types'

export interface LiveStatusBarPayload {
  text: string
  tone: LiveStatusBarTone
  tooltip: string
}

const STAGE_SHORT_LABEL: Record<UiLocale, Record<StageId, string>> = {
  en: {
    plan: '1.Plan',
    build: '2.Build',
    review: '3.Review',
    ops: '4.Ops'
  },
  zh: {
    plan: '①架构',
    build: '②开发',
    review: '③审核',
    ops: '④运维'
  }
}

function truncateWorkspaceLabel(name: string, maxLen = 14): string {
  const cleaned = name.trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1)}…`
}

function shortAgentLabel(agentType: string, locale: UiLocale): string {
  const lower = agentType.trim().toLowerCase()
  if (lower === 'antigravity') return 'AGY'
  if (lower === 'codex') return 'Codex'
  if (lower === 'opencode' || lower === 'opencode2') return 'OpenCode'
  if (lower === 'hermes') return 'Hermes'
  if (lower === 'claude' || lower === 'claude-code') return 'Claude'
  if (lower === 'gemini') return 'Gemini'
  return agentType.trim() || pickText(locale, 'Chat', '会话')
}

function compactModelLabel(model: string): string {
  const label = shortModelLabel(model)
  const parenIdx = label.indexOf(' (')
  return parenIdx > 0 ? label.slice(0, parenIdx) : label
}

function pickMostStalledAgent(workspace: LiveWorkspaceView): LiveAgentSession | null {
  let worst: LiveAgentSession | null = null
  for (const agent of workspace.agents) {
    if (agent.stallLevel === 'none') continue
    if (worst === null) {
      worst = agent
      continue
    }
    if (agent.stallLevel === 'danger' && worst.stallLevel !== 'danger') {
      worst = agent
      continue
    }
    if (agent.stallLevel === worst.stallLevel && (agent.idleMs ?? 0) > (worst.idleMs ?? 0)) {
      worst = agent
    }
  }
  return worst
}

function pickWaitingOnChildrenAgent(workspace: LiveWorkspaceView): LiveAgentSession | null {
  let best: LiveAgentSession | null = null
  for (const agent of workspace.agents) {
    if (
      agent.state !== 'working' ||
      agent.stallLevel !== 'none' ||
      agent.waitingOnChildren !== true
    ) {
      continue
    }
    if (
      best === null ||
      (agent.waitingChildCount ?? 0) > (best.waitingChildCount ?? 0) ||
      ((agent.waitingChildCount ?? 0) === (best.waitingChildCount ?? 0) &&
        (agent.idleMs ?? 0) > (best.idleMs ?? 0))
    ) {
      best = agent
    }
  }
  return best
}

function pickOtherDangerStalledWorkspace(
  workspaces: readonly LiveWorkspaceView[]
): { workspace: LiveWorkspaceView; agent: LiveAgentSession } | null {
  let best: { workspace: LiveWorkspaceView; agent: LiveAgentSession } | null = null
  for (const ws of workspaces) {
    if (ws.isFocused || ws.stalledCount === 0) continue
    const worst = pickMostStalledAgent(ws)
    if (!worst || worst.stallLevel !== 'danger') continue
    if (best === null || (worst.idleMs ?? 0) > (best.agent.idleMs ?? 0)) {
      best = { workspace: ws, agent: worst }
    }
  }
  return best
}

function pickPrimaryActiveAgent(workspace: LiveWorkspaceView): LiveAgentSession | null {
  return (
    workspace.agents.find((a) => a.state === 'working') ??
    workspace.agents.find((a) => a.state === 'blocked' || a.state === 'waiting') ??
    null
  )
}

export function formatLiveStatusBar(
  snapshot: LiveMonitorSnapshot,
  locale: UiLocale = DEFAULT_LOCALE
): LiveStatusBarPayload {
  if (!snapshot.cliAvailable) {
    return {
      text: pickText(locale, 'Live: Unavailable', '实时: 不可用'),
      tone: 'warning',
      tooltip:
        snapshot.unavailableReason ??
        pickText(
          locale,
          'Multi-Model Dynamic Router — Live Monitor unavailable (click to open)',
          '多模型动态路由 — 实时监控暂不可用（点击打开实时监控）'
        )
    }
  }

  const focused = snapshot.workspaces.find((w) => w.isFocused) ?? null
  if (!focused) {
    return {
      text: pickText(locale, 'Live: Idle', '实时: 待机'),
      tone: 'neutral',
      tooltip: pickText(
        locale,
        'Multi-Model Dynamic Router — no focused project (click to open Live Monitor)',
        '多模型动态路由 — 当前未聚焦项目，点击打开实时监控'
      )
    }
  }

  const wsShort = truncateWorkspaceLabel(
    focused.displayName || focused.repo || pickText(locale, 'Project', '当前项目')
  )
  const stalledAgent = pickMostStalledAgent(focused)
  if (stalledAgent) {
    const secs = Math.max(90, Math.floor((stalledAgent.idleMs ?? 90_000) / 1000))
    const tone: LiveStatusBarTone = stalledAgent.stallLevel === 'danger' ? 'danger' : 'warning'
    return {
      text: pickText(locale, `${wsShort} · Stalled ${secs}s`, `${wsShort} · 停滞 ${secs}s`),
      tone,
      tooltip: pickText(
        locale,
        `${focused.displayName} has a stalled session (${secs}s without progress, 90-120s stall alert) — click to open Live Monitor`,
        `${focused.displayName} 存在停滞会话（已连续 ${secs} 秒无新进展，触发 90–120 秒假死提醒） — 点击打开实时监控`
      )
    }
  }

  if (focused.waitingCount > 0) {
    return {
      text: pickText(locale, `${wsShort} · Waiting`, `${wsShort} · 待确认`),
      tone: 'warning',
      tooltip: pickText(
        locale,
        `${focused.displayName} has ${focused.waitingCount} session(s) waiting for confirmation — click to open Live Monitor`,
        `${focused.displayName} 有 ${focused.waitingCount} 个会话等待人工确认 — 点击打开实时监控`
      )
    }
  }

  const waitingOnChildrenAgent = pickWaitingOnChildrenAgent(focused)
  if (waitingOnChildrenAgent) {
    const otherDangerStalled = pickOtherDangerStalledWorkspace(snapshot.workspaces)
    if (otherDangerStalled) {
      const otherShort = truncateWorkspaceLabel(
        otherDangerStalled.workspace.displayName ||
          otherDangerStalled.workspace.repo ||
          pickText(locale, 'Project', '项目')
      )
      const secs = Math.max(90, Math.floor((otherDangerStalled.agent.idleMs ?? 90_000) / 1000))
      return {
        text: pickText(locale, `${otherShort} · Stalled ${secs}s`, `${otherShort} · 停滞 ${secs}s`),
        tone: 'danger',
        tooltip: pickText(
          locale,
          `${otherDangerStalled.workspace.displayName} has a stalled session (${secs}s without progress, 90-120s stall alert) — click to open Live Monitor`,
          `${otherDangerStalled.workspace.displayName} 存在停滞会话（已连续 ${secs} 秒无新进展，触发 90–120 秒假死提醒） — 点击打开实时监控`
        )
      }
    }

    const childCount = Math.max(1, waitingOnChildrenAgent.waitingChildCount ?? 1)
    return {
      text: pickText(
        locale,
        `${wsShort} · Waiting on ${childCount} child ${childCount === 1 ? 'task' : 'tasks'}`,
        `${wsShort} · 等待 ${childCount} 个子任务`
      ),
      tone: 'accent',
      tooltip: pickText(
        locale,
        `${focused.displayName} is waiting on ${childCount} active child ${childCount === 1 ? 'task' : 'tasks'} — click to open Live Monitor`,
        `${focused.displayName} 正在等待 ${childCount} 个活跃子任务回报 — 点击打开实时监控`
      )
    }
  }

  if (focused.activeAgentCount === 0) {
    return {
      text: pickText(locale, 'Live: Idle', '实时: 待机'),
      tone: 'neutral',
      tooltip: pickText(
        locale,
        `Model Router · ${focused.displayName} is idle — click to open Live Monitor`,
        `多模型动态路由 · 当前项目 ${focused.displayName} 空闲 — 点击打开实时监控`
      )
    }
  }

  const assessment = focused.activeStageAssessment
  const primaryAgent = pickPrimaryActiveAgent(focused)
  const stagePart =
    assessment.stage !== null
      ? assessment.confidence === 'exact'
        ? STAGE_SHORT_LABEL[locale][assessment.stage]
        : pickText(
            locale,
            `${STAGE_SHORT_LABEL.en[assessment.stage]}(est)`,
            `${STAGE_SHORT_LABEL.zh[assessment.stage]}(推断)`
          )
      : pickText(locale, 'Running', '运行中')

  const whoPart = assessment.matchedModel
    ? compactModelLabel(assessment.matchedModel)
    : primaryAgent
      ? shortAgentLabel(primaryAgent.agentType, locale)
      : 'Worker'

  const stageFull = assessment.stage
    ? getStageTitle(assessment.stage, locale)
    : pickText(locale, 'Running', '运行中')
  const confidenceText =
    assessment.confidence === 'exact'
      ? pickText(locale, 'Exact', '精确')
      : assessment.confidence === 'inferred'
        ? pickText(locale, 'Inferred', '推断')
        : pickText(locale, 'Unknown', '未知')
  const modelNote = assessment.matchedModel
    ? `${assessment.matchedModel}${assessment.matchedEffort ? ` (${assessment.matchedEffort})` : ''}`
    : primaryAgent?.isChild
      ? pickText(locale, 'No matching dispatch record yet', '暂未匹配到派发记录')
      : pickText(locale, 'Orca did not expose main chat model', 'Orca 未向插件暴露主会话模型名')
  const toolNote = primaryAgent?.toolName
    ? pickText(locale, ` | Tool: ${primaryAgent.toolName}`, ` | 工具: ${primaryAgent.toolName}`)
    : ''

  return {
    text: `${wsShort} · ${stagePart} · ${whoPart}`,
    tone: 'accent',
    tooltip:
      locale === 'zh'
        ? `${focused.displayName} | ${stageFull}（${confidenceText}） | ${modelNote}${toolNote} — 点击打开实时监控`
        : `${focused.displayName} | ${stageFull} (${confidenceText}) | ${modelNote}${toolNote} — click to open Live Monitor`
  }
}
