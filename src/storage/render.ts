// Bilingual (EN / ZH) Markdown handbook, managed rule block (<= 20 lines),
// JSON serialization, and snapshot byte-budget enforcement for novarave.model-router (v2.3.3).
import {
  BUILTIN_MODEL_OPTIONS,
  STAGE_ORDER,
  anyStageUsesHermes,
  buildDecisionTable,
  buildDispatchTarget,
  buildStrategyCopy,
  evaluateCrossFamilyWarnings,
  generateStageNote,
  getStageShortTitle,
  getStageTitle,
  getStrategyMeta,
  pickText,
  resolveL3PlanModel,
  resolveStageRoute,
  reviewStrategyCopy,
  type ModelOption,
  type RouterSnapshot,
  type RoutingConfig,
  type UiLocale
} from '../types'
import { PLUGIN_VERSION } from '../version'
import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_SIGNATURE,
  MANAGED_BLOCK_START,
  getManagedBlockHeader,
  serializeRoutingConfig
} from './validation'

export const MAX_PREVIEW_BYTES = 32 * 1024
export const MAX_SNAPSHOT_BYTES = 200 * 1024
const MAX_HERMES_ACCOUNTS_CAP = 20

export interface RenderRoutingOptions {
  knownModels?: readonly ModelOption[]
  unavailablePrefixes?: readonly string[]
  includeHermesChannel?: boolean
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '-'
}

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toISOString()
  } catch {
    return String(ms)
  }
}

function formatDecisionModelEntry(raw: string): string {
  const zhParenIdx = raw.indexOf('（')
  if (zhParenIdx > 0) {
    return `\`${escapeMarkdownCell(raw.slice(0, zhParenIdx))}\`${escapeMarkdownCell(raw.slice(zhParenIdx))}`
  }
  const enParenIdx = raw.indexOf(' (')
  if (enParenIdx > 0) {
    return `\`${escapeMarkdownCell(raw.slice(0, enParenIdx))}\`${escapeMarkdownCell(raw.slice(enParenIdx))}`
  }
  return `\`${escapeMarkdownCell(raw)}\``
}

export function capUtf8Preview(
  text: string,
  maxBytes = MAX_PREVIEW_BYTES,
  locale: UiLocale = 'en'
): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }
  const suffix = pickText(locale, '\n… (preview truncated)', '\n…（预览内容已截断）')
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  if (budget === 0) {
    return suffix.slice(0, maxBytes)
  }

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  let cut = low
  if (cut > 0) {
    const prevCode = text.charCodeAt(cut - 1)
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1
    }
  }
  return `${text.slice(0, cut)}${suffix}`
}

export function renderRoutingJson(config: RoutingConfig): string {
  return `${JSON.stringify(serializeRoutingConfig(config), null, 2)}\n`
}

