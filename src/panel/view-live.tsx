// Pure bilingual renderer for the Live Route Monitor tab (Live / 实时监控).
// Never defines custom JSX tags; strictly imports only 'orca', '../types', '../live/types', '../live/classifier' (zero-IO), and sibling panel modules.
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  RelativeTime,
  Row,
  Separator,
  Spinner,
  Stack,
  Text,
  read,
  type OrcaNode,
  type Tone
} from 'orca'
import {
  buildSafePromptSummary,
  plainAgentTypeLabel,
  plainDispatchState,
  plainDispatchVerdict,
  plainToolActivity,
  redactSensitiveText,
  stripMarkdownForSnippet
} from '../live/classifier'
import type {
  LiveAgentSession,
  LiveDispatchRecord,
  LiveHermesProcess,
  LiveMonitorSnapshot,
  LiveWorkspaceView
} from '../live/types'
import { pickText, type StageId, type UiLocale } from '../types'
import {
  handleLiveBackToAllProjects,
  handleLiveScopeChange,
  handleLiveSelectDispatch,
  handleLiveSelectPane,
  handleLiveSelectWorkspace,
  handleLiveUnpinChat,
  loadLiveSnapshot
} from './actions-helpers'
import {
  liveExplicitAgentSelectionAtom,
  liveFocusNoticeAtom,
  pickMostRecentActiveAgent,
  resolveVisibleWorkspaceAgents,
  type LiveScope
} from './state'

const STAGE_PILL_LABEL: Record<UiLocale, Record<StageId, string>> = {
  en: {
    plan: '1. Plan & Architect',
    build: '2. Build & Fix',
    review: '3. Review & Gate',
    ops: '4. Ops & Deploy'
  },
  zh: {
    plan: '① 需求架构',
    build: '② 开发修复',
    review: '③ 审核终审',
    ops: '④ 杂活部署'
  }
}

const MAX_CHAT_TAB_TITLE_CHARS = 26
const MAX_INLINE_IDLE_WORKSPACES = 8

export function computeWorkspaceRunningTaskCount(
  ws: LiveWorkspaceView,
  visibleAgents: readonly LiveAgentSession[]
): { workingChats: number; backgroundTasks: number; totalRunning: number } {
  const workingChats = visibleAgents.filter((a) => a.state === 'working').length
  const extraOwnActive = Math.max(0, ws.activeAgentCount - workingChats)
  const childActive = Math.max(0, ws.childActiveCount ?? 0)
  const hasStageDispatch =
    ws.hasActiveStageDispatch === true || ws.activeStageAssessment?.stageDispatch === true
  const stageRunExtra =
    hasStageDispatch && workingChats === 0 && extraOwnActive === 0 && childActive === 0 ? 1 : 0
  const backgroundTasks = extraOwnActive + childActive + stageRunExtra
  return {
    workingChats,
    backgroundTasks,
    totalRunning: workingChats + backgroundTasks
  }
}

function getLiveStatusBadgeColWidth(locale: UiLocale): number {
  return locale === 'zh' ? 80 : 108
}

function getLiveStageBadgeColWidth(locale: UiLocale): number {
  return locale === 'zh' ? 92 : 132
}

function isValidTimestamp(ts: number | null | undefined): ts is number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0
}

function formatDuration(ms: number | null | undefined, locale: UiLocale): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '—'
  }
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) {
    return pickText(locale, `${totalSec}s`, `${totalSec} 秒`)
  }
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) {
    return secs > 0
      ? pickText(locale, `${mins}m ${secs}s`, `${mins} 分 ${secs} 秒`)
      : pickText(locale, `${mins}m`, `${mins} 分钟`)
  }
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0
    ? pickText(locale, `${hours}h ${remMins}m`, `${hours} 小时 ${remMins} 分`)
    : pickText(locale, `${hours}h`, `${hours} 小时`)
}

