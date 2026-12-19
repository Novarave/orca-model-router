# Multi-Model Dynamic Router (`novarave.model-router`)

**English** | [简体中文](./README.zh-CN.md)

A global 4-stage multi-model routing plugin for [Orca](https://orca.ai) that helps you orchestrate multiple AI models across **Plan**, **Build**, **Review**, and **Ops** — with blank-guided first-run setup, live **English / 简体中文** switching, cross-family blind-review enforcement, native reasoning effort filtering, and safe atomic global rule sync.

---

## Why Use Multi-Model Dynamic Router?

When working with multiple AI coding agents (Antigravity, Codex, Claude, Hermes, or custom endpoints), hardcoding model assignments in scattered rule files leads to stale rules, accidental self-review (same model family auditing its own code), wasted quota on routine tasks, and long idle stalls when a provider hits rate limits.

**Multi-Model Dynamic Router** gives you one clean sidebar control plane and one machine-readable source of truth (`~/.orca/model-routing.json`, `schemaVersion: 3`):

- **4-Stage Model Pools (0–4 models per stage)**:
  1. **Plan & Architect** — Clarify scope, assign L0–L3 risk tiers, freeze contracts, and run single-pass vision extraction.
  2. **Build & Fix** — Implement features and tests using **Parallel Split** (isolated worktrees) or **Primary + Fallback**.
  3. **Review & Gate** — Enforce **cross-family blind review** (never let the author's family audit its own code), with **Risk-Tiered** (L1/L2 single, L3 dual), **Always Dual**, or **Primary + Fallback** strategies and a 2-round rework fuse.
  4. **Ops & Deploy** — Run deployments, compress long logs, and author zero-token health scripts without touching core business code.
- **Fast Failover Discipline**: Documented rules for **0s instant failover** on explicit rate-limit/quota/auth errors and **90–120s stall detection** (verify clean workspace and terminated task before switching).

---

## Key Features

- **Blank-Guided Out of the Box**: Starts completely clean with zero hardcoded private models or providers and **zero disk writes** until you click **Save & Apply**. Configure only the stages you need (`0–4` models each) and clear anytime with **Clear All**.
- **Automatic Local Model Discovery**: Automatically detects models installed in your local Orca CLI (`orca agent models --json`) and, if `~/.hermes/config.yaml` exists, parses text model keys locally in memory without extracting API keys. One-click **Auto-Fill from Detected Models** builds a cross-family starter draft dynamically from your own machine.
- **Live Bilingual UI & Docs (`EN` ↔ `中文`)**: Switch language instantaneously from the top header; saving writes both `~/.orca/model-routing.md` and managed global rule blocks in your chosen language seamlessly.
- **Native Reasoning Effort Filtering**: Only shows effort levels supported by each model and automatically coerces effort values when switching models.
- **Interactive Dispatch Simulator**: Preview exact dispatched models, fallbacks, cross-family skips, and CLI command templates across L0–L3 risk tiers directly from your unsaved draft.
- **Read-Only External File Watcher**: Watches `~/.orca`, `~/.gemini`, `~/.codex`, and `~/.hermes` (when present) with self-write SHA-256 deduplication and debouncing so external edits stay in sync without write loops.
- **Hardened Atomic Disk Sync & Pre-Uninstall Cleanup**: Atomic writes with `0o600` canonical file permissions, home-directory and symlink security fences, raw-byte exclusive backups, dual `(updatedAt + SHA-256)` optimistic concurrency locks, and one-click removal of managed blocks before uninstall.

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

---

## Quick Start & Usage

1. **Open the Panel**: Click **Model Router** in the Orca sidebar (or click the **Router** status bar item / run command `Model Router: Open Configuration Panel`).
2. **Choose Your Language**: Click **`中文`** / **`EN`** in the top-right header at any time to switch all UI copy and generated rule docs.
3. **Populate Your 4 Stages**:
   - Click **Auto-Fill from Detected Models** on the welcome card to generate a cross-family starter draft from your locally installed models, **or**
   - Click **`+ Add Model`** on any stage to add detected models or type any custom model ID (e.g. `codex/gpt-5`, `claude/claude-sonnet`, `antigravity/gemini-pro`, `hermes/provider/model`). Leave unused stages empty.
4. **Pick Strategies & Native Effort**: Choose per-stage strategy (`Primary+Fallback`, `Parallel Split`, `Risk-Tiered`, `Always Dual`) and native reasoning effort. Any cross-family conflicts between Build/Plan and Review are highlighted in real time.
5. **Save & Apply**: Click **Save & Apply** to write:
   - `~/.orca/model-routing.json` (machine-readable source of truth, `0o600`)
   - `~/.orca/model-routing.md` (human-readable engineering handbook, `0o600`)
   - Signed managed blocks (`<!-- ORCA-MODEL-ROUTER:START -->` … `<!-- ORCA-MODEL-ROUTER:END -->`) in existing `~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, and `~/.hermes/SOUL.md` directories (optional, controllable under **Advanced**).
6. **Simulate & Verify**: Open the **Guide & Sim** tab to test L0–L3 dispatches and preview the generated Markdown and JSON.
7. **Before Uninstalling**: Expand **Advanced** (or open the **Status** tab) and click **Remove Managed Blocks** to cleanly strip managed routing blocks while preserving all your personal rules.

---

## Security, Permissions & Privacy

- **Minimal Permissions**: Only requests `storage:own` (plugin state cache) and `notifications:show` (save/alert notifications) in `orca-plugin.json`.
- **Zero Telemetry & Zero Network Calls**: All file reads and writes are strictly local on your machine; the plugin never transmits data over the network or calls remote APIs.
- **Transparent Local-Only Hermes Inspection (On-Demand, Three-Layer Boundary)**:
  1. **Local Read**: Only when `~/.hermes/config.yaml` or `~/.hermes/auth.json` exists locally (or when you configure a `hermes/*` model), the local `trusted-worker` reads them in memory strictly to parse non-media model names and health/cooldown status without extracting API key values.
  2. **Short-Lived In-Memory Cache**: The 60s single-flight probe cache temporarily holds a short ID prefix and an email SHA-256 hash in worker RAM solely to correlate CLI rows with `auth.json` status; this cache is never written to disk or logs.
  3. **Redacted Output Only**: Snapshots, panel UI state, disk files, and logs never contain API keys, tokens, emails, account IDs, base URLs, or raw timestamps, with zero network transmission.
- **Filesystem Hardening**:
  - Canonical files (`~/.orca/model-routing.{json,md}`) are written atomically with `0o600` permissions and reject direct symlinks or paths escaping `$HOME`.
  - Existing global rule files preserve their original permissions, receive an exclusive raw-byte `.bak-before-model-router` backup before first modification, and use strict `SIG v1` marker verification to protect handwritten rules and code fences.
  - External modifications are protected by dual `(updatedAt + raw SHA-256)` optimistic locking and corrupted-file backup-before-recovery confirmation.

---

## License

[MIT](./LICENSE)
