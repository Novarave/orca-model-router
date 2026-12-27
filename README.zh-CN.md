# 多模型动态路由（`novarave.model-router`）

[English](./README.md) | **简体中文** | [更新日志](./CHANGELOG.md)

面向 [Orca](https://orca.ai) 的全局 4 阶段多模型动态路由插件（**v2.4.10**）：统一编排 **需求与架构 / 开发与修复 / 审核与终审 / 杂活与部署** 四个阶段的多模型池，开箱空白引导、支持实时 **EN / 中文** 双语切换、顶栏右上角版本徽章、严格列对齐 4 页统一 UI、Stage ② **弹性 ≥2 路并发规则（不设 2 路硬上限）与 1–7 路派发模拟器**、支持 **全三视图一键点击直达工作区与终端窗格**、同项目子对话选中保鲜、只读 Orca 本地会话/任务库增强、不截断大工作区焦点追踪（1000–5000 工作区）、「全部活跃」顶部项目详情下钻、后台子工作区/`stage-dispatch` 准确状态显示、等待活跃子任务假停滞防误报与低开销缓存轮询的 **实时监控看板**、**OpenCode** 通道支持、加固版 **阶段自动兜底派发器（`bin/stage-dispatch.py`）**（含 `--mode`、`--privacy` 与原子 10 轮账本上限）、**每 3 分钟后台自动同步额度**、**Codex OAuth 与 Antigravity (`agy usage --json`) 实时额度直连兜底（重置券秒恢复）**、全渠道具体日期时间重置显示与逐模型独立额度徽章、额度超 30 分钟过期标黄提醒、Antigravity 官方档位映射与额度熔断加固、全渠道脱敏额度总览、阶段备注全自动生成、跨家族独立盲审校验与安全原子写盘。

---

## 插件解决什么痛点？

当你同时使用多款 AI 编程 Agent（Antigravity、Codex、Claude、OpenCode、Hermes 或自定义通道）时，手写分散在各处的全局规则很容易过期，还常遇到：同一模型家族既写代码又自己审稿、简单问答/日志杂活浪费旗舰模型额度、遇到限流或假死长时间干等、后台派发的子任务与实际调用模型不透明等问题。

**多模型动态路由**提供集中的侧边栏配置面板、实时监控看板、阶段兜底派发脚本，并以 `~/.orca/model-routing.json`（`schemaVersion: 3`）作为跨项目唯一真源：

- **4 阶段多模型池（每阶段支持 0–4 个模型，按需自由配置）**：
  1. **① 需求与架构（Plan）**：澄清需求边界、划分 L0–L3 风险等级、冻结契约、单次识图转文字清单。
  2. **② 开发与修复（Build）**：规则 1 按 `primary_fallback`（`#1 → #2 → #3`）择优；规则 2 凡可无冲突拆分任务，无论主用或兜底均使用**同一当前命中模型**按**最低并发 2 路、不设 2 路硬上限**（按任务复杂度与可无冲突拆分的模块数自动调配 `2/3/4/5/6/7+` 路子 Agent）隔离开发（默认各路均不传 `--slot`、传独立 `--name` 与互不重叠文件边界；仅主动横向分摊不同模型 `parallel_split` 时才传 `--slot 1/2/…`）。
  3. **③ 审核与终审（Review）**：强制**跨家族只读盲审**（绝不让同家族模型自审），支持**按风险分级**（L1/L2 单审、L3 并行双审）、**全员双审**与**主用+兜底**；仅因真实使用可触发的 P0/P1 打回（对抗性 fuzz 降级为 P2 / 已知限制不阻断），连续 2 轮无收敛立即刹车，按需最多 10 轮硬上限（放行即停）。
  4. **④ 杂活与部署（Ops）**：承接部署验证、长日志压缩与 0-Token 确定性巡检脚本，不越权修改核心业务代码。
- **快速切换熔断规范**：遇明确限流/余额不足/认证错误 **0 秒等待**立即顺延切换；连续 **90–120 秒**无进展判定假死，先核查工作区无半成品冲突并确认旧任务已终止后再切换下一顺位模型。

---

## 核心特性

- **完全空白开箱引导与 4 页统一对齐 UI**：零私人模型预设、零硬编码中转渠道；首次打开时 4 个阶段均为空白且**零磁盘写入**，直到你点击「保存并全局生效」。支持简洁 4 标签导航（`阶段分配` / `实时` / `状态` / `规则`）、固定列宽严格垂直对齐、统一语义配色与字号、闭环流程条以及随时一键「清空全部」。
- **实时监控看板与独立双状态栏（「实时」标签页）**：
  - 自动监听 Orca 的 `workspace.changed`、`agent.status.changed`、`workspace.created` 与 `workspace.removed` 事件，切换项目时自动跟随。
  - 展示当前项目聊天状态（支持多聊天固定与自动跟随、26 字完整标题与脱敏悬浮提示、去除重复状态文字）、阶段归类（`精确` / `推断` / `未知`）、智能 ≥90s 警告 / ≥120s 告警停滞检测（父会话等待当前项目内健康活跃子任务时自动转为温和的「等待子任务」状态，避免假停滞红框误报）、**在「正在用哪个模型」下方直显活跃子任务调用模型与档位**、**准确展示后台子工作区与 `stage-dispatch` 运行数**（主聊天已结束时不再误显 0 个运行/空闲）、审核结论（`APPROVED` / `PASS` / `NEEDS_FIX` / `BLOCK` / `ESCALATION`）、外部 `hermes chat` 命令行任务（含 `--provider custom` 叶子匹配），并支持「当前项目」随时解固强制刷新（带并发合并队列不吞点击）与「全部活跃」顶部项目详情下钻（含 `pinnedWorkspaceId` 预算保护、防后台广播跳回与历史已结束工作区折叠抽屉）。
  - **Orca 与 Hermes 只读会话库模型/标题增强**：严格只读查询本地 `agent-session-domain.db`（仅 `json_extract` 抽取 `provider` / `model` / `effort`，零 PII）补全主聊天真实模型与推理档位，并从 `orchestration.db`（仅 `task_title` / `display_name`，绝不读取 `spec` / `result`）补全真实任务标题；同时保留 `~/.hermes/orca-sessions/*.json` 与 `~/.hermes/state.db` 只读查询，数据库缺失或加锁时优雅降级。
  - **独立双底部状态栏**：`active-route` 展示全局路由与同步健康，`live-route` 实时展示当前焦点项目阶段、待确认或停滞秒数（点击直达「实时」标签页）。
- **加固版阶段自动兜底派发器（`bin/stage-dispatch.py`）与 OpenCode 通道支持**：
  - 实时读取 `~/.orca/model-routing.json`，严格按阶段池 `#1 → #2 → #3 …` 顺序执行，遇额度/限流/认证/Worker 失败自动顺延池内下一模型（跨 Antigravity / Codex / Claude / OpenCode / Hermes），**绝不使用池外模型**。
  - 支持 `--mode {readonly,write,deploy}`（`deploy` 启动或回执异常一律禁止自动顺延重试并记录 `deploy_no_auto_retry`；`write` + `current` 提示 `dirty_workspace_possible`）、`--privacy {public,internal,secret}`（`secret` 拦截非官方中转并在无可用官方渠道时 fail-closed）、`--task-id <slug>` + `--accept-risk`（同级 `fcntl.flock` `0o600` / `O_NOFOLLOW` 原子预占与回填，严守 10 轮硬上限）、`--auto-approve`（默认关闭，仅显式传入且非 `readonly` 时启用 Hermes `--yolo` 与 OpenCode `--auto`）、`--slot <1..N>`、`--name <worktree名>`、`--base-branch <分支>`、`--task-title <标题>`、`--in <目录>`、`--dry-run` 与 `--json`，同时保留相对 `--spec-file` 解析、Hermes 隔离（凭据仅通过子进程 `env=` 注入，绝不在命令行传 `--api-key`）、额度预检、空闲自动收口与实时运行记录写入。
- **Antigravity 官方推理档位映射与额度熔断提示**：当推理强度超出 Orca 静态预校验集合 `{low, medium, high}`（如 `xhigh` / `none` / `minimal` / `max`）时，在 `dispatch` JSON、Markdown 手册、派发模拟器与 `bin/stage-dispatch.py` 中统一映射为官方复合模型 ID（如 `--model <model>-xhigh` 并省略 `--effort`）；当渠道触发限流或额度桶归零时，状态页内联展示熔断保护提示。
- **全渠道脱敏额度总览、3 分钟自动同步、Codex/Antigravity 实时直连兜底与逐模型独立徽章**：按 **每 3 分钟后台自动静默刷新** 节奏只读解析本地 `orca account list --json`（含 Antigravity 托管账号池与已发现 OpenCode 通道），当 Codex 或 Antigravity 缓存超过 3 分钟或显示耗尽时自动直连 Codex OAuth（`wham/usage`）与 `agy usage --json` 复核（Codex 重置券生效后秒级恢复、绝不误报 `quota_preflight` 跳过）；将全部窗口、分桶、重置券与 Hermes 恢复时间统一格式化为本地具体日期+24小时制时间，按模型家族精准隔离 Antigravity `Claude/GPT` 与 `Gemini` 分桶并提供不连坐顶栏汇总与逐模型独立额度徽章，对超过 30 分钟未刷新的快照展示标黄 **「可能已过期」** 徽章；顶栏右上角展示由 `orca-plugin.json` 动态读取的紧凑版本徽章（`v2.4.10`）与额度胶囊。
- **阶段备注全自动生成**：各阶段 `note` 由模型池（主用 / 兜底 + 推理强度）实时确定性推导，面板中只读展示并随模型/档位/顺序/语言切换即时更新，彻底消除过时手写备注。
- **自动发现本机模型 + 完整中英双语实时切换（`EN` ↔ `中文`）**：自动探测本机 Orca CLI 模型及可选 `~/.hermes/config.yaml` 文本模型，支持一键「按本机已装模型自动填充参考」，顶栏一键实时切换全部 UI、实时监控文案、Markdown 手册与受管规则区块语言。
- **交互式派发模拟器（支持 1–7 路）与原子安全写盘**：基于未保存草稿实时模拟 L0–L3 派发命令（支持 **1–7 路并行任务数**切换与严格整数校验）；只读外部文件监听 + SHA-256 自写去重；`0o600` 权限加固、主目录围栏、软链安全校验、原文件排他备份、`(updatedAt + SHA-256)` 双乐观锁与卸载前一键清理受管区块。
- **v2.4.10 更新说明**：`bin/stage-dispatch.py` 安全加固 — 移除 Hermes 命令行 `--api-key <key>` 参数（凭据改为通过子进程 `env=` 注入或由 Hermes 自行读取）；Hermes 与 OpenCode 默认关闭自动批准，仅在非 `readonly` 且显式传入 `--auto-approve` 时才启用 `--yolo` / `--auto`。完整历史变更见 [更新日志](./CHANGELOG.md)。
- **v2.4.9 更新说明**：实时监控新增**项目单次总用时**（项目概览卡片显示「本轮总用时 / 本轮已用时」）与**单条派发任务用时**（「派出去的任务」每条任务显示「用时 / 已用时」），基于只读指纹缓存的 `orchestration.db` `tasks` 表 `created_at` / `completed_at` 按 `runId` 聚合计算。完整历史变更见 [更新日志](./CHANGELOG.md)。
- **v2.4.8 更新说明**：修复实时监控「全部活跃」中已完成项目因残留 `stage-dispatch-runs/*.json` 记录而被误显「正在工作」的问题 — `pickActiveStageDispatchRun` 新增排除已结束 `dispatchId` 与已退出启动器 PID（`ESRCH`）、保留仍活跃的 dispatch，`parseStageDispatchRun` 解析 `pid` 且不再将未知状态强行归一化为 `'running'`。完整历史变更见 [更新日志](./CHANGELOG.md)。
- **v2.4.7 更新说明**：新增实时监控全三视图（工作区卡片、聊天标签、派发任务项）**一键点击直达工作区/终端窗格**（基于 `workspace:write` 的 `terminal.focus` / `workspace.open`，内置最新点击优先防竞态、已关闭子工作区检测与 CLI 自动兜底）；保持同项目后台刷新期间子对话选中状态不跳回；清理无用冗余代码并优化 SQLite、采集器与配置文件（`mtimeMs`/`size` 缓存）热路径性能。完整历史变更见 [更新日志](./CHANGELOG.md)。

---

## 安装方式

### 方式 A：通过 Orca 社区插件市场安装（推荐）

1. 打开 Orca **Settings → Plugins**。
2. 点击 **Add marketplace**，填入社区市场地址：
   ```text
   https://github.com/stablyai/orca-community-plugins.git
   ```
3. 搜索 **Multi-Model Dynamic Router** 点击安装。

### 方式 B：通过 Git 仓库直接安装

```bash
orca plugin install https://github.com/Novarave/orca-model-router.git
```

### 方式 C：本地源码安装与开发调试

```bash
git clone https://github.com/Novarave/orca-model-router.git
cd orca-model-router

# 本地安装
orca plugin install .

# 或以开发模式加载
orca plugin dev load .
```

> **从 v1.0.0 / v2.3.x / v2.4.0–v2.4.6 升级提示**：v2.4.7 在原有 4 项最小权限（`storage:own`、`notifications:show`、`workspace:read`、`agent:read`）基础上仅新增 `workspace:write`，专门用于实时监控中点击卡片/标签直达对应工作区与终端窗格（`workspace.open` / `terminal.focus`；未授权时优雅降级走 Orca CLI 兜底）。每次功能或修复更新均严格递增补丁版本号，并直接从 `orca-plugin.json` 动态渲染在面板顶栏右上角。升级后建议点击一次「立即重新同步」（或执行命令 `Model Router: Sync Global Routing Files Now`），以刷新 `~/.orca/model-routing.md` 与全局规则受管区块。

---

## 快速上手与使用方法

1. **打开侧边栏**：在 Orca 侧边栏点击 **Model Router**（或点击状态栏 **Router** / **Live** 按钮，或运行命令 `Model Router: Open Configuration Panel` / `Model Router: Open Live Monitor`）。
2. **切换语言**：点击面板右上角 **`中文`** / **`EN`** 按钮即可实时切换全部界面、实时监控、自动备注与规则文档语言。
3. **配置 4 阶段模型池**：
   - 若本机已安装模型，可直接点击引导卡片中的 **「按本机已装模型自动填充参考」** 一键生成跨家族起始草稿；
   - 或点击任意阶段右上角 **「+ 模型」**，从已发现列表选择或直接输入自定义模型 ID（如 `codex/gpt-5`、`claude/claude-sonnet-4`、`antigravity/gemini-2.5-pro`、`opencode/provider/model`、`hermes/provider/model`）；不需要的阶段可留空。
4. **选择协作策略与推理强度**：为各阶段选择合适的策略与原生推理强度；若开发/架构与审核出现同家族冲突，界面会实时高亮提醒。
5. **保存并全局生效**：点击 **「保存并全局生效」**，插件将原子写入：
   - `~/.orca/model-routing.json`（机器可读唯一真源，权限 `0o600`）
   - `~/.orca/model-routing.md`（完整工程手册，权限 `0o600`）
   - 若开启全局同步，向已存在的全局规则目录（`~/.gemini/GEMINI.md`、`~/.codex/AGENTS.md`、`~/.config/opencode/AGENTS.md`、`~/.hermes/SOUL.md`，高级设置中动态展示实际生效名单）安全注入带 `SIG v1` 签名的受管区块（≤ 20 行，完整保留你原有的个人规则）。
6. **使用阶段自动兜底派发器（`bin/stage-dispatch.py`）**：
   ```bash
   # 预检解析后的执行顺序与命令（不真正派发）
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --spec-file '/path/to/spec.md' --repo '<repo>' --dry-run

   # 按当前阶段池顺序执行，失败自动顺延池内下一模型
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --spec-file '/path/to/spec.md' --repo '<repo>'

   # 同模型多路并发开发（最低 2 路、按复杂度弹性 2/3/4/5/6/7+ 路：默认不传 --slot，各路传独立 --name 同走当前顺位模型）
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --name feat-api --spec-file '/path/to/api-spec.md' --repo '<repo>'

   # 仅主动横向分摊不同模型（parallel_split）时传 --slot 1/2/…
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --slot 2 --name feat-ui --spec-file '/path/to/ui-spec.md' --repo '<repo>'

   # 部署防重试 / secret 隐私拦截 / 10 轮账本上限护栏
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage ops --mode deploy --privacy secret --task-id release-v243 \
     --spec-file '/path/to/deploy-spec.md' --repo '<repo>'
   ```
7. **查看实时监控**：切换到「实时」标签页（或点击底部状态栏实时监控入口），实时查看当前项目聊天状态、模型归属、子任务调用模型、审核结论、外部 Hermes 任务与停滞告警。
8. **卸载前安全清理**：在「高级设置」或「状态」标签页展开卸载清理区域，点击 **「移除全局受管区块」** 并二次确认，即可干净移除所有受管区块并自动关闭同步开关。

---

## 安全、权限与隐私说明

- **最小范围权限声明（5 项）**：`orca-plugin.json` 仅申请 `storage:own`、`notifications:show`、`workspace:read`、`workspace:write`（严格限定用于实时监控点击直达 `workspace.open` 与 `terminal.focus`）与 `agent:read`，绝不申请终端输入写入（`terminal:write`）、Agent 启动或文件编辑器修改权限。
- **零遥测、零网络外传**：所有文件读写与 CLI 探测严格限于本机，绝不向任何外部服务器发送配置、模型信息或日志。
- **严格脱敏（额度 / Hermes / 实时监控）**：
  - 账号额度探测（`orca account list --json`）、可选 Hermes 本地探测（`~/.hermes/config.yaml`、`~/.hermes/auth.json`、`~/.hermes/orca-sessions/*.json`、`~/.hermes/state.db`）与实时监控采集器均为严格只读。
  - 所有快照、界面文本与命令行解析均剥离或脱敏邮箱、API Key、OAuth Token、JWT、Cookie、认证头、账号 ID、Base URL 及 `--query` / `--prompt` 之后的提示正文。
- **文件系统安全加固**：
  - 核心文件 `~/.orca/model-routing.{json,md}` 与 `stage-dispatch` 运行记录均原子写入并强制 `0o600` 权限，拒绝直接软链与越出 `$HOME` 围栏的路径。
  - 用户全局规则文件保留原始文件权限，首次改写前自动生成排他原始字节备份（`.bak-before-model-router`），并通过严格 `SIG v1` 与代码围栏扫描防止破坏手写规则。
  - 所有保存操作均具备 `(updatedAt + SHA-256)` 双乐观锁与损坏文件先备份再覆盖的二次确认保护。

---

## 开发与验证

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
python3 -m py_compile bin/stage-dispatch.py
python3 bin/stage-dispatch.py --help
```

---

## 开源协议

[MIT](./LICENSE)
