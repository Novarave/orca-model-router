# Changelog / 更新日志

All notable changes to **Multi-Model Dynamic Router (`novarave.model-router`)** are documented here.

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
