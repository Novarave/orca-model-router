# Changelog / 更新日志

All notable changes to **Multi-Model Dynamic Router (`novarave.model-router`)** are documented here.

---

## [2.5.0] - 2027-01-01

### Token Usage & Official API Cost Analytics Tab / 新增「用量」Token 与官方 API 计价统计页
- **New `Usage` Tab Between `Status` and `Guide` (`src/panel.tsx`, `src/panel/view-usage.tsx`, `src/panel/state.ts`, `src/panel/actions-helpers.ts`)**:
  - Added time-range filters (`1D` / `3D` / `7D` / `1M` / `1Y`, ZH: `1天` / `3天` / `1周` / `1月` / `1年`).
  - Displays overall estimated official API cost (USD), total tokens, cache read/write breakdown, cache hit rate, per-model breakdown (token share %, unit price, cost), and per-project multi-model breakdown (each project's total tokens, total cost, and every model's token share bar/percentage and cost).
  - Follows the theme-adaptive open-canvas timeline aesthetic (zero hardcoded colors, auto light/dark switching).
  - 在「状态」和「记忆/规则」之间新增 **「用量」** 标签页，支持 **1天 / 3天 / 1周 / 1月 / 1年** 五档统计范围。
  - 展示整体估算总花费（美元）、总 Token、缓存读取/写入与命中率、按模型汇总及**按项目多模型占比与计价明细**（项目总花费 + 每个模型的 Token 量、占比条/百分比、官方单价与分项费用）。
- **Strictly Read-Only Multi-Agent Usage Collector & Official Pricing (`src/usage/types.ts`, `src/usage/pricing.ts`, `src/usage/collector.ts`, `src/protocol.ts`, `src/worker/handlers.ts`)**:
  - Reads local token/cache metrics (retaining only timestamps, project names, model IDs, and numeric counts; zero prompts, replies, emails, or API keys stored or transmitted) with `mtimeMs`/`size` and SQLite `-wal` fingerprint caching across **Antigravity**, **Codex**, **OpenCode (`opencode.db` `session_message` / `session_v2`)**, **Grok (`usage.json` per-turn)**, and **Claude Code (deduplicated by `requestId:message.id`)**.
  - Normalizes all adapters to canonical uncached `inputTokens` so cached read/write tokens are never double-counted; maps child worktrees under `~/.orca/workspaces/<repo>/...` into `<repo>`.
  - Official public API list pricing (USD / 1M tokens) covering Claude, GPT/o-series, Gemini, DeepSeek, Qwen, GLM, Kimi, MiniMax, Grok, Mistral, Doubao, and Nova; private/local/unknown models are honestly marked unpriced and excluded from dollar totals.
  - 新增严格只读、零 PII 的本地多渠道用量采集器（Antigravity / Codex / OpenCode / Grok / Claude Code），按 `mtimeMs`/`size` 缓存加速切换，统一未缓存输入口径杜绝缓存重复计费，并内置主流厂商官方公开 API 计价表（未定价/本地模型明确标记且不乱估）。

---

## [2.4.16] - 2026-12-29

### Live Monitor Open-Canvas Timeline Refinement / 实时监控去嵌套卡片边框（通透时间线）
- **Open-Canvas Timeline Sections (`src/panel/view-live.tsx`)**:
  - Removed the heavy outer `<Card>` borders from **Active Model**, **Dispatched Tasks**, and **All Projects**, rendering them directly on the panel canvas separated by clean `<Separator />` hairlines.
  - Cuts stacked box clutter in half while keeping the focused Project Summary and Chat cards clearly anchored and preserving 100% theme-adaptive light/dark styling.
  - 移除「正在用哪个模型」「派出去的任务」「所有项目」外层厚重 `<Card>` 边框，改为直接铺在面板底色上的通透时间线分区 + 极细 `<Separator />` 分隔线，大幅减少框套框压迫感，全程随 Orca 明暗主题自动切换。

---

## [2.4.15] - 2026-12-29

### Live Monitor Minimal Timeline UI Polish (Theme-Adaptive) / 实时监控极简时间线界面优化（随系统黑白切换）
- **Borderless Timeline Layout (`src/panel/view-live.tsx`)**:
  - Switched non-selected project, active subtask, and dispatched task list rows from `outline` to `ghost` buttons (eliminating stacked nested rounded borders while preserving selected-row `solid` highlight and full `tooltip`s).
  - Added theme-adaptive timeline dot markers (`●` / `○` / `◐` / `×`) beside active subtasks and dispatched tasks using only Orca semantic tones (`accent`, `neutral`, `warning`, `danger`) so the panel adapts cleanly to both light and dark Orca themes.
  - Promoted the project total/elapsed duration readout in the summary card to `sm` / `semibold` for clear visual hierarchy.
  - 将「所有项目」「子任务正在调用」「派出去的任务」中的非选中行按钮从 `outline` 改为 `ghost`，大幅减少框套框视觉噪音；选中项保留 `solid` 高亮与完整 `tooltip`。
  - 在任务行左侧加入随 Orca 明暗主题自动适配的极简时间线圆点（`●` / `○` / `◐` / `×`），全程使用 Orca 原生语义色（无写死颜色），并突出显示项目概览卡片中的总用时 / 已用时。

---

## [2.4.14] - 2026-12-29

### Live Monitor Long Title Truncation Fix / 实时监控超长任务与项目标题截断防遮挡
- **Visual-Width Truncation with Full Tooltip (`src/panel/view-live.tsx`)**:
  - Added `truncateByVisualWidth()` (counting CJK/fullwidth characters as 2 units, ASCII as 1 unit) and applied it to Dispatched Tasks (`MAX_DISPATCH_ROW_TITLE_WIDTH = 38`), Active Subtasks (`38`), and All Projects workspace rows (`MAX_WORKSPACE_ROW_TITLE_WIDTH = 36`).
  - Prevents long dispatch or workspace names from overflowing across the right-hand status badge (`Completed` / `已完成`, `Blocked` / `被打回`) while preserving the full untruncated title in `tooltip`.
  - 新增按中英文视觉宽度截断函数 `truncateByVisualWidth()`（中文按 2 宽、英文按 1 宽计算），统一应用于「派出去的任务」「子任务正在调用」及「所有项目」列表按钮文本（分别限制为 38 / 38 / 36 视觉宽度）。
  - 彻底解决超长任务名/项目名横向溢出压住右侧状态徽章的问题，悬浮 `tooltip` 仍完整保留原始标题。