export function renderRoutingMarkdown(
  config: RoutingConfig,
  options?: RenderRoutingOptions
): string {
  const locale: UiLocale = config.locale === 'zh' ? 'zh' : 'en'
  const knownModels = options?.knownModels ?? BUILTIN_MODEL_OPTIONS
  const unavailablePrefixes = options?.unavailablePrefixes
  const updatedIso = formatTimestamp(config.updatedAt)
  const syncFlagText = config.syncGlobalRules
    ? pickText(locale, 'Enabled (synced to global rule files)', '已开启（同步至全局规则文件）')
    : pickText(locale, 'Disabled (local ~/.orca/ only)', '已关闭（仅更新 ~/.orca/）')

  const reviewUnassigned = config.stages.review.models.length === 0
  const l3ReviewRoute = resolveStageRoute(
    config,
    { stage: 'review', risk: 'L3', unavailablePrefixes, locale },
    knownModels
  )
  const l3Reviewers = l3ReviewRoute.dispatchNow.map((target) => target.model)
  const buildCopy = buildStrategyCopy(config.stages.build.strategy, locale)
  const reviewCopy = reviewStrategyCopy(
    config.stages.review.strategy,
    l3Reviewers,
    locale,
    reviewUnassigned
  )
  const showHermesCopy = options?.includeHermesChannel ?? anyStageUsesHermes(config.stages)

  const stageRows = STAGE_ORDER.map((stageId) => {
    const title = getStageTitle(stageId, locale)
    const stage = config.stages[stageId]
    const strategyMeta = getStrategyMeta(stage.strategy, locale)
    const poolText =
      stage.models.length > 0
        ? stage.models
            .map((entry, idx) => `#${idx + 1} \`${escapeMarkdownCell(entry.model)}\` (${entry.effort})`)
            .join('<br>')
        : pickText(locale, '_Unassigned_', '_未分配_')
    const effectiveNote =
      generateStageNote(stage.models, locale, { stageId, strategy: stage.strategy }) || '-'
    return `| \`${stageId}\` | ${escapeMarkdownCell(title)} | ${escapeMarkdownCell(strategyMeta.label)} | ${poolText} | ${escapeMarkdownCell(effectiveNote)} |`
  })

  const dispatchBlocks: string[] = []
  for (const stageId of STAGE_ORDER) {
    const title = getStageTitle(stageId, locale)
    const stage = config.stages[stageId]
    const strategyMeta = getStrategyMeta(stage.strategy, locale)
    dispatchBlocks.push(
      locale === 'zh'
        ? `### ${title}（\`${stageId}\`｜${strategyMeta.shortLabel}）`
        : `### ${title} (\`${stageId}\` | ${strategyMeta.shortLabel})`
    )
    dispatchBlocks.push('')
    if (stage.models.length === 0) {
      dispatchBlocks.push(
        pickText(
          locale,
          '- _No models assigned to this stage yet._',
          '- _该阶段暂未分配模型。_'
        )
      )
    } else {
      stage.models.forEach((entry, idx) => {
        const target = buildDispatchTarget(entry)
        if (target.executable && target.commandTemplate) {
          dispatchBlocks.push(
            locale === 'zh'
              ? `- **#${idx + 1}** \`${entry.model}\`（effort: \`${entry.effort}\`）：\n  \`${target.commandTemplate}\``
              : `- **#${idx + 1}** \`${entry.model}\` (effort: \`${entry.effort}\`):\n  \`${target.commandTemplate}\``
          )
        } else {
          dispatchBlocks.push(
            locale === 'zh'
              ? `- **#${idx + 1}** \`${entry.model}\`（effort: \`${entry.effort}\`）：不可直接自动派发（自定义模型，请手动映射执行命令）`
              : `- **#${idx + 1}** \`${entry.model}\` (effort: \`${entry.effort}\`): Not directly executable (custom model; map command manually)`
          )
        }
      })
    }
    dispatchBlocks.push('')
  }

  const decisionTable = buildDecisionTable(config, knownModels, unavailablePrefixes)
  const decisionRows = decisionTable.rows.map((row) => {
    const stageTitle = getStageTitle(row.stage, locale)
    const authorCell = row.author ? `\`${escapeMarkdownCell(row.author)}\`` : '-'
    const modelsCell =
      row.models.length > 0
        ? row.models.map(formatDecisionModelEntry).join('<br>')
        : pickText(locale, '(Unassigned / Blocked)', '（未分配 / 阻塞）')
    const noteCell = escapeMarkdownCell(row.note ?? '-')
    return `| ${escapeMarkdownCell(stageTitle)} (\`${row.stage}\`) | **${row.risk}** | ${authorCell} | ${modelsCell} | ${noteCell} |`
  })

  const crossFamilyWarnings = evaluateCrossFamilyWarnings(config.stages, locale)
  const crossFamilyLines =
    crossFamilyWarnings.length === 0
      ? [
          pickText(
            locale,
            '- **Cross-Family Check Passed**: No same-family blind-review conflicts detected.',
            '- **当前校验通过**：开发池与审核池跨家族独立性正常，未发现编审同源冲突。'
          )
        ]
      : crossFamilyWarnings.map((item) =>
          locale === 'zh'
            ? `- **${item.severity === 'error' ? '严重冲突' : '跨家族提醒'}**：${item.message}`
            : `- **${item.severity === 'error' ? 'Blocking Conflict' : 'Cross-Family Notice'}**: ${item.message}`
        )

  if (locale === 'zh') {
    return [
      '# 全局多模型动态路由工程手册',
      '',
      `> 由 Orca「多模型动态路由（\`novarave.model-router\` v${PLUGIN_VERSION}）」自动维护，跨项目全局生效。`,
      '> 机器可读唯一真源：`~/.orca/model-routing.json`（`schemaVersion: 3`，内置 `dispatch` 机器可执行字段）',
      '',
      `- **界面与文档语言**：简体中文（\`zh\`）`,
      `- **更新时间**：\`${updatedIso}\``,
      `- **全局规则自动同步**：${syncFlagText}`,
      '',
      '## 1. 当前 4 阶段多模型池总览',
      '',
      '| 阶段标识 | 阶段名称 | 协作策略 | 有序模型池（#1 主用） | 备注 |',
      '| --- | --- | --- | --- | --- |',
      ...stageRows,
      '',
      '## 2. 机器可执行派发命令速查表',
      '',
      '- **统一自动兜底派发器（`stage-dispatch.py`，单路与多路并发均优先使用）**：`python3 <plugin-dir>/bin/stage-dispatch.py --stage <stage> --spec-file \'/path/to/spec.md\' --repo \'<repo>\'`（每次实时读取最新 `model-routing.json` 与档位映射，按池顺序失败自动顺延，绝不使用池外模型）。**多路并发开发（② 最低 2 路、不设 2 路硬上限，按任务复杂度与可无冲突拆分模块数自动调配 2/3/4/5/6/7+ 路，默认同走当前命中模型，主用与兜底均遵循）**请默认各路**均不传 `--slot`**（避免提前把其他并发路拆给备用模型），分别传不同的 `--name <worktree名> [--base-branch <分支>] [--task-title <标题>]` 启动；仅当主动横向分摊不同模型（`parallel_split`）时才传 `--slot 1/2/…`（可用 `--dry-run` 预检）。',
      '- **OpenCode 渠道**：必须走 `opencode run --archived -m <provider>/<model>[#<effort>] --file \'/path/to/spec.md\' \'Execute the task described in the attached file.\'`（`effort` 为 `default` 时省略 `#<effort>` 后缀；`stage-dispatch.py` 自动显式绑定隔离工作目录与限流/假死顺延，默认不开启 `--auto`，仅在非 `readonly` 且显式传入 `--auto-approve` 时启用）；用于 ② 代码修改时须在独立 worktree 或严格隔离的文件边界内执行，避免与并行 Worker 污染同一工作区。',
      ...(showHermesCopy
        ? [
            '- **Hermes 渠道**：必须走 `hermes chat -Q --oneshot --provider <provider> -m <model> [--reasoning <effort>] --query-file \'/path/to/spec.md\'`（严禁使用 `orca orchestration worker-start --agent hermes` 跑非默认模型）；用于 ② 代码修改时须在独立 worktree 执行，避免与并行 Worker 污染同一工作区。'
          ]
        : []),
      '- **Orca Agent（Antigravity / Codex / Claude）渠道**：必须走 `orca orchestration worker-start --environment local --agent <agent> --model <model> [--effort <effort>] --worktree new-child --repo \'<repo>\' --spec-file \'/path/to/spec.md\'`。',
      '- **Antigravity 官方档位映射**：Orca 静态预校验仅放行 `--effort low|medium|high`；遇 `xhigh` / `none` / `minimal` / `max` 时自动改传官方复合 ID（如 `--model <model>-xhigh`）并**省略 `--effort`**。',
      '- **自定义模型**：`dispatch` 中标注 `executable: false`、`commandTemplate: null`，不可直接自动派发，须按对应外部工具手动映射执行命令。',
      '- **严禁绕过与自派发**：禁止使用内置子代理绕过派发路由；若当前会话已处于目标模型，直接执行，勿自己派发自己。',
      '- **生效范围**：修改后新会话立即生效；运行中的旧会话请先重读 `~/.orca/model-routing.json`。',
      '',
      ...dispatchBlocks,
      '## 2.5 确定性派发决策表',
      '',
      '| 阶段 | 风险等级 | 作者模型（仅审核） | 实际派发模型 | 说明 / 降级提示 |',
      '| --- | --- | --- | --- | --- |',
      ...decisionRows,
      '',
      '## 3. L0–L3 风险分级与 Token 省额调度表',
      '',
      '| 风险等级 | 典型任务 | ① 需求与架构 | ② 开发与修复 | ③ 审核与终审 | ④ 杂活与部署 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| **L0** | 纯问答、一次性脚本、轻量运维/日志整理 | 省略或直答 | **零开发（不派 ②）** | 免审 | ④ 主模型直接完成 |',
      `| **L1** | 单文件小修、文案/样式微调、低风险补测 | 轻量确认 | ② #1 单模型直出 | ${reviewCopy.l1ReviewCell} | 按需执行 |`,
      `| **L2** | 多文件常规功能迭代、常规 Bug 修复、常规依赖升级 | ① #1 澄清边界与契约 | ${buildCopy.l2BuildCell} | ${reviewCopy.l2ReviewCell} | 部署与日志压缩 |`,
      `| **L3** | 核心架构、认证安全、数据库/Schema 迁移、大版本升级、正式发版 | ① 升级高阶模型定案，**编码前先送 ③ 跨家族架构盲审** | ${buildCopy.l3BuildCell} | ${reviewCopy.l3ReviewCell} | 部署验证（不改核心代码） |`,
      '',
      '## 4. 全流程闭环、防空转与自适应熔断规范',
      '',
      '- **标准交付闭环**：`① 需求与架构（双模型交叉/按风险分级） → ③ 审核与终审（先审方案） → ② 开发与修复 ⇄ ③ 审核与终审（交替迭代，仅 P0/P1 阻断，P2 及以下可忽略/列已知限制） → ④ 杂活与部署（定稿后部署上线）`。',
      '- **L3 编码前架构交叉盲审**：核心架构、安全设计或大版本改造在 ① 产出方案后、进入 ② 写代码前，先送 ③ 中与 ① 不同家族的模型做 1 轮只读架构盲审，前置消除高成本返工。',
      `- **② 开发与修复并发硬规则（最低 2 路、不设硬上限，主用与兜底均遵循）**：**规则 1（选模型）**：\`primary_fallback\`（主用+按序兜底）优先 \`#1\` 主用模型，\`#1\` 无额度/限流/熔断后再按序顺延 \`#2\` → \`#3\`。**规则 2（并发路数）**：凡可无冲突拆分的开发/修复任务，无论当前命中的是主用 \`#1\` 还是兜底 \`#2\`/\`#3\`，都必须使用**该同一当前命中模型**，按任务复杂度与可无冲突拆分的模块数**自动调配子 Agent 数量（最低并发 2 路、不设 2 路硬上限，2/3/4/5/6/7+ 路均可，严禁误当成限制死 2 路；兜底同样遵循最低并发 2 路且不设硬上限）**同步开发与修复；默认各路**均不传 \`--slot\`** 以同走当前命中模型（避免误传 \`--slot 2\` 提前把并发路派给备用模型），分别传不同的 \`--name <worktree名>\` 启动；仅当主动需要横向分摊不同模型（\`parallel_split\`）时才传 \`--slot 1/2/…\`。开工前由 ① 冻结共享接口/数据结构并划分**互不重叠的文件/模块边界**，每个并发子 Agent（${showHermesCopy ? '含 OpenCode / Hermes 渠道' : '含 OpenCode 渠道'}）均在独立 worktree 或严格隔离的文件边界内执行、**绝不重复写同文件**，合入本地集成分支跑通全测后再送 ③ 审；仅当任务确为极小单文件、强依赖串行、无法无冲突拆分时，才允许单路并在汇报中说明原因。`,
      '- **疑难与反复 Bug 根因前置**：常规 Bug 由 ② 修复并补回归测试；若 1 轮修复未果或根因不明，**禁止 ② 盲猜试错**，先由 ④ 压缩日志再交 ③ 只读定位根因（给出文件行号与最小修法），随后由 ② 定向修复。',
      '- **仅因真实 P0/P1 打回（防 fuzz 空转）**：③ 审核**仅在发现真实使用可触发的阻塞性 P0/P1 缺陷时**打回 ② 返工；刻意构造的畸形输入与对抗性 fuzz 样例一律降级为 P2 / 已知限制（Known Limitations），**严禁阻断交付**。',
      reviewCopy.mergeRuleBullet,
      '- **按需最多 10 轮硬上限与连续 2 轮无收敛刹车**：同一问题「② 修复 → ③ 复审」放行即停、绝不强制跑满（默认交付线：本机工具 2–3 轮 / 普通业务 3–5 轮 / 高危生产 ≤10 轮）；若连续 **2 轮**仍在修极端边角或反复引入新回归，立即停止自动打补丁，切换方案或带「已知限制」交用户拍板。',
      '- **快速故障切换（0 秒限流秒切 + 90–120 秒假死顺延）**：遇明确限流（`usageLimitReached` / 429）、余额不足或认证错误时 **0 秒等待**（绝不干等冷却重置），立即终止当前任务并顺延同阶段下一顺位模型；遇无报错沉默假死（连续 **90–120 秒** 无新工具调用、流式事件或文件落盘）时，先核查工作区无半成品冲突并确认旧任务已终止后，再切换同阶段下一顺位模型，杜绝长时间空档。',
      '- **升级重上线与运维红线**：任何代码修复、依赖/Schema 升级与 Bug 重上线均须走完「② 修改补测 → ③ 跨家族审核 → ④ 部署探活」闭环；涉及需求边界变更退回 ①，④ 暴露代码缺陷仅提复现日志退回 ②，**④ 绝不越权直接修改核心业务代码**。',
      '',
      '## 5. 多模态（识图/截图）与自动化巡检规范',
      '',
      '- **单次首识转文字清单**：原型图、UI 截图、报错截图仅在入口阶段（① 或 ②）做**一次**视觉识别并沉淀为结构化文字清单，后续阶段只消费文字清单，绝不跨阶段反复传图浪费视觉 Token。',
      '- **长日志先压缩再诊断**：超过百行的堆栈、构建或容器日志先交由 ④ 压缩提取关键错误与行号，再送交 ② 修复或 ③ 排查。',
      '- **0-Token 确定性脚本优先**：定时巡检、探活与阈值监控优先编写并运行 0-Token 确定性脚本（Shell / Python / HTTP 检查），仅在确认真实告警时再唤醒 AI 介入分析。',
      '',
      '## 6. 跨家族隔离校验状态与强制人工门禁',
      '',
      ...crossFamilyLines,
      '',
      '### 3 项强制人类审批门禁',
      '',
      '1. **需求定界**：进入编码前须经用户确认首版范围、核心边界与验收标准。',
      '2. **推送与上线**：任何 `git push`、合入主干、构建发布或生产部署前必须获得用户明确许可。',
      '3. **真机与真实体验终验**：端到端交互、硬件与真实环境行为及最终用户体验须经用户实测通过后方可收口。',
      ''
    ].join('\n')
  }

  return [
    '# Global Multi-Model Dynamic Routing Handbook',
    '',
    `> Automatically maintained by Orca Multi-Model Dynamic Router (\`novarave.model-router\` v${PLUGIN_VERSION}). Applies globally across projects.`,
    '> Machine-readable single source of truth: `~/.orca/model-routing.json` (`schemaVersion: 3`, with executable `dispatch` metadata).',
    '',
    `- **Language**: English (\`en\`)`,
    `- **Updated At**: \`${updatedIso}\``,
    `- **Auto-Sync Global Rules**: ${syncFlagText}`,
    '',
    '## 1. 4-Stage Multi-Model Pool Overview',
    '',
    '| Stage ID | Stage | Strategy | Ordered Model Pool (#1 Primary) | Note |',
    '| --- | --- | --- | --- | --- |',
    ...stageRows,
    '',
    '## 2. Executable Dispatch Command Reference',
    '',
    '- **Unified Failover Runner (`stage-dispatch.py`, preferred for single & concurrent dispatch)**: `python3 <plugin-dir>/bin/stage-dispatch.py --stage <stage> --spec-file \'/path/to/spec.md\' --repo \'<repo>\'` (reads live `model-routing.json` and effort mapping, fails over strictly within the stage pool, never invokes out-of-pool models). For **concurrent Build (min 2 concurrent sub-agents with no 2-way hard cap, scaling dynamically to 2/3/4/5/6/7+ workers by task complexity and conflict-free splittable modules on the same active model, both primary and fallback)**, omit `--slot` on each worker (so other workers are not prematurely diverted to backup models) and pass distinct `--name <worktree> [--base-branch <branch>] [--task-title <title>]`; pass `--slot 1/2/...` only when intentionally splitting across different models in `parallel_split` (preview with `--dry-run`).',
    '- **OpenCode Channel**: Always run `opencode run --archived -m <provider>/<model>[#<effort>] --file \'/path/to/spec.md\' \'Execute the task described in the attached file.\'` (omit `#<effort>` when `effort` is `default`; `stage-dispatch.py` binds an isolated working directory and handles 0s quota/stall failover; `--auto` is off by default and only enabled with explicit `--auto-approve` when not in `readonly` mode). Execute code edits in an isolated worktree or non-overlapping file boundary to avoid conflicting with parallel workers.',
    ...(showHermesCopy
      ? [
          '- **Hermes Channel**: Always run `hermes chat -Q --oneshot --provider <provider> -m <model> [--reasoning <effort>] --query-file \'/path/to/spec.md\'` (never use `orca orchestration worker-start --agent hermes` for non-default models). Execute code edits in an isolated worktree to avoid conflicting with parallel workers.'
        ]
      : []),
    '- **Orca Agents (Antigravity / Codex / Claude)**: Always run `orca orchestration worker-start --environment local --agent <agent> --model <model> [--effort <effort>] --worktree new-child --repo \'<repo>\' --spec-file \'/path/to/spec.md\'`.',
    '- **Antigravity Official Effort Mapping**: Orca static preflight accepts `--effort low|medium|high`; for `xhigh` / `none` / `minimal` / `max`, pass the composite model ID (e.g. `--model <model>-xhigh`) and omit `--effort`.',
    '- **Custom Models**: Marked `executable: false`, `commandTemplate: null` in `dispatch`; map the external command manually.',
    '- **No Bypass or Self-Dispatch**: Never bypass routing with generic subagents; if the current session already runs on the target model, execute directly instead of self-dispatching.',
    '- **Scope**: New sessions pick up changes immediately; existing sessions should re-read `~/.orca/model-routing.json`.',
    '',
    ...dispatchBlocks,
    '## 2.5 Deterministic Dispatch Decision Table',
    '',
    '| Stage | Risk | Author Model (Review Only) | Dispatched Models | Notes / Degradation |',
    '| --- | --- | --- | --- | --- |',
    ...decisionRows,
    '',
    '## 3. L0-L3 Risk Tiers & Quota Optimization Matrix',
    '',
    '| Risk | Typical Scope | 1. Plan & Architect | 2. Build & Fix | 3. Review & Gate | 4. Ops & Deploy |',
    '| --- | --- | --- | --- | --- | --- |',
    '| **L0** | Pure Q&A, one-off scripts, log triage | Skip or answer directly | **Zero Build (skip Stage 2)** | Skip | Ops #1 directly |',
    `| **L1** | Single-file fix, copy/style tweak, low-risk tests | Lightweight check | Build #1 direct | ${reviewCopy.l1ReviewCell} | On demand |`,
    `| **L2** | Multi-file feature work, regular bugs, routine upgrades | Plan #1 scope & contract | ${buildCopy.l2BuildCell} | ${reviewCopy.l2ReviewCell} | Deploy & log summary |`,
    `| **L3** | Core architecture, auth/security, DB migrations, major releases | Highest-tier Plan lead + **pre-code cross-family arch review in Stage 3** | ${buildCopy.l3BuildCell} | ${reviewCopy.l3ReviewCell} | Deploy & verify (no core code edits) |`,
    '',
    '## 4. Quality Loop, Anti-Fuzz Discipline & Adaptive Rework Fuse',
    '',
    '- **Standard Delivery Closed Loop**: `1. Plan & Architect (dual-model cross-collab / risk-tiered) -> 3. Review & Gate (audit plan first) -> 2. Build & Fix <-> 3. Review & Gate (iterate on real P0/P1 only; P2 and below non-blocking / Known Limitations) -> 4. Ops & Deploy (deploy after sign-off)`.',
    '- **L3 Pre-Code Cross-Family Architecture Blind Review**: Before entering Build on L3 architecture/security/major changes, send the plan to a cross-family reviewer in Stage 3 for a read-only audit.',
    `- **Stage 2 Build Concurrency Rule (Min 2 Concurrent Sub-Agents, No Hard Cap, Primary & Fallback)**: **Rule 1 (Model Selection)**: \`primary_fallback\` always prefers \`#1\` primary and fails over in order \`#2\` -> \`#3\` only on quota exhaustion, rate limits, or circuit-breaker trips. **Rule 2 (Concurrency)**: For any conflict-free splittable Build/Fix task — whether running on primary \`#1\` or fallback \`#2\`/\`#3\` — run on the **same active model** and **scale sub-agent concurrency dynamically by task complexity and conflict-free splittable modules (min 2 concurrent sub-agents, no 2-way hard cap, 2/3/4/5/6/7+ workers — never treat 2 as a ceiling; fallback models follow the same min-2 concurrency rule with no hard cap)**. Omit \`--slot\` by default (avoiding premature spillover to backup models) and pass distinct \`--name <worktree>\` per worker; pass \`--slot 1/2/...\` only when intentionally splitting across different models (\`parallel_split\`). Freeze shared contracts in Plan and partition **non-overlapping file/module boundaries**; run each concurrent worker (${showHermesCopy ? 'including OpenCode / Hermes channels' : 'including OpenCode channel'}) in an isolated worktree or strict file boundary — **never edit the same file concurrently** — then merge and pass tests locally before Stage 3 review. Single-worker execution is allowed only for tiny single-file or strictly serial tasks with a stated reason.`,
    '- **Root-Cause Before Retry**: If a bug is not fixed in 1 pass or root cause is unclear, stop Build guesswork — summarize logs in Ops and have Review perform read-only root-cause diagnosis first.',
    '- **Reject on Real P0/P1 Only (Anti-Fuzz Gate)**: Stage 3 only triggers rework for real-world triggerable P0/P1 defects; downgrade synthetic adversarial fuzz or contrived edge cases to P2 / Known Limitations without blocking delivery.',
    reviewCopy.mergeRuleBullet,
    '- **Adaptive Rework Cap & 2-Round Non-Convergence Brake**: Stop immediately once review passes (default targets: 2-3 rounds for local tools, 3-5 for standard apps, <= 10 hard cap for critical production). If 2 consecutive rounds fail to converge or introduce new regressions, brake immediately and switch approach or escalate with Known Limitations.',
    '- **Fast Failover (0s Quota/Auth Switch + 90-120s Stall Switch)**: On explicit rate limit (`usageLimitReached` / 429), depleted balance, or auth errors, wait **0 seconds** — terminate immediately and fail over to the next model in the same stage. On silent stalls (**90-120 seconds** with no tool calls, stream events, or disk writes), verify the workspace has no partial-edit conflicts and confirm the old task has stopped before switching to the next model.',
    '- **Upgrade & Ops Boundary**: All code fixes, dependency/schema upgrades, and re-deploys follow Build -> Review -> Ops. Ops never edits core business code directly; report defects back to Build.',
    '',
    '## 5. Multimodal Vision & Zero-Token Monitoring Rules',
    '',
    '- **Single-Pass Vision Extraction**: Convert screenshots, mockups, and error images into structured text checklists once at entry (Plan or Build); downstream stages consume text only.',
    '- **Compress Long Logs First**: Summarize 100+ line stack traces or container logs in Ops before handing to Build or Review.',
    '- **Zero-Token Deterministic Scripts First**: Prefer deterministic Shell/Python/HTTP scripts for scheduled checks; wake an AI model only on confirmed alerts.',
    '',
    '## 6. Cross-Family Isolation Status & Mandatory Human Gates',
    '',
    ...crossFamilyLines,
    '',
    '### 3 Mandatory Human Approval Gates',
    '',
    '1. **Scope Sign-Off**: Confirm initial scope, boundaries, and acceptance criteria before coding.',
    '2. **Push & Release**: Obtain explicit approval before any `git push`, PR merge, release publish, or production deployment.',
    '3. **Real-Environment Final Verification**: Confirm end-to-end UX and real-device/runtime behavior before closing out.',
    ''
  ].join('\n')
}