function truncatePlainText(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars).trimEnd()}…`
}

function cleanChatTitle(text: string): string {
  const cleaned = stripMarkdownForSnippet(text).trim()
  if (!cleaned) return ''
  const withoutVerdict = cleaned
    .replace(/^(?:APPROVED|PASS|NEEDS[_ -]?FIX|BLOCK|ESCALATION)\s*[｜|:：，,\-—]\s*/i, '')
    .trim()
  return withoutVerdict || cleaned
}

const MAX_DISPATCH_ROW_TITLE_WIDTH = 38
const MAX_WORKSPACE_ROW_TITLE_WIDTH = 36

function truncateByVisualWidth(text: string, maxWidth: number): string {
  const input = text.trim()
  if (!input || maxWidth <= 0) return ''
  let width = 0
  let totalWidth = 0
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0
    totalWidth += code > 0x2e80 ? 2 : 1
  }
  if (totalWidth <= maxWidth) return input
  let out = ''
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0
    const w = code > 0x2e80 ? 2 : 1
    if (width + w > maxWidth - 1) break
    out += ch
    width += w
  }
  return `${out.trimEnd()}…`
}

function truncateTabTitle(text: string, maxChars = MAX_CHAT_TAB_TITLE_CHARS): string {
  const candidate = cleanChatTitle(text)
  if (!candidate) return ''
  if (candidate.length <= maxChars) {
    return candidate
  }
  return `${candidate.slice(0, maxChars).trimEnd()}…`
}

function formatWorkspacePlainStatus(
  ws: LiveWorkspaceView,
  locale: UiLocale
): { text: string; tone: Tone } {
  if (ws.stalledCount > 0) {
    const hasDangerStall =
      ws.agents.some((a) => a.stallLevel === 'danger') ||
      ws.agents.every((a) => a.stallLevel === 'none')
    return {
      text: pickText(locale, 'May Be Stalled', '可能卡住了'),
      tone: hasDangerStall ? 'danger' : 'warning'
    }
  }
  if (ws.waitingCount > 0) {
    const hasBlocked = ws.agents.some((a) => a.state === 'blocked')
    return {
      text: pickText(locale, 'Waiting on You', '等你确认'),
      tone: hasBlocked ? 'danger' : 'warning'
    }
  }
  if (
    ws.agents.some(
      (a) => a.state === 'working' && a.waitingOnChildren === true && a.stallLevel === 'none'
    )
  ) {
    return {
      text: pickText(locale, 'Waiting on children', '等待子任务'),
      tone: 'accent'
    }
  }
  if (
    ws.activeAgentCount > 0 ||
    (ws.childActiveCount ?? 0) > 0 ||
    ws.hasActiveStageDispatch === true ||
    ws.activeStageAssessment?.stageDispatch === true
  ) {
    return { text: pickText(locale, 'Working', '正在工作'), tone: 'accent' }
  }
  return { text: pickText(locale, 'Idle', '空闲'), tone: 'neutral' }
}

function formatWorkspaceSubtitle(ws: LiveWorkspaceView, locale: UiLocale): string {
  const cleanBranch = ws.branch.replace(/^refs\/heads\//, '').trim()
  if (cleanBranch) {
    return pickText(
      locale,
      `Repo ${ws.repo} · Branch ${cleanBranch}`,
      `仓库 ${ws.repo} · 分支 ${cleanBranch}`
    )
  }
  return pickText(locale, `Group ${ws.repo}`, `所属分组 ${ws.repo}`)
}

function formatAgentPlainStatus(
  agent: LiveAgentSession,
  locale: UiLocale
): { text: string; tone: Tone } {
  if (agent.stallLevel === 'danger') {
    return { text: pickText(locale, 'May Be Stalled', '可能卡住了'), tone: 'danger' }
  }
  if (agent.stallLevel === 'warning') {
    return { text: pickText(locale, 'May Be Stalled', '可能卡住了'), tone: 'warning' }
  }
  switch (agent.state) {
    case 'working':
      if (agent.waitingOnChildren === true) {
        return { text: pickText(locale, 'Waiting on children', '等待子任务'), tone: 'accent' }
      }
      return { text: pickText(locale, 'Working', '正在工作'), tone: 'accent' }
    case 'blocked':
      return { text: pickText(locale, 'Waiting on You', '等你确认'), tone: 'danger' }
    case 'waiting':
      return { text: pickText(locale, 'Waiting on You', '等你确认'), tone: 'warning' }
    case 'done':
      return { text: pickText(locale, 'Done', '已结束'), tone: 'neutral' }
  }
}

function formatDispatchStatusTone(statusText: string): Tone {
  if (
    statusText === 'Passed' ||
    statusText === 'Completed' ||
    statusText === '已通过' ||
    statusText === '已完成'
  ) {
    return 'success'
  }
  if (statusText === 'Running' || statusText === '进行中') return 'accent'
  if (
    statusText === 'Needs Fix' ||
    statusText === 'Waiting on You' ||
    statusText === '需要修改' ||
    statusText === '等你确认'
  ) {
    return 'warning'
  }
  if (
    statusText === 'Blocked' ||
    statusText === 'Failed' ||
    statusText === 'Escalated' ||
    statusText === '被打回' ||
    statusText === '已失败' ||
    statusText === '需要处理'
  ) {
    return 'danger'
  }
  return 'neutral'
}

function resolveDisplayedWorkspace(
  snapshot: LiveMonitorSnapshot,
  scope: LiveScope,
  selectedWorkspaceId: string | null,
  inspectingAllProject = false
): LiveWorkspaceView | null {
  if (snapshot.workspaces.length === 0) return null
  if (scope === 'current') {
    return snapshot.workspaces.find((w) => w.isFocused) ?? null
  }
  if (inspectingAllProject && selectedWorkspaceId !== null) {
    return snapshot.workspaces.find((w) => w.worktreeId === selectedWorkspaceId) ?? null
  }
  if (selectedWorkspaceId) {
    const picked = snapshot.workspaces.find((w) => w.worktreeId === selectedWorkspaceId)
    if (picked) return picked
  }
  return snapshot.workspaces.find((w) => w.isFocused) ?? snapshot.workspaces[0] ?? null
}

function resolveSelectedAgent(
  visibleAgents: readonly LiveAgentSession[],
  selectedPaneKey: string | null,
  allAgents: readonly LiveAgentSession[] = visibleAgents,
  explicitSelection: { workspaceId: string; paneKey: string } | null = null,
  workspaceId: string | null = null
): LiveAgentSession | null {
  if (
    explicitSelection &&
    workspaceId !== null &&
    explicitSelection.workspaceId === workspaceId
  ) {
    const explicitAgent = allAgents.find((a) => a.paneKey === explicitSelection.paneKey)
    if (explicitAgent) return explicitAgent
  }
  if (visibleAgents.length === 0) return null
  if (selectedPaneKey) {
    const picked = visibleAgents.find((a) => a.paneKey === selectedPaneKey)
    if (picked) return picked
  }
  return pickMostRecentActiveAgent(visibleAgents)
}

function formatChatTabInfo(
  agent: LiveAgentSession,
  index: number,
  workspace: LiveWorkspaceView,
  locale: UiLocale
): { label: string; fullTitle: string } {
  const wsNameLower = workspace.displayName.trim().toLowerCase()
  let fullTitle = ''
  // Privacy hardening: always redact emails/secrets and NEVER fall back to raw promptSnippet.
  const conv = redactSensitiveText(agent.conversationName, 64) ?? ''
  if (conv && conv.toLowerCase() !== wsNameLower) {
    fullTitle = cleanChatTitle(conv)
  }
  if (!fullTitle && agent.linkedDispatchId) {
    const linked = workspace.dispatches.find((d) => d.dispatchId === agent.linkedDispatchId)
    const rawLinkedTitle =
      (linked ? readOptionalStringField(linked, 'taskTitle') : null) ??
      linked?.subjectSnippet ??
      null
    const safeSubject = redactSensitiveText(rawLinkedTitle, 64)
    if (safeSubject) {
      fullTitle = cleanChatTitle(safeSubject)
    }
  }
  if (!fullTitle) {
    fullTitle = agent.isChild
      ? pickText(locale, 'Sub-chat', '子会话')
      : index === 0
        ? pickText(locale, 'Main chat', '主聊天')
        : pickText(locale, `Chat #${index + 1}`, `聊天 #${index + 1}`)
  }
  return {
    label: truncateTabTitle(fullTitle, MAX_CHAT_TAB_TITLE_CHARS),
    fullTitle
  }
}

function renderProjectSummaryCard(
  workspace: LiveWorkspaceView,
  visibleAgents: readonly LiveAgentSession[],
  locale: UiLocale
): OrcaNode {
  const statusBadge = formatWorkspacePlainStatus(workspace, locale)
  const { workingChats, backgroundTasks } = computeWorkspaceRunningTaskCount(
    workspace,
    visibleAgents
  )
  const statusColWidth = getLiveStatusBadgeColWidth(locale)
  const runningSummaryText =
    backgroundTasks > 0 && workingChats === 0
      ? pickText(
          locale,
          `${backgroundTasks} background task(s) running`,
          `${backgroundTasks} 个后台任务在运行`
        )
      : backgroundTasks > 0 && workingChats > 0
        ? pickText(
            locale,
            `${workingChats} active chat(s) · ${backgroundTasks} sub-task(s)`,
            `${workingChats} 个聊天 · ${backgroundTasks} 个子任务在运行`
          )
        : pickText(locale, `${workingChats} active chat(s)`, `${workingChats} 个聊天在运行`)
  const hasTotalDuration =
    typeof workspace.totalDurationMs === 'number' &&
    Number.isFinite(workspace.totalDurationMs) &&
    workspace.totalDurationMs >= 0
  const totalDurationText = hasTotalDuration
    ? workspace.isRunActive === true
      ? pickText(
          locale,
          `Elapsed ${formatDuration(workspace.totalDurationMs, locale)}`,
          `本轮已用时 ${formatDuration(workspace.totalDurationMs, locale)}`
        )
      : pickText(
          locale,
          `Total duration ${formatDuration(workspace.totalDurationMs, locale)}`,
          `本轮总用时 ${formatDuration(workspace.totalDurationMs, locale)}`
        )
    : null
  return (
    <Card title={workspace.displayName} description={formatWorkspaceSubtitle(workspace, locale)}>
      <Row justify="between" align="center" gap="sm">
        <Box grow={true} minWidth={0}>
          <Stack gap="none">
            <Text size="xs" muted={true}>
              {runningSummaryText}
            </Text>
            {totalDurationText ? (
              <Text size="sm" weight="semibold">
                {totalDurationText}
              </Text>
            ) : null}
          </Stack>
        </Box>
        <Box width={statusColWidth} shrink={false} align="end">
          <Badge tone={statusBadge.tone}>{statusBadge.text}</Badge>
        </Box>
      </Row>
    </Card>
  )
}