---

## [2.4.13] - 2026-12-29

### Continuous Project Workflow Duration Across Multi-Phase Handoffs / 项目跨阶段连续总用时追踪
- **Workspace-Level Continuous Workflow Timer (`src/live/collector.ts`)**:
  - Added bounded LRU `trackWorkspaceWorkflowDuration()` (30-second idle grace window `WORKFLOW_IDLE_GRACE_MS`) driven by the workspace's full busy state (`activeAgentCount > 0 || childActiveCount > 0 || waitingCount > 0 || hasActiveStageDispatch`).
  - Prevents multi-phase agent handoffs (e.g. parent briefly `done` while handing off to child worktrees or waking up for the next phase) from prematurely resetting the project total timer, and freezes cleanly at `lastBusyAt` once truly idle past the grace window (zero grace padding, no stale 3-hour `run_id` bleed).
  - 新增项目级连续流程计时器 `trackWorkspaceWorkflowDuration()`（内置 30 秒跨阶段空窗宽限期 `WORKFLOW_IDLE_GRACE_MS`），综合主会话、子任务、子工作区与 `stage-dispatch` 活跃状态。
  - 彻底避免多阶段切换间隙误判本轮结束重计，且彻底结束后精准冻结在最后活跃时刻 `lastBusyAt`（不虚增 30 秒宽限时长，也不再被 3 小时前老 `run_id` 污染）。

---

## [2.4.12] - 2026-12-29

### Live Monitor Per-Turn Chat Duration Tracking / 实时监控新增单轮对话耗时冻结显示
- **In-Memory Turn Duration Tracker (`src/live/types.ts`, `src/live/collector.ts`)**:
  - Added optional `lastTurnDurationMs?: number | null` to `LiveAgentSession` and a bounded LRU tracker `trackAgentTurnDuration()` (cleared on `clearLiveCollectorCache()`).
  - Records `workingStartedAt` when a chat enters `working`, keeps tracking across `waiting` / `blocked`, and freezes `lastTurnDurationMs` when the chat transitions to `done` (never resetting to idle time).
  - 为 `LiveAgentSession` 新增可选 `lastTurnDurationMs`，并在采集器中新增有界 LRU 追踪器 `trackAgentTurnDuration()`：会话进入 `working` 时记录起点，`waiting`/`blocked` 期间保持计入，切换至 `done` 时冻结单轮耗时。
- **Accurate Chat Card Duration Display (`src/panel/view-live.tsx`)**:
  - While active (`working` / `waiting` / `blocked`), shows live ticking `本轮已用时：` / `Elapsed: `.
  - Once finished (`done`), shows frozen `本轮耗时：X` / `Last turn: X` when captured during this session (and stops misleadingly showing idle duration as elapsed time).
  - 进行中实时显示「本轮已用时」；完成后显示冻结的「本轮耗时」（英文 `Last turn:`），不再把空闲时间误显为「已进行」。

---

## [2.4.11] - 2026-12-27

### Marketplace Description Polish & Indexer Hygiene / 商店简介优化与审核细节清理
- **Concise Marketplace Description (`orca-plugin.json`)**:
  - Rewrote the plugin `description` to be concise and scannable on Orca's community marketplace card (focusing on 4-stage multi-model routing, automatic quota failover, live task & duration monitoring, cross-family review checks, and EN/ZH UI).
  - Removed the deprecated `publisher` field (since `engines.orca` is `>=1.4.248` and Orca derives it from the repository owner).
  - 精简优化插件商店卡片简介文案，突出核心价值；按官方索引器提示移除已弃用的 `publisher` 字段。
