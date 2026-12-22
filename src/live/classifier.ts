// Pure stage classifier, verdict parser, stall detector, secret redactor, and Hermes ps parser.
// Strictly zero IO, zero node:* imports, and zero storage imports.
import {
  DEFAULT_LOCALE,
  STAGE_ORDER,
  getStageTitle,
  pickText,
  type StageConfig,
  type StageId,
  type UiLocale
} from '../types'
import type {
  LiveHermesProcess,
  LiveReviewVerdict,
  LiveStageAssessment,
  LiveStallLevel
} from './types'

export const DEFAULT_SNIPPET_MAX_LEN = 160
export const STALL_WARNING_MS = 90_000
export const STALL_DANGER_MS = 120_000

// Pass 1: JSON / quoted-object key-value pairs (handles arbitrary LF/CRLF whitespace before & after `:`)
const SENSITIVE_JSON_KEY_RE =
  /(?:^|[_-])(?:api[_-]?key|access[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|proxy[_-]?authorization|authorization|set[_-]?cookie|cookie|credentials?|password|passwd|pwd|secret|token|auth|key)(?:$|[_-])/i
const JSON_QUOTED_PAIR_RE =
  /(["'])([A-Za-z0-9_.-]{1,128})\1(\s*:\s*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|\\?(?=[\r\n]|$))|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|\\?(?=[\r\n]|$)))/g

// Pass 2a: Quoted HTTP header strings (`curl -H "Cookie: ..."`, `'Authorization: ...'`, `["-H", "Cookie: ..."]`)
const QUOTED_DOUBLE_HEADER_RE =
  /("[ \t]*(?:(?:proxy[_-]?)?authorization|(?:set[_-])?cookie)[ \t]*:[ \t]*)(?!\[REDACTED\])(?:\\[^\r\n]|[^"\\\r\n])*(?:\r?\n[ \t]+(?:\\[^\r\n]|[^"\\\r\n])*)*(?:(")|\\?(?=[\r\n]|$))/gi
const QUOTED_SINGLE_HEADER_RE =
  /('[ \t]*(?:(?:proxy[_-]?)?authorization|(?:set[_-])?cookie)[ \t]*:[ \t]*)(?!\[REDACTED\])(?:\\[^\r\n]|[^'\\\r\n])*(?:\r?\n[ \t]+(?:\\[^\r\n]|[^'\\\r\n])*)*(?:(')|\\?(?=[\r\n]|$))/gi

// Pass 2b: Unquoted HTTP headers (full header value line + any RFC-folded continuation lines)
const UNQUOTED_HTTP_HEADER_RE =
  /((?:^|(?<![A-Za-z0-9_"']))(?:(?:proxy[_-]?)?authorization|(?:set[_-])?cookie)[ \t]*:[ \t]*(?:\r?\n[ \t]+)?)(?!\[REDACTED\])[^\s][^\r\n]*(?:\r?\n[ \t]+[^\s][^\r\n]*)*/gi

// Pass 3: Standalone secret tokens + same-line Env/KV & CLI flags (strictly horizontal whitespace after `=`/`:`)
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi
const BASIC_AUTH_RE =
  /\b[Bb][Aa][Ss][Ii][Cc]\s+(?=(?:[A-Za-z0-9+/]*[+/=0-9]|[a-z][A-Za-z0-9+/]*[A-Z]|[A-Z]{2}[A-Za-z0-9+/]*[a-z]|[A-Za-z0-9._-]+:[A-Za-z0-9._-]+))[A-Za-z0-9._~+/=:-]{4,}/g
const SK_KEY_RE = new RegExp('\\b' + ['sk', '[A-Za-z0-9_-]{8,}'].join('-') + '\\b', 'g')
const GH_TOKEN_RE = new RegExp(
  '\\b(?:' + ['ghp', 'gho', 'ghu', 'ghs', 'ghr'].join('|') + ')_[A-Za-z0-9_]{12,}\\b',
  'g'
)
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}\b/g
const SLACK_TOKEN_RE = new RegExp('\\b' + 'xo' + 'x[baprs]-[A-Za-z0-9-]{10,}\\b', 'g')
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g
const KV_SECRET_RE =
  /((?:\b|(?<=[_-]))(?:api[_-]?key|access[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|proxy[_-]?authorization|authorization|set[_-]?cookie|cookie|credentials?|token|key|secret|password|passwd|pwd)["']?[ \t]*[:=][ \t]*)(?!\[REDACTED\])(?:"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|\\?(?=[\r\n]|$))|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|\\?(?=[\r\n]|$))|[^\s,;'"&}\]]+)/gi
const FLAG_SECRET_RE =
  /(--(?:api-key|auth-token|access-token|token|secret|password|cookie)(?:=|[ \t]+))(?!\[REDACTED\])(?:"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|\\?(?=[\r\n]|$))|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|\\?(?=[\r\n]|$))|[^\s]+)/gi

const READ_ONLY_TOOLS = new Set([
  'read_file',
  'search_files',
  'view_file',
  'grep_search',
  'find_by_name',
  'list_dir',
  'glob',
  'grep',
  'git_diff',
  'git_status'
])

const WRITE_BUILD_TOOLS = new Set([
  'patch',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'write_to_file'
])

const STRONG_STAGE_KEYWORDS: Record<StageId, RegExp[]> = {
  review: [
    /盲审|审核|复审|终审|复核|只读复核|只读审|只读排查|代码审查|根因定位|定因/,
    /(?:^|[^A-Za-z0-9_])(?:code[\s_-]*review|review|audit|P0\/P1)(?=$|[^A-Za-z0-9_])/i,
    /(?:^|[^A-Za-z0-9_])(?:BLOCK|APPROVED|NEEDS[_ -]?FIX)(?=$|[^A-Za-z0-9_])/
  ],
  plan: [
    /架构设计|需求澄清|需求定界|任务拆解|方案规划|技术方案|接口契约|需求分析|架构定案/,
    /(?:^|[^A-Za-z0-9_])(?:architecture|blueprint|planning|roadmap|prd)(?=$|[^A-Za-z0-9_])/i
  ],
  build: [
    /开发|实现|编写|修复|重构|补测|单测|单元测试|返工|新增功能|新增页面|写代码|代码改动/,
    /(?:^|[^A-Za-z0-9_])(?:implement|refactor|bugfix|coding|unit[\s_-]*test|fix[\s_-]+bug)(?=$|[^A-Za-z0-9_])/i
  ],
  ops: [
    /部署|上线|探活|巡检|运维|压缩日志|健康检查|容器构建|重启服务/,
    /(?:^|[^A-Za-z0-9_])(?:deploy|deployment|health[\s_-]*check|systemd|docker|nginx|cron|vps|ops)(?=$|[^A-Za-z0-9_])/i
  ]
}

const SECONDARY_STAGE_KEYWORDS: Record<StageId, RegExp[]> = {
  review: [
    /审查|复查|隐患|漏洞|只读|校验/,
    /(?:^|[^A-Za-z0-9_])(?:diff|verify|verdict)(?=$|[^A-Za-z0-9_])/i
  ],
  plan: [
    /架构|需求|规划|拆解|定界|方案|设计|契约/,
    /(?:^|[^A-Za-z0-9_])(?:plan|spec)(?=$|[^A-Za-z0-9_])/i
  ],
  build: [
    /改动|修改|代码|功能|组件|页面|测试/,
    /(?:^|[^A-Za-z0-9_])(?:build|fix|patch|edit|test)(?=$|[^A-Za-z0-9_])/i
  ],
  ops: [
    /日志|脚本|服务|重启|端口|监控/,
    /(?:^|[^A-Za-z0-9_])(?:ssh|log|script|restart)(?=$|[^A-Za-z0-9_])/i
  ]
}

const STRICT_REVIEW_DECISION_VERDICTS = new Set<LiveReviewVerdict>([
  'APPROVED',
  'NEEDS_FIX',
  'BLOCK'
])

const EXPLICIT_REVIEW_TASK_RE =
  /盲审|审核|终审|复审|复核|审查|审计|(?:^|[^A-Za-z0-9_])(?:code[\s_-]*review|review|audit)(?=$|[^A-Za-z0-9_])/i

export function redactSensitiveText(
  text: string | null | undefined,
  maxLen = DEFAULT_SNIPPET_MAX_LEN
): string | null {
  if (typeof text !== 'string') {
    return null
  }
  const trimmed = text.trim()
  if (!trimmed) {
    return null
  }

  let redacted = trimmed
    .replace(JSON_QUOTED_PAIR_RE, (fullMatch, quote: string, key: string, sep: string) =>
      SENSITIVE_JSON_KEY_RE.test(key) ? `${quote}${key}${quote}${sep}[REDACTED]` : fullMatch
    )
    .replace(QUOTED_DOUBLE_HEADER_RE, '$1[REDACTED]$2')
    .replace(QUOTED_SINGLE_HEADER_RE, '$1[REDACTED]$2')
    .replace(UNQUOTED_HTTP_HEADER_RE, '$1[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(BASIC_AUTH_RE, 'Basic [REDACTED]')
    .replace(SK_KEY_RE, '[REDACTED]')
    .replace(GH_TOKEN_RE, '[REDACTED]')
    .replace(GOOGLE_KEY_RE, '[REDACTED]')
    .replace(SLACK_TOKEN_RE, '[REDACTED]')
    .replace(JWT_RE, '[REDACTED]')
    .replace(EMAIL_RE, '[REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(FLAG_SECRET_RE, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()

  if (!redacted) {
    return null
  }

  const safeLimit = Math.max(8, Math.floor(maxLen))
  if (redacted.length > safeLimit) {
    redacted = `${redacted.slice(0, safeLimit - 1).trimEnd()}…`
  }
  return redacted
}

const SAFE_PROMPT_CHARS_RE =
  /^(?:Prompt active \((\d+) chars · content hidden\)|已发送提示词（(\d+) 字符 · 正文已隐藏）)$/
const SAFE_DISPATCH_TASK_RE = /^(?:Dispatched task|派发任务)\s+(task_[A-Za-z0-9_-]+)$/

/**
 * Convert a prompt or task ID into a safe metadata-only summary for UI/IPC display.
 * Never surfaces raw user prompt prose (including short prompts or embedded emails).
 */
export function buildSafePromptSummary(params: {
  rawPrompt?: string | null
  taskId?: string | null
  locale?: UiLocale
}): string | null {
  const locale: UiLocale = params.locale ?? DEFAULT_LOCALE
  const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : ''
  if (taskId && /^task_[A-Za-z0-9_-]+$/.test(taskId)) {
    return pickText(locale, `Dispatched task ${taskId}`, `派发任务 ${taskId}`)
  }
  const trimmed = typeof params.rawPrompt === 'string' ? params.rawPrompt.trim() : ''
  if (!trimmed) {
    return null
  }
  const existingTask = SAFE_DISPATCH_TASK_RE.exec(trimmed)
  if (existingTask?.[1]) {
    return pickText(locale, `Dispatched task ${existingTask[1]}`, `派发任务 ${existingTask[1]}`)
  }
  const existingChars = SAFE_PROMPT_CHARS_RE.exec(trimmed)
  const charCount = existingChars ? Number(existingChars[1] ?? existingChars[2]) : trimmed.length
  return pickText(
    locale,
    `Prompt active (${charCount} chars · content hidden)`,
    `已发送提示词（${charCount} 字符 · 正文已隐藏）`
  )
}

const STRICT_VERDICT_PATTERNS: ReadonlyArray<{ verdict: LiveReviewVerdict; re: RegExp }> = [
  {
    verdict: 'BLOCK',
    re: /(?:^|[^A-Za-z0-9_])BLOCK(?=$|[^A-Za-z0-9_])/
  },
  {
    verdict: 'NEEDS_FIX',
    re: /(?:^|[^A-Za-z0-9_])NEEDS[_ -]?FIX(?=$|[^A-Za-z0-9_])/
  },
  {
    verdict: 'APPROVED',
    re: /(?:^|[^A-Za-z0-9_])APPROVED(?=$|[^A-Za-z0-9_])/
  },
  {
    verdict: 'PASS',
    re: /(?:^|(?:verdict|结论|结果)\s*[:：]\s*|[｜|:：]\s*)PASS(?=$|[^A-Za-z0-9_])/
  },
  {
    verdict: 'ESCALATION',
    re: /(?:^|[^A-Za-z0-9_])ESCALATION(?=$|[^A-Za-z0-9_])/
  }
]

function matchVerdictInText(text: string): LiveReviewVerdict | null {
  for (const item of STRICT_VERDICT_PATTERNS) {
    if (item.re.test(text)) {
      return item.verdict
    }
  }
  return null
}

export function extractReviewVerdict(
  subject: string | null | undefined,
  body?: string | null | undefined,
  messageType?: string | null
): LiveReviewVerdict | null {
  if (typeof messageType === 'string' && messageType.trim().toLowerCase() === 'escalation') {
    return 'ESCALATION'
  }
  if (typeof subject === 'string' && subject.trim().length > 0) {
    const fromSubject = matchVerdictInText(subject)
    if (fromSubject !== null) {
      return fromSubject
    }
  }
  if (typeof body === 'string' && body.trim().length > 0) {
    const fromBody = matchVerdictInText(body)
    if (fromBody !== null) {
      return fromBody
    }
  }
  return null
}

export function computeStallLevel(
  state: string | null | undefined,
  updatedAt: number | null | undefined,
  nowMs = Date.now()
): LiveStallLevel {
  if (state !== 'working') {
    return 'none'
  }
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return 'none'
  }
  const idleMs = nowMs - updatedAt
  if (idleMs >= STALL_DANGER_MS) {
    return 'danger'
  }
  if (idleMs >= STALL_WARNING_MS) {
    return 'warning'
  }
  return 'none'
}

function modelLeaf(model: string): string {
  const idx = model.lastIndexOf('/')
  return idx >= 0 ? model.slice(idx + 1) : model
}

function stripModelVariantSuffix(modelLower: string): string {
  const hashIdx = modelLower.indexOf('#')
  return hashIdx > 0 ? modelLower.slice(0, hashIdx) : modelLower
}

function normalizeOpenCodePrefix(modelLower: string): string {
  return modelLower.startsWith('opencode2/')
    ? `opencode/${modelLower.slice('opencode2/'.length)}`
    : modelLower
}

function modelMatchesPoolEntryExactOrPrefixed(
  candidateLower: string,
  agentLower: string,
  poolLower: string
): boolean {
  const normalizedCandidate = normalizeOpenCodePrefix(stripModelVariantSuffix(candidateLower))
  const normalizedPool = normalizeOpenCodePrefix(poolLower)
  const normalizedAgent = agentLower === 'opencode2' ? 'opencode' : agentLower

  if (normalizedCandidate === normalizedPool) {
    return true
  }
  if (normalizedAgent) {
    if (
      !normalizedCandidate.startsWith(`${normalizedAgent}/`) &&
      `${normalizedAgent}/${normalizedCandidate}` === normalizedPool
    ) {
      return true
    }
    if (
      !normalizedCandidate.includes('/') &&
      normalizedAgent === 'hermes' &&
      normalizedPool.startsWith('hermes/') &&
      modelLeaf(normalizedPool) === normalizedCandidate
    ) {
      return true
    }
  }
  return false
}

function modelMatchesPoolEntryByLeaf(
  candidateLower: string,
  agentLower: string,
  poolLower: string
): boolean {
  const cleanCandidate = stripModelVariantSuffix(candidateLower)
  const segments = cleanCandidate.split('/')
  let bareCandidate = cleanCandidate
  if (agentLower === 'hermes' && cleanCandidate.startsWith('hermes/')) {
    // `hermes/<model>` or isolated CLI `--provider custom` (`hermes/custom/<model>`):
    // compare by leaf within the Hermes family only.
    if (segments.length === 2) {
      bareCandidate = segments[1]!
    } else if (segments.length === 3) {
      bareCandidate = segments[2]!
    }
  }
  if (bareCandidate.includes('/')) {
    return false
  }
  if (modelLeaf(poolLower) !== bareCandidate) {
    return false
  }
  if (agentLower === 'opencode' || agentLower === 'opencode2') {
    return poolLower.startsWith('opencode/') || poolLower.startsWith('opencode2/')
  }
  if (
    agentLower === 'antigravity' ||
    agentLower === 'codex' ||
    agentLower === 'claude' ||
    agentLower === 'hermes'
  ) {
    return poolLower.startsWith(`${agentLower}/`)
  }
  return true
}

/**
 * Map a bare session model from Hermes state.db to the unique pool entry ID with the same leaf
 * when that unique entry belongs to the Hermes family (`hermes/`); when ambiguous, belonging to
 * another family, or unknown, keeps the original model string unchanged.
 */
export function resolveModelToPoolDisplayId(
  model: string,
  stages?: Record<StageId, StageConfig> | null
): string {
  const trimmed = model.trim()
  if (!trimmed || !stages) return trimmed
  const leaf = modelLeaf(trimmed).toLowerCase()
  if (!leaf) return trimmed
  const hits = new Set<string>()
  for (const stageId of STAGE_ORDER) {
    for (const entry of stages[stageId]?.models ?? []) {
      if (modelLeaf(entry.model.trim()).toLowerCase() === leaf) {
        hits.add(entry.model.trim())
      }
    }
  }
  if (hits.size !== 1) return trimmed
  const candidate = [...hits][0] as string
  return candidate.toLowerCase().startsWith('hermes/') ? candidate : trimmed
}

function findMatchingStagesInPools(
  model: string,
  agentType: string | null | undefined,
  stages: Record<StageId, StageConfig>
): StageId[] {
  const candidateLower = model.trim().toLowerCase()
  if (!candidateLower) {
    return []
  }
  const agentLower = (agentType ?? '').trim().toLowerCase()

  const exactMatches: StageId[] = []
  for (const stageId of STAGE_ORDER) {
    const entries = stages[stageId]?.models ?? []
    if (
      entries.some((entry) =>
        modelMatchesPoolEntryExactOrPrefixed(
          candidateLower,
          agentLower,
          entry.model.trim().toLowerCase()
        )
      )
    ) {
      exactMatches.push(stageId)
    }
  }
  if (exactMatches.length > 0) {
    return exactMatches
  }

  const leafMatches: StageId[] = []
  for (const stageId of STAGE_ORDER) {
    const entries = stages[stageId]?.models ?? []
    if (
      entries.some((entry) =>
        modelMatchesPoolEntryByLeaf(candidateLower, agentLower, entry.model.trim().toLowerCase())
      )
    ) {
      leafMatches.push(stageId)
    }
  }
  return leafMatches
}

function scoreStageKeywords(
  text: string,
  toolName: string | null | undefined,
  candidates: readonly StageId[]
): Record<StageId, number> {
  const scores: Record<StageId, number> = {
    plan: 0,
    build: 0,
    review: 0,
    ops: 0
  }

  if (text.length > 0) {
    for (const stageId of candidates) {
      for (const re of STRONG_STAGE_KEYWORDS[stageId]) {
        if (re.test(text)) {
          scores[stageId] += 2
        }
      }
      for (const re of SECONDARY_STAGE_KEYWORDS[stageId]) {
        if (re.test(text)) {
          scores[stageId] += 1
        }
      }
    }
  }

  const normalizedTool = (toolName ?? '').trim().toLowerCase()
  if (normalizedTool && candidates.includes('build') && WRITE_BUILD_TOOLS.has(normalizedTool)) {
    scores.build += 2
  }

  return scores
}

function pickBestScoredStage(
  scores: Record<StageId, number>,
  candidates: readonly StageId[]
): { best: StageId | null; tied: boolean; bestScore: number } {
  const priority: readonly StageId[] = ['review', 'build', 'plan', 'ops']
  const ordered = priority.filter((stage) => candidates.includes(stage))

  let best: StageId | null = null
  let bestScore = 0
  let tied = false

  for (const stage of ordered) {
    const score = scores[stage]
    if (score > bestScore) {
      best = stage
      bestScore = score
      tied = false
    } else if (score > 0 && score === bestScore) {
      tied = true
    }
  }
  return { best, tied, bestScore }
}

function stripBracketBlock(input: string, prefix: string): string {
  let out = ''
  let pos = 0
  while (pos < input.length) {
    const start = input.indexOf(prefix, pos)
    if (start < 0) {
      out += input.slice(pos)
      break
    }
    out += input.slice(pos, start)
    let depth = 1
    let i = start + prefix.length
    while (i < input.length && depth > 0) {
      const ch = input[i]
      if (ch === '[') {
        depth += 1
      } else if (ch === ']') {
        depth -= 1
      }
      i += 1
    }
    pos = i
  }
  return out
}

const ORCA_MAIL_ENVELOPE_FROM_RE =
  /(?:^|[\r\n])\s*[—─-]{3,}\s*From:|From:[^\r\n]{1,120}\((?:worker_[a-z_]+|escalation|handoff|question|reply|status)\)/i
const ORCA_MAIL_SUBJECT_RE =
  /(?:(?:^|[\r\n])\s*|[—─-]{3,}\s*|\((?:worker_[a-z_]+|escalation|handoff|question|reply|status)\)\s*(?:[—─-]{3,}\s*)?)(Subject:)/i

export function stripOrcaMailBoilerplate(text: string): string {
  if (typeof text !== 'string' || !text) {
    return ''
  }

  const hasEnvelope = ORCA_MAIL_ENVELOPE_FROM_RE.test(text)
  if (hasEnvelope) {
    const subjectMatch = ORCA_MAIL_SUBJECT_RE.exec(text)
    if (subjectMatch) {
      const subjectEndIdx = subjectMatch.index + subjectMatch[0].length
      const afterSubject = text.slice(subjectEndIdx)
      const lineEnd = afterSubject.search(/\r?\n/)
      const rawSubject = lineEnd >= 0 ? afterSubject.slice(0, lineEnd) : afterSubject
      let subject = stripBracketBlock(rawSubject, '[Payload:')
      subject = stripBracketBlock(subject, '[To give this worker more work:')
      subject = subject.replace(/[—─]{3,}[^\r\n]*/g, '')
      return subject.replace(/\s+/g, ' ').trim()
    }
  }

  if (
    !hasEnvelope &&
    !text.includes('[Payload:') &&
    !text.includes('[To give this worker more work:')
  ) {
    return text
  }

  let cleaned = stripBracketBlock(text, '[Payload:')
  cleaned = stripBracketBlock(cleaned, '[To give this worker more work:')
  const keptLines: string[] = []
  for (const rawLine of cleaned.split(/\r?\n/)) {
    if (hasEnvelope && /^\s*[—─]{3,}/.test(rawLine)) {
      continue
    }
    if (rawLine.trim().length > 0) {
      keptLines.push(rawLine.trim())
    }
  }
  return keptLines.join('\n').trim()
}

export function plainAgentTypeLabel(
  agentType: string,
  locale: UiLocale = DEFAULT_LOCALE
): string {
  const lower = (agentType ?? '').trim().toLowerCase()
  if (!lower || lower === 'unknown') return pickText(locale, 'Unknown', '未知')
  if (lower === 'antigravity') return 'Antigravity'
  if (lower === 'codex') return 'Codex'
  if (lower === 'opencode' || lower === 'opencode2') return 'OpenCode'
  if (lower === 'hermes') return 'Hermes'
  if (lower === 'claude' || lower === 'claude-code') return 'Claude'
  if (lower === 'gemini') return 'Gemini'
  return agentType.trim()
}

export function plainToolActivity(
  toolName: string | null,
  locale: UiLocale = DEFAULT_LOCALE
): string {
  const lower = (toolName ?? '').trim().toLowerCase()
  if (!lower) return pickText(locale, 'Thinking', '正在思考')
  if (
    lower === 'execute' ||
    lower === 'shell' ||
    lower === 'bash' ||
    lower === 'terminal' ||
    lower === 'run_command' ||
    lower === 'exec_command' ||
    lower === 'exec'
  ) {
    return pickText(locale, 'Running command', '正在执行命令')
  }
  if (
    lower === 'read_file' ||
    lower === 'read' ||
    lower === 'view' ||
    lower === 'view_file' ||
    lower === 'list_dir' ||
    lower === 'glob'
  ) {
    return pickText(locale, 'Reading files', '正在查看文件')
  }
  if (
    lower === 'edit' ||
    lower === 'edit_file' ||
    lower === 'patch' ||
    lower === 'apply_patch' ||
    lower === 'write_file' ||
    lower === 'write' ||
    lower === 'write_to_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content'
  ) {
    return pickText(locale, 'Editing files', '正在修改文件')
  }
  if (
    lower === 'web_search' ||
    lower === 'web_extract' ||
    lower === 'search' ||
    lower === 'search_web' ||
    lower === 'search_files' ||
    lower === 'grep' ||
    lower === 'grep_search' ||
    lower === 'find_by_name'
  ) {
    return pickText(locale, 'Searching', '正在查资料')
  }
  if (lower === 'browser' || lower.includes('browser')) {
    return pickText(locale, 'Using browser', '正在操作网页')
  }
  return pickText(locale, 'Thinking', '正在思考')
}

export function plainDispatchVerdict(
  verdict: string | null,
  locale: UiLocale = DEFAULT_LOCALE
): string | null {
  const upper = (verdict ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_')
  if (!upper) return null
  if (upper === 'PASS' || upper === 'APPROVED') return pickText(locale, 'Passed', '已通过')
  if (
    upper === 'NEEDS_FIX' ||
    upper === 'REQUEST_CHANGES' ||
    upper === 'CHANGES_REQUESTED'
  ) {
    return pickText(locale, 'Needs Fix', '需要修改')
  }
  if (upper === 'BLOCK') return pickText(locale, 'Blocked', '被打回')
  if (upper === 'ESCALATION') return pickText(locale, 'Escalated', '需要处理')
  return null
}

export function plainDispatchState(
  state: string | null,
  liveness: string | null,
  waitingOnHuman: string | null,
  locale: UiLocale = DEFAULT_LOCALE
): string {
  const stateLower = (state ?? '').trim().toLowerCase()
  const livenessLower = (liveness ?? '').trim().toLowerCase()
  const waitLower = (waitingOnHuman ?? '').trim().toLowerCase()
  if (waitLower === 'yes' || waitLower === 'true') {
    return pickText(locale, 'Waiting on You', '等你确认')
  }
  const stateMissing = !stateLower || stateLower === 'unknown'
  const livenessMissing = !livenessLower || livenessLower === 'unknown'
  if (stateMissing && livenessMissing) {
    return pickText(locale, 'Unknown', '状态未知')
  }
  if (
    livenessLower === 'live' &&
    stateLower !== 'stopped' &&
    stateLower !== 'succeeded' &&
    stateLower !== 'failed' &&
    stateLower !== 'cancelled' &&
    stateLower !== 'completed'
  ) {
    return pickText(locale, 'Running', '进行中')
  }
  if (stateLower === 'succeeded' || stateLower === 'completed') {
    return pickText(locale, 'Completed', '已完成')
  }
  if (stateLower === 'failed') {
    return pickText(locale, 'Failed', '已失败')
  }
  if (stateLower === 'stopped' || stateLower === 'cancelled') {
    return pickText(locale, 'Stopped', '已停止')
  }
  if (
    stateLower === 'running' ||
    stateLower === 'working' ||
    stateLower === 'starting' ||
    stateLower === 'ready' ||
    stateLower === 'queued' ||
    stateLower === 'pending'
  ) {
    return pickText(locale, 'Running', '进行中')
  }
  return pickText(locale, 'Stopped', '已停止')
}

export function stripMarkdownForSnippet(text: string | null | undefined): string {
  if (typeof text !== 'string' || !text) {
    return ''
  }

  const cleanedLines = text.split(/\r?\n/).map((rawLine) => {
    let line = rawLine.trimStart()
    while (line.startsWith('>')) {
      line = line.slice(1).trimStart()
    }
    let hashCount = 0
    while (hashCount < line.length && hashCount < 6 && line[hashCount] === '#') {
      hashCount += 1
    }
    if (
      hashCount > 0 &&
      hashCount < line.length &&
      (line[hashCount] === ' ' || line[hashCount] === '\t')
    ) {
      line = line.slice(hashCount + 1).trimStart()
    }
    return line
  })

  const joined = cleanedLines.join(' ')
  let out = ''
  let i = 0
  while (i < joined.length) {
    const openBracket = joined.indexOf('[', i)
    if (openBracket < 0) {
      out += joined.slice(i)
      break
    }
    out += joined.slice(i, openBracket)
    const closeBracket = joined.indexOf(']', openBracket + 1)
    if (closeBracket < 0) {
      out += joined.slice(openBracket)
      break
    }
    const innerOpen = joined.indexOf('[', openBracket + 1)
    if (innerOpen !== -1 && innerOpen < closeBracket) {
      out += joined.slice(openBracket, innerOpen)
      i = innerOpen
      continue
    }
    if (joined[closeBracket + 1] !== '(') {
      out += joined.slice(openBracket, closeBracket + 1)
      i = closeBracket + 1
      continue
    }
    const closeParen = joined.indexOf(')', closeBracket + 2)
    if (closeParen < 0) {
      out += joined.slice(openBracket)
      break
    }
    const label = joined.slice(openBracket + 1, closeBracket)
    out += label
    i = closeParen + 1
  }

  return out
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface QualifiedReviewVerdictParams {
  verdict?: LiveReviewVerdict | null
  agentType?: string | null
  model?: string | null
  text?: string | null
  stages?: Record<StageId, StageConfig> | null
}

export function isQualifiedReviewVerdict(params: QualifiedReviewVerdictParams): boolean {
  const verdict = params.verdict
  if (!verdict || verdict === 'ESCALATION') {
    return false
  }
  if (STRICT_REVIEW_DECISION_VERDICTS.has(verdict)) {
    return true
  }
  if (verdict !== 'PASS') {
    return false
  }
  const model = params.model?.trim()
  if (model && params.stages) {
    const matchedStages = findMatchingStagesInPools(model, params.agentType, params.stages)
    if (matchedStages.includes('review')) {
      return true
    }
  }
  const text = (params.text ?? '').trim()
  if (text && EXPLICIT_REVIEW_TASK_RE.test(text)) {
    return true
  }
  return false
}

export interface ClassifyStageParams {
  agentType?: string | null
  model?: string | null
  effort?: string | null
  text?: string | null
  toolName?: string | null
  verdict?: LiveReviewVerdict | null
  stages?: Record<StageId, StageConfig> | null
  isSubworker?: boolean
  locale?: UiLocale
}

export function classifyStageFromModelAndText(params: ClassifyStageParams): LiveStageAssessment {
  const locale: UiLocale = params.locale ?? DEFAULT_LOCALE
  const matchedModel = params.model?.trim() || undefined
  const matchedEffort = params.effort?.trim() || undefined
  const text = (params.text ?? '').trim()
  const toolName = params.toolName?.trim() || null

  const withModelMeta = (
    base: Omit<LiveStageAssessment, 'matchedModel' | 'matchedEffort'>
  ): LiveStageAssessment => ({
    ...base,
    ...(matchedModel ? { matchedModel } : {}),
    ...(matchedEffort ? { matchedEffort } : {})
  })

  // 1. Explicit qualified review verdict overrides everything with exact confidence
  if (
    params.verdict &&
    isQualifiedReviewVerdict({
      verdict: params.verdict,
      agentType: params.agentType,
      model: matchedModel,
      text,
      stages: params.stages
    })
  ) {
    return withModelMeta({
      stage: 'review',
      confidence: 'exact',
      reason: pickText(
        locale,
        `Explicit review verdict (${params.verdict})`,
        `存在明确审核结论（${params.verdict}）`
      )
    })
  }

  // 2. Model pool matching when model and routing stages are known
  if (matchedModel && params.stages) {
    const matchedStages = findMatchingStagesInPools(matchedModel, params.agentType, params.stages)

    if (matchedStages.length === 1) {
      const stage = matchedStages[0]!
      const stageTitle = getStageTitle(stage, locale)
      return withModelMeta({
        stage,
        confidence: 'exact',
        reason: pickText(
          locale,
          `Model exactly matches "${stageTitle}" pool`,
          `模型精确命中「${stageTitle}」路由池`
        )
      })
    }

    if (matchedStages.length > 1) {
      const poolNames = matchedStages.map((s) => getStageTitle(s, locale)).join(' / ')
      const scores = scoreStageKeywords(text, toolName, matchedStages)
      const { best, tied, bestScore } = pickBestScoredStage(scores, matchedStages)

      if (best !== null && bestScore > 0 && !tied) {
        const bestTitle = getStageTitle(best, locale)
        return withModelMeta({
          stage: best,
          confidence: 'inferred',
          reason: pickText(
            locale,
            `Model appears in ${poolNames}; disambiguated to "${bestTitle}" by task text`,
            `模型同时配置在 ${poolNames}，按任务描述消歧为「${bestTitle}」`
          )
        })
      }

      const normalizedTool = (toolName ?? '').toLowerCase()
      if (
        matchedStages.includes('review') &&
        normalizedTool &&
        READ_ONLY_TOOLS.has(normalizedTool)
      ) {
        const reviewTitle = getStageTitle('review', locale)
        return withModelMeta({
          stage: 'review',
          confidence: 'inferred',
          reason: pickText(
            locale,
            `Model appears in ${poolNames}; read-only tool (${toolName}) suggests "${reviewTitle}"`,
            `模型同时配置在 ${poolNames}，当前使用只读工具（${toolName}），暂按「${reviewTitle}」归类`
          )
        })
      }

      const fallbackStage = best ?? matchedStages[0]!
      const fallbackTitle = getStageTitle(fallbackStage, locale)
      return withModelMeta({
        stage: fallbackStage,
        confidence: 'inferred',
        reason: pickText(
          locale,
          `Model appears in ${poolNames}; defaulted to "${fallbackTitle}"`,
          `模型同时配置在 ${poolNames}，暂无明显阶段关键词，暂按「${fallbackTitle}」归类`
        )
      })
    }
  }

  // 3. Keyword / tool fallback (for main chat sessions without exposed model or unconfigured models)
  const scores = scoreStageKeywords(text, toolName, STAGE_ORDER)
  const { best, bestScore } = pickBestScoredStage(scores, STAGE_ORDER)

  if (best !== null && bestScore > 0) {
    const bestTitle = getStageTitle(best, locale)
    const isEditTool =
      Boolean(toolName) && WRITE_BUILD_TOOLS.has(toolName!.toLowerCase()) && best === 'build' && !text
    return withModelMeta({
      stage: best,
      confidence: 'inferred',
      reason: isEditTool
        ? pickText(
            locale,
            `Inferred "${bestTitle}" from active edit tool (${toolName})`,
            `依据当前编辑工具（${toolName}）推断为「${bestTitle}」`
          )
        : pickText(
            locale,
            `Inferred "${bestTitle}" from task description & activity`,
            `依据任务描述与活动特征推断为「${bestTitle}」`
          )
    })
  }

  return withModelMeta({
    stage: null,
    confidence: 'unknown',
    reason: matchedModel
      ? pickText(
          locale,
          'Model detected, but not in any configured stage pool and no stage keywords found',
          '已识别模型，但未命中当前 4 阶段路由池且任务描述暂无明显阶段特征'
        )
      : params.isSubworker
        ? pickText(
            locale,
            'No matching dispatch record and no clear stage keywords',
            '暂未匹配到派发记录且任务描述暂无明显阶段特征'
          )
        : pickText(
            locale,
            'Main chat does not expose model name and has no clear stage keywords',
            '主会话未暴露模型且任务描述暂无明显阶段特征'
          )
  })
}

function tokenizeCliSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (quote !== null) {
      if (ch === quote) {
        quote = null
        if (i + 1 < segment.length && !/\s/.test(segment[i + 1]!)) {
          return tokens
        }
      } else if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        i += 1
        current += segment[i]!
      } else {
        current += ch
      }
      continue
    }

    if (ch === '"' || ch === "'") {
      // Only accept quotes at token start or right after `--flag=`; mid-token apostrophes
      // (e.g. `/path/to/o'neil/spec.md`) are ambiguous in flattened `ps` output: discard and stop.
      if (current.length === 0 || (current.startsWith('-') && current.endsWith('='))) {
        quote = ch
        continue
      }
      return tokens
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quote !== null) {
    return tokens
  }
  if (current.length > 0) {
    tokens.push(current)
  }
  return tokens
}

function extractBasename(rawPath: string): string | null {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '')
  if (!cleaned) return null
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  const base = parts[parts.length - 1] ?? ''
  return redactSensitiveText(base, 80)
}

function isSuspiciousQueryFileValue(rawFile: string): boolean {
  return /['"]/.test(rawFile) || /\s-(?:[A-Za-z-]|$)/.test(rawFile)
}

function sanitizeSafeFlagValue(value: string | undefined, maxLen: number): string | null {
  if (!value) return null
  const cleaned = value.trim()
  if (!cleaned || cleaned.startsWith('-') || /\s/.test(cleaned) || /['"]/.test(cleaned)) {
    return null
  }
  return redactSensitiveText(cleaned, maxLen)
}

const STOP_PARSING_FLAGS = new Set([
  '-q',
  '--query',
  '-p',
  '--prompt',
  '--message',
  '-M',
  '--system',
  '--system-prompt',
  '--'
])

function isStopParsingFlag(token: string): boolean {
  const eqIdx = token.indexOf('=')
  const flag = eqIdx > 0 ? token.slice(0, eqIdx) : token
  return (
    STOP_PARSING_FLAGS.has(flag) ||
    (flag.length > 2 && !flag.startsWith('--') && (flag.startsWith('-q') || flag.startsWith('-p')))
  )
}

const SKIP_VALUE_FLAGS = new Set([
  '--api-key',
  '--token',
  '--secret',
  '--password',
  '--in',
  '--workdir',
  '--cwd',
  '--format',
  '--session',
  '--resume'
])

interface HermesChatEntry {
  entryIndex: number
  args: string
}

function findFirstPromptBoundaryIndex(command: string): number {
  let i = 0
  const len = command.length
  while (i < len) {
    while (
      i < len &&
      (command[i] === ' ' || command[i] === '\t' || command[i] === '\r' || command[i] === '\n')
    ) {
      i += 1
    }
    if (i >= len) break
    const tokenStart = i
    while (
      i < len &&
      command[i] !== ' ' &&
      command[i] !== '\t' &&
      command[i] !== '\r' &&
      command[i] !== '\n'
    ) {
      i += 1
    }
    const token = command.slice(tokenStart, i)
    if (token.startsWith('-') && isStopParsingFlag(token)) {
      return tokenStart
    }
  }
  return len
}

function findPythonWrapperChatEntry(trimmed: string, lower: string): HermesChatEntry | null {
  const cliMainToken = 'hermes_cli.main'
  const mainCallToken = 'main())'
  const hermesCliIdx = lower.indexOf(cliMainToken)
  if (hermesCliIdx < 0) {
    return null
  }
  let searchFrom = hermesCliIdx + cliMainToken.length
  while (searchFrom < lower.length) {
    const mainCloseIdx = lower.indexOf(mainCallToken, searchFrom)
    if (mainCloseIdx < 0) {
      break
    }
    let pos = mainCloseIdx + mainCallToken.length
    if (pos < lower.length && (lower[pos] === '"' || lower[pos] === "'")) {
      pos += 1
    }
    const wsStart = pos
    while (pos < lower.length && (lower[pos] === ' ' || lower[pos] === '\t')) {
      pos += 1
    }
    if (pos > wsStart && lower.startsWith('chat', pos)) {
      const afterChat = pos + 4
      if (afterChat === trimmed.length) {
        return { entryIndex: hermesCliIdx, args: '' }
      }
      if (lower[afterChat] === ' ' || lower[afterChat] === '\t') {
        let argStart = afterChat + 1
        while (
          argStart < trimmed.length &&
          (trimmed[argStart] === ' ' || trimmed[argStart] === '\t')
        ) {
          argStart += 1
        }
        return { entryIndex: hermesCliIdx, args: trimmed.slice(argStart) }
      }
    }
    searchFrom = mainCloseIdx + mainCallToken.length
  }
  return null
}

function findDirectHermesChatEntry(trimmed: string): HermesChatEntry | null {
  const re = /(?:^|[\s/\\"'])hermes(?:\.(?:exe|py))?["']?[ \t]+chat(?=$|[ \t])/i
  const match = re.exec(trimmed)
  if (!match) {
    return null
  }
  const matchEnd = match.index + match[0].length
  let entryIndex = match.index
  if (entryIndex < trimmed.length && /[\s/\\"']/.test(trimmed[entryIndex]!)) {
    entryIndex += 1
  }
  return {
    entryIndex,
    args: trimmed.slice(matchEnd).trimStart()
  }
}

function extractHermesChatArgSegment(command: string): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null

  const boundaryIdx = findFirstPromptBoundaryIndex(trimmed)
  const searchable = trimmed.slice(0, boundaryIdx)
  const searchableLower = searchable.toLowerCase()

  if (
    /\bgrep\b/.test(searchableLower) ||
    /\bosascript\b/.test(searchableLower) ||
    searchableLower.includes('process_supervisor') ||
    /\bgateway\s+run\b/.test(searchableLower) ||
    /\bhermes\s+acp\b/.test(searchableLower) ||
    /main\(\)\)["']?\s+acp\b/.test(searchableLower)
  ) {
    return null
  }

  const candidates: HermesChatEntry[] = []
  const wrapperEntry = findPythonWrapperChatEntry(searchable, searchableLower)
  if (wrapperEntry) {
    candidates.push(wrapperEntry)
  }
  const directEntry = findDirectHermesChatEntry(searchable)
  if (directEntry) {
    candidates.push(directEntry)
  }
  if (candidates.length === 0) {
    return null
  }
  candidates.sort((a, b) => a.entryIndex - b.entryIndex)
  return candidates[0]!.args
}

export function parseHermesPsOutput(
  stdout: string,
  stages?: Record<StageId, StageConfig> | null,
  locale: UiLocale = DEFAULT_LOCALE
): LiveHermesProcess[] {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return []
  }

  const lines = stdout.split(/\r?\n/)
  const seenPids = new Set<number>()
  const processes: LiveHermesProcess[] = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || /^PID\b/i.test(line)) {
      continue
    }

    const headerMatch = /^(\d+)\s+(\S+)\s+(.+)$/.exec(line)
    if (!headerMatch) {
      continue
    }

    const pid = Number.parseInt(headerMatch[1]!, 10)
    const elapsed = headerMatch[2]!.trim()
    const command = headerMatch[3]!

    if (!Number.isFinite(pid) || pid <= 0 || seenPids.has(pid)) {
      continue
    }

    const argSegment = extractHermesChatArgSegment(command)
    if (argSegment === null) {
      continue
    }

    const tokens = tokenizeCliSegment(argSegment)
    let provider: string | null = null
    let model: string | null = null
    let reasoning: string | null = null
    let source: string | null = null
    let queryFileName: string | null = null

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!
      if (!token.startsWith('-')) {
        continue
      }

      let flag = token
      let inlineVal: string | undefined
      const eqIdx = token.indexOf('=')
      if (eqIdx > 0) {
        flag = token.slice(0, eqIdx)
        inlineVal = token.slice(eqIdx + 1)
      }

      if (isStopParsingFlag(flag)) {
        break
      }

      const nextToken = i + 1 < tokens.length ? tokens[i + 1] : undefined

      if (SKIP_VALUE_FLAGS.has(flag)) {
        if (inlineVal === undefined && nextToken !== undefined) {
          if (nextToken.startsWith('-')) {
            if (isStopParsingFlag(nextToken)) {
              break
            }
            continue
          }
          i += 1
        }
        continue
      }

      const isKnownValueFlag =
        flag === '-m' ||
        flag === '--model' ||
        flag === '--provider' ||
        flag === '--reasoning' ||
        flag === '--source' ||
        flag === '--query-file'

      if (isKnownValueFlag && inlineVal === undefined && nextToken?.startsWith('-')) {
        if (isStopParsingFlag(nextToken)) {
          break
        }
        continue
      }

      const readNextValue = (): string | undefined => {
        if (inlineVal !== undefined) {
          return inlineVal
        }
        if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith('-')) {
          i += 1
          return tokens[i]
        }
        return undefined
      }

      if (flag === '-m' || flag === '--model') {
        model = sanitizeSafeFlagValue(readNextValue(), 120)
      } else if (flag === '--provider') {
        provider = sanitizeSafeFlagValue(readNextValue(), 60)
      } else if (flag === '--reasoning') {
        reasoning = sanitizeSafeFlagValue(readNextValue(), 32)
      } else if (flag === '--source') {
        source = sanitizeSafeFlagValue(readNextValue(), 32)
      } else if (flag === '--query-file') {
        const rawFile = readNextValue()
        if (rawFile) {
          if (isSuspiciousQueryFileValue(rawFile)) {
            queryFileName = null
            break
          }
          queryFileName = extractBasename(rawFile)
        }
      }
    }

    let canonicalModel: string | null = null
    if (model) {
      const modelLower = model.toLowerCase()
      const providerLower = provider?.toLowerCase() ?? null
      if (modelLower.startsWith('hermes/')) {
        canonicalModel = model
      } else if (providerLower && modelLower.startsWith(`${providerLower}/`)) {
        canonicalModel = `hermes/${model}`
      } else if (provider) {
        canonicalModel = `hermes/${provider}/${model}`
      } else {
        canonicalModel = `hermes/${model}`
      }
    }

    const stageAssessment = classifyStageFromModelAndText({
      agentType: 'hermes',
      model: canonicalModel,
      effort: reasoning,
      text: queryFileName,
      stages,
      locale
    })

    seenPids.add(pid)
    processes.push({
      pid,
      elapsed,
      provider,
      model,
      reasoning,
      source,
      queryFileName,
      stageAssessment
    })
  }

  processes.sort((a, b) => a.pid - b.pid)
  return processes
}
