# Multi-Model Dynamic Router (`novarave.model-router`)

**English** | [简体中文](./README.zh-CN.md) | [Changelog](./CHANGELOG.md)

A global 4-stage multi-model routing plugin for [Orca](https://orca.ai) (**v2.4.10**) that orchestrates multiple AI models across **Plan**, **Build**, **Review**, and **Ops** — with blank-guided first-run setup, live **English / 简体中文** switching, a crisp top-right version badge, a strictly aligned 4-tab UI, elastic `>=2` Stage 2 concurrency rules (no 2-way hard cap) with a **1–7 parallel-task Dispatch Simulator**, a **Live Route Monitor** with **click-to-jump workspace & terminal pane navigation**, same-workspace child-chat selection persistence, read-only Orca session/task DB lookups, top-of-viewport **All Active** project drill-down, un-truncated large-workspace focus tracking (1000–5000 worktrees), background child-worktree/`stage-dispatch` activity reporting, smart waiting-on-children stall suppression, and low-overhead cached polling, **OpenCode** channel support, a hardened **stage automatic failover CLI runner (`bin/stage-dispatch.py`)** with `--mode`, `--privacy`, and atomic 10-round ledger caps, **3-minute automatic background quota sync**, direct live **Codex OAuth** & **Antigravity (`agy usage --json`)** quota fallback for instant reset-card recovery, localized concrete date+time quota resets & per-model independent quota badges, stale quota (>30m) warnings, official Antigravity effort mapping & quota circuit-breaker hardening, multi-provider quota overview, auto-generated stage notes, cross-family blind-review enforcement, and safe atomic global rule sync.

---

## Why Use Multi-Model Dynamic Router?

When working with multiple AI coding agents (Antigravity, Codex, Claude, OpenCode, Hermes, or custom endpoints), hardcoding model assignments in scattered rule files leads to stale rules, accidental self-review (same model family auditing its own code), wasted quota on routine tasks, silent stalls, and opaque background worker activity.

**Multi-Model Dynamic Router** gives you one clean sidebar control plane, a live observability view, a failover CLI runner, and one machine-readable source of truth (`~/.orca/model-routing.json`, `schemaVersion: 3`):

- **4-Stage Model Pools (0–4 models per stage)**:
  1. **Plan & Architect** — Clarify scope, assign L0–L3 risk tiers, freeze contracts, and run single-pass vision extraction.
  2. **Build & Fix** — Implement features and tests with **at least 2 concurrent sub-agents and no 2-way hard cap** (scaling dynamically to `2/3/4/5/6/7+` workers by task complexity and conflict-free splittable modules) on the **same active model** (both primary `#1` and fallback `#2`/`#3`) across isolated worktrees (omit `--slot` and pass distinct `--name`; use `--slot 1/2/...` only for `parallel_split` across different models).
  3. **Review & Gate** — Enforce **cross-family blind review** (never let the author's family audit its own code), with **Risk-Tiered** (L1/L2 single, L3 dual), **Always Dual**, or **Primary + Fallback** strategies, rejecting only on real-world triggerable P0/P1 defects (downgrading synthetic fuzz to P2 / Known Limitations), braking after 2 non-converging rounds, and capping loops at ≤10 rounds (stop immediately on pass).
  4. **Ops & Deploy** — Run deployments, compress long logs, and author zero-token health scripts without touching core business code.
- **Fast Failover Discipline**: Documented rules for **0s instant failover** on explicit rate-limit/quota/auth errors and **90–120s stall detection** (verify clean workspace and terminated task before switching).

---

## Key Features

- **Blank-Guided Out of the Box & Strictly Aligned 4-Tab UI**: Starts completely clean with zero hardcoded private models or providers and **zero disk writes** until you click **Save & Apply**. Configure only the stages you need (`0–4` models each), clear anytime with **Clear All**, and enjoy concise 4-tab navigation (`Stages` / `Live` / `Status` / `Guide`), fixed-width aligned rows & badges, a closed-loop workflow strip, and uniform status tones across every view.
- **Live Route Monitor & Dual Status Bar (`Live` Tab)**:
  - Automatically follows your focused Orca project via `workspace.changed`, `agent.status.changed`, `workspace.created`, and `workspace.removed` events.
  - Displays active chats (with multi-chat pinning, auto-follow, 26-char titles, and redacted hover tooltips), active model & stage attribution (`exact` / `inferred` / `unknown`), **active child subtask models directly under Active Model**, accurate **background child-worktree & `stage-dispatch` running counts** (even when the main chat is idle/done), smart 90s warning / 120s danger stall alerts (automatically switching to a calm **Waiting on children** status instead of false red stall alarms while a parent chat waits on healthy active live child tasks), review verdicts (`APPROVED` / `PASS` / `NEEDS_FIX` / `BLOCK` / `ESCALATION`), external `hermes chat` CLI processes (including `--provider custom` leaf matching), a **Current Project** force-refresh & unpin control (with generation-coalesced queueing so busy clicks are never dropped), and an **All Active** top-of-viewport project drill-down view with `pinnedWorkspaceId` budget protection and collapsed historical idle worktrees.
  - **Read-Only Orca & Hermes Session DB Enrichment**: Backfills real main-chat model/effort from local `agent-session-domain.db` (`json_extract` allowlist only, zero PII) and real task titles from `orchestration.db` (`task_title`/`display_name` only, never `spec`/`result`), alongside read-only `~/.hermes/orca-sessions/*.json` & `~/.hermes/state.db` lookup for Hermes main chats — gracefully falling back when any DB is missing or locked.
  - **Independent Dual Status Bar**: `active-route` shows global pool & sync health; `live-route` reflects focused project stage, waiting confirmations, or stall countdowns (click to open the **Live** tab directly).
- **Hardened Stage Automatic Failover Runner (`bin/stage-dispatch.py`) & OpenCode Support**:
  - Reads `~/.orca/model-routing.json` live and executes a spec strictly in your configured stage pool order (`#1 -> #2 -> #3 ...`), failing over automatically on quota, rate-limit, auth, or worker errors across Antigravity / Codex / Claude / OpenCode / Hermes — **never invoking models outside the pool**.
  - Supports `--mode {readonly,write,deploy}` (`deploy` forbids any auto-retry/failover after launch or ambiguous receipt; `write` + `current` warns `dirty_workspace_possible`), `--privacy {public,internal,secret}` (`secret` blocks non-official relays and fails closed if none remain), `--task-id <slug>` + `--accept-risk` with `fcntl.flock` (`0o600`, `O_NOFOLLOW`) atomic 10-round cap ledger, `--auto-approve` (opt-in only, disabled by default; gates `--yolo` for Hermes and `--auto` for OpenCode when not in `readonly` mode), `--slot <1..N>`, `--name <worktree>`, `--base-branch <branch>`, `--task-title <title>`, `--in <dir>`, `--dry-run`, and `--json`, plus relative `--spec-file` resolution, Hermes isolation (provider credentials supplied via child process `env=`, never `--api-key` in CLI `argv`), quota bucket preflight, post-reply idle completion (`>= 90s`), and atomic live run records (`~/.orca/stage-dispatch-runs/*.json`).
- **Official Antigravity Effort Mapping & Quota Circuit-Breaker Status**: Maps efforts outside Orca's static `{low, medium, high}` preflight (`xhigh`, `none`, `minimal`, `max`) to official composite model IDs (e.g. `--model <model>-xhigh` without `--effort`) consistently across `dispatch` JSON, Markdown handbooks, simulator commands, and `bin/stage-dispatch.py`, and highlights rate-limited or exhausted buckets with an inline circuit-breaker notice in **Status**.
- **Multi-Provider Quota Overview, 3-Minute Auto-Sync, Direct Codex/Antigravity Live Fallback & Per-Model Badges**: Dynamically reads sanitized read-only quota percentages via `orca account list --json` (including managed Antigravity account pools and discovered OpenCode channels, with zero emails, tokens, keys, or paths) on an automatic **3-minute background sync** cadence, automatically verifies stale (>3m) or exhausted Codex/Antigravity snapshots directly against Codex OAuth (`wham/usage`) and `agy usage --json` so reset cards recover immediately without false `quota_preflight` skips, formats all subscription reset and credit expiry times as localized concrete 24-hour date+time stamps, isolates Antigravity Claude/GPT vs Gemini buckets with non-contagious header summaries & per-model independent quota badges, flags snapshots older than 30 minutes with a bilingual **May Be Stale** warning badge & refresh hint, and shows a compact header pill + crisp top-right version badge (`v2.4.10`, dynamically read from `orca-plugin.json`) alongside a collapsible **Global Sync Files** section.
- **Auto-Generated Read-Only Stage Notes**: Stage notes are deterministically generated from each stage's ordered model pool and effort levels (`Primary: ... | Fallback: ...`) and update live whenever pools, efforts, ordering, or language change — preventing stale hand-written notes across panel, JSON, and Markdown.
- **Automatic Local Model Discovery & Live Bilingual UI (`EN` ↔ `中文`)**: Auto-detects local Orca CLI models (`orca agent models --json`) and optional `~/.hermes/config.yaml` text models, supports one-click **Auto-Fill from Detected Models**, and switches all UI, live monitor labels, Markdown handbooks, and managed rule blocks between English and Simplified Chinese instantaneously.
- **Interactive Dispatch Simulator (1–7 Parallel Tasks) & Hardened Atomic Disk Sync**: Preview exact L0–L3 dispatches (supporting **1–7 parallel subtasks** with strict integer validation) from your unsaved draft, watch external config/rule changes read-only with SHA-256 self-write deduplication, enforce `0o600` canonical permissions + home-directory/symlink fences + dual `(updatedAt + SHA-256)` optimistic locking, and remove managed blocks cleanly before uninstalling.
- **What's New in v2.4.10**: Security hardening for `bin/stage-dispatch.py` — removed `--api-key <key>` from Hermes subprocess `argv` (credentials now passed strictly via child process `env=` or loaded directly by Hermes), defaulted both Hermes and OpenCode to non-auto-approve mode, and gated `--yolo` / `--auto` behind the explicit `--auto-approve` opt-in flag (disabled in `readonly` mode). See [CHANGELOG.md](./CHANGELOG.md) for full release history.
- **What's New in v2.4.9**: Added **single-run project total duration** (`Total duration` / `Elapsed`) to the project summary card and **per-dispatch duration** (`Duration` / `Elapsed`) to Dispatched Tasks, powered by read-only fingerprint-cached `tasks` timestamps (`created_at` / `completed_at`) in `orchestration.db` grouped by `runId` (with active `stage-dispatch` and chat `stateStartedAt` fallbacks). See [CHANGELOG.md](./CHANGELOG.md) for full release history.
- **What's New in v2.4.8**: Fixed **All Active** falsely reporting finished projects as **Working** due to orphaned `stage-dispatch-runs/*.json` records — `pickActiveStageDispatchRun` now excludes settled `dispatchId`s and dead launcher PIDs (`ESRCH`), preserves live dispatches even after launcher exit, and `parseStageDispatchRun` parses `pid` while rejecting unrecognized statuses. See [CHANGELOG.md](./CHANGELOG.md) for full release history.
- **What's New in v2.4.7**: Added **click-to-jump navigation** across all 3 Live Monitor surfaces (workspace cards, chat tabs, and dispatched tasks) powered by `workspace:write` (`terminal.focus` / `workspace.open`) with last-click-wins race cancellation, closed-worktree detection, and automatic CLI fallback; preserved same-workspace child-chat selection across background refreshes; removed dead code; and optimized SQLite, collector, and config (`mtimeMs`/`size` cache) hot paths for lower polling overhead. See [CHANGELOG.md](./CHANGELOG.md) for full release history.

---

## Installation

### Option A: Orca Community Plugin Marketplace (Recommended)

1. Open Orca **Settings → Plugins**.
2. Click **Add marketplace** and enter:
   ```text
   https://github.com/stablyai/orca-community-plugins.git
   ```
3. Search for **Multi-Model Dynamic Router** and click **Install**.

### Option B: Install Directly from GitHub

```bash
orca plugin install https://github.com/Novarave/orca-model-router.git
```

### Option C: Local Source / Development

```bash
git clone https://github.com/Novarave/orca-model-router.git
cd orca-model-router

# Install locally
orca plugin install .

# Or load in dev mode
orca plugin dev load .
```

> **Upgrading from v1.0.0 / v2.3.x / v2.4.0–v2.4.6**: v2.4.7 adds `workspace:write` alongside the existing 4 capabilities (`storage:own`, `notifications:show`, `workspace:read`, `agent:read`) solely to support click-to-jump navigation (`workspace.open` / `terminal.focus`) in the Live Monitor (falling back cleanly to Orca CLI if not yet approved). We bump the patch version on every update and display it directly in the panel header from `orca-plugin.json`. After upgrading, click **Sync Now** (or run `Model Router: Sync Global Routing Files Now`) to refresh `~/.orca/model-routing.md` and managed global rule blocks.

---

## Quick Start & Usage

1. **Open the Panel**: Click **Model Router** in the Orca sidebar (or click the **Router** / **Live** status bar items, or run `Model Router: Open Configuration Panel` / `Model Router: Open Live Monitor`).
2. **Choose Your Language**: Click **`中文`** / **`EN`** in the top-right header at any time to switch all UI copy, Live Monitor labels, auto-generated stage notes, and generated rule docs.
3. **Populate Your 4 Stages**:
   - Click **Auto-Fill from Detected Models** on the welcome card to generate a cross-family starter draft from your locally installed models, **or**
   - Click **`+ Add Model`** on any stage to add detected models or enter any custom model ID (e.g. `codex/gpt-5`, `claude/claude-sonnet-4`, `antigravity/gemini-2.5-pro`, `opencode/provider/model`, `hermes/provider/model`). Leave unused stages empty.
4. **Pick Strategies & Native Effort**: Choose per-stage strategy (`Primary+Fallback`, `Parallel Split`, `Risk-Tiered`, `Always Dual`) and native reasoning effort. Cross-family conflicts between Build/Plan and Review are highlighted in real time.
5. **Save & Apply**: Click **Save & Apply** to write:
   - `~/.orca/model-routing.json` (machine-readable source of truth, `0o600`)
   - `~/.orca/model-routing.md` (human-readable engineering handbook, `0o600`)
   - Signed managed blocks (`<!-- ORCA-MODEL-ROUTER:START -->` … `<!-- ORCA-MODEL-ROUTER:END -->`) in existing global rule directories (`~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`, and `~/.hermes/SOUL.md`, optional and dynamically displayed under **Advanced**).
6. **Run Automatic Failover Dispatch (`bin/stage-dispatch.py`)**:
   ```bash
   # Preview resolved pool order and commands without dispatching
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --spec-file '/path/to/spec.md' --repo '<repo>' --dry-run

   # Execute with automatic in-pool failover
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --spec-file '/path/to/spec.md' --repo '<repo>'

   # Concurrent same-model Build (min 2, elastic 2/3/4/5/6/7+ workers on active model): omit --slot, pass distinct --name
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --name feat-api --spec-file '/path/to/api-spec.md' --repo '<repo>'

   # Cross-model parallel_split only: explicitly pass --slot 1, --slot 2, ...
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage build --slot 2 --name feat-ui --spec-file '/path/to/ui-spec.md' --repo '<repo>'

   # Deploy / secret privacy / 10-round ledger guards
   python3 <plugin-dir>/bin/stage-dispatch.py \
     --stage ops --mode deploy --privacy secret --task-id release-v243 \
     --spec-file '/path/to/deploy-spec.md' --repo '<repo>'
   ```
7. **Monitor Live Progress**: Open the **Live** tab (or click the **Live** status bar item) to follow active chats, resolved models, child subtasks, review verdicts, external Hermes CLI tasks, and stall alerts.
8. **Before Uninstalling**: Expand **Advanced** (or open the **Status** tab) and click **Remove Managed Blocks** to cleanly strip managed routing blocks while preserving all your personal rules.

---

## Security, Permissions & Privacy

- **Minimal Scoped Host Permissions**: `orca-plugin.json` requests only `storage:own`, `notifications:show`, `workspace:read`, `workspace:write` (used strictly for click-to-jump `workspace.open` and `terminal.focus` navigation from Live Monitor), and `agent:read` — never terminal input-writing (`terminal:write`), agent launching, or file-editor permissions.
- **Zero Telemetry & Zero Network Calls**: All file reads, CLI probes, and disk writes are strictly local on your machine; the plugin never transmits data over the network.
- **Strict Redaction Across Quotas, Hermes & Live Monitor**:
  - Account quota discovery (`orca account list --json`), optional Hermes inspection (`~/.hermes/config.yaml`, `~/.hermes/auth.json`, `~/.hermes/orca-sessions/*.json`, `~/.hermes/state.db`), and Live Monitor collectors are strictly read-only.
  - All snippets, CLI arguments, and status snapshots strip or redact emails, API keys, OAuth tokens, JWTs, cookies, auth headers, account IDs, base URLs, and raw prompt text after `--query` / `--prompt`.
- **Filesystem Hardening**:
  - Canonical files (`~/.orca/model-routing.{json,md}`) and `stage-dispatch` run files are written atomically with `0o600` permissions and reject direct symlinks or paths escaping `$HOME`.
  - Existing global rule files preserve their original permissions, receive an exclusive raw-byte `.bak-before-model-router` backup before first modification, and use strict `SIG v1` marker verification to protect handwritten rules and code fences.
  - External modifications are protected by dual `(updatedAt + raw SHA-256)` optimistic locking and corrupted-file backup-before-recovery confirmation.

---

## Development & Verification

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
python3 -m py_compile bin/stage-dispatch.py
python3 bin/stage-dispatch.py --help
```

---

## License

[MIT](./LICENSE)