export function renderManagedRuleBlock(
  config: RoutingConfig,
  options?: RenderRoutingOptions
): string {
  const locale: UiLocale = config.locale === 'zh' ? 'zh' : 'en'
  const knownModels = options?.knownModels ?? BUILTIN_MODEL_OPTIONS
  const unavailablePrefixes = options?.unavailablePrefixes
  const l3Plan = resolveL3PlanModel(config.stages.plan, knownModels)
  const reviewUnassigned = config.stages.review.models.length === 0
  const l3ReviewRoute = resolveStageRoute(
    config,
    { stage: 'review', risk: 'L3', unavailablePrefixes, locale },
    knownModels
  )
  const l3Reviewers = l3ReviewRoute.dispatchNow.map((target) => target.model)
  const buildCopy = buildStrategyCopy(config.stages.build.strategy, locale)
  const reviewCopy = reviewStrategyCopy(
    config.stages.review.strategy,
    l3Reviewers,
    locale,
    reviewUnassigned
  )
  const showHermesCopy = options?.includeHermesChannel ?? anyStageUsesHermes(config.stages)
  const manualCliClauseZh = showHermesCopy
    ? `OpenCode \`opencode run --archived -m <provider>/<model>[#<effort>] --file '/path/to/spec.md' 'Execute the task described in the attached file.'\`、Hermes \`hermes chat -Q --oneshot --provider <provider> -m <model> [--reasoning <effort>] --query-file '/path/to/spec.md'\` 或 Orca Agent \`orca orchestration worker-start\``
    : `OpenCode \`opencode run --archived -m <provider>/<model>[#<effort>] --file '/path/to/spec.md' 'Execute the task described in the attached file.'\` 或 Orca Agent \`orca orchestration worker-start\``
  const manualCliClauseEn = showHermesCopy
    ? `OpenCode \`opencode run --archived -m <provider>/<model>[#<effort>] --file '/path/to/spec.md' 'Execute the task described in the attached file.'\`, Hermes \`hermes chat -Q --oneshot\`, or \`orca orchestration worker-start\``
    : `OpenCode \`opencode run --archived -m <provider>/<model>[#<effort>] --file '/path/to/spec.md' 'Execute the task described in the attached file.'\` or \`orca orchestration worker-start\``

  const stageLines = STAGE_ORDER.map((stageId, index) => {
    const shortTitle = getStageShortTitle(stageId, locale)
    const stage = config.stages[stageId]
    const strategyShort = getStrategyMeta(stage.strategy, locale).shortLabel
    const modelList =
      stage.models.length > 0
        ? stage.models.map((entry) => `\`${entry.model}\`(${entry.effort})`).join(' / ')
        : pickText(locale, 'Unassigned', '未分配')
    return locale === 'zh'
      ? `  ${index + 1}. \`${stageId}\`（${shortTitle}｜${strategyShort}）：${modelList}`
      : `  ${index + 1}. \`${stageId}\` (${shortTitle} | ${strategyShort}): ${modelList}`
  })

  if (locale === 'zh') {
    const l3LeadText = l3Plan ? `\`${l3Plan.model}\`` : '未分配'
    return [
      MANAGED_BLOCK_START,
      MANAGED_BLOCK_SIGNATURE,
      getManagedBlockHeader('zh'),
      '- 唯一真源：`~/.orca/model-routing.json`（完整手册：`~/.orca/model-routing.md`），跨项目全局生效。',
      `- 派发规则（以 \`dispatch\` 为准）：单路与多路并发优先 \`python3 <plugin-dir>/bin/stage-dispatch.py --stage <stage> --spec-file '/path/to/spec.md' --repo '<repo>'\`（② 并发最低 2 路、不设硬上限，按复杂度弹性 2/3/4/5/6/7+ 路；默认多路并发各路均不传 \`--slot\` 以同走当前命中模型，分别传不同 \`--name <worktree名>\`，仅横向分摊不同模型 \`parallel_split\` 传 \`--slot 1/2/…\`）；仅脚本不可用时手动走 ${manualCliClauseZh}（Antigravity \`xhigh/none/minimal/max\` 写 \`--model <model>-<effort>\` 并省略 \`--effort\`）；禁绕过且勿自派发。`,
      '- 4 阶段多模型池（#1 主用，后续按策略分流/兜底/双审）：',
      ...stageLines,
      `- 派发决策：L3 定案 ${l3LeadText}；开发→审核配对与并行分配见 \`~/.orca/model-routing.md\` §2.5。`,
      `- 省额与质量闭环：主流程 ① 需求与架构（双模型交叉/按风险分级） → ③ 审核与终审（先审方案） → ② 开发与修复 ⇄ ③ 审核与终审（交替迭代，仅真实可触发 P0/P1 阻断，P2 及以下可忽略/列已知限制，对抗性 fuzz 降级禁阻断） → ④ 杂活与部署（定稿后部署上线）；${reviewCopy.blockSummary}；${buildCopy.blockSummary}；L3 方案编码前先经 ③ 跨家族架构盲审；疑难 Bug 先由 ③ 只读定因再修；按需 ≤10 轮硬上限且放行即停（连续 2 轮无收敛立即刹车交用户拍板）；④ 不改核心代码。`,
      '- 识图、巡检与门禁：截图/原型图只在入口单次识别转文字清单；长日志由 ④ 压缩后送 ②/③；巡检优先 0-Token 脚本真告警再唤醒 AI；新会话立即生效；「需求定界」「推送与上线」「真机终验」须用户确认。',
      '- 快速切换熔断：遇明确限流/余额不足/认证错误 **0 秒等待**，立即终止当前任务并顺延同阶段下一顺位模型；沉默无新进展连续 **90–120 秒**判定假死，核查工作区无半成品冲突并确认旧任务终止后再切换下一顺位模型。',
      MANAGED_BLOCK_END
    ].join('\n')
  }

  const l3LeadText = l3Plan ? `\`${l3Plan.model}\`` : 'Unassigned'
  return [
    MANAGED_BLOCK_START,
    MANAGED_BLOCK_SIGNATURE,
    getManagedBlockHeader('en'),
    '- Single source of truth: `~/.orca/model-routing.json` (full handbook: `~/.orca/model-routing.md`), active globally across projects.',
    `- Dispatch (follow \`dispatch\`): Prefer \`python3 <plugin-dir>/bin/stage-dispatch.py --stage <stage> --spec-file '/path/to/spec.md' --repo '<repo>'\` (Build concurrency: min 2 with no hard cap, elastic 2/3/4/5/6/7+ by complexity; omit \`--slot\` and pass distinct \`--name <worktree>\` for same-model concurrency; pass \`--slot 1/2/...\` only for \`parallel_split\` across different models); manual fallback only via ${manualCliClauseEn} (Antigravity \`xhigh/none/minimal/max\` uses \`--model <model>-<effort>\` without \`--effort\`); never bypass or self-dispatch.`,
    '- 4-Stage Model Pools (#1 primary; subsequent entries follow stage strategy):',
    ...stageLines,
    `- Dispatch Decisions: L3 Plan lead ${l3LeadText}; see \`~/.orca/model-routing.md\` §2.5 for full Build->Review pairings.`,
    `- Quality & Quota Loop: Flow Plan -> Review (plan gate) -> Build <-> Review (real P0/P1 only; P2/known limitations & synthetic fuzz non-blocking) -> Ops (deploy after sign-off); ${reviewCopy.blockSummary}; ${buildCopy.blockSummary}; L3 plans require pre-code cross-family review; Review diagnoses hard bugs read-only first; stop on pass (<=10-round cap, brake after 2 non-converging rounds); Ops never edits core code.`,
    '- Vision, Monitoring & Gates: Extract screenshots once into text; compress long logs in Ops; prefer zero-token monitoring scripts; applies immediately to new sessions; require user sign-off on Scope, Push/Release, and Real-Env Verification.',
    '- Fast Failover: On explicit rate-limit/quota/auth errors wait **0s**, abort and switch to the next model in stage; on **90-120s** silent stall, verify clean workspace & terminated old task before failing over.',
    MANAGED_BLOCK_END
  ].join('\n')
}