function renderCurrentChatCard(
  workspace: LiveWorkspaceView,
  visibleAgents: readonly LiveAgentSession[],
  selected: LiveAgentSession | null,
  chatPinned: boolean,
  locale: UiLocale
): OrcaNode {
  const { workingChats, backgroundTasks } = computeWorkspaceRunningTaskCount(
    workspace,
    visibleAgents
  )
  const hasStageDispatch =
    workspace.hasActiveStageDispatch === true ||
    workspace.activeStageAssessment?.stageDispatch === true
  const fallbackLiveDispatches =
    backgroundTasks === 0 && workspace.childActiveCount === undefined && workingChats === 0
      ? workspace.dispatches.filter((d) => isLiveChildDispatch(d)).length
      : 0
  const effectiveBackgroundCount = Math.max(backgroundTasks, fallbackLiveDispatches)
  const backgroundActivityText = hasStageDispatch
    ? pickText(
        locale,
        `Running background dispatch (${workspace.activeStageAssessment.matchedModel?.trim() || 'stage-dispatch'})`,
        `正在运行后台派发任务（${workspace.activeStageAssessment.matchedModel?.trim() || 'stage-dispatch'}）`
      )
    : effectiveBackgroundCount > 0
      ? pickText(
          locale,
          `Waiting on ${effectiveBackgroundCount} running sub-task(s)`,
          `后台有 ${effectiveBackgroundCount} 个子任务正在运行`
        )
      : null

  if (!selected) {
    return (
      <Card title={pickText(locale, 'Most Recent Chat', '最近有动静的聊天')}>
        {backgroundActivityText ? (
          <Text size="xs">{backgroundActivityText}</Text>
        ) : (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              'No active chats in this project yet.',
              '当前项目还没有正在进行的聊天'
            )}
          </Text>
        )}
      </Card>
    )
  }

  const agentStatus = formatAgentPlainStatus(selected, locale)
  const baseActivity = plainToolActivity(selected.toolName, locale)
  const safeToolInput = selected.toolName
    ? redactSensitiveText(selected.toolInputSnippet, 80)
    : null
  const paramSummary = safeToolInput ? truncatePlainText(safeToolInput, 80) : ''
  const activityLine =
    selected.state === 'done'
      ? (backgroundActivityText ??
        pickText(locale, 'Idle — waiting for your next message', '没有在运行，等你说下一句'))
      : paramSummary
        ? locale === 'zh'
          ? `${baseActivity}：${paramSummary}`
          : `${baseActivity}: ${paramSummary}`
        : baseActivity

  const safePromptSummary = buildSafePromptSummary({
    rawPrompt: selected.promptSnippet,
    locale
  })
  const redactedLastMessage = redactSensitiveText(selected.lastMessageSnippet, 160)
  const cleanedLastMessage = redactedLastMessage
    ? stripMarkdownForSnippet(redactedLastMessage)
    : ''
  const statusColWidth = getLiveStatusBadgeColWidth(locale)

  return (
    <Card
      title={
        chatPinned
          ? pickText(locale, 'Selected Chat', '当前聊天')
          : pickText(locale, 'Most Recent Chat', '最近有动静的聊天')
      }
    >
      <Stack gap="xs">
        {visibleAgents.length >= 1 ? (
          <Row gap="xs" wrap={true} align="center">
            {visibleAgents.map((agent, idx) => {
              const isSelected = agent.paneKey === selected.paneKey
              const tabInfo = formatChatTabInfo(agent, idx, workspace, locale)
              return (
                <Button
                  key={agent.paneKey}
                  size="xs"
                  variant={isSelected ? 'solid' : 'outline'}
                  tone={isSelected ? 'accent' : 'neutral'}
                  tooltip={tabInfo.fullTitle}
                  onPress={() => handleLiveSelectPane(agent.paneKey, workspace.worktreeId)}
                >
                  {tabInfo.label}
                </Button>
              )
            })}
            {chatPinned && visibleAgents.length > 1 ? (
              <Button
                size="xs"
                variant="ghost"
                tone="neutral"
                onPress={() => handleLiveUnpinChat()}
              >
                {pickText(locale, 'Auto-Follow', '自动跟随')}
              </Button>
            ) : null}
          </Row>
        ) : null}

        {!chatPinned && visibleAgents.length > 1 ? (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              'Showing the most recently active chat; click a tab above to pin one.',
              'Orca 不提供正在看哪个聊天，这里显示最近有动静的；点上方标签可固定看某一个'
            )}
          </Text>
        ) : null}

        {selected.stallLevel !== 'none' ? (
          <Text
            size="xs"
            weight="medium"
            tone={selected.stallLevel === 'danger' ? 'danger' : 'warning'}
          >
            {pickText(
              locale,
              `No progress for ${formatDuration(selected.idleMs, locale)} — may be stalled`,
              `已经 ${formatDuration(selected.idleMs, locale)} 没有新动静，可能卡住了`
            )}
          </Text>
        ) : selected.state === 'working' && selected.waitingOnChildren === true ? (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              `Waiting for ${Math.max(1, selected.waitingChildCount ?? 1)} child task(s) (${formatDuration(selected.idleMs ?? selected.elapsedMs, locale)} elapsed)`,
              `正在等待 ${Math.max(1, selected.waitingChildCount ?? 1)} 个子任务回报（已等 ${formatDuration(selected.idleMs ?? selected.elapsedMs, locale)}）`
            )}
          </Text>
        ) : null}

        <Text size="xs">
          {pickText(
            locale,
            `Agent: ${plainAgentTypeLabel(selected.agentType, locale)}`,
            `哪个 AI：${plainAgentTypeLabel(selected.agentType, locale)}`
          )}
        </Text>

        <Row justify="between" align="center" gap="xs">
          <Box grow={true} minWidth={0}>
            <Text size="xs">{pickText(locale, 'Status', '状态')}</Text>
          </Box>
          <Box width={statusColWidth} shrink={false} align="end">
            <Badge tone={agentStatus.tone}>{agentStatus.text}</Badge>
          </Box>
        </Row>

        <Text size="xs">
          {pickText(locale, `Activity: ${activityLine}`, `正在做什么：${activityLine}`)}
        </Text>

        {selected.state !== 'done' && isValidTimestamp(selected.stateStartedAt) ? (
          <Row gap="none" align="center">
            <Text size="xs" muted={true}>
              {pickText(locale, 'Elapsed: ', '本轮已用时：')}
            </Text>
            <RelativeTime at={selected.stateStartedAt} format="duration" muted={true} />
          </Row>
        ) : selected.state === 'done' &&
          typeof selected.lastTurnDurationMs === 'number' &&
          Number.isFinite(selected.lastTurnDurationMs) &&
          selected.lastTurnDurationMs >= 0 ? (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              `Last turn: ${formatDuration(selected.lastTurnDurationMs, locale)}`,
              `本轮耗时：${formatDuration(selected.lastTurnDurationMs, locale)}`
            )}
          </Text>
        ) : null}

        {safePromptSummary ? (
          <Stack gap="none">
            <Separator />
            <Text size="xs" muted={true}>
              {pickText(locale, `Task: ${safePromptSummary}`, `任务：${safePromptSummary}`)}
            </Text>
          </Stack>
        ) : null}

        {cleanedLastMessage ? (
          <Stack gap="none">
            <Separator />
            <Text size="xs" muted={true}>
              {pickText(
                locale,
                `Latest reply: ${cleanedLastMessage}`,
                `最新回复：${cleanedLastMessage}`
              )}
            </Text>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

function formatStageDispatchLine(workspace: LiveWorkspaceView, locale: UiLocale): string | null {
  const assessment = workspace.activeStageAssessment
  const isStageDispatch =
    assessment.stageDispatch === true || assessment.reason.startsWith('stage-dispatch')
  if (!isStageDispatch) {
    return null
  }
  const stageLabel = assessment.stage ? STAGE_PILL_LABEL[locale][assessment.stage] : null
  const model = assessment.matchedModel?.trim() || null
  if (stageLabel && model) {
    return pickText(
      locale,
      `Active stage-dispatch: ${stageLabel} · ${model}`,
      `正在按流程派发：${stageLabel} · 用 ${model}`
    )
  }
  if (stageLabel) {
    return pickText(locale, `Active stage-dispatch: ${stageLabel}`, `正在按流程派发：${stageLabel}`)
  }
  if (model) {
    return pickText(locale, `Active stage-dispatch: ${model}`, `正在按流程派发：用 ${model}`)
  }
  return null
}

function isLiveChildDispatch(item: LiveDispatchRecord): boolean {
  const livenessLower = (item.liveness ?? '').toLowerCase()
  const stateLower = item.state.toLowerCase()
  const stageLower = (item.stage ?? '').toLowerCase()
  if (
    livenessLower === 'exited' ||
    stageLower === 'settled' ||
    stateLower === 'succeeded' ||
    stateLower === 'failed' ||
    stateLower === 'stopped' ||
    stateLower === 'cancelled' ||
    stateLower === 'completed'
  ) {
    return false
  }
  if (livenessLower === 'live') {
    return true
  }
  return (
    stateLower === 'ready' ||
    stateLower === 'running' ||
    stateLower === 'working' ||
    stateLower === 'starting'
  )
}

function readOptionalStringField(record: unknown, key: string): string | null {
  if (!record || typeof record !== 'object') return null
  const value = (record as Record<string, unknown>)[key]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function formatPlainModelSource(
  source: string | null | undefined,
  locale: UiLocale
): string | null {
  const lower = (source ?? '').trim().toLowerCase()
  if (!lower) return null
  if (lower === 'hermes-session') {
    return pickText(locale, 'Hermes session', 'Hermes 会话')
  }
  if (
    lower.includes('session') ||
    lower.includes('db') ||
    lower.includes('sqlite') ||
    lower.includes('domain') ||
    lower === 'orca' ||
    lower === 'orca-cli' ||
    lower === 'worktree-ps'
  ) {
    return pickText(locale, 'Orca session', 'Orca 会话')
  }
  if (lower === 'stage-dispatch') {
    return pickText(locale, 'stage-dispatch', '流程派发')
  }
  if (lower === 'admitted' || lower === 'runtime') {
    return pickText(locale, 'Runtime', '实际运行')
  }
  if (lower === 'configured' || lower === 'worker-list') {
    return pickText(locale, 'Configured', '派发配置')
  }
  return null
}

function normalizeDisplayEffort(
  model: string | null,
  effort: string | null | undefined
): string | null {
  const trimmed = effort?.trim() ?? ''
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (lower === 'default') return null
  if (model) {
    const modelLower = model.trim().toLowerCase()
    if (modelLower.endsWith(`-${lower}`) || modelLower.endsWith(`#${lower}`)) {
      return null
    }
  }
  return trimmed
}

function formatDispatchAgentLabel(
  item: LiveDispatchRecord,
  linkedAgent: LiveAgentSession | null | undefined,
  locale: UiLocale
): string | null {
  const rawAgent =
    readOptionalStringField(item, 'agent') ||
    readOptionalStringField(item, 'agentType') ||
    linkedAgent?.agentType?.trim() ||
    null
  if (!rawAgent) return null
  const head = rawAgent.includes('/') ? rawAgent.split('/')[0]!.trim() : rawAgent
  if (!head) return null
  const label = plainAgentTypeLabel(head, locale)
  if (!label || label === 'Unknown' || label === '未知') return null
  return pickText(locale, `${label} task`, `${label} 任务`)
}

function formatDispatchTitle(
  item: LiveDispatchRecord,
  linkedAgent: LiveAgentSession | null | undefined,
  workspaceDisplayName: string | null | undefined,
  locale: UiLocale
): string {
  const rawTaskTitle = readOptionalStringField(item, 'taskTitle')
  if (rawTaskTitle) {
    const safe = redactSensitiveText(rawTaskTitle, 120)
    if (safe) {
      const cleaned = cleanChatTitle(safe)
      if (cleaned) return cleaned
    }
  }
  const safeSubject = redactSensitiveText(item.subjectSnippet, 120)
  if (safeSubject) {
    return safeSubject
  }
  const directConvName = readOptionalStringField(item, 'conversationName')
  if (directConvName) {
    const safe = redactSensitiveText(directConvName, 120)
    if (safe) {
      const cleaned = cleanChatTitle(safe)
      if (cleaned) return cleaned
    }
  }
  const linkedConvName = linkedAgent?.conversationName?.trim() ?? ''
  if (linkedConvName) {
    const wsNameLower = workspaceDisplayName?.trim().toLowerCase() ?? ''
    if (!wsNameLower || linkedConvName.toLowerCase() !== wsNameLower) {
      const safe = redactSensitiveText(linkedConvName, 120)
      if (safe) {
        const cleaned = cleanChatTitle(safe)
        if (cleaned) return cleaned
      }
    }
  }
  const agentLabel = formatDispatchAgentLabel(item, linkedAgent, locale)
  if (agentLabel) {
    return agentLabel
  }
  return pickText(locale, 'Unnamed Task', '未命名任务')
}

function formatChildTaskLabel(
  item: LiveDispatchRecord,
  allWorkspaces: readonly LiveWorkspaceView[],
  locale: UiLocale,
  parentWorkspace?: LiveWorkspaceView
): string {
  if (item.workspace && item.workspace !== parentWorkspace?.worktreeId) {
    const matchedWs = allWorkspaces.find((w) => w.worktreeId === item.workspace)
    if (matchedWs?.displayName.trim()) {
      return matchedWs.displayName.trim()
    }
    const pathPart = item.workspace.includes('::')
      ? item.workspace.split('::').slice(1).join('::')
      : item.workspace
    const base = pathPart.split(/[\\/]/).filter(Boolean).pop()?.trim()
    if (base) {
      return base
    }
  }
  const rawTaskTitle = readOptionalStringField(item, 'taskTitle')
  if (rawTaskTitle) {
    const safe = redactSensitiveText(rawTaskTitle, 120)
    if (safe) {
      const cleaned = cleanChatTitle(safe)
      if (cleaned) return cleaned
    }
  }
  const safeSubject = redactSensitiveText(item.subjectSnippet, 120)
  if (safeSubject) {
    return safeSubject
  }
  const directConvName = readOptionalStringField(item, 'conversationName')
  if (directConvName) {
    const safe = redactSensitiveText(directConvName, 120)
    if (safe) {
      const cleaned = cleanChatTitle(safe)
      if (cleaned) return cleaned
    }
  }
  const linkedAgent =
    parentWorkspace?.agents.find((a) => a.linkedDispatchId === item.dispatchId) ?? null
  const linkedConvName = linkedAgent?.conversationName?.trim() ?? ''
  if (linkedConvName) {
    const wsNameLower = parentWorkspace?.displayName.trim().toLowerCase() ?? ''
    if (!wsNameLower || linkedConvName.toLowerCase() !== wsNameLower) {
      const safe = redactSensitiveText(linkedConvName, 120)
      if (safe) {
        const cleaned = cleanChatTitle(safe)
        if (cleaned) return cleaned
      }
    }
  }
  return (
    formatDispatchAgentLabel(item, linkedAgent, locale) ??
    pickText(locale, 'Unnamed Subtask', '未命名子任务')
  )
}

function formatShortModelName(model: string): string {
  const trimmed = model.trim()
  const idx = trimmed.lastIndexOf('/')
  if (idx >= 0) {
    const tail = trimmed.slice(idx + 1).trim()
    return tail || trimmed
  }
  return trimmed
}

function renderModelCard(
  workspace: LiveWorkspaceView,
  selected: LiveAgentSession | null,
  allWorkspaces: readonly LiveWorkspaceView[],
  locale: UiLocale
): OrcaNode {
  const stageDispatchLine = formatStageDispatchLine(workspace, locale)
  const linkedDispatch = selected?.linkedDispatchId
    ? (workspace.dispatches.find((d) => d.dispatchId === selected.linkedDispatchId) ?? null)
    : null
  const resolvedModel =
    selected?.stageAssessment.matchedModel?.trim() ||
    selected?.model?.trim() ||
    linkedDispatch?.stageAssessment.matchedModel?.trim() ||
    linkedDispatch?.model?.trim() ||
    null
  const resolvedEffort = normalizeDisplayEffort(
    resolvedModel,
    readOptionalStringField(selected, 'effort') ||
      selected?.stageAssessment.matchedEffort?.trim() ||
      linkedDispatch?.effort?.trim() ||
      null
  )
  const resolvedSource = formatPlainModelSource(
    selected?.modelSource ?? linkedDispatch?.modelSource ?? null,
    locale
  )
  const resolvedStage =
    selected?.stageAssessment.stage ??
    linkedDispatch?.stageAssessment.stage ??
    workspace.activeStageAssessment.stage ??
    null
  const liveChildDispatches = workspace.dispatches.filter((d) => {
    if (!isLiveChildDispatch(d)) return false
    if (d.dispatchId === selected?.linkedDispatchId) return false
    if (d.workspace !== null && d.workspace !== workspace.worktreeId) return true
    const linked = workspace.agents.find((a) => a.linkedDispatchId === d.dispatchId)
    return linked?.isChild === true
  })
  const latestDispatchModel =
    !selected && liveChildDispatches.length === 0
      ? workspace.dispatches[0]?.model?.trim() || null
      : null
  const stageColWidth = getLiveStageBadgeColWidth(locale)

  return (
    <Stack gap="xs">
      <Separator />
      <Text size="xs" weight="semibold" muted={true}>
        {pickText(locale, 'Active Model', '正在用哪个模型')}
      </Text>
      <Stack gap="xs">
        {resolvedModel ? (
          <>
            {resolvedEffort ? (
              <Row gap="xs" align="center" wrap={true}>
                <Text size="xs" weight="medium">
                  {pickText(locale, `Model: ${resolvedModel}`, `模型：${resolvedModel}`)}
                </Text>
                <Text size="xs" muted={true}>
                  {`· ${resolvedEffort}`}
                </Text>
              </Row>
            ) : (
              <Text size="xs" weight="medium">
                {pickText(locale, `Model: ${resolvedModel}`, `模型：${resolvedModel}`)}
              </Text>
            )}
            {resolvedStage || resolvedSource ? (
              <Row gap="xs" align="center" wrap={true}>
                {resolvedStage ? (
                  <Text size="xs" muted={true}>
                    {pickText(
                      locale,
                      `Stage: ${STAGE_PILL_LABEL.en[resolvedStage]}`,
                      `阶段：${STAGE_PILL_LABEL.zh[resolvedStage]}`
                    )}
                  </Text>
                ) : null}
                {resolvedStage && resolvedSource ? (
                  <Text size="xs" muted={true}>
                    ·
                  </Text>
                ) : null}
                {resolvedSource ? (
                  <Text size="xs" muted={true}>
                    {pickText(locale, `Source: ${resolvedSource}`, `来源：${resolvedSource}`)}
                  </Text>
                ) : null}
              </Row>
            ) : null}
          </>
        ) : latestDispatchModel ? (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              `Last dispatched model: ${latestDispatchModel}`,
              `最近一次用的模型：${latestDispatchModel}`
            )}
          </Text>
        ) : !stageDispatchLine ? (
          <Text size="xs" muted={true}>
            {pickText(
              locale,
              'Model name is not exposed by Orca for this chat.',
              '这个聊天的模型 Orca 没有提供'
            )}
          </Text>
        ) : null}

        {stageDispatchLine ? (
          <Text size="xs" weight="medium">
            {stageDispatchLine}
          </Text>
        ) : null}

        {liveChildDispatches.length > 0 ? (
          <Stack gap="xs">
            <Separator />
            <Text size="xs" weight="semibold">
              {pickText(
                locale,
                `Active Subtasks (${liveChildDispatches.length})`,
                `子任务正在调用（${liveChildDispatches.length}）`
              )}
            </Text>
            {liveChildDispatches.slice(0, 8).map((item, idx) => {
              const childLabel = formatChildTaskLabel(item, allWorkspaces, locale, workspace)
              const rawChildModel =
                item.stageAssessment.matchedModel?.trim() || item.model?.trim() || null
              const shortChildModel = rawChildModel ? formatShortModelName(rawChildModel) : null
              const childEffort = normalizeDisplayEffort(
                shortChildModel,
                item.effort?.trim() || item.stageAssessment.matchedEffort?.trim() || null
              )
              const childModelText = shortChildModel
                ? childEffort
                  ? `${shortChildModel} · ${childEffort}`
                  : shortChildModel
                : pickText(locale, 'Model not recorded', '模型未记录')
              const stageLabel = item.stageAssessment.stage
                ? STAGE_PILL_LABEL[locale][item.stageAssessment.stage]
                : pickText(locale, 'Running', '进行中')
              return (
                <Stack key={`child-model-${item.dispatchId}`} gap="xs">
                  {idx > 0 ? <Separator /> : null}
                  <Stack gap="none">
                    <Row justify="between" align="center" gap="xs">
                      <Box grow={true} minWidth={0} align="start">
                        <Row gap="xs" align="center">
                          <Text size="xs" tone="accent">
                            ●
                          </Text>
                          <Button
                            size="xs"
                            variant="ghost"
                            tone="neutral"
                            tooltip={childLabel}
                            onPress={() =>
                              handleLiveSelectDispatch(item.dispatchId, workspace.worktreeId)
                            }
                          >
                            {truncateByVisualWidth(childLabel, MAX_DISPATCH_ROW_TITLE_WIDTH)}
                          </Button>
                        </Row>
                      </Box>
                      <Box width={stageColWidth} shrink={false} align="end">
                        <Badge tone={stageLabel ? 'neutral' : 'accent'}>{stageLabel}</Badge>
                      </Box>
                    </Row>
                    <Text size="xs" muted={true}>
                      {childModelText}
                    </Text>
                  </Stack>
                </Stack>
              )
            })}
            {liveChildDispatches.length > 8 ? (
              <Text size="xs" muted={true}>
                {pickText(
                  locale,
                  `${liveChildDispatches.length - 8} more subtask(s) listed below`,
                  `还有 ${liveChildDispatches.length - 8} 个子任务见下方列表`
                )}
              </Text>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Stack>
  )
}

function renderDispatchesCard(
  dispatches: readonly LiveDispatchRecord[],
  agents: readonly LiveAgentSession[],
  workspaceDisplayName: string | null | undefined,
  workspaceWorktreeId: string,
  locale: UiLocale
): OrcaNode {
  const statusColWidth = getLiveStatusBadgeColWidth(locale)
  return (
    <Stack gap="xs">
      <Separator />
      <Text size="xs" weight="semibold" muted={true}>
        {pickText(
          locale,
          `Dispatched Tasks (${dispatches.length})`,
          `派出去的任务（${dispatches.length}）`
        )}
      </Text>
      {dispatches.length === 0 ? (
        <Text size="xs" muted={true}>
          {pickText(locale, 'No dispatched tasks in this project yet.', '当前项目还没有派出去的任务')}
        </Text>
      ) : (
        <Stack gap="xs">
          {dispatches.slice(0, 10).map((item, idx) => {
            const verdictLabel = plainDispatchVerdict(item.verdict, locale)
            const statusText =
              verdictLabel ??
              plainDispatchState(item.state, item.liveness, item.waitingOnHuman, locale)
            const statusTone = formatDispatchStatusTone(statusText)
            const linkedAgent =
              agents.find((a) => a.linkedDispatchId === item.dispatchId) ?? null
            const titleText = formatDispatchTitle(item, linkedAgent, workspaceDisplayName, locale)
            const rawModel =
              item.model?.trim() || item.stageAssessment.matchedModel?.trim() || null
            const shortModel = rawModel ? formatShortModelName(rawModel) : null
            const inProgress =
              isLiveChildDispatch(item) || statusText === 'Running' || statusText === '进行中'
            const dispatchEffort = inProgress
              ? normalizeDisplayEffort(
                  shortModel,
                  item.effort?.trim() || item.stageAssessment.matchedEffort?.trim() || null
                )
              : null
            const modelText = shortModel
              ? dispatchEffort
                ? pickText(
                    locale,
                    `Model: ${shortModel} · ${dispatchEffort}`,
                    `用的模型：${shortModel} · ${dispatchEffort}`
                  )
                : pickText(locale, `Model: ${shortModel}`, `用的模型：${shortModel}`)
              : pickText(locale, 'Model: Not recorded', '用的模型：模型未记录')

            const hasItemDuration =
              typeof item.durationMs === 'number' &&
              Number.isFinite(item.durationMs) &&
              item.durationMs >= 0
            const durationText = hasItemDuration
              ? inProgress
                ? pickText(
                    locale,
                    `Elapsed ${formatDuration(item.durationMs, locale)}`,
                    `已用时 ${formatDuration(item.durationMs, locale)}`
                  )
                : pickText(
                    locale,
                    `Duration ${formatDuration(item.durationMs, locale)}`,
                    `用时 ${formatDuration(item.durationMs, locale)}`
                  )
              : null
            const metaText = durationText ? `${modelText} · ${durationText}` : modelText

            const timelineDot = inProgress
              ? { glyph: '●', tone: 'accent' as Tone }
              : statusTone === 'danger'
                ? { glyph: '×', tone: 'danger' as Tone }
                : statusTone === 'warning'
                  ? { glyph: '◐', tone: 'warning' as Tone }
                  : { glyph: '○', tone: 'neutral' as Tone }

            return (
              <Stack key={item.dispatchId} gap="xs">
                {idx > 0 ? <Separator /> : null}
                <Stack gap="none">
                  <Row justify="between" align="center" gap="xs">
                    <Box grow={true} minWidth={0} align="start">
                      <Row gap="xs" align="center">
                        <Text size="xs" tone={timelineDot.tone}>
                          {timelineDot.glyph}
                        </Text>
                        <Button
                          size="xs"
                          variant="ghost"
                          tone="neutral"
                          tooltip={titleText}
                          onPress={() =>
                            handleLiveSelectDispatch(item.dispatchId, workspaceWorktreeId)
                          }
                        >
                          {truncateByVisualWidth(titleText, MAX_DISPATCH_ROW_TITLE_WIDTH)}
                        </Button>
                      </Row>
                    </Box>
                    <Box width={statusColWidth} shrink={false} align="end">
                      <Badge tone={statusTone}>{statusText}</Badge>
                    </Box>
                  </Row>
                  <Text size="xs" muted={true}>
                    {metaText}
                  </Text>
                </Stack>
              </Stack>
            )
          })}
        </Stack>
      )}
    </Stack>
  )
}

function renderHermesProcessesCard(
  processes: readonly LiveHermesProcess[],
  locale: UiLocale
): OrcaNode {
  if (processes.length === 0) {
    return null
  }
  const stageColWidth = getLiveStageBadgeColWidth(locale)
  return (
    <Card
      title={pickText(
        locale,
        `External Hermes CLI Tasks (${processes.length})`,
        `外部 Hermes 命令行任务（${processes.length}）`
      )}
    >
      <Stack gap="xs">
        {processes.map((proc, index) => {
          const modelLine = [
            proc.provider ? proc.provider : null,
            proc.model ? proc.model : pickText(locale, 'Unspecified model', '未指定模型')
          ]
            .filter(Boolean)
            .join(' · ')
          return (
            <Stack key={`hermes-proc-${proc.pid}`} gap="xs">
              {index > 0 ? <Separator /> : null}
              <Stack gap="none">
                <Row justify="between" align="center" gap="xs">
                  <Box grow={true} minWidth={0}>
                    <Text size="xs" weight="semibold">
                      {pickText(
                        locale,
                        `PID ${proc.pid} · Elapsed ${proc.elapsed}`,
                        `进程 ${proc.pid} · 已运行 ${proc.elapsed}`
                      )}
                    </Text>
                  </Box>
                  <Box width={stageColWidth} shrink={false} align="end">
                    <Badge tone="accent">
                      {proc.stageAssessment.stage
                        ? STAGE_PILL_LABEL[locale][proc.stageAssessment.stage]
                        : pickText(locale, 'Working', '正在工作')}
                    </Badge>
                  </Box>
                </Row>
                <Text size="xs">{modelLine}</Text>
                {proc.queryFileName ? (
                  <Text size="xs" muted={true}>
                    {pickText(
                      locale,
                      `Spec file: ${proc.queryFileName}`,
                      `任务文件：${proc.queryFileName}`
                    )}
                  </Text>
                ) : null}
              </Stack>
            </Stack>
          )
        })}
      </Stack>
    </Card>
  )
}

function isWorkspaceTrulyActive(w: LiveWorkspaceView): boolean {
  return (
    w.isFocused ||
    w.activeAgentCount > 0 ||
    (w.childActiveCount ?? 0) > 0 ||
    w.hasActiveStageDispatch === true ||
    w.activeStageAssessment?.stageDispatch === true ||
    w.waitingCount > 0 ||
    w.stalledCount > 0
  )
}

function renderWorkspaceRow(
  ws: LiveWorkspaceView,
  selectedWorktreeId: string | null,
  statusColWidth: number,
  locale: UiLocale
): OrcaNode {
  const isSelected = ws.worktreeId === selectedWorktreeId
  const repoName = ws.repo.trim()
  const baseLabel =
    repoName && repoName !== ws.displayName ? `${repoName} · ${ws.displayName}` : ws.displayName
  const statusBadge = formatWorkspacePlainStatus(ws, locale)
  const fullButtonLabel = ws.isFocused
    ? pickText(locale, `${baseLabel} (Current)`, `${baseLabel}（当前）`)
    : baseLabel

  return (
    <Row key={ws.worktreeId} justify="between" align="center" gap="xs">
      <Box grow={true} minWidth={0} align="start">
        <Button
          size="xs"
          variant={isSelected ? 'solid' : 'ghost'}
          tone={isSelected ? 'accent' : 'neutral'}
          icon="folder"
          tooltip={fullButtonLabel}
          onPress={() => handleLiveSelectWorkspace(ws.worktreeId)}
        >
          {truncateByVisualWidth(fullButtonLabel, MAX_WORKSPACE_ROW_TITLE_WIDTH)}
        </Button>
      </Box>
      <Box width={statusColWidth} shrink={false} align="end">
        <Badge tone={statusBadge.tone}>{statusBadge.text}</Badge>
      </Box>
    </Row>
  )
}

function renderAllActiveWorkspacesCard(
  workspaces: readonly LiveWorkspaceView[],
  selectedWorktreeId: string | null,
  locale: UiLocale
): OrcaNode {
  const trulyActive = workspaces.filter((w) => isWorkspaceTrulyActive(w))
  const idleWithDispatches = workspaces.filter(
    (w) => !isWorkspaceTrulyActive(w) && w.dispatches.length > 0
  )
  const idlePool =
    trulyActive.length > 0 || idleWithDispatches.length > 0 ? idleWithDispatches : workspaces
  const inlineIdle = idlePool.slice(0, MAX_INLINE_IDLE_WORKSPACES)
  let overflowIdle = idlePool.slice(MAX_INLINE_IDLE_WORKSPACES)
  if (
    selectedWorktreeId &&
    overflowIdle.some((w) => w.worktreeId === selectedWorktreeId) &&
    !inlineIdle.some((w) => w.worktreeId === selectedWorktreeId)
  ) {
    const picked = overflowIdle.find((w) => w.worktreeId === selectedWorktreeId)!
    inlineIdle.push(picked)
    overflowIdle = overflowIdle.filter((w) => w.worktreeId !== selectedWorktreeId)
  }

  const primaryList = [...trulyActive, ...inlineIdle]
  const statusColWidth = getLiveStatusBadgeColWidth(locale)

  return (
    <Stack gap="xs">
      <Separator />
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" weight="semibold" muted={true}>
          {pickText(locale, 'All Projects', '所有项目')}
        </Text>
        <Text size="xs" muted={true}>
          {pickText(locale, 'Click to inspect', '点击查看详情')}
        </Text>
      </Row>
      {primaryList.length === 0 && overflowIdle.length === 0 ? (
        <Text size="xs" muted={true}>
          {pickText(locale, 'No active projects detected.', '当前没有检测到任何活跃项目')}
        </Text>
      ) : (
        <Stack gap="xs">
          {primaryList.map((ws) => renderWorkspaceRow(ws, selectedWorktreeId, statusColWidth, locale))}
          {overflowIdle.length > 0 ? (
            <Collapsible
              title={pickText(
                locale,
                `Recent Idle Worktrees (${overflowIdle.length})`,
                `近期已结束工作区（${overflowIdle.length}）`
              )}
              defaultOpen={false}
            >
              <Stack gap="xs">
                {overflowIdle.map((ws) =>
                  renderWorkspaceRow(ws, selectedWorktreeId, statusColWidth, locale)
                )}
              </Stack>
            </Collapsible>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}

function renderWorkspaceDetailsStack(params: {
  snapshot: LiveMonitorSnapshot
  displayedWorkspace: LiveWorkspaceView
  visibleAgents: readonly LiveAgentSession[]
  selectedAgent: LiveAgentSession | null
  chatPinned: boolean
  scope: LiveScope
  locale: UiLocale
}): OrcaNode {
  const { snapshot, displayedWorkspace, visibleAgents, selectedAgent, chatPinned, scope, locale } =
    params
  return (
    <Stack gap="sm">
      {renderProjectSummaryCard(displayedWorkspace, visibleAgents, locale)}
      {renderCurrentChatCard(displayedWorkspace, visibleAgents, selectedAgent, chatPinned, locale)}
      {renderModelCard(displayedWorkspace, selectedAgent, snapshot.workspaces, locale)}
      {renderDispatchesCard(
        displayedWorkspace.dispatches,
        displayedWorkspace.agents,
        displayedWorkspace.displayName,
        displayedWorkspace.worktreeId,
        locale
      )}
      {scope === 'all' ? renderHermesProcessesCard(snapshot.hermesProcesses, locale) : null}
    </Stack>
  )
}

export function renderLiveTab(params: {
  snapshot: LiveMonitorSnapshot | null
  locale: UiLocale
  scope: LiveScope
  selectedPaneKey: string | null
  chatPinned?: boolean
  selectedWorkspaceId: string | null
  inspectingAllProject?: boolean
  loading: boolean
  error: string | null
  focusNotice?: string | null
  explicitAgentSelection?: { workspaceId: string; paneKey: string } | null
}): OrcaNode {
  const {
    snapshot,
    locale,
    scope,
    selectedPaneKey,
    chatPinned = false,
    selectedWorkspaceId,
    inspectingAllProject = false,
    loading,
    error
  } = params
  const effectiveFocusNotice =
    params.focusNotice !== undefined ? params.focusNotice : read(liveFocusNoticeAtom)
  const effectiveExplicitSelection =
    params.explicitAgentSelection !== undefined
      ? params.explicitAgentSelection
      : read(liveExplicitAgentSelectionAtom)
  const isInspectingAll = scope === 'all' && inspectingAllProject === true
  const displayedWorkspace = snapshot
    ? resolveDisplayedWorkspace(snapshot, scope, selectedWorkspaceId, isInspectingAll)
    : null
  const visibleAgents = resolveVisibleWorkspaceAgents(
    displayedWorkspace,
    effectiveExplicitSelection
  )
  const selectedAgent = displayedWorkspace
    ? resolveSelectedAgent(
        visibleAgents,
        selectedPaneKey,
        displayedWorkspace.agents,
        effectiveExplicitSelection,
        displayedWorkspace.worktreeId
      )
    : null

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap={true}>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant={scope === 'current' ? 'solid' : 'outline'}
            tone={scope === 'current' ? 'accent' : 'neutral'}
            onPress={() => handleLiveScopeChange('current')}
          >
            {pickText(locale, 'Current Project', '当前项目')}
          </Button>
          <Button
            size="xs"
            variant={scope === 'all' ? 'solid' : 'outline'}
            tone={scope === 'all' ? 'accent' : 'neutral'}
            onPress={() => handleLiveScopeChange('all')}
          >
            {pickText(locale, 'All Active', '全部活跃')}
          </Button>
        </Row>

        <Row gap="xs" align="center">
          {snapshot ? (
            <Row gap={locale === 'zh' ? 'none' : 'xs'} align="center">
              <RelativeTime at={snapshot.generatedAt} format="short" muted={true} />
              <Text size="xs" muted={true}>
                {pickText(locale, 'checked', '检测')}
              </Text>
            </Row>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            tooltip={pickText(locale, 'Refresh Live Monitor', '刷新实时监控')}
            disabled={loading}
            onPress={() => void loadLiveSnapshot({ forceRefresh: true })}
          >
            {loading
              ? pickText(locale, 'Refreshing…', '刷新中…')
              : pickText(locale, 'Refresh', '刷新')}
          </Button>
        </Row>
      </Row>

      {error ? (
        <Callout
          tone="warning"
          title={pickText(locale, 'Live Monitor Refresh Failed', '实时监控刷新失败')}
          icon="warning"
        >
          <Text size="xs">{error}</Text>
        </Callout>
      ) : null}

      {effectiveFocusNotice ? (
        <Callout
          tone="neutral"
          title={pickText(locale, 'Target Workspace Closed', '目标工作区已关闭')}
          icon="info"
        >
          <Text size="xs">{effectiveFocusNotice}</Text>
        </Callout>
      ) : null}

      {snapshot && !snapshot.cliAvailable ? (
        <Callout
          tone="neutral"
          title={pickText(locale, 'Live Status Unavailable', '实时状态暂不可用')}
          icon="info"
        >
          <Text size="xs">
            {snapshot.unavailableReason ??
              pickText(
                locale,
                'Could not read live status; click Refresh to retry.',
                '当前未能读取实时状态，请稍后点击刷新'
              )}
          </Text>
        </Callout>
      ) : null}

      {!snapshot && loading ? (
        <Stack gap="sm" align="center">
          <Spinner
            label={pickText(locale, 'Loading live project status…', '正在读取当前项目状态…')}
          />
        </Stack>
      ) : null}

      {snapshot && isInspectingAll ? (
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs" wrap={true}>
            <Badge tone="accent">{pickText(locale, 'Project Details', '项目详情')}</Badge>
            <Button
              size="xs"
              variant="outline"
              icon="layers"
              onPress={handleLiveBackToAllProjects}
            >
              {pickText(locale, 'Back to Project List', '返回项目列表')}
            </Button>
          </Row>

          {displayedWorkspace ? (
            renderWorkspaceDetailsStack({
              snapshot,
              displayedWorkspace,
              visibleAgents,
              selectedAgent,
              chatPinned,
              scope,
              locale
            })
          ) : (
            <Callout
              tone="neutral"
              title={pickText(locale, 'Loading or Project Closed', '正在加载该项目或项目已关闭')}
              icon="info"
            >
              <Stack gap="xs">
                <Text size="xs">
                  {pickText(
                    locale,
                    'This project is either still loading or no longer open in Orca.',
                    '该项目可能正在加载中，或已在 Orca 中关闭。'
                  )}
                </Text>
                <Row gap="xs" align="center">
                  <Button
                    size="xs"
                    variant="outline"
                    icon="layers"
                    onPress={handleLiveBackToAllProjects}
                  >
                    {pickText(locale, 'Back to Project List', '返回项目列表')}
                  </Button>
                </Row>
              </Stack>
            </Callout>
          )}

          {renderAllActiveWorkspacesCard(
            snapshot.workspaces,
            displayedWorkspace?.worktreeId ?? selectedWorkspaceId,
            locale
          )}

          {!displayedWorkspace && snapshot.hermesProcesses.length > 0
            ? renderHermesProcessesCard(snapshot.hermesProcesses, locale)
            : null}
        </Stack>
      ) : null}

      {snapshot && scope === 'all' && !isInspectingAll
        ? renderAllActiveWorkspacesCard(
            snapshot.workspaces,
            displayedWorkspace?.worktreeId ?? null,
            locale
          )
        : null}

      {snapshot && !isInspectingAll && !displayedWorkspace && snapshot.cliAvailable ? (
        <EmptyState
          icon="gauge"
          title={pickText(locale, 'No Focused Project Yet', '还没有正在看的项目')}
          description={pickText(
            locale,
            'Open or switch to any project chat and its live status will appear here automatically.',
            '切换到任意项目聊天后，这里会自动显示它的情况'
          )}
        />
      ) : null}

      {snapshot && !isInspectingAll && displayedWorkspace
        ? renderWorkspaceDetailsStack({
            snapshot,
            displayedWorkspace,
            visibleAgents,
            selectedAgent,
            chatPinned,
            scope,
            locale
          })
        : null}

      {!isInspectingAll &&
      !displayedWorkspace &&
      snapshot &&
      scope === 'all' &&
      snapshot.hermesProcesses.length > 0
        ? renderHermesProcessesCard(snapshot.hermesProcesses, locale)
        : null}
    </Stack>
  )
}