- **Align Generated Rule Text (`src/storage/render.ts`)**:
  - Updated the two OpenCode handbook lines in `src/storage/render.ts` to accurately state that `--auto` is off by default and only enabled with explicit `--auto-approve` when not in `readonly` mode (resolving the non-blocking note from community review Issue #1).
  - 同步修正 `src/storage/render.ts` 中两处生成规则文案，准确说明 `--auto` 默认关闭、仅显式传入 `--auto-approve` 且非 `readonly` 时启用。

---

## [2.4.10] - 2026-12-27

### Security Hardening for `bin/stage-dispatch.py` / `bin/stage-dispatch.py` 安全加固（社区审核修复）
- **Never Pass API Keys via CLI Arguments (`bin/stage-dispatch.py`)**:
  - Removed `--api-key <key>` from `_build_hermes_command()` subprocess `argv` so credentials are never exposed in OS process listings (`ps`).
  - Added `_hermes_env()` to supply provider credentials strictly via the child process `env=` mapping (or let Hermes load its own credentials from `~/.hermes/.env`).
  - 移除 `_build_hermes_command()` 中通过命令行参数传递的 `--api-key <key>`，避免凭据暴露在进程列表中；新增 `_hermes_env()` 改为通过子进程 `env=` 注入（或由 Hermes 自行读取 `~/.hermes/.env`）。
- **Explicit Opt-In for Auto-Approve Flags (`bin/stage-dispatch.py`, `README.md`, `README.zh-CN.md`)**:
  - Defaulted both `_build_hermes_command()` and `_build_opencode_command()` (and their runners) to non-auto-approve mode (`auto_approve=False`).
  - Gated `--yolo` (Hermes) and `--auto` (OpenCode) behind an explicit `--auto-approve` opt-in CLI flag (never enabled in `readonly` mode), documented in `--help` and README files.
  - Hermes 与 OpenCode 派发默认关闭自动批准模式（`auto_approve=False`）；仅在非 `readonly` 且显式传入 `--auto-approve` 时才附加 `--yolo` / `--auto`，并在 `--help` 与中英文 README 中明确说明。

---

## [2.4.9] - 2026-12-25

### Live Monitor Project Total Duration & Per-Dispatch Duration / 实时监控新增项目单次总用时与子任务用时展示
- **Read-Only Task Timing Lookup (`src/live/orca-db.ts`, `src/live/types.ts`)**:
  - Added `parseOrcaDbTimestampMs` (normalizing SQLite UTC `'YYYY-MM-DD HH:MM:SS'`, ISO-8601 strings, and epoch ms) and strictly read-only, fingerprint-cached `loadOrcaTaskTimings` querying only `id, created_at, completed_at` from `orchestration.db` (`tasks`, zero PII).
  - Extended `LiveDispatchRecord` with `startedAt`, `completedAt`, `durationMs`, and `LiveWorkspaceView` with `runStartedAt`, `runCompletedAt`, `totalDurationMs`, `isRunActive`.
  - 新增 `parseOrcaDbTimestampMs`（兼容 SQLite 无 `Z` 的 UTC 时间字符串、ISO-8601 与毫秒时间戳）与严格只读、指纹缓存的 `loadOrcaTaskTimings`（仅查 `tasks` 表 `id, created_at, completed_at`，零 PII）。
  - 为 `LiveDispatchRecord` 新增 `startedAt` / `completedAt` / `durationMs`，为 `LiveWorkspaceView` 新增 `runStartedAt` / `runCompletedAt` / `totalDurationMs` / `isRunActive`。
- **Single-Run Project Total Duration & Bilingual UI (`src/live/collector.ts`, `src/panel/view-live.tsx`)**:
  - `computeWorkspaceRunTiming` calculates the current/latest single-run total elapsed time (anchored on active `stage-dispatch` run, latest dispatch `runId` group from earliest start to latest completion/`nowMs`, or falling back to active chat `stateStartedAt`) without mixing unrelated historical runs.
  - Project summary card displays `本轮总用时` / `Total duration` (completed) or `本轮已用时` / `Elapsed` (running); each dispatched task row displays `用时` / `Duration` or `已用时` / `Elapsed`.
  - `computeWorkspaceRunTiming` 按单轮聚合项目总用时（优先当前活跃 `stage-dispatch`；其次按最新派发所在 `runId` 分组取最早开始到最晚完成或当前时间；无派发记录时回退至当前活跃聊天 `stateStartedAt`），不混入无关历史任务。
  - 项目概览卡片展示「本轮总用时 / 本轮已用时」（英文 `Total duration / Elapsed`），派出去的任务列表每条任务同步展示「用时 / 已用时」。

---

## [2.4.8] - 2026-12-24

### Live Monitor Stale Active Status Fix / 实时监控「全部活跃」误显已完成项目修复
- **Ignore Dead-PID & Settled `stage-dispatch` Runs (`src/live/collector.ts`, `src/live.test.ts`)**:
  - Added optional `pid?: number` parsing to `StageDispatchRunRecord` / `parseStageDispatchRun` and stopped coercing unrecognized non-`running`/`ok`/`failed` statuses into `'running'`.
  - Updated `pickActiveStageDispatchRun` and `collectLiveMonitorSnapshot` to reject runs whose bound `dispatchId` is already settled (`succeeded`/`failed`/`stopped`/`exited`), keep runs alive when their `dispatchId` is actively running (even if the launcher PID exited), and exclude runs whose launcher PID is dead (`ESRCH`, treating `EPERM` as alive) when no live dispatch is bound.
  - Fixes finished projects in **All Active** falsely showing **Working** (`正在工作`) due to orphaned `stage-dispatch-runs/*.json` files left behind within the 3-hour stale window.
  - 在 `StageDispatchRunRecord` / `parseStageDispatchRun` 中新增正整数 `pid` 解析，不再将 `running`/`ok`/`failed` 之外的未知状态强行归一化为 `'running'`。
  - 更新 `pickActiveStageDispatchRun` 与 `collectLiveMonitorSnapshot`：若绑定 `dispatchId` 已结束（`succeeded`/`failed`/`stopped`/`exited`）则直接排除；若 `dispatchId` 仍活跃则继续保活（即使启动器 PID 已退出）；其余情况若启动器 `pid` 已死亡（`ESRCH`，`EPERM` 视为存活）则排除。
  - 彻底修复「全部活跃」中已完成项目因 3 小时窗口内残留 `stage-dispatch-runs/*.json` 文件而被误显「正在工作」的问题。

---

## [2.4.7] - 2026-12-24

### Live Monitor Click-to-Jump Navigation, Child-Chat Selection Persistence & Hot-Path Performance Optimizations / 实时监控点击直达跳转、同项目子对话选中保鲜与热路径性能优化
- **Click-to-Jump Navigation Across All 3 Live Monitor Surfaces (`orca-plugin.json`, `src/live/types.ts`, `src/protocol.ts`, `src/worker/live-service.ts`, `src/worker/handlers.ts`, `src/panel/view-live.tsx`)**:
  - Added the `workspace:write` capability and typed `'live.focusTarget'` RPC (`LiveFocusTargetInput` / `LiveFocusTargetResult`) to focus exact terminal panes or workspaces directly from Live Monitor cards, chat tabs, dispatched task rows, and project list rows.
  - Worker `handleLiveFocusTarget` enforces monotonic last-click-wins cancellation (`superseded`), resolves terminal IDs via explicit `terminalId`, `term_*` `paneKey`, or `agents.list` (`orcaSessionId -> terminalId`) for `terminal.focus` / `orca terminal switch` precision focus, falls back cleanly to `workspace.open` / `workspace.list` path matching / `orca worktree activate` CLI (including `capability_denied` fallback), detects deleted/closed local worktrees (`workspace_closed`), and isolates CLI execution behind an independent `canRunLiveFocusCli()` safety guard (`ORCA_MODEL_ROUTER_SKIP_CLI=1` / `ORCA_MODEL_ROUTER_DISABLE_LIVE=1` / test-check runtime).
  - 新增 `workspace:write` 权限与 `'live.focusTarget'` 类型化 RPC，支持在实时监控三大视图（当前项目卡片/对话标签、派发子任务项、全部活跃项目列表）中一键点击直达对应 Orca 工作区或精准终端窗格；后台内置单调最新点击优先防竞态（`superseded`）、`terminalId` / `term_*` / `agents.list` 精准窗格定位、`workspace.open` → `workspace.list` 路径兜底 → `orca worktree activate` CLI 兜底（含未授权 `capability_denied` 降级）、已删除本地子工作区 `workspace_closed` 识别与独立 `canRunLiveFocusCli()` 测试/环境隔离护栏。
- **Same-Workspace Child-Chat Selection Persistence (`src/panel/state.ts`, `src/panel/view-live.tsx`)**:
  - Preserves your pinned/selected child-chat tab across background `live.updated` refreshes within the same workspace instead of unexpectedly snapping back to another chat while inspecting logs or subtasks.
  - 修复同项目后台 `live.updated` 刷新期间子对话选中状态容易被重置的问题，持续保持当前选中的聊天标签，便于稳定查看子任务进展。
- **SQLite, Collector & Config Hot-Path Performance Optimizations & Dead-Code Cleanup (`src/worker/live-service.ts`, `src/live/collector.ts`, `src/live/orca-db.ts`, `src/live/hermes-sessions.ts`)**:
  - Added lightweight `mtimeMs`/`size` stat caching to `readCurrentStagesAndLocale()` in `live-service.ts` (cleared on `dispose()` and file removal/modification) so 3–4s live polling avoids redundant disk reads, SHA-256 hashing, and full schema re-validation when `model-routing.json` has not changed.
  - Optimized SQLite/collector hot paths and removed dead code across live data collectors to cut idle and active polling overhead.
  - 在 `live-service.ts` 的 `readCurrentStagesAndLocale()` 中新增基于 `mtimeMs`/`size` 的轻量缓存（卸载或文件变更/删除自动失效），避免高频实时轮询反复读盘、计算 SHA-256 与重复 schema 校验；同步优化 SQLite 与采集器热路径并清理无用冗余代码，显著降低轮询开销。

---

## [2.4.6] - 2026-12-24

### Live Monitor Large-Workspace Focus Fix, "Current Project" Force-Refresh, "All Active" Top Drill-Down & Background Task Visibility / 实时监控超 200 工作区焦点修复、「当前项目」强制刷新、「全部活跃」顶部详情下钻与后台任务准确展示
- **Un-Truncated `worktree ps` Focus & Cross-Repo Disambiguation (`src/live/collector.ts`, `src/worker/live-service.ts`)**:
  - Raised `worktree ps` enumeration limits (up to 1000–5000 worktrees, 16 MiB buffer) and hardened focus matching (`wt.isActive` first on un-truncated list, then `focusedWorkspaceId` with strict anti-cross-repo contagion, plus monotonic `focusSeq` & last-known-good focus retention) so workspaces beyond 200 worktrees never lose focus or misidentify cross-repo `"main"` branches, while honoring `pinnedWorkspaceId` byte-budget protection when inspecting a specific project.
  - 放宽 `worktree ps` 枚举上限（支持 1000–5000 工作区与 16 MiB 缓冲）并加固焦点解析与保鲜（未截断 `wt.isActive` 优先、非空 `focusedWorkspaceId` 严禁跨仓回退同名 `"main"`、单调 `focusSeq` 防乱序回盖与侧边栏失焦保鲜），彻底修复超过 200 个工作区时丢失当前焦点及跨仓库 `"main"` 误识别问题；同时在查看特定项目时通过 `pinnedWorkspaceId` 保护其完整上下文不被字节预算裁剪。
- **Reliable "Current Project" Force-Refresh & Generation-Coalesced Queue (`src/panel/state.ts`, `src/panel/actions-helpers.ts`)**:
  - Replaced busy-load early drops in `loadLiveSnapshot` with a generation-coalesced queue so rapid clicks while a refresh is in flight are merged and executed immediately after the active request finishes without out-of-order overwrites.
  - Clicking **Current Project** (`当前项目`) now always exits drill-down, unpins any stale chat tab, resets workspace selection to the focused workspace, and triggers `live.get` with `forceRefresh: true` even when already on the `current` scope.
  - 将 `loadLiveSnapshot` 的并发早退丢弃替换为带代数序号的合并队列，杜绝刷新进行中点击被静默吞掉或乱序覆盖；无论当前是否已在「当前项目」视图，点击「当前项目」均立即退出下钻、取消过期聊天固定并携带 `forceRefresh: true` 强制刷新。
- **"All Active" Top-of-Viewport Drill-Down Inspection & Idle Worktree Decluttering (`src/panel/view-live.tsx`, `src/panel/state.ts`, `src/panel.tsx`)**:
  - Clicking any project in **All Active → All Projects** immediately brings its full detail cards (`Project Summary`, `Most Recent Chat`, `Active Model`, `Dispatched Tasks`) to the top of the panel with a `Project Details` / `Back to Project List` (`项目详情` / `返回项目列表`) bar, requests `pinnedWorkspaceId` for full snippets, and enforces a strict anti-swap guard so background `live.updated` broadcasts never kick you back to another project (rendering a clear `Loading or Project Closed` callout if the selected project disappears).
  - Split **All Projects** into truly active/focused workspaces first plus at most 8 recent idle worktrees inline, collapsing any remaining historical idle worktrees into a closed `Recent Idle Worktrees (N)` (`近期已结束工作区（N）`) drawer so dozens of settled child worktrees never bury details below the fold.
  - 在「全部活跃 → 所有项目」中点击任意项目后，立即在面板最顶部展示该项目详情卡片及「项目详情 / 返回项目列表」导航栏，并携带 `pinnedWorkspaceId` 请求完整摘要且严格防止后台广播偷偷跳回其他项目（项目加载中或已关闭时展示明确提示）；同时将历史已结束工作区折叠收纳至默认收起的「近期已结束工作区（N）」抽屉，彻底解决列表过长导致点选后看不到详情的问题。
- **Accurate Background Child-Worktree & `stage-dispatch` Activity Display (`src/panel/view-live.tsx`)**:
  - Added `computeWorkspaceRunningTaskCount` and updated `formatWorkspacePlainStatus`, `renderProjectSummaryCard`, and `renderCurrentChatCard` so projects whose main chat finished its turn (`done`) while child worktrees (`childActiveCount > 0`) or `stage-dispatch` runs (`hasActiveStageDispatch`) are still active clearly report **Working** (`正在工作`), background/sub-task counts, and active background dispatch details instead of `0 active chat(s)` / `Idle`.
  - 新增 `computeWorkspaceRunningTaskCount` 并同步更新工作区状态徽章、项目概览与当前聊天卡片：当主聊天本轮已结束（`done`）但仍有子工作区或 `stage-dispatch` 后台任务在运行时，准确展示「正在工作」、后台/子任务运行数与派发模型摘要，不再误显「0 个聊天在运行」或「没有在运行」。
- **0-Second Orca Worker `escalation` Failover (`bin/stage-dispatch.py`)**:
  - `_run_orca_target` now polls `orca orchestration inbox` for failure escalations (`turnOutcome == "failure"`, `error`, `hit its usage limit`, `User location is not supported`) matching the active `dispatchId`, stopping the failed worker and failing over to the next configured model immediately instead of waiting for the 1800s timeout.
  - `stage-dispatch.py` 轮询期间新增检查 `orca orchestration inbox` 的 `escalation` 故障事件（如地区不支持 `FAILED_PRECONDITION`、额度耗尽、`turnOutcome == "failure"`），命中后 0 秒停机并顺延下一模型，彻底消除 1800 秒超时干等。

---

## [2.4.5] - 2026-12-22

### 3-Minute Auto Quota Sync, Live Codex/Antigravity Quota Recovery & OpenCode Review Failover Fixes / 3 分钟后台自动同步额度、Codex/Antigravity 实时额度探测与 OpenCode 审核容错修复
- **3-Minute Automatic Background Quota Sync (`src/worker/handlers.ts`, `src/worker.ts`, `src/panel/view-secondary.tsx`)**:
  - Added a background 3-minute periodic quota refresh loop in the plugin worker (with overlap guard and clean teardown on deactivate) so provider snapshots stay fresh automatically without manual clicks, while displaying the 3-minute auto-sync cadence alongside the manual refresh button in the **Status** tab.
  - 插件后台新增每 3 分钟自动静默刷新各渠道额度的定时循环（带防重入锁与卸载自动清理），并在「状态」页展示每 3 分钟自动同步节奏，无需手动频繁刷新即可保持最新额度快照。
- **Direct Live Codex OAuth Quota Probe & Reset-Card Instant Recovery (`src/storage/probes-accounts.ts`, `bin/stage-dispatch.py`)**:
  - Added direct live Codex usage verification against `https://chatgpt.com/backend-api/wham/usage` using local `~/.codex/auth.json` credentials (strict regular-file/no-symlink/size guard, zero tokens or PII persisted/logged) whenever cached `orca account list` Codex data is stale (>3 minutes) or reports `100%` used / `rate_limited`, eliminating false `quota_preflight` skips immediately after spending a Codex reset credit card.
  - Paired with direct `agy usage --json` fallback & multi-group bucket aggregation (tightened to the 3-minute freshness window `ANTIGRAVITY_STALE_MS = 180_000`) so Antigravity and Codex preflight both reflect real-time quota recovery.
  - 新增直连官方 `https://chatgpt.com/backend-api/wham/usage` 的 Codex 实时额度校验（仅本地只读 `~/.codex/auth.json`、严防软链与大文件、零令牌/PII 落盘或打印），当 `orca account list` 缓存超过 3 分钟或显示 `100%` / `rate_limited` 时自动实时复核，彻底解决使用 Codex 重置券恢复满额后仍被误判 `quota_preflight` 跳过的问题；同时与 `agy usage --json` 直连兜底及多分桶聚合对齐 3 分钟新鲜度窗口。
- **Non-Contagious Header Summary & Per-Model Independent Quota Badges (`src/domain/quota.ts`, `src/panel/view-stages.tsx`)**:
  - Refined header quota summaries and per-model badges in **Stages** so each model displays its own matched quota status independently without letting one exhausted model group or provider contaminate healthy sibling models.
  - 优化顶栏额度汇总与「阶段分配」页逐模型独立额度徽章：每个模型严格按自身归属渠道/模型组独立显示状态，单个耗尽分组不再连坐污染其他健康模型。
- **OpenCode Read-Only Review Worktree Binding & Balance-Exhaustion Detection (`bin/stage-dispatch.py`)**:
  - Expanded `_QUOTA_PHRASE_PAT` to recognize `"Insufficient user balance"` / `"top up your user balance"` and similar provider billing messages as `quota` (0s circuit-breaker failover) instead of generic `exit_error`.
  - Added `readonly_ok` handling in `_resolve_cli_workdir` so read-only review dispatches (`--stage review` or `--mode readonly`) with `--name <worktree>` bind directly to `--repo` instead of falsely skipping OpenCode with `unisolated_opencode`, while preserving strict write-mode worktree isolation.
  - 扩展 `_QUOTA_PHRASE_PAT` 以精准识别 `"Insufficient user balance"` / `"top up your user balance"` 等余额不足报错为 `quota`（触发 0 秒熔断顺延而非误归为 `exit_error`）；在 `_resolve_cli_workdir` 中为只读审核（`--stage review` 或 `--mode readonly`）支持带 `--name` 时直接绑定 `--repo` 执行，避免误报 `unisolated_opencode` 跳过，同时完整保留写入模式的 worktree 隔离护栏。

---

## [2.4.4] - 2026-12-22

### Concrete Date+Time Quota Resets & Antigravity Model-Family Bucket Isolation / 全渠道具体日期时间重置显示与 Antigravity 模型组分桶精准匹配
- **Unified Concrete Date+Time Formatting (`src/domain/quota.ts`, `src/panel/view-secondary.tsx`)**:
  - Replaced upstream raw English `resetDescription` passthrough (`"9:10 PM"`, `"Sun 7:36 AM"`) and English-unit countdowns (`"4d 22h"`, `"~3h"`) with localized concrete local-timezone 24-hour date+time strings across all subscription windows, per-model buckets, reset credit expiry (`resetCreditsNextExpiresAt`), and Hermes re-sign-in / recovery hints (`12月28日 07:36` / `2027年1月2日 07:36` in ZH; `Dec 28, 07:36` / `2027-01-02 07:36` in EN).
  - Added `parseFallbackResetTimestamp` supporting ISO / 4-digit-year dates, English relative countdowns (`"in 4d 22h"`, `"4 days, 23 hours"`, `"5h 12m"`, `"45m"`), and weekday/time descriptions (`"9:10 PM"`, `"Sun 7:36 AM"`, `"Monday 14:00"`) whenever `resetsAt` is absent.
  - 将 Codex、Claude、Antigravity 窗口/分桶、重置券到期与 Hermes 重登/恢复时间统一升级为本地时区具体日期+24小时制时间（中文同一年 `12月28日 07:36`、跨年 `2027年1月2日 07:36`；英文同一年 `Dec 28, 07:36`、跨年 `2027-01-02 07:36`），无 `resetsAt` 时自动解析英文描述/倒计时，彻底消除中文界面英文残留与重复标签。
- **Antigravity Model-Family Bucket Matching & Partial Exhaustion UI (`src/domain/quota.ts`, `src/panel/view-stages.tsx`, `src/panel/view-secondary.tsx`)**:
  - Added `matchAntigravityModelBuckets`, `evaluateModelQuota`, and `summarizeProviderQuotaExhaustion` so `antigravity` models match strictly their own bucket family (`claude`/`opus`/`sonnet`/`haiku`/`gpt` → `Claude/GPT` buckets; `gemini`/`neon`/`carbon`/`helium`/`hydrogen`/`orchestrator` → `Gemini` buckets) without cross-group or top-level window contamination.
  - Distinguished partial model-group exhaustion (e.g. `Claude and GPT models` at 100% while `Gemini Models` still has 66% remaining with `provider.status === "ok"`) from full channel exhaustion across the header pill, Stages risk alerts, and Status top circuit-breaker callout naming the exact exhausted group (`Antigravity (Claude and GPT models)`), highlighting exhausted buckets (`usedPercent >= 100`) in danger tone while preserving fixed column alignment.
  - 新增 Antigravity 按目标模型家族精准匹配分桶（`Claude/GPT` 与 `Gemini` 组互不连坐污染）；在顶栏胶囊、阶段页提醒与状态页顶部熔断提示中区分部分模型组耗尽与全部耗尽并精确指明耗尽组名（如 `Antigravity (Claude and GPT models)`），逐桶列表中 `usedPercent >= 100` 的桶用危险色标出，其余正常桶保持正常色并严守固定列宽对齐。

---

## [2.4.3] - 2026-12-22

### Elastic `>=2` Build Concurrency Rule & 1–7 Parallel-Task Dispatch Simulator / 弹性 ≥2 路并发规则与派发模拟器 1–7 路
- **Elastic `>=2` Stage ② Concurrency Copy (`src/domain/presets-rules.ts`, `src/storage/render.ts`, `src/i18n.ts`)**:
  - Updated bilingual EN/ZH strategy summaries, Markdown handbooks, and `<= 20`-line managed rule blocks to state that Stage ② Build concurrency has a **minimum of 2 concurrent sub-agents with no 2-way hard cap**, scaling dynamically by task complexity and conflict-free splittable modules (`2/3/4/5/6/7+` workers; omit `--slot` by default to run on the same active model with distinct `--name <worktree>`, pass `--slot 1/2/...` only for intentional cross-model `parallel_split`; fallback models follow the same rule with no hard cap).
  - 同步更新中英双语策略说明、Markdown 工程手册与 ≤20 行全局受管区块：明确 ② 开发与修复为**最低并发 2 路、不设 2 路硬上限**，按任务复杂度与可无冲突拆分的模块数自动调配（`2/3/4/5/6/7+` 路均可；默认各路不传 `--slot` 同走当前命中模型并传独立 `--name`，仅主动跨模型分流 `parallel_split` 时传 `--slot 1/2/…`，兜底同样遵循且不设硬上限）。
- **Dispatch Simulator 1–7 Parallel Tasks (`src/panel/view-secondary.tsx`, `src/panel/actions-helpers.ts`)**:
  - Expanded bilingual `PARALLEL_TASK_OPTIONS` / `getParallelTaskOptions` to `1–7` parallel subtasks and tightened `handleSimulatorParallelTasksChange` validation to strictly accept integers `1`–`7` while rejecting malformed or out-of-range inputs (`0`, `8`, `-1`, `4abc`, `4.5`, empty string).
  - 将派发模拟器中英双语并行任务选项扩展至 `1–7` 路，并将 `handleSimulatorParallelTasksChange` 校验更新为严格放行 `1–7` 整数（拒绝越界与畸形输入）。

---

## [2.4.2] - 2026-12-22

### Suppress False Stall Alarms When Waiting on Healthy Live Child Tasks / 修复等待活跃子任务时的假停滞误报
- **Workspace-Scoped Child Health Cross-Check (`src/live/types.ts`, `src/live/collector.ts`, `src/live/status-bar.ts`)**:
  - Added optional backward-compatible `waitingOnChildren` and `waitingChildCount` fields to `LiveAgentSession`.
  - When a `working` parent session crosses the 90–120s idle stall threshold while waiting on `>= 1` healthy active live child dispatch in its own workspace (`liveness === 'live'`, non-terminal active state, `stage !== 'settled'`, and zero `danger`-stalled mapped child workspace agents), suppresses the false stall (`stallLevel = 'none'`, `waitingOnChildren = true`, `waitingChildCount = N`), omits it from `stalledCount`, and renders a calm bilingual status bar label (`Waiting on N child tasks` / `等待 N 个子任务`) whenever no other workspace is genuinely stalled.
  - Immediately resumes normal stall detection as soon as all child tasks settle/exit or any active child workspace hits `danger` stall, with strict workspace isolation.
  - 当处于 `working` 状态的父会话因等待当前项目内健康活跃子任务（`liveness === 'live'`、非终态且无 `danger` 停滞子工作区）而超过 90–120 秒无输出时，自动抑制假停滞告警、不计入 `stalledCount`，并在状态栏显示温和的「等待 N 个子任务」文案；一旦子任务全部结束或任一子工作区出现 `danger` 停滞，立即恢复正常停滞检测。
- **Calm Waiting Badge & Hint in Live Monitor (`src/panel/view-live.tsx`)**:
  - Displays a calm `Waiting on children` / `等待子任务` (`accent` tone) badge on the workspace summary header (when `stalledCount === 0`) and main chat card (preserving fixed column widths at `420px`) plus a calm hint line (`Waiting for N child task(s) (... elapsed)` / `正在等待 N 个子任务回报（已等 ...）`), while leaving red stall alerts completely unchanged for genuinely stalled sessions.
  - 在实时监控项目概览徽章与主聊天卡片中展示温和的「等待子任务」徽章（保持 420px 固定列宽对齐）与「正在等待 N 个子任务回报（已等 ...）」提示行，真停滞会话的红色告警样式保持不变。

---

## [2.4.1] - 2026-12-22

### Panel Header Version Badge & Patch-Versioning Policy / 面板顶栏版本徽章与版本递增规范
- **Dynamic Top-Right Version Badge (`orca-plugin.json`, `src/version.ts`, `src/panel/view-stages.tsx`)**:
  - `src/version.ts` now imports `version` directly from `orca-plugin.json` (single source of truth, zero duplicate hardcoded version literals).
  - Renders a crisp, non-wrapping `v2.4.1` badge in the top-right corner of the panel header row aligned cleanly at `420px`, adopting a patch-version bump on every update (`2.4.0` → `2.4.1`).
  - `src/version.ts` 改为直接从 `orca-plugin.json` 动态读取版本号作为唯一真源，在面板顶栏右上角紧凑展示不折行的 `v2.4.1` 徽章，后续每次更新均递增补丁版本号。

### Live Monitor Read-Only Orca DB Enrichment / 实时监控只读本地库模型与标题增强
- **Zero-PII Read-Only SQLite Enrichment (`src/live/orca-db.ts`, `src/live/collector.ts`, `src/panel/view-live.tsx`)**:
  - Backfills real session `model` / `effort` from `agent-session-domain.db` via strict read-only parameterized `json_extract` queries (never reads `record_json` verbatim, account IDs, emails, cursors, or MCP secrets) and backfills redacted `task_title` / `display_name` from `orchestration.db` (never reads `spec` or `result`), with graceful silent degradation when DBs are absent, locked, or schema-changed.
  - 严格只读补全主聊天真实模型/推理档位与任务标题（零 PII 字段读取、双重防注入、库缺失/加锁优雅降级），并在「正在用哪个模型」与「派出去的任务」卡片中以双语展示模型来源、档位与真实任务标题。

### Quota Snapshot >30m Stale Warning / 额度快照超 30 分钟过期提醒
- **Stale Quota Indicator (`src/panel/view-secondary.tsx`)**:
  - Flags provider quota snapshots older than 30 minutes (`QUOTA_STALE_THRESHOLD_MS = 30 * 60 * 1000`, strict `>`, excluding `unavailable`/`unconfigured` and invalid timestamps) with a bilingual warning badge (`May Be Stale` / `可能已过期`) and refresh hint while preserving fixed right-side column alignment.
  - 超过 30 分钟未更新的有效渠道额度展示标黄「可能已过期」徽章与刷新提示，保持右侧固定列宽严格对齐。

### Hardened `bin/stage-dispatch.py` & Same-Model Concurrency Rule / 派发器安全护栏与同模型并发规则
- **Side-Effect Modes, Privacy Tiers & Atomic 10-Round Ledger (`bin/stage-dispatch.py`)**:
  - Added `--mode {readonly,write,deploy}` (`deploy` forbids auto-retry/failover on any launch ambiguity, timeout, non-JSON, missing `dispatchId`, `ok=false`, exit error, 429, stall, or exception with `deploy_no_auto_retry`; `write` + `current` warns `dirty_workspace_possible`), `--privacy {public,internal,secret}` (`secret` blocks non-official relays and fails closed), `--task-id <slug>` + `--accept-risk` with sibling `fcntl.flock` (`0o600`, `O_NOFOLLOW`) atomic pre-launch reservation enforcing the 10-round cap and lock-released execution, and fixed `SECRET_REDACT_RE` lookbehind so `risk-`/`task-` prefixes are preserved while keeping relative `--spec-file` resolution intact.
  - 新增 `--mode`、`--privacy` 与带跨进程 `fcntl.flock` 原子 10 轮硬上限锁的 `--task-id`/`--accept-risk` 轻量任务账本，修复 `SECRET_REDACT_RE` 误伤 `risk-`/`task-` 前缀并保持向后兼容。
- **Exact Stage ② Build Same-Model `>=2` Concurrency Wording (`src/domain/presets-rules.ts`, `src/storage/render.ts`)**:
  - Clarified Rule 1 (`primary_fallback`: `#1 -> #2 -> #3`) and Rule 2 (both primary and fallback run `>=2` concurrent sub-agents on the **same active model**, omitting `--slot` and passing distinct `--name`; use `--slot 1/2` only for `parallel_split`) across EN/ZH handbooks and `<= 20`-line managed rule blocks.
  - 明确 ② 开发规则 1（主用+兜底顺位）与规则 2（主用与兜底均使用同一当前命中模型最低并发 2 路，默认不传 `--slot`、传独立 `--name`，仅 `parallel_split` 横向分摊不同模型时传 `--slot 1/2`）。

---

## [2.4.0] - 2026-12-22

### 4-Tab UI Alignment, Unification & Live Monitor Polish
- **Strict Vertical Alignment & Concise 4-Tab Chrome (`src/panel.tsx`, `src/panel/view-*.tsx`)**:
  - Shortened tab navigation labels (`Stages` / `Live` / `Status` / `Guide` · `阶段分配` / `实时` / `状态` / `规则`) so all 4 tabs fit cleanly in narrow sidebar layouts.
  - Locked fixed column widths across all 4 tabs: Stage model rows (`#rank`, growing model select, fixed effort select, `↑` / `×` action columns, widened `132px` strategy selector), Live Monitor right-aligned status & stage badge columns, Status tab quota plan/status/percentage/bucket columns, and Guide tab Dispatch Simulator label columns.
  - Unified color, badge, and typography semantics across all tabs (`done` chats standardized to `neutral`, `blocked` to `danger`, `warning` vs `danger` stall distinction, uniform non-rainbow stage card titles, uniform `xs` body text), removed duplicate status text from the Live Monitor current-chat card, expanded chat tab titles to 26 characters with redacted hover tooltips, and refactored the 4-Stage Quick Guide into concise scannable lines with a closed-loop workflow strip.
- **Live Monitor Active Subtasks Under Active Model**:
  - Enhanced the **Active Subtasks** section directly beneath **Active Model** with per-item separators, aligned stage badge columns, and concise `<model> · <effort>` lines while strictly preserving `v2.3.3` email and raw short-prompt redaction across titles, tooltips, and task summaries.
- **Dynamic Global Sync Target Labels**:
  - Global sync switches and pre-uninstall cleanup copy dynamically reflect active rule sync targets (`Antigravity` / `Codex` / `OpenCode` / `Hermes`) rather than hardcoding tool lists, leaving zero Hermes references when Hermes is not detected.

### OpenCode Channel Support, Antigravity Quota & Circuit-Breaker Hardening
- **OpenCode CLI Channel Integration**:
  - Added generic OpenCode channel support (`opencode/*` / `opencode2/*`) across model catalog sorting, rule sync targets (`~/.config/opencode/AGENTS.md`), Status tab configured-channel cards (when local OpenCode providers are discovered), custom model placeholders, and `bin/stage-dispatch.py` failover execution.
- **Antigravity Managed-Account Quota & Circuit-Breaker Visibility**:
  - Surfaces managed Antigravity account quota buckets and shows an inline circuit-breaker notice in the Status tab whenever a provider is rate-limited or a bucket reaches `0%` remaining, aligning with real-time quota preflight and error circuit-breaking in `bin/stage-dispatch.py`.

### Parallel Stage ② Build Discipline (`>=2` Sub-Agents)
- Updated the closed-loop workflow strip, 4-Stage Quick Guide, bilingual `src/i18n.ts` strategy descriptions, and synced rule documentation to reflect the `>=2` parallel sub-agent build rule for splittable non-overlapping modules (preserving `>=2` concurrency on failover).

---

## [2.3.3] - 2026-12-21

### Live Route Monitor & Hermes Session Model Lookup
- **Live Route Monitor (`Live` / `实时监控` tab & `live-route` status bar)**:
  - Automatically tracks your focused Orca project via read-only `workspace.changed`, `agent.status.changed`, `workspace.created`, and `workspace.removed` events (`workspace:read` + `agent:read` capabilities).
  - Shows active chats with multi-chat pinning and auto-follow, stage classification (`exact` / `inferred` / `unknown`), 90s warning / 120s danger stall detection, child subtask dispatches, review verdicts (`APPROVED` / `PASS` / `NEEDS_FIX` / `BLOCK` / `ESCALATION`), external `hermes chat` CLI tasks, and a **Current Project / All Active** scope toggle.
  - Added independent `live-route` status bar item and `model-router.openLive` command for one-click access.
- **Read-Only Hermes Session Model Lookup (`src/live/hermes-sessions.ts`)**:
  - For Hermes main chats where Orca does not expose the model name, dynamically resolves `<home>/.hermes/orca-sessions/*.json` and `<home>/.hermes/state.db` (`prompt_cache_clock.route` last entry preferred, `sessions.model` fallback) and maps unique Hermes-family leaf hits back to configured pool display IDs without cross-family collisions.
- **Isolated `hermes --provider custom` Leaf Matching**:
  - External `hermes chat --provider custom ...` processes match configured `hermes/<provider>/<model>` pools by leaf model slug rather than reporting false pool misses, while keeping non-Hermes agent families strict.

### Stage Failover Runner (`bin/stage-dispatch.py`) & Official Antigravity Effort Mapping
- **Automatic In-Pool Failover Runner (`bin/stage-dispatch.py`)**:
  - Reads `~/.orca/model-routing.json` live and executes specs in configured stage pool order across Hermes, Antigravity, Codex, and Claude, automatically failing over on quota/rate-limit/auth/worker errors without ever invoking out-of-pool models.
  - Supports `--slot <1..N>`, `--name <worktree>`, `--base-branch <branch>`, `--task-title <title>`, `--in <dir>`, `--dry-run`, and `--json`.
  - Isolates Hermes targets from user-level `fallback_providers`, skips preflight-exhausted quota buckets via `orca account list --json`, detects silent post-reply idle completion (`>= 90s`), and writes atomic `0o600` live run records (`~/.orca/stage-dispatch-runs/*.json`) consumed by the Live Monitor as an `exact` stage signal.
- **Official Antigravity Effort Mapping (`resolveAntigravityOrcaLaunch`)**:
  - Maps efforts outside Orca's static `{low, medium, high}` preflight (`xhigh`, `none`, `minimal`, `max`) to composite model IDs (`--model <model>-<effort>` without `--effort`) consistently across `dispatch` JSON, Markdown handbooks, Dispatch Simulator, and `bin/stage-dispatch.py`.

### Auto-Generated Stage Notes, Multi-Provider Quotas & Rule Templates
- **Auto-Generated Read-Only Stage Notes (`src/domain/stage-note.ts`)**:
  - Stage notes are now deterministically generated from each stage's ordered model pool and efforts in the active language (`EN` / `ZH`) and update automatically across panel draft, JSON persistence, and Markdown handbooks (legacy hand-written notes normalize automatically on read).
- **Multi-Provider Quota Overview & Collapsible Sync Status (`src/domain/quota.ts`, `src/storage/probes-accounts.ts`)**:
  - Dynamically discovers active provider quotas from `orca account list --json` with strict PII/secret stripping, adds a compact header quota status pill (clicking jumps to **Status**), and makes **Global Sync Files** collapsible (collapsed when clean, auto-expanded on sync issues).
- **Anti-Fuzz & Convergence Review Gate**:
  - Updated bilingual Markdown handbooks and `<= 20`-line managed rule blocks to reject only on real-world triggerable P0/P1 defects (downgrading synthetic adversarial fuzz to P2 / Known Limitations), enforce a 2-round non-convergence hard brake, and apply risk-tiered rework targets (2–3 rounds local tools, 3–5 standard apps, ≤10 hard cap; stop immediately on pass).

### Security, Privacy & Testing
- Expanded automated repository hygiene scanner to include `.py` scripts and reject hardcoded home paths, LAN IPs, emails, secrets, symlinks, binaries, and local-only plugin IDs.
- Expanded dependency DAG boundary scanner to cover all new pure domain, live classifier/status-bar, and panel modules.
- Added comprehensive unit and integration tests for Live Route Monitor, Hermes session model lookup, account quota parsing, Antigravity effort mapping, and auto-generated stage notes.

---

## [1.0.0] - 2026-12-19

- Initial community open-source release of **Multi-Model Dynamic Router (`novarave.model-router`)**:
  - Blank-guided 4-stage multi-model pool setup (`plan` / `build` / `review` / `ops`, 0–4 models per stage) with zero disk writes until explicit save.
  - Live bilingual **English / 简体中文** UI and synced rule docs (`~/.orca/model-routing.json`, `~/.orca/model-routing.md`, and `SIG v1` managed blocks).
  - Automatic local model discovery (Orca CLI + optional local Hermes config) and one-click cross-family Auto-Fill.
  - Cross-family blind-review validation, native reasoning effort filtering, interactive L0–L3 Dispatch Simulator, read-only external file watcher, atomic `0o600` disk sync, dual `(updatedAt + SHA-256)` optimistic locking, and pre-uninstall managed-block cleanup.