function capPreviewToJsonByteBudget(
  text: string,
  maxJsonBytes: number,
  locale: UiLocale = 'en'
): string {
  if (maxJsonBytes <= 2) {
    return ''
  }
  if (Buffer.byteLength(JSON.stringify(text), 'utf8') <= maxJsonBytes) {
    return text
  }
  const suffix = pickText(locale, '\n… (preview truncated)', '\n…（预览内容已截断）')
  if (Buffer.byteLength(JSON.stringify(suffix), 'utf8') > maxJsonBytes) {
    return ''
  }

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    let cut = mid
    if (cut > 0) {
      const prevCode = text.charCodeAt(cut - 1)
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        cut -= 1
      }
    }
    const candidate = `${text.slice(0, cut)}${suffix}`
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxJsonBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  let finalCut = low
  if (finalCut > 0) {
    const prevCode = text.charCodeAt(finalCut - 1)
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      finalCut -= 1
    }
  }
  return `${text.slice(0, finalCut)}${suffix}`
}

export function enforceSnapshotByteBudget(
  snapshot: RouterSnapshot,
  maxBytes = MAX_SNAPSHOT_BYTES
): RouterSnapshot {
  const locale = snapshot.config.locale ?? 'en'
  const byteSize = (snap: RouterSnapshot): number => Buffer.byteLength(JSON.stringify(snap), 'utf8')
  if (byteSize(snapshot) <= maxBytes) {
    return snapshot
  }

  const strippedBase: RouterSnapshot = {
    ...snapshot,
    markdownPreview: '',
    jsonPreview: ''
  }
  const baseBytes = byteSize(strippedBase)
  const previewBudget = Math.max(0, maxBytes - baseBytes - 32)
  const mdBudget = Math.floor(previewBudget / 2)
  const jsonBudget = Math.max(0, previewBudget - mdBudget)

  let next: RouterSnapshot = {
    ...snapshot,
    markdownPreview: capPreviewToJsonByteBudget(snapshot.markdownPreview, mdBudget, locale),
    jsonPreview: capPreviewToJsonByteBudget(snapshot.jsonPreview, jsonBudget, locale)
  }
  if (byteSize(next) <= maxBytes) {
    return next
  }

  next = {
    ...next,
    markdownPreview: '',
    jsonPreview: ''
  }
  if (byteSize(next) <= maxBytes) {
    return next
  }

  const activeStageModelValues = STAGE_ORDER.flatMap((stageId) =>
    next.config.stages[stageId].models.map((entry) => entry.model)
  )
  const activeOnlyValues = new Set<string>(activeStageModelValues)
  next = {
    ...next,
    diagnostics: {
      ...next.diagnostics,
      discoveredModels: next.diagnostics.discoveredModels.filter((m) =>
        activeOnlyValues.has(m.value)
      )
    }
  }
  if (byteSize(next) <= maxBytes) {
    return next
  }

  next = {
    ...next,
    diagnostics: {
      ...next.diagnostics,
      discoveredModels: []
    }
  }
  if (byteSize(next) <= maxBytes) {
    return next
  }

  let accounts = next.diagnostics.hermesAccounts.slice(0, MAX_HERMES_ACCOUNTS_CAP)
  next = { ...next, diagnostics: { ...next.diagnostics, hermesAccounts: accounts } }
  while (accounts.length > 0 && byteSize(next) > maxBytes) {
    accounts = accounts.slice(0, Math.floor(accounts.length / 2))
    next = { ...next, diagnostics: { ...next.diagnostics, hermesAccounts: accounts } }
  }
  if (byteSize(next) <= maxBytes) {
    return next
  }

  if (next.diagnostics.accountQuotas && next.diagnostics.accountQuotas.providers.length > 0) {
    next = {
      ...next,
      diagnostics: {
        ...next.diagnostics,
        accountQuotas: {
          ...next.diagnostics.accountQuotas,
          providers: next.diagnostics.accountQuotas.providers.map((provider) => ({
            ...provider,
            buckets: []
          }))
        }
      }
    }
    if (byteSize(next) <= maxBytes) {
      return next
    }
    let providers = next.diagnostics.accountQuotas.providers
    while (providers.length > 0 && byteSize(next) > maxBytes) {
      providers = providers.slice(0, Math.floor(providers.length / 2))
      next = {
        ...next,
        diagnostics: {
          ...next.diagnostics,
          accountQuotas: {
            ...next.diagnostics.accountQuotas,
            providers
          }
        }
      }
    }
    if (byteSize(next) <= maxBytes) {
      return next
    }
  }

  let warnings = next.diagnostics.warnings.map((w) => (w.length > 160 ? `${w.slice(0, 159)}…` : w))
  next = { ...next, diagnostics: { ...next.diagnostics, warnings } }
  while (warnings.length > 0 && byteSize(next) > maxBytes) {
    warnings = warnings.slice(0, Math.floor(warnings.length / 2))
    next = { ...next, diagnostics: { ...next.diagnostics, warnings } }
  }
  if (byteSize(next) <= maxBytes) {
    return next
  }

  for (const detailCap of [80, 24, 0]) {
    next = {
      ...next,
      diagnostics: {
        ...next.diagnostics,
        syncTargets: next.diagnostics.syncTargets.map((target) => ({
          ...target,
          detail:
            detailCap === 0
              ? ''
              : target.detail.length > detailCap
                ? `${target.detail.slice(0, detailCap - 1)}…`
                : target.detail
        }))
      }
    }
    if (byteSize(next) <= maxBytes) {
      return next
    }
  }

  return next
}
