#!/usr/bin/env python3
"""Stage dispatcher with primary -> fallback automatic failover.

Reads ~/.orca/model-routing.json (stages + dispatch targets) and runs one spec
through the stage's configured model pool **in order**, moving to the next
configured model automatically when the current one fails (quota / credits /
rate-limit / auth / stall / worker failure). Never invokes models outside the
stage pool.

Usage:
  stage-dispatch.py --stage <plan|build|review|ops> --spec-file <path> --repo <repo>
      [--worktree new-child|current] [--name <worktree>] [--base-branch <branch>]
      [--task-title <title>] [--slot <1..N>] [--in <dir>] [--timeout <sec-per-target>]
      [--stall-timeout <sec>] [--poll <sec>] [--stop-confirm-timeout <sec>]
      [--idle-done <sec>] [--mode readonly|write|deploy]
      [--privacy public|internal|secret] [--task-id <slug>]
      [--accept-risk <short-text>] [--dry-run] [--json]

Exit codes:
  0  one configured model succeeded
  1  all configured models failed, were skipped/blocked, failover aborted, or stage pool is empty
  2  invalid CLI arguments
"""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback (fails closed on lock)
    fcntl = None  # type: ignore[assignment]

HOME = Path.home()
ROUTING_PATH = Path(os.environ.get("ORCA_MODEL_ROUTING_JSON", HOME / ".orca" / "model-routing.json"))
LOG_PATH = Path(os.environ.get("STAGE_DISPATCH_LOG", HOME / ".orca" / "stage-dispatch.log"))
RUNS_DIR = Path(os.environ.get("STAGE_DISPATCH_RUNS_DIR", HOME / ".orca" / "stage-dispatch-runs"))
OPENCODE_FILE_PROMPT = "Execute the task described in the attached file."

HTTP_QUOTA_CODE_RE = re.compile(
    r"(?:"
    r"HTTP(?:/\d(?:\.\d)?)?\s+(?:(?:error|status)\s+)?(?P<c1>401|402|403|429)\b"
    r"|(?:^|[\r\n])\s*(?:api\s*error|apicallerror|_apierror|provider\s*error|error|fatal)\s*[:\-]\s*(?:http\s+)?(?P<c2>401|402|403|429)\b"
    r"|\b(?:APIError|APICallError|_ApiError|ProviderError|AI_APICallError)\b[^\r\n]{0,40}\b(?P<c3>401|402|403|429)\b"
    r"|[\"']?(?:status(?:[_\s]?code)?|error[_\s]?code|http[_\s]?status|code)[\"']?\s*[:=]\s*[\"']?(?P<c4>401|402|403|429)\b"
    r"|(?:http\s+)?status\s+(?:code\s+)?(?P<c5>401|402|403|429)\b"
    r"|\b(?P<c6>429)\s+too\s+many\s+requests\b"
    r"|\b(?P<c7>401)\s+unauthorized\b"
    r"|\b(?P<c8>402)\s+payment\s+required\b"
    r"|\b(?P<c9>403)\s+forbidden\b"
    r"|request\s+(?:failed|rejected)\s+with\s+(?:status(?:\s+code)?\s+)?(?P<c10>401|402|403|429)\b"
    r")",
    re.IGNORECASE,
)

# Explicit quota / rate-limit / billing / auth / overload phrases (used inside anchored error-event lines
# for real-time streaming detection and post-failure worker classification).
_QUOTA_PHRASE_PAT = (
    r"(?:"
    r"\b429\s+too\s+many\s+requests\b"
    r"|\b401\s+unauthorized\b"
    r"|\b402\s+payment\s+required\b"
    r"|\b403\s+forbidden\b"
    r"|\brate[\s_-]?limit(?:ed|\s+(?:exceeded|reached|hit|error)|_exceeded|_error)?\b"
    r"|\btoo\s+many\s+requests\b"
    r"|\bquota[\s_-]?(?:exceeded|exhausted|depleted|reached|limit(?:\s+(?:exceeded|reached))?)\b"
    r"|\bexceeded\s+(?:your\s+)?(?:current\s+|monthly\s+|daily\s+|weekly\s+)?quota\b"
    r"|\binsufficient[\s_-]+(?:(?:user|account|api)[\s_-]+)?(?:quota|credits?|balance|funds)\b"
    r"|\binsufficient_(?:quota|credits?|balance|funds)\b"
    r"|\btop\s+up\s+your\s+(?:user\s+)?balance\b"
    r"|\busage[\s_-]?limit(?:[\s_-]?(?:exceeded|reached|hit))?\b"
    r"|\busageLimitReached\b"
    r"|\b(?:monthly|weekly|daily)\s+(?:[\w-]+\s+){0,4}allowance(?:\s+(?:exceeded|exhausted|reached|depleted|used|limit))?\b"
    r"|\bresource[\s_-]?exhausted\b"
    r"|\bcredits?\s+(?:balance\s+(?:is\s+)?(?:too\s+)?low|exhausted|depleted|insufficient)\b"
    r"|\b(?:low|insufficient|zero|no)\s+credit(?:s|\s+balance)\b"
    r"|\bpayment\s+required\b"
    r"|\bbilling\s+(?:hard\s+limit|limit\s+reached|disabled|required|inactive|error)\b"
    r"|\b(?:invalid|missing|expired|revoked|incorrect)[\s_-]+(?:api[\s_-]?key|access[\s_-]?token|auth(?:entication)?[\s_-]?token|credentials)\b"
    r"|\bno\s+api[\s_-]?key(?:\s+(?:found|provided|configured|set))?\b"
    r"|\bauthentication[\s_-]?(?:failed|error|required|expired|invalid)\b"
    r"|\bunauthorized\b"
    r"|\boverloaded_error\b"
    r"|\b(?:model|server|service)\s+is\s+(?:currently\s+)?overloaded\b"
    r"|\bmodel\s+unavailable\b"
    r"|\ball\s+accounts\s+are\s+temporarily\s+unavailable\b"
    r"|\buser\s+location\s+is\s+not\s+supported\b"
    r"|\bfailed_precondition\b[^\r\n]{0,120}\b(?:location|region|country|not\s+supported)\b"
    r"|(?:额度|配额|余额|次数)(?:已用尽|已耗尽|不足|超限|已达上限)"
    r"|(?:触发限流|请求过于频繁|超出(?:调用|速率|配额|额度)限制|认证失败|无效的?\s*API\s*Key)"
    r")"
)
_HTTP_REASON_OR_QUOTA_PAT = rf"(?:{_QUOTA_PHRASE_PAT}|\bforbidden\b)"
_JSON_QUOTA_CODE_PAT = (
    r'"(?:status(?:_?code)?|http_?status|error_?code|code)"\s*:\s*"?(?:401|402|403|429)\b'
)
_ERR_STATUS_CODE_PAT = (
    r'["\']?(?:status(?:[_\s]?code)?|http[_\s]?status|error[_\s]?code|code)["\']?\s*[:=]\s*["\']?(?:401|402|403|429)\b'
)
_LINE_ERR_LEADER = (
    r"^[ \t]*"
    r"(?:\[\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\]]*\][ \t]+)?"
    r"(?:\[(?:ERROR|FATAL|ERR)\][ \t]+|(?:ERROR|FATAL)[ \t]+|[✖✗×!][ \t]+)?"
)

# Strict line-anchored provider/OpenCode/CLI error-event detector.
# Never triggers on normal model prose, Markdown lists, or test summaries mentioning "HTTP 429".
REALTIME_QUOTA_ERR_RE = re.compile(
    r"(?:"
    rf"{_LINE_ERR_LEADER}(?:[A-Za-z_][\w]*\.)*(?:RateLimitError|QuotaExceededError|InsufficientQuotaError|AuthenticationError|OverloadedError|ResourceExhausted)\b(?:\s*[:(\[]|$)"
    rf"|{_LINE_ERR_LEADER}(?:[A-Za-z_][\w]*\.)*(?:Error|APIError|APICallError|_ApiError|ProviderError|PermissionDeniedError|BadRequestError|AI_APICallError|AI_RetryError|fatal)\b(?:\s*\[[^\]]{{1,40}}\])?\s*[:\-]"
    rf"(?:[^\r\n]*(?:{_QUOTA_PHRASE_PAT}|{_ERR_STATUS_CODE_PAT})|\s*(?:HTTP(?:/\d(?:\.\d)?)?\s+)?(?:401|402|403|429)\s*$)"
    rf"|{_LINE_ERR_LEADER}HTTP(?:/\d(?:\.\d)?)?\s+(?:(?:error|status)\s+)?(?:401|402|403|429)\b[^\r\n]*{_HTTP_REASON_OR_QUOTA_PAT}"
    rf"|^[ \t]*![ \t]+retrying\b[^\r\n]*[:\-][^\r\n]*(?:{_QUOTA_PHRASE_PAT}|{_ERR_STATUS_CODE_PAT})"
    rf'|^[ \t]*(?:data:[ \t]*)?\{{(?=[^\r\n]*(?:"error"\s*:\s*(?:\{{|"[^"]+")|"type"\s*:\s*"(?:error|session\.error)"))[^\r\n]*(?:{_QUOTA_PHRASE_PAT}|{_JSON_QUOTA_CODE_PAT})'
    r")",
    re.IGNORECASE | re.MULTILINE,
)
QUOTA_RE = REALTIME_QUOTA_ERR_RE
# Post-failure classifier (only used AFTER a process/worker has already exited with failure)
FAILED_WORKER_QUOTA_RE = re.compile(
    rf"(?:{_QUOTA_PHRASE_PAT}|{_JSON_QUOTA_CODE_PAT}|HTTP(?:/\d(?:\.\d)?)?\s+(?:401|402|403|429)\s+(?:too\s+many\s+requests|unauthorized|payment\s+required|forbidden))",
    re.IGNORECASE,
)

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
UUID_RE = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE)
EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
LONG_PATH_RE = re.compile(
    r"(?:/(?:Users|home|var|tmp|opt|etc|Applications|Library)/[^\s,;'\")]+|[A-Za-z]:\\[^\s,;'\")]+)"
)
SECRET_REDACT_RE = re.compile(
    r"(?:Bearer\s+[A-Za-z0-9._~+/=-]{4,}|"
    + r"(?<![A-Za-z0-9])" + "sk" + r"-[A-Za-z0-9_-]{8,}|"
    + r"(?<![A-Za-z0-9])" + "gh" + r"[pousr]_[A-Za-z0-9_]{12,}|"
    r"AIza[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|"
    r"[\"']?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|"
    r"client[_-]?secret|secret|password|token)[\"']?\s*[:=]\s*"
    r"(?:\"(?:[^\"\\]|\\.)*\"|'(?:[^'\\]|\\.)*'|[^\s,;'\"}]+))",
    re.IGNORECASE,
)
EXTRA_SECRET_RE = re.compile(
    r"(?:" + "AKIA" + r"[0-9A-Z]{16}|" + "xo" + r"x[baprs]-[A-Za-z0-9-]{8,}|Basic\s+[A-Za-z0-9+/=]{8,})"
)

LOG_DETAIL_ENUM: dict[str, str] = {
    "ok": "ok",
    "running": "running",
    "quota": "quota_or_auth",
    "stall": "stall_timeout",
    "timeout": "timeout",
    "quota_preflight": "quota_preflight",
    "privacy_blocked": "privacy_blocked",
    "deploy_no_auto_retry": "deploy_no_auto_retry",
    "round_limit_exceeded": "round_limit_exceeded",
    "ledger_lock_failed": "ledger_lock_failed",
    "launch_ambiguous": "launch_ambiguous",
    "error": "exit_error",
    "opencode_missing": "not_found",
    "hermes_missing": "not_found",
    "orca_missing": "not_found",
    "start_failed": "launch_error",
    "start_timeout": "launch_timeout",
    "start_ambiguous": "launch_ambiguous",
    "start_unconfirmed_stop": "unconfirmed_stop",
    "timeout_unconfirmed_stop": "unconfirmed_stop",
    "stall_unconfirmed_stop": "unconfirmed_stop",
    "quota_unconfirmed_stop": "unconfirmed_stop",
    "unconfirmed_stop": "unconfirmed_stop",
    "worker_stop_unverified": "unconfirmed_stop",
    "no_target": "launch_error",
    "unisolated_opencode": "skipped_unisolated",
    "unisolated_hermes": "skipped_unisolated",
    "invalid_workdir": "invalid_workdir",
}
PRE_LAUNCH_FAILURE_KINDS = frozenset({
    "opencode_missing",
    "hermes_missing",
    "orca_missing",
    "no_target",
    "invalid_workdir",
    "start_failed",
    "quota_preflight",
    "privacy_blocked",
    "unisolated_opencode",
    "unisolated_hermes",
})
# In --mode deploy, once any launch command (worker-start / opencode / hermes) has actually been
# invoked, NEVER auto-retry/failover on any ambiguous receipt, start error, timeout, or failure.
DEPLOY_ALLOW_NEXT_KINDS = frozenset({
    "opencode_missing",
    "hermes_missing",
    "orca_missing",
    "no_target",
    "invalid_workdir",
    "quota_preflight",
    "privacy_blocked",
    "unisolated_opencode",
    "unisolated_hermes",
})
PRIVACY_THIRD_PARTY_PROVIDERS = frozenset({"workbuddy", "sub2api"})
PRIVACY_THIRD_PARTY_PREFIXES = (
    "opencode/workbuddy/",
    "opencode2/workbuddy/",
    "opencode/sub2api/",
    "opencode2/sub2api/",
    "hermes/workbuddy/",
    "hermes/sub2api/",
)
PRIVACY_OFFICIAL_AGENTS = frozenset({"antigravity", "codex", "claude"})
PRIVACY_OFFICIAL_PREFIXES = (
    "antigravity/",
    "codex/",
    "claude/",
    "opencode/google-gcp/",
    "opencode2/google-gcp/",
    "opencode/google-ai-plan/",
    "opencode2/google-ai-plan/",
)
TASK_ID_RE = re.compile(r"\A[A-Za-z0-9._-]{1,64}\Z")
LEDGER_MAX_ROUNDS = 10
LEDGER_MAX_HISTORY = 20
LEDGER_MAX_RISKS = 20
LEDGER_RISK_MAX_LEN = 100
SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:/-]{1,40}$")

SUCCESS_STATES = {"succeeded", "completed", "done"}
STOPPED_STATES = {"stopped", "cancelled", "canceled"}
EXITED_STATES = SUCCESS_STATES | STOPPED_STATES | {"failed", "error", "errored"}
FAILURE_TERMINAL = {
    "failed",
    "stopped",
    "error",
    "errored",
    "cancelled",
    "canceled",
    "timed_out",
    "timeout",
    "blocked",
}
LIVE_LIVENESS = {"live", "running", "alive", "active", "starting"}
EXITED_LIVENESS = {"exited", "stopped", "dead", "closed"}


def _orca_bin() -> str:
    cand = os.environ.get("ORCA_CLI_COMMAND", "").strip()
    if cand:
        return shutil.which(cand) or cand
    found = shutil.which("orca")
    if found:
        return found
    mac = "/Applications/Orca.app/Contents/Resources/bin/orca"
    if os.path.exists(mac):
        return mac
    return "orca"


def _opencode_bin() -> str:
    cand = os.environ.get("OPENCODE_CLI_COMMAND", "").strip()
    if cand:
        found = shutil.which(cand) or (cand if os.path.exists(cand) else None)
        if found:
            return found
        return cand
    for name in ("opencode", "opencode2"):
        found = shutil.which(name)
        if found:
            return found
    nvm_base = HOME / ".nvm" / "versions" / "node"
    if nvm_base.is_dir():
        def _ver_key(p: Path) -> tuple[int, ...]:
            nums = re.findall(r"\d+", p.name)
            return tuple(int(n) for n in nums) if nums else (0,)

        for node_dir in sorted(nvm_base.iterdir(), key=_ver_key, reverse=True):
            for name in ("opencode", "opencode2"):
                bin_path = node_dir / "bin" / name
                if bin_path.is_file() and os.access(bin_path, os.X_OK):
                    return str(bin_path)
    for fallback in (
        str(HOME / ".local" / "bin" / "opencode"),
        "/opt/homebrew/bin/opencode",
        "/usr/local/bin/opencode",
        "/opt/homebrew/bin/opencode2",
        "/usr/local/bin/opencode2",
    ):
        if os.path.isfile(fallback) and os.access(fallback, os.X_OK):
            return fallback
    return "opencode"


def _redact_detail(text: str) -> str:
    cleaned = ANSI_RE.sub("", text)
    cleaned = SECRET_REDACT_RE.sub("[REDACTED]", cleaned)
    cleaned = EMAIL_RE.sub("[EMAIL]", cleaned)
    cleaned = UUID_RE.sub("[UUID]", cleaned)
    cleaned = LONG_PATH_RE.sub("[PATH]", cleaned)
    return cleaned


def _extract_safe_http_code(text: object) -> str | None:
    if not isinstance(text, str) or not text:
        return None
    m = HTTP_QUOTA_CODE_RE.search(text)
    if not m:
        return None
    for grp in m.groups():
        if grp in ("401", "402", "403", "429"):
            return grp
    return None


def _sanitize_log_detail(
    detail: object,
    kind: str | None = None,
    *,
    exit_code: object = None,
    http_code: object = None,
    max_len: int = 80,
) -> str:
    """Return a fixed safe enum (+ optional short numeric code); never logs raw subprocess text."""
    base = LOG_DETAIL_ENUM.get(kind or "", "unknown_error")
    if base == "quota_or_auth":
        code = (
            str(http_code)
            if str(http_code) in ("401", "402", "403", "429")
            else _extract_safe_http_code(detail)
        )
        if code:
            return f"quota_or_auth http={code}"
        return "quota_or_auth"
    if base in ("exit_error", "unknown_error") and isinstance(exit_code, int) and not isinstance(exit_code, bool):
        return f"{base} exit={exit_code}"
    return base[:max_len]


def _sanitize_log_entry(entry: dict) -> dict:
    safe_attempts: list[dict] = []
    for raw in entry.get("attempts") or []:
        if not isinstance(raw, dict):
            continue
        raw_kind = str(raw.get("kind") or "")
        kind = raw_kind if raw_kind in LOG_DETAIL_ENUM else "unknown_error"
        exit_code = raw.get("exitCode")
        safe_exit = exit_code if isinstance(exit_code, int) and not isinstance(exit_code, bool) else None
        safe_attempt: dict = {
            "index": raw.get("index"),
            "model": _redact_detail(str(raw.get("model") or "")),
            "kind": kind,
        }
        if "ok" in raw:
            safe_attempt["ok"] = bool(raw.get("ok"))
        if raw.get("status") == "skipped":
            safe_attempt["status"] = "skipped"
        if "terminated" in raw:
            safe_attempt["terminated"] = bool(raw.get("terminated"))
        if "abortFailover" in raw:
            safe_attempt["abortFailover"] = bool(raw.get("abortFailover"))
        if safe_exit is not None:
            safe_attempt["exitCode"] = safe_exit
        raw_state = raw.get("state")
        if isinstance(raw_state, str) and SAFE_TOKEN_RE.match(raw_state):
            safe_attempt["state"] = raw_state
        if raw.get("elapsed") is not None:
            safe_attempt["elapsed"] = raw.get("elapsed")
        if raw.get("dispatchId"):
            safe_attempt["dispatchId"] = _redact_detail(str(raw.get("dispatchId")))
        safe_attempt["detail"] = _sanitize_log_detail(
            raw.get("detail"),
            raw_kind,
            exit_code=safe_exit,
            http_code=raw.get("httpCode"),
            max_len=80,
        )
        safe_attempts.append(safe_attempt)

    used_model = entry.get("usedModel")
    dispatch_id = entry.get("dispatchId")
    out: dict = {
        "stage": entry.get("stage"),
        "ok": bool(entry.get("ok")),
        "usedModel": _redact_detail(str(used_model)) if used_model else None,
        "dispatchId": _redact_detail(str(dispatch_id)) if dispatch_id else None,
        "attempts": safe_attempts,
    }
    if entry.get("failoverAborted"):
        out["failoverAborted"] = True
    return out


ORCA = _orca_bin()


def _log(entry: dict) -> None:
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        safe_entry = _sanitize_log_entry(entry)
        fd = os.open(LOG_PATH, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            with os.fdopen(fd, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"ts": time.time(), **safe_entry}, ensure_ascii=False) + "\n")
        except Exception:
            raise
    except OSError:
        pass


def _write_run(run: dict) -> None:
    """Publish this run's live status for the Model Router Live Monitor (best effort, atomic)."""
    try:
        RUNS_DIR.mkdir(parents=True, exist_ok=True)
        run["updatedAt"] = int(time.time() * 1000)
        path = RUNS_DIR / f"{run['runId']}.json"
        tmp = RUNS_DIR / f".{run['runId']}.{os.getpid()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(run, ensure_ascii=False))
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        os.replace(tmp, path)
    except OSError:
        pass


def _prune_runs() -> None:
    cutoff = time.time() - 86400
    try:
        for p in RUNS_DIR.glob("*.json"):
            if p.name.startswith("ledger-"):
                continue
            if p.stat().st_mtime < cutoff:
                p.unlink(missing_ok=True)
    except OSError:
        pass


def _attempt_actually_ran(outcome: dict) -> bool:
    """True if the target process/worker actually started or launch receipt is ambiguous."""
    if outcome.get("launchAmbiguous"):
        return True
    kind = str(outcome.get("kind") or "")
    return kind not in PRE_LAUNCH_FAILURE_KINDS


def _deploy_forbids_retry(outcome: dict) -> bool:
    """True when --mode deploy must NOT auto-retry/failover after a non-ok outcome."""
    if outcome.get("ok"):
        return False
    if outcome.get("launchAmbiguous"):
        return True
    kind = str(outcome.get("kind") or "")
    return kind not in DEPLOY_ALLOW_NEXT_KINDS


def _privacy_block(target: dict, privacy: str) -> str | None:
    """Return 'privacy_blocked' when privacy=='secret' forbids a non-official/relay target."""
    if privacy != "secret":
        return None
    model_low = str(target.get("model") or "").strip().lower()
    provider_low = str(target.get("provider") or "").strip().lower()
    agent_low = str(target.get("agent") or "").strip().lower()
    if provider_low in PRIVACY_THIRD_PARTY_PROVIDERS or model_low.startswith(PRIVACY_THIRD_PARTY_PREFIXES):
        return "privacy_blocked"
    if model_low.startswith(PRIVACY_OFFICIAL_PREFIXES):
        return None
    if agent_low in PRIVACY_OFFICIAL_AGENTS and not provider_low:
        return None
    return "privacy_blocked"


def _validate_task_id(raw: str) -> str | None:
    """Validate task ledger slug strictly against [A-Za-z0-9._-]{1,64} with traversal guard."""
    if not isinstance(raw, str):
        return None
    if not TASK_ID_RE.fullmatch(raw):
        return None
    if ".." in raw or raw in (".", ".."):
        return None
    return raw


def _ledger_path(safe_task_id: str) -> Path:
    """Resolve ledger file strictly inside RUNS_DIR (never allows path traversal or symlink escape)."""
    base = RUNS_DIR.resolve()
    cand = RUNS_DIR / f"ledger-{safe_task_id}.json"
    if cand.is_symlink():
        raise ValueError("ledger path must not be a symlink")
    resolved = cand.resolve()
    if resolved.parent != base:
        raise ValueError("ledger path escaped runs directory")
    return cand


def _ledger_lock_path(safe_task_id: str) -> Path:
    """Resolve sibling per-task lock file strictly inside RUNS_DIR (no symlink/traversal)."""
    base = RUNS_DIR.resolve()
    cand = RUNS_DIR / f".ledger-{safe_task_id}.lock"
    if cand.is_symlink():
        raise ValueError("ledger lock path must not be a symlink")
    resolved = cand.resolve()
    if resolved.parent != base:
        raise ValueError("ledger lock path escaped runs directory")
    return cand


@contextlib.contextmanager
def _ledger_lock(safe_task_id: str):
    """Acquire an exclusive cross-process per-task file lock (chmod 600, O_NOFOLLOW)."""
    if fcntl is None:
        raise OSError("fcntl locking unavailable on this platform")
    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    lock_path = _ledger_lock_path(safe_task_id)
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(lock_path), flags, 0o600)
    try:
        os.fchmod(fd, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield lock_path
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
    finally:
        os.close(fd)


def _sanitize_risk_text(text: str) -> str:
    """Redact secrets/PII/paths, normalize whitespace, and truncate to <= 100 chars."""
    cleaned = _redact_detail(str(text or ""))
    cleaned = EXTRA_SECRET_RE.sub("[REDACTED]", cleaned)
    cleaned = LONG_PATH_RE.sub("[PATH]", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > LEDGER_RISK_MAX_LEN:
        cleaned = cleaned[:LEDGER_RISK_MAX_LEN].rstrip()
    return cleaned


def _merge_accepted_risks(existing: list[str], additions: list[str]) -> list[str]:
    merged: list[str] = []
    seen: set[str] = set()
    for item in [*existing, *additions]:
        safe = _sanitize_risk_text(item)
        if not safe or safe in seen:
            continue
        seen.add(safe)
        merged.append(safe)
    return merged[-LEDGER_MAX_RISKS:]


def _load_ledger(safe_task_id: str) -> tuple[dict, bool]:
    """Load existing task ledger read-only; returns (ledger_dict, exists)."""
    path = _ledger_path(safe_task_id)
    if not path.exists():
        return (
            {
                "taskId": safe_task_id,
                "stage": None,
                "round": 0,
                "history": [],
                "acceptedRisks": [],
            },
            False,
        )
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("ledger root must be a JSON object")
    raw_round = raw.get("round", 0)
    if isinstance(raw_round, bool) or not isinstance(raw_round, int) or raw_round < 0:
        raise ValueError("ledger round must be a non-negative integer")
    raw_history = raw.get("history")
    history = [h for h in raw_history if isinstance(h, dict)][-LEDGER_MAX_HISTORY:] if isinstance(raw_history, list) else []
    raw_risks = raw.get("acceptedRisks")
    risks = _merge_accepted_risks([str(r) for r in raw_risks if isinstance(r, str)], []) if isinstance(raw_risks, list) else []
    return (
        {
            "taskId": safe_task_id,
            "stage": raw.get("stage"),
            "round": raw_round,
            "history": history,
            "acceptedRisks": risks,
        },
        True,
    )


def _save_ledger(safe_task_id: str, ledger: dict) -> Path:
    """Atomically write task ledger JSON with strict 0o600 permissions."""
    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    path = _ledger_path(safe_task_id)
    tmp = RUNS_DIR / f".ledger-{safe_task_id}.{os.getpid()}.{os.urandom(4).hex()}.tmp"
    payload = {
        "taskId": safe_task_id,
        "stage": ledger.get("stage"),
        "round": int(ledger.get("round", 0)),
        "history": list(ledger.get("history") or [])[-LEDGER_MAX_HISTORY:],
        "acceptedRisks": list(ledger.get("acceptedRisks") or [])[-LEDGER_MAX_RISKS:],
    }
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path


def _reserve_ledger_round(
    safe_task_id: str, stage: str, accept_risks: list[str]
) -> tuple[bool, dict, str | None]:
    """Atomically enforce 10-round hard cap and persist a reservation under per-task flock.

    Returns (allowed, ledger_snapshot, reservation_id). Raises on lock/IO/parse errors (fail closed).
    """
    with _ledger_lock(safe_task_id):
        cur_ledger, _ = _load_ledger(safe_task_id)
        if cur_ledger["round"] >= LEDGER_MAX_ROUNDS:
            return False, cur_ledger, None
        new_round = cur_ledger["round"] + 1
        res_id = f"res-{new_round}-{os.urandom(6).hex()}"
        reserved_entry = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "stage": stage,
            "round": new_round,
            "model": None,
            "ok": False,
            "status": "running",
            "detail": "running",
            "reservationId": res_id,
        }
        updated_risks = _merge_accepted_risks(cur_ledger["acceptedRisks"], accept_risks)
        reserved_ledger = {
            "taskId": safe_task_id,
            "stage": stage,
            "round": new_round,
            "history": [*cur_ledger["history"], reserved_entry][-LEDGER_MAX_HISTORY:],
            "acceptedRisks": updated_risks,
        }
        _save_ledger(safe_task_id, reserved_ledger)
        return True, reserved_ledger, res_id


def _finalize_ledger_round(
    safe_task_id: str,
    res_id: str,
    round_num: int,
    stage: str,
    chosen: dict | None,
    attempts: list[dict],
    accept_risks: list[str],
) -> dict:
    """Re-acquire lock, re-read latest ledger, merge only this reservation's entry, and persist."""
    final_entry = _ledger_history_entry(stage, round_num, chosen, attempts)
    with _ledger_lock(safe_task_id):
        latest, _ = _load_ledger(safe_task_id)
        history = list(latest["history"])
        replaced = False
        for idx, item in enumerate(history):
            if isinstance(item, dict) and item.get("reservationId") == res_id:
                history[idx] = final_entry
                replaced = True
                break
        if not replaced:
            history.append(final_entry)
        updated_risks = _merge_accepted_risks(latest["acceptedRisks"], accept_risks)
        merged_ledger = {
            "taskId": safe_task_id,
            "stage": stage,
            "round": max(latest["round"], round_num),
            "history": history[-LEDGER_MAX_HISTORY:],
            "acceptedRisks": updated_risks,
        }
        _save_ledger(safe_task_id, merged_ledger)
        return merged_ledger


def _ledger_history_entry(stage: str, round_num: int, chosen: dict | None, attempts: list[dict]) -> dict:
    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    if chosen is not None:
        model_val = LONG_PATH_RE.sub("[PATH]", _redact_detail(str(chosen.get("model") or "")))
        return {
            "at": at,
            "stage": stage,
            "round": round_num,
            "model": model_val or None,
            "ok": True,
            "detail": _sanitize_log_detail(None, "ok"),
        }
    decisive = attempts[-1] if attempts else {}
    for att in reversed(attempts):
        if att.get("status") != "skipped":
            decisive = att
            break
    raw_kind = str(decisive.get("kind") or "")
    exit_code = decisive.get("exitCode")
    safe_exit = exit_code if isinstance(exit_code, int) and not isinstance(exit_code, bool) else None
    raw_model = str(decisive.get("model") or "")
    model_val = LONG_PATH_RE.sub("[PATH]", _redact_detail(raw_model)) if raw_model else None
    return {
        "at": at,
        "stage": stage,
        "round": round_num,
        "model": model_val,
        "ok": False,
        "detail": _sanitize_log_detail(
            decisive.get("detail"),
            raw_kind,
            exit_code=safe_exit,
            http_code=decisive.get("httpCode"),
            max_len=80,
        ),
    }


_LAST_ORCA_JSON_FAILURE = ""


def _terminate_process(proc: subprocess.Popen, *, grace: float = 5.0) -> bool:
    """Terminate a subprocess/process group cleanly (SIGTERM -> wait -> SIGKILL -> wait).

    Returns True ONLY when the child process is confirmed exited (`proc.poll() is not None`).
    """
    if proc.poll() is not None:
        return True
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError, OSError, AttributeError):
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        proc.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError, AttributeError):
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            pass
    for stream in (proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
    return proc.poll() is not None


def _run(cmd: list[str], *, timeout: float, cwd: str | None = None) -> subprocess.CompletedProcess:
    """Run subprocess in its own process group so timeouts terminate the full tree cleanly."""
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=cwd,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _terminate_process(proc, grace=1.5)
        raise subprocess.TimeoutExpired(cmd, timeout, output="", stderr="")
    except BaseException:
        _terminate_process(proc, grace=1.5)
        raise
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _orca_start_timeout(target_timeout: float) -> float:
    env_raw = os.environ.get("STAGE_DISPATCH_START_TIMEOUT", "").strip()
    if env_raw:
        try:
            val = float(env_raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return min(120.0, max(0.05, float(target_timeout)))


def _orca_json(args: list[str], *, timeout: float = 120) -> dict | None:
    global _LAST_ORCA_JSON_FAILURE
    _LAST_ORCA_JSON_FAILURE = ""
    try:
        p = _run([ORCA, *args, "--json"], timeout=timeout)
    except subprocess.TimeoutExpired:
        _LAST_ORCA_JSON_FAILURE = "timeout"
        return None
    except (FileNotFoundError, PermissionError):
        _LAST_ORCA_JSON_FAILURE = "exec_failed"
        return None
    except Exception:
        _LAST_ORCA_JSON_FAILURE = "error"
        return None
    for text in (p.stdout, p.stderr):
        text = (text or "").strip()
        if not text:
            continue
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                _LAST_ORCA_JSON_FAILURE = "ok"
                return parsed
        except Exception:
            # tolerate a leading [orca] log line before the JSON body
            m = re.search(r"\{.*\}", text, re.S)
            if m:
                try:
                    parsed = json.loads(m.group(0))
                    if isinstance(parsed, dict):
                        _LAST_ORCA_JSON_FAILURE = "ok"
                        return parsed
                except Exception:
                    pass
    _LAST_ORCA_JSON_FAILURE = f"unparseable_exit_{p.returncode}"
    return None


def _split_hermes_model(model: str) -> tuple[str, str]:
    """hermes/<provider>/<rest...> -> (provider, model)."""
    parts = model.split("/")
    if len(parts) >= 3 and parts[0] == "hermes":
        return parts[1], "/".join(parts[2:])
    return "", ""


def _split_opencode_model(model: str) -> tuple[str, str]:
    """opencode/<provider>/<rest...> or opencode2/<provider>/<rest...> -> (provider, model)."""
    parts = model.split("/")
    if len(parts) >= 3 and parts[0] in ("opencode", "opencode2"):
        return parts[1], "/".join(parts[2:])
    return "", ""


def _opencode_model_arg(provider: str, model: str, effort: str) -> str:
    base = f"{provider}/{model}" if provider else model
    eff = (effort or "").strip().lower()
    if eff and eff != "default":
        return f"{base}#{eff}"
    return base


def _model_pool(cfg: dict, stage: str) -> list[dict]:
    """Ordered pool entries: model string + effort + dispatch target fields."""
    stages = cfg.get("stages") or {}
    stage_cfg = stages.get(stage) or {}
    pool = list(stage_cfg.get("models") or [])
    targets = ((cfg.get("dispatch") or {}).get(stage) or {}).get("targets") or []
    out: list[dict] = []
    for i, entry in enumerate(pool):
        model_str = str(entry.get("model", "")).strip()
        effort = str(entry.get("effort", "")).strip()
        target = targets[i] if i < len(targets) and isinstance(targets[i], dict) else {}

        # Always trust canonical prefix from stages[stage].models so OpenCode / Hermes / Orca
        # targets are never mis-split even if dispatch.targets is stale or missing.
        if model_str.startswith(("opencode/", "opencode2/")):
            provider, target_model = _split_opencode_model(model_str)
            cli = "opencode" if (provider and target_model) else "custom"
            out.append({
                "index": i + 1,
                "model": model_str,
                "effort": effort,
                "cli": cli,
                "agent": "",
                "provider": provider,
                "targetModel": target_model or model_str,
            })
            continue

        if model_str.startswith("hermes/"):
            provider, target_model = _split_hermes_model(model_str)
            cli = "hermes" if (provider and target_model) else "custom"
            out.append({
                "index": i + 1,
                "model": model_str,
                "effort": effort,
                "cli": cli,
                "agent": "",
                "provider": provider,
                "targetModel": target_model or model_str,
            })
            continue

        if model_str.startswith(("antigravity/", "codex/", "claude/")):
            agent, target_model = model_str.split("/", 1)
            out.append({
                "index": i + 1,
                "model": model_str,
                "effort": effort,
                "cli": "orca",
                "agent": agent,
                "provider": "",
                "targetModel": target_model,
            })
            continue

        target_key = None
        if target.get("cli") == "opencode" and target.get("provider") and target.get("model"):
            target_key = f"opencode/{target.get('provider')}/{target.get('model')}"
        elif target.get("cli") == "hermes" and target.get("provider") and target.get("model"):
            target_key = f"hermes/{target.get('provider')}/{target.get('model')}"
        elif target.get("agent") and target.get("model"):
            target_key = f"{target.get('agent')}/{target.get('model')}"
        matched_target = target if (target_key and target_key == model_str) else {}
        out.append({
            "index": i + 1,
            "model": model_str,
            "effort": effort,
            "cli": matched_target.get("cli") or "custom",
            "agent": matched_target.get("agent", ""),
            "provider": matched_target.get("provider", ""),
            "targetModel": matched_target.get("model", ""),
        })
    return out


def _used_percent(obj: dict) -> float:
    raw = obj.get("usedPercent")
    if raw is None or isinstance(raw, bool):
        return 0.0
    try:
        return float(raw)
    except (TypeError, ValueError):
        return 0.0


ANTIGRAVITY_STALE_MS = 180_000
AGY_STALE_THRESHOLD_MS = ANTIGRAVITY_STALE_MS
CODEX_USAGE_TIMEOUT_SEC = 6.0
CODEX_STALE_MS = 180_000
CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
_AGY_CLAUDE_GPT_TOKENS = ("claude", "opus", "sonnet", "haiku", "gpt")
_AGY_GEMINI_TOKENS = ("gemini", "neon", "carbon", "helium", "hydrogen", "orchestrator")


def _find_agy_bin() -> str | None:
    env_bin = (os.environ.get("AGY_BIN") or "").strip()
    if env_bin:
        return env_bin
    for candidate in (
        os.path.expanduser("~/.local/bin/agy"),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
    ):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return shutil.which("agy")


def _parse_epoch_ms(raw: object) -> float | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        if val != val or val <= 0 or val == float("inf"):
            return None
        return val * 1000.0 if val < 1e11 else val
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            return None
        try:
            val = float(s)
            if val != val or val <= 0 or val == float("inf"):
                return None
            return val * 1000.0 if val < 1e11 else val
        except ValueError:
            pass
        try:
            iso = s[:-1] + "+00:00" if s.endswith("Z") else s
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ms = dt.timestamp() * 1000.0
            return ms if ms > 0 else None
        except ValueError:
            return None
    return None


def _parse_updated_at_ms(raw: object) -> float | None:
    return _parse_epoch_ms(raw)


def _is_codex_stale_or_exhausted(codex_obj: dict | None, now_ms: float | None = None) -> bool:
    if not isinstance(codex_obj, dict):
        return True
    if str(codex_obj.get("status") or "").strip().lower() == "rate_limited":
        return True
    for key in ("session", "weekly", "monthly"):
        w = codex_obj.get(key)
        if isinstance(w, dict) and _used_percent(w) >= 100:
            return True
    updated_at = _parse_epoch_ms(codex_obj.get("updatedAt"))
    if updated_at is None or updated_at <= 0:
        return True
    current_ms = (time.time() * 1000.0) if now_ms is None else now_ms
    return (current_ms - updated_at) > CODEX_STALE_MS


def _parse_codex_wham_usage(raw_text: str, now_ms: float | None = None) -> dict | None:
    text = (raw_text or "").strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
    except Exception:
        return None
    if not isinstance(parsed, dict):
        return None
    rate_limit = parsed.get("rate_limit")
    if not isinstance(rate_limit, dict):
        return None

    def _extract_pct(win: object) -> float | None:
        if not isinstance(win, dict):
            return None
        raw = win.get("used_percent")
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            return None
        val = float(raw)
        if val != val or val in (float("inf"), float("-inf")):
            return None
        return max(0.0, min(100.0, val))

    session_pct = _extract_pct(rate_limit.get("primary_window"))
    weekly_pct = _extract_pct(rate_limit.get("secondary_window"))
    limit_reached = rate_limit.get("limit_reached")
    allowed = rate_limit.get("allowed")

    if (
        session_pct is None
        and weekly_pct is None
        and not isinstance(limit_reached, bool)
        and not isinstance(allowed, bool)
    ):
        return None

    is_limited = (
        limit_reached is True
        or allowed is False
        or (session_pct is not None and session_pct >= 100.0)
        or (weekly_pct is not None and weekly_pct >= 100.0)
    )
    updated_at = int(time.time() * 1000) if now_ms is None else int(now_ms)
    out: dict = {
        "status": "rate_limited" if is_limited else "ok",
        "updatedAt": updated_at,
    }
    if session_pct is not None:
        out["session"] = {"usedPercent": session_pct}
    if weekly_pct is not None:
        out["weekly"] = {"usedPercent": weekly_pct}
    return out


def _fetch_codex_live_limits() -> dict | None:
    if (
        os.environ.get("STAGE_DISPATCH_SKIP_CODEX_LIVE", "").strip() == "1"
        or os.environ.get("ORCA_MODEL_ROUTER_SKIP_CLI", "").strip() == "1"
    ):
        return None
    auth_path = HOME / ".codex" / "auth.json"
    try:
        if auth_path.is_symlink():
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(str(auth_path), flags)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > 262144:
                return None
            with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as fh:
                raw_auth = fh.read(262145)
                fd = -1
        finally:
            if fd >= 0:
                os.close(fd)
        if len(raw_auth.encode("utf-8", errors="ignore")) > 262144:
            return None
        parsed_auth = json.loads(raw_auth)
    except Exception:
        return None

    if not isinstance(parsed_auth, dict):
        return None
    tokens = parsed_auth.get("tokens")
    access_token = ""
    account_id = ""
    if isinstance(tokens, dict):
        raw_tok = tokens.get("access_token")
        if isinstance(raw_tok, str):
            access_token = raw_tok.strip()
        raw_acc = tokens.get("account_id")
        if isinstance(raw_acc, str):
            account_id = raw_acc.strip()
    if not access_token:
        raw_tok = parsed_auth.get("access_token")
        if isinstance(raw_tok, str):
            access_token = raw_tok.strip()
    if not account_id:
        raw_acc = parsed_auth.get("account_id")
        if isinstance(raw_acc, str):
            account_id = raw_acc.strip()
    if not access_token:
        return None

    headers = {
        "Authorization": f"Bearer {access_token}",
        "User-Agent": "codex-cli",
        "Accept": "application/json",
    }
    if account_id:
        headers["ChatGPT-Account-Id"] = account_id

    req = urllib.request.Request(CODEX_USAGE_URL, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=CODEX_USAGE_TIMEOUT_SEC) as resp:
            raw_body = resp.read(262144).decode("utf-8", errors="replace")
    except Exception:
        return None
    return _parse_codex_wham_usage(raw_body)


def _is_rate_limits_stale(rl: dict | None, now_ms: float | None = None) -> bool:
    if not isinstance(rl, dict):
        return True
    updated_at = _parse_updated_at_ms(rl.get("updatedAt"))
    if updated_at is None or updated_at <= 0:
        return True
    current_ms = (time.time() * 1000.0) if now_ms is None else now_ms
    return (current_ms - updated_at) > AGY_STALE_THRESHOLD_MS


def _parse_agy_usage_buckets(stdout: str) -> list[dict]:
    text = (stdout or "").strip()
    if not text:
        return []
    try:
        parsed = json.loads(text)
    except Exception:
        return []
    if not isinstance(parsed, dict) or parsed.get("status") != "SUCCESS":
        return []
    cmd_obj = parsed.get("command")
    data_obj = cmd_obj.get("data") if isinstance(cmd_obj, dict) else None
    groups = data_obj.get("groups") if isinstance(data_obj, dict) else None
    if not isinstance(groups, list):
        return []
    window_minutes_map = {
        "5h": 300,
        "weekly": 10080,
        "monthly": 43200,
    }
    buckets: list[dict] = []
    for grp in groups:
        if not isinstance(grp, dict):
            continue
        group_name = str(grp.get("name") or "").strip()
        raw_buckets = grp.get("buckets")
        if not isinstance(raw_buckets, list):
            continue
        for item in raw_buckets:
            if not isinstance(item, dict):
                continue
            if item.get("disabled") is True:
                continue
            raw_frac = item.get("remaining_fraction")
            if isinstance(raw_frac, bool) or not isinstance(raw_frac, (int, float)):
                continue
            if raw_frac != raw_frac or raw_frac in (float("inf"), float("-inf")):
                continue
            clamped = max(0.0, min(1.0, float(raw_frac)))
            remaining_pct = max(0, min(100, int(clamped * 100.0 + 0.5)))
            used_pct = 100 - remaining_pct
            win_str = str(item.get("window") or "").strip().lower()
            win_name = str(item.get("name") or "").strip()
            buckets.append({
                "group": group_name,
                "name": win_name or group_name,
                "windowName": win_name,
                "windowMinutes": window_minutes_map.get(win_str),
                "usedPercent": used_pct,
                "remainingPercent": remaining_pct,
                "resetTime": item.get("reset_time") if isinstance(item.get("reset_time"), str) else None,
            })
    return buckets


def _fetch_agy_usage_buckets(timeout: float = 8.0) -> list[dict]:
    agy_bin = _find_agy_bin()
    if not agy_bin:
        return []
    try:
        proc = subprocess.run(
            [agy_bin, "usage", "--json"],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=os.environ.copy(),
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    if proc.returncode != 0:
        return []
    return _parse_agy_usage_buckets(proc.stdout)


def _select_antigravity_rate_limits(limits: dict | None) -> tuple[list[dict], dict | None]:
    """Select Antigravity buckets and source rateLimits (top > active > selected > first)."""
    if not isinstance(limits, dict):
        return [], None
    top = limits.get("antigravity")
    if isinstance(top, dict):
        top_buckets = top.get("buckets")
        if isinstance(top_buckets, list):
            valid_top = [b for b in top_buckets if isinstance(b, dict) and b.get("disabled") is not True]
            if valid_top:
                return valid_top, top
    accounts = limits.get("antigravityAccounts")
    if not isinstance(accounts, list) or not accounts:
        return [], top if isinstance(top, dict) else None
    candidates: list[tuple[bool, bool, list[dict], dict]] = []
    for item in accounts:
        if not isinstance(item, dict):
            continue
        rl = item.get("rateLimits")
        if not isinstance(rl, dict):
            continue
        raw_buckets = rl.get("buckets")
        if not isinstance(raw_buckets, list) or not raw_buckets:
            continue
        valid_buckets = [b for b in raw_buckets if isinstance(b, dict) and b.get("disabled") is not True]
        if not valid_buckets:
            continue
        candidates.append((item.get("active") is True, item.get("selected") is True, valid_buckets, rl))
    if not candidates:
        return [], top if isinstance(top, dict) else None
    chosen = next((c for c in candidates if c[0]), None)
    if chosen is None:
        chosen = next((c for c in candidates if c[1]), None)
    if chosen is None:
        chosen = candidates[0]
    return chosen[2], chosen[3]


def _antigravity_buckets(
    limits: dict | None,
    *,
    allow_agy_fallback: bool = True,
    now_ms: float | None = None,
) -> list[dict]:
    """Read Antigravity quota buckets, falling back to managed antigravityAccounts and `agy usage --json`."""
    buckets, source_rl = _select_antigravity_rate_limits(limits)
    if buckets and not _is_rate_limits_stale(source_rl, now_ms=now_ms):
        return buckets
    if allow_agy_fallback:
        agy_buckets = _fetch_agy_usage_buckets()
        if agy_buckets:
            return agy_buckets
    return buckets


def _preflight_block(
    provider_key: str,
    model: str,
    limits: dict | None,
    *,
    allow_agy_fallback: bool = True,
) -> str | None:
    """Return a skip reason when local quota data already proves this model bucket is drained."""
    low = model.lower()
    if provider_key == "antigravity":
        if any(tok in low for tok in _AGY_CLAUDE_GPT_TOKENS):
            want_tokens = ("claude", "gpt")
        elif any(tok in low for tok in _AGY_GEMINI_TOKENS):
            want_tokens = ("gemini",)
        else:
            return None
        buckets = _antigravity_buckets(limits, allow_agy_fallback=allow_agy_fallback)
        if not buckets:
            return None
        for b in buckets:
            if b.get("disabled") is True:
                continue
            label = f"{b.get('name', '')} {b.get('group', '')} {b.get('windowName', '')}".lower()
            if any(tok in label for tok in want_tokens) and _used_percent(b) >= 100:
                return f"antigravity {b.get('name') or label.strip()} 100% used"
        return None
    if not isinstance(limits, dict) or not limits:
        return None
    if provider_key in {"codex", "claude"}:
        provider_limits = limits.get(provider_key)
        if not isinstance(provider_limits, dict):
            return None
        raw_status = str(provider_limits.get("status") or "").strip().lower()
        if (
            raw_status in {"rate_limited", "exhausted"}
            or provider_limits.get("limitReached") is True
            or provider_limits.get("allowed") is False
        ):
            status_label = raw_status or (
                "limit_reached" if provider_limits.get("limitReached") is True else "not_allowed"
            )
            return f"{provider_key} status={status_label}"
        for key in ("session", "weekly", "monthly"):
            w = provider_limits.get(key)
            if isinstance(w, dict) and _used_percent(w) >= 100:
                return f"{provider_key} {key} 100% used"
    return None


def _hermes_last_model(session_id: str | None) -> str | None:
    if not session_id:
        return None
    import sqlite3

    db = HOME / ".hermes" / "state.db"
    if not db.exists():
        return None
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        try:
            row = con.execute("select model from sessions where id = ?", (session_id,)).fetchone()
        finally:
            con.close()
        return row[0] if row else None
    except Exception:
        return None


def _read_provider_config(name: str) -> tuple[str, str]:
    """Read (base_url, key_env) of ``providers.<name>`` from ~/.hermes/config.yaml without PyYAML."""
    cfg = HOME / ".hermes" / "config.yaml"
    base_url = key_env = ""
    try:
        lines = cfg.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return base_url, key_env
    in_providers = in_child = False
    for raw in lines:
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        if indent == 0:
            in_providers = raw.strip() == "providers:"
            in_child = False
            continue
        if not in_providers:
            continue
        if indent == 2:
            in_child = raw.strip().rstrip(":") == name
            continue
        if in_child and indent >= 4:
            s = raw.strip()
            if s.startswith("base_url:"):
                base_url = s.split(":", 1)[1].strip().strip("'\"")
            elif s.startswith("key_env:") or s.startswith("api_key_env:"):
                key_env = s.split(":", 1)[1].strip().strip("'\"")
    return base_url, key_env


def _dotenv_value(name: str) -> str:
    if not name:
        return ""
    envf = HOME / ".hermes" / ".env"
    try:
        for line in envf.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == name:
                return v.strip().strip("'\"").strip()
    except OSError:
        pass
    return os.environ.get(name, "").strip()


def _hermes_env(target: dict) -> dict[str, str]:
    """Build subprocess environment for Hermes, supplying provider credentials via env= instead of CLI argv."""
    env = os.environ.copy()
    provider, _ = _split_hermes_model(target["model"])
    if not provider:
        provider = target.get("provider", "")
    if provider and provider != "custom":
        base_url, key_env = _read_provider_config(provider)
        if base_url and key_env:
            key = _dotenv_value(key_env)
            if key and not env.get(key_env):
                env[key_env] = key
    return env


def _build_hermes_command(
    target: dict,
    spec: str,
    *,
    redact_key: bool = False,
    auto_approve: bool = False,
    readonly: bool = False,
) -> list[str]:
    resolved_spec = os.path.abspath(os.path.expanduser(spec)) if spec and not os.path.isabs(spec) else spec
    provider, model = _split_hermes_model(target["model"])
    if not provider:
        provider, model = target.get("provider", ""), target.get("targetModel", "")
    cmd = ["hermes", "chat", "-Q", "--oneshot"]
    isolated = False
    # Isolate Hermes targets from the user's global fallback_providers chain so stage-dispatch
    # strictly controls failover order within the configured stage pool.
    # Credentials are NEVER passed via --api-key in subprocess argv; they are supplied via env=
    # (or loaded directly by Hermes from ~/.hermes/.env).
    if provider and provider != "custom":
        base_url, key_env = _read_provider_config(provider)
        if base_url:
            key = _dotenv_value(key_env) if key_env else ""
            if key:
                cmd += ["--ignore-user-config"]
                if auto_approve and not readonly:
                    cmd.append("--yolo")
                cmd += [
                    "--provider",
                    "custom",
                    "--base-url",
                    "<redacted>" if redact_key else base_url,
                ]
                isolated = True
        else:
            # Built-in / OAuth Hermes provider (no custom base_url in config.yaml)
            cmd += ["--ignore-user-config"]
            if auto_approve and not readonly:
                cmd.append("--yolo")
            cmd += ["--provider", provider]
            isolated = True
    if not isolated:
        cmd += ["--provider", provider]
    cmd += ["-m", model]
    effort = str(target.get("effort") or "").strip().lower()
    if effort and effort != "default":
        cmd += ["--reasoning", effort]
    cmd += ["--query-file", resolved_spec]
    return cmd


def _opencode_env(opencode_bin: str) -> dict[str, str]:
    """Build subprocess environment for OpenCode, normalizing user proxy env vars if already set."""
    env = os.environ.copy()
    proxy = (
        env.get("HTTPS_PROXY")
        or env.get("HTTP_PROXY")
        or env.get("ALL_PROXY")
        or env.get("https_proxy")
        or env.get("http_proxy")
        or env.get("all_proxy")
        or ""
    ).strip()
    if proxy:
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            if not env.get(k):
                env[k] = proxy
    no_proxy = (env.get("NO_PROXY") or env.get("no_proxy") or "").strip()
    if no_proxy:
        for k in ("NO_PROXY", "no_proxy"):
            if not env.get(k):
                env[k] = no_proxy
    if os.path.sep in opencode_bin:
        bin_dir = os.path.dirname(opencode_bin)
        cur_path = env.get("PATH", "")
        parts = cur_path.split(os.pathsep) if cur_path else []
        if bin_dir and bin_dir not in parts:
            env["PATH"] = f"{bin_dir}{os.pathsep}{cur_path}" if cur_path else bin_dir
    return env


def _build_opencode_command(
    target: dict,
    spec: str,
    *,
    auto_approve: bool = False,
    readonly: bool = False,
) -> list[str]:
    resolved_spec = os.path.abspath(os.path.expanduser(spec)) if spec and not os.path.isabs(spec) else spec
    provider, model = _split_opencode_model(target["model"])
    if not provider:
        provider, model = target.get("provider", ""), target.get("targetModel", "")
    model_arg = _opencode_model_arg(provider, model, str(target.get("effort") or ""))
    cmd = [_opencode_bin(), "run", "--archived"]
    if readonly:
        cmd += ["--agent", "plan"]
    elif auto_approve:
        cmd.append("--auto")
    cmd += ["-m", model_arg, "--file", resolved_spec, OPENCODE_FILE_PROMPT]
    return cmd


def _resolve_spec_file(raw_spec: str) -> tuple[str | None, str | None]:
    """Resolve --spec-file against the caller's cwd and verify it is an existing regular file."""
    raw = (raw_spec or "").strip()
    if not raw:
        return None, "spec file path is empty"
    try:
        resolved = Path(raw).expanduser().resolve(strict=False)
        if not resolved.exists():
            return None, "spec file not found"
        if not resolved.is_file():
            return None, "spec file path is not a regular file"
    except (OSError, RuntimeError):
        return None, "spec file path could not be resolved"
    return str(resolved), None


class _StreamLineBuffer:
    """Line-aligned stream buffer so mid-line slicing never fabricates a false line start."""

    def __init__(self, max_line_len: int = 4096) -> None:
        self.max_line_len = max_line_len
        self.pending = ""
        self.truncated = False

    def feed(self, text: str) -> list[str]:
        if not text:
            return []
        normalized = text.replace("\r\n", "\n").replace("\r", "\n")
        parts = normalized.split("\n")
        candidates: list[str] = []
        if len(parts) == 1:
            if not self.truncated:
                if len(self.pending) + len(parts[0]) > self.max_line_len:
                    self.pending = (self.pending + parts[0])[: self.max_line_len]
                    self.truncated = True
                    candidates.append(self.pending)
                else:
                    self.pending += parts[0]
                    if self.pending:
                        candidates.append(self.pending)
            return candidates

        if not self.truncated:
            first = (self.pending + parts[0])[: self.max_line_len]
            if first:
                candidates.append(first)
        self.pending = ""
        self.truncated = False
        for mid in parts[1:-1]:
            if mid:
                candidates.append(mid[: self.max_line_len])
        last = parts[-1]
        if len(last) > self.max_line_len:
            self.pending = last[: self.max_line_len]
            self.truncated = True
            candidates.append(self.pending)
        else:
            self.pending = last
            if self.pending:
                candidates.append(self.pending)
        return candidates


_REPO_LIST_CACHE: list[dict] | None = None


def _list_orca_repos() -> list[dict]:
    global _REPO_LIST_CACHE
    if _REPO_LIST_CACHE is not None:
        return _REPO_LIST_CACHE
    data = _orca_json(["repo", "list"], timeout=15)
    repos = ((data or {}).get("result") or {}).get("repos") if isinstance(data, dict) else None
    _REPO_LIST_CACHE = [r for r in repos if isinstance(r, dict)] if isinstance(repos, list) else []
    return _REPO_LIST_CACHE


def _resolve_repo_dir(repo: str) -> str | None:
    """Resolve --repo (<dir>, path:<dir>, name:<name>, id:<id>, or Orca repo displayName) to an existing directory."""
    raw = (repo or "").strip()
    if not raw:
        return None
    if raw.startswith("path:"):
        cand = os.path.expanduser(raw[5:].strip())
        return os.path.realpath(cand) if cand and os.path.isdir(cand) else None

    if not raw.startswith(("name:", "id:")):
        cand = os.path.expanduser(raw)
        if os.path.isdir(cand):
            return os.path.realpath(cand)
        # Explicit filesystem path that does not exist must never fall back to repo name lookup
        if raw.startswith(("~", "/", "./", "../")) or os.path.sep in raw:
            return None

    lookup_kind = "any"
    lookup_val = raw
    if raw.startswith("name:"):
        lookup_kind = "name"
        lookup_val = raw[5:].strip()
    elif raw.startswith("id:"):
        lookup_kind = "id"
        lookup_val = raw[3:].strip()
    if not lookup_val:
        return None

    for item in _list_orca_repos():
        r_path = str(item.get("path") or "").strip()
        if not r_path or not os.path.isdir(r_path):
            continue
        r_name = str(item.get("displayName") or "").strip()
        r_id = str(item.get("id") or "").strip()
        if lookup_kind == "name" and r_name == lookup_val:
            return os.path.realpath(r_path)
        if lookup_kind == "id" and r_id == lookup_val:
            return os.path.realpath(r_path)
        if lookup_kind == "any" and (
            r_name == lookup_val or r_id == lookup_val or os.path.basename(r_path) == lookup_val
        ):
            return os.path.realpath(r_path)
    return None


def _resolve_cli_workdir(
    cli: str,
    workdir: str | None,
    repo: str,
    *,
    worktree: str,
    needs_named_worktree: bool,
    readonly_ok: bool = False,
) -> tuple[str | None, str | None, str | None, str | None]:
    """Resolve isolated working directory for non-Orca CLIs (OpenCode / Hermes).

    Priority: explicit --in <dir> > resolved --repo <dir> > explicit --worktree current.
    Returns (resolved_dir, notice, skip_kind, skip_reason).
    """
    label = "OpenCode" if cli == "opencode" else "Hermes"
    unisolated_kind = "unisolated_opencode" if cli == "opencode" else "unisolated_hermes"

    if workdir is not None and str(workdir).strip():
        cand = os.path.expanduser(str(workdir).strip())
        if not os.path.isdir(cand):
            return None, None, "invalid_workdir", "specified --in directory does not exist"
        return os.path.realpath(cand), None, None, None

    if needs_named_worktree:
        if readonly_ok and (repo or "").strip():
            repo_dir = _resolve_repo_dir(repo)
            if repo_dir:
                return (
                    repo_dir,
                    f"{label} read-only review runs directly against --repo without creating a child worktree",
                    None,
                    None,
                )
        return (
            None,
            None,
            unisolated_kind,
            (
                f"{label} cannot auto-create a named child worktree (--name/--base-branch); "
                "skipped to avoid polluting shared workspace (pass --in <worktree-dir> to enable)"
            ),
        )

    if (repo or "").strip():
        repo_dir = _resolve_repo_dir(repo)
        if repo_dir:
            notice = (
                f"{label} cannot create --worktree new-child; bound working directory to --repo "
                "(pass --in <worktree-dir> for an isolated branch)"
                if worktree == "new-child"
                else None
            )
            return repo_dir, notice, None, None
        return (
            None,
            None,
            unisolated_kind,
            (
                f"{label} could not resolve --repo to a local directory without --in; "
                "skipped to avoid inheriting caller cwd (pass --in <dir> or an existing --repo <dir>)"
            ),
        )

    if worktree == "new-child":
        return (
            None,
            None,
            unisolated_kind,
            (
                f"{label} cannot auto-create --worktree new-child without --in or --repo; "
                "skipped to avoid writing to caller cwd (pass --in <dir>, --repo <dir>, or --worktree current)"
            ),
        )

    return os.path.realpath(os.getcwd()), None, None, None


def _run_opencode_target(
    target: dict,
    spec: str,
    timeout: float,
    workdir: str | None,
    *,
    stall_timeout: float = 120.0,
    terminate_grace: float = 5.0,
    auto_approve: bool = False,
    readonly: bool = False,
) -> dict:
    cmd = _build_opencode_command(
        target,
        spec,
        auto_approve=auto_approve and not readonly,
        readonly=readonly,
    )
    if not (shutil.which(cmd[0]) or (os.path.isfile(cmd[0]) and os.access(cmd[0], os.X_OK))):
        return {
            "ok": False,
            "exitCode": None,
            "kind": "opencode_missing",
            "terminated": True,
            "abortFailover": False,
            "detail": "opencode executable not found",
            "elapsed": 0.0,
        }
    if not workdir or not os.path.isdir(workdir):
        return {
            "ok": False,
            "exitCode": None,
            "kind": "invalid_workdir",
            "terminated": True,
            "abortFailover": False,
            "detail": "opencode missing valid isolated working directory",
            "elapsed": 0.0,
        }
    started = time.time()
    started_mono = time.monotonic()
    last_activity = started_mono
    overall_deadline = started_mono + timeout
    max_buf = 512 * 1024
    chunks: list[bytes] = []
    buffered_len = 0

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=workdir,
            env=_opencode_env(cmd[0]),
            start_new_session=True,
        )
    except FileNotFoundError:
        return {
            "ok": False,
            "exitCode": None,
            "kind": "opencode_missing",
            "terminated": True,
            "abortFailover": False,
            "detail": "opencode executable not found",
            "elapsed": round(time.time() - started, 1),
        }
    except OSError as exc:
        return {
            "ok": False,
            "exitCode": None,
            "kind": "start_failed",
            "terminated": True,
            "abortFailover": False,
            "detail": f"opencode failed to start ({exc.__class__.__name__})",
            "elapsed": round(time.time() - started, 1),
        }

    sel = selectors.DefaultSelector()
    if proc.stdout is not None:
        sel.register(proc.stdout, selectors.EVENT_READ, data="stdout")
    if proc.stderr is not None:
        sel.register(proc.stderr, selectors.EVENT_READ, data="stderr")

    quota_abort = False
    matched_quota_line = ""
    stalled = False
    timed_out = False
    terminated = True
    stdout_lines = _StreamLineBuffer()
    stderr_lines = _StreamLineBuffer()
    try:
        while sel.get_map():
            now_mono = time.monotonic()
            rem_total = overall_deadline - now_mono
            if rem_total <= 0:
                timed_out = True
                break
            wait_sec = min(0.5, rem_total)
            if stall_timeout > 0:
                rem_stall = stall_timeout - (now_mono - last_activity)
                if rem_stall <= 0:
                    stalled = True
                    break
                wait_sec = min(wait_sec, rem_stall)

            events = sel.select(timeout=max(0.05, wait_sec))
            for key, _ in events:
                stream = key.fileobj
                data = os.read(stream.fileno(), 8192)
                if not data:
                    sel.unregister(stream)
                    try:
                        stream.close()
                    except OSError:
                        pass
                    continue
                last_activity = time.monotonic()
                chunks.append(data)
                buffered_len += len(data)
                while buffered_len > max_buf and len(chunks) > 1:
                    dropped = chunks.pop(0)
                    buffered_len -= len(dropped)

                text_piece = ANSI_RE.sub("", data.decode("utf-8", errors="replace"))
                buf = stderr_lines if key.data == "stderr" else stdout_lines
                for line in buf.feed(text_piece):
                    if REALTIME_QUOTA_ERR_RE.search(line):
                        quota_abort = True
                        matched_quota_line = line
                        break
                if quota_abort:
                    break
            if quota_abort:
                break

        if quota_abort or stalled or timed_out:
            terminated = _terminate_process(proc, grace=terminate_grace)
        else:
            rem = max(1.0, overall_deadline - time.monotonic())
            try:
                proc.wait(timeout=rem)
            except subprocess.TimeoutExpired:
                timed_out = True
                terminated = _terminate_process(proc, grace=terminate_grace)
    except BaseException:
        _terminate_process(proc, grace=terminate_grace)
        raise
    finally:
        for key in list(sel.get_map().values()):
            try:
                sel.unregister(key.fileobj)
                key.fileobj.close()
            except OSError:
                pass
        sel.close()

    elapsed = round(time.time() - started, 1)
    # Inspect output internally ONLY for quota/HTTP-code classification; never emit verbatim output.
    clean_out = ANSI_RE.sub("", b"".join(chunks).decode("utf-8", errors="replace"))

    if quota_abort:
        http_code = _extract_safe_http_code(matched_quota_line) or _extract_safe_http_code(clean_out)
        if not terminated:
            res: dict = {
                "ok": False,
                "exitCode": None,
                "kind": "quota_unconfirmed_stop",
                "terminated": False,
                "abortFailover": True,
                "detail": (
                    f"opencode hit quota/auth error (http={http_code}) and subprocess termination "
                    "could not be confirmed; aborting failover"
                    if http_code
                    else "opencode hit quota/auth error and subprocess termination could not be confirmed; aborting failover"
                ),
                "elapsed": elapsed,
            }
            if http_code:
                res["httpCode"] = http_code
            return res
        res = {
            "ok": False,
            "exitCode": proc.returncode if proc.returncode is not None else 1,
            "kind": "quota",
            "terminated": True,
            "abortFailover": False,
            "detail": (
                f"opencode aborted on quota/auth (http={http_code}, 0s circuit breaker)"
                if http_code
                else "opencode aborted on quota/auth (0s circuit breaker)"
            ),
            "elapsed": elapsed,
        }
        if http_code:
            res["httpCode"] = http_code
        return res

    if stalled:
        if not terminated:
            return {
                "ok": False,
                "exitCode": None,
                "kind": "stall_unconfirmed_stop",
                "terminated": False,
                "abortFailover": True,
                "detail": (
                    f"opencode stalled after {int(stall_timeout)}s and subprocess termination "
                    "could not be confirmed; aborting failover"
                ),
                "elapsed": elapsed,
            }
        return {
            "ok": False,
            "exitCode": None,
            "kind": "stall",
            "terminated": True,
            "abortFailover": False,
            "detail": f"opencode stalled after {int(stall_timeout)}s without output (subprocess terminated)",
            "elapsed": elapsed,
        }

    if timed_out:
        if not terminated:
            return {
                "ok": False,
                "exitCode": None,
                "kind": "timeout_unconfirmed_stop",
                "terminated": False,
                "abortFailover": True,
                "detail": (
                    f"opencode timed out after {int(timeout)}s and subprocess termination "
                    "could not be confirmed; aborting failover"
                ),
                "elapsed": elapsed,
            }
        return {
            "ok": False,
            "exitCode": None,
            "kind": "timeout",
            "terminated": True,
            "abortFailover": False,
            "detail": f"opencode timed out after {int(timeout)}s (subprocess terminated)",
            "elapsed": elapsed,
        }

    rc = proc.returncode if proc.returncode is not None else 1
    is_quota_exit = rc != 0 and bool(FAILED_WORKER_QUOTA_RE.search(clean_out))
    kind = "ok" if rc == 0 else ("quota" if is_quota_exit else "error")
    http_code = _extract_safe_http_code(clean_out) if is_quota_exit else None
    if rc == 0:
        detail = "opencode exited 0"
    elif http_code:
        detail = f"opencode exited {rc} (reason={kind}, http={http_code})"
    else:
        detail = f"opencode exited {rc} (reason={kind})"
    res = {
        "ok": rc == 0,
        "exitCode": rc,
        "kind": kind,
        "terminated": True,
        "abortFailover": False,
        "detail": detail,
        "elapsed": elapsed,
    }
    if http_code:
        res["httpCode"] = http_code
    return res


def _run_hermes_process(
    cmd: list[str],
    *,
    timeout: float,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    terminate_grace: float = 5.0,
) -> tuple[int | None, str, str, bool, bool]:
    """Run Hermes subprocess with guaranteed process-group terminate/kill + wait on timeout.

    Returns (returncode, stdout, stderr, timed_out, terminated).
    """
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=cwd,
        env=env,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
        return proc.returncode, stdout or "", stderr or "", False, True
    except subprocess.TimeoutExpired:
        terminated = _terminate_process(proc, grace=terminate_grace)
        return None, "", "", True, terminated
    except BaseException:
        _terminate_process(proc, grace=terminate_grace)
        raise


def _run_hermes_target(
    target: dict,
    spec: str,
    timeout: float,
    workdir: str | None,
    *,
    terminate_grace: float = 5.0,
    auto_approve: bool = False,
    readonly: bool = False,
) -> dict:
    _, model = _split_hermes_model(target["model"])
    if not model:
        model = target.get("targetModel", "")
    cmd = _build_hermes_command(
        target,
        spec,
        redact_key=False,
        auto_approve=auto_approve and not readonly,
        readonly=readonly,
    )
    started = time.time()
    try:
        returncode, stdout, stderr, timed_out, terminated = _run_hermes_process(
            cmd,
            timeout=timeout,
            cwd=workdir,
            env=_hermes_env(target),
            terminate_grace=terminate_grace,
        )
    except FileNotFoundError:
        return {
            "ok": False,
            "exitCode": None,
            "kind": "hermes_missing",
            "terminated": True,
            "abortFailover": False,
            "detail": "hermes executable not found",
            "elapsed": round(time.time() - started, 1),
        }
    except OSError as exc:
        return {
            "ok": False,
            "exitCode": None,
            "kind": "start_failed",
            "terminated": True,
            "abortFailover": False,
            "detail": f"hermes failed to start ({exc.__class__.__name__})",
            "elapsed": round(time.time() - started, 1),
        }
    if timed_out:
        if not terminated:
            return {
                "ok": False,
                "exitCode": None,
                "kind": "timeout_unconfirmed_stop",
                "terminated": False,
                "abortFailover": True,
                "detail": (
                    f"hermes timed out after {int(timeout)}s and subprocess termination "
                    "could not be confirmed; aborting failover"
                ),
                "elapsed": round(time.time() - started, 1),
            }
        return {
            "ok": False,
            "exitCode": None,
            "kind": "timeout",
            "terminated": True,
            "abortFailover": False,
            "detail": f"hermes timed out after {int(timeout)}s (subprocess terminated)",
            "elapsed": round(time.time() - started, 1),
        }
    out = ANSI_RE.sub("", stdout + ("\n" + stderr if stderr else ""))
    sid_m = re.search(r"session_id:\s*(local-[0-9a-f]+)", out)
    sid = sid_m.group(1) if sid_m else None
    actual = _hermes_last_model(sid)
    is_quota = returncode != 0 and bool(FAILED_WORKER_QUOTA_RE.search(out))
    kind = "ok" if returncode == 0 else ("quota" if is_quota else "error")
    http_code = _extract_safe_http_code(out) if is_quota else None
    # Never emit verbatim stdout/stderr tail or model/prompt content; report safe classified summary only.
    if returncode == 0:
        detail = f"hermes exited 0 (session={sid})" if sid else "hermes exited 0"
    elif http_code:
        detail = f"hermes exited {returncode} (reason={kind}, http={http_code})"
    else:
        detail = f"hermes exited {returncode} (reason={kind})"
    result: dict = {
        "ok": returncode == 0,
        "exitCode": returncode,
        "kind": kind,
        "terminated": True,
        "abortFailover": False,
        "detail": detail,
        "sessionId": sid,
        "actualModel": actual,
        "elapsed": round(time.time() - started, 1),
    }
    if http_code:
        result["httpCode"] = http_code
    if returncode == 0 and actual and actual != model:
        result["internalFallback"] = actual
    return result


def _idle_seconds(text: str) -> float:
    """Parse Orca's relative lastActivity like '45s ago' / '6m ago' / '1h ago' / 'just now'."""
    s = (text or "").strip().lower()
    if not s or s == "just now":
        return 0.0
    m = re.match(r"^(\d+(?:\.\d+)?)\s*([smhd])\s+ago$", s)
    if not m:
        return 0.0
    mult = {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]
    return float(m.group(1)) * mult


def _last_assistant_finished(dispatch_id: str) -> bool:
    """True when the worker transcript ends with an assistant text answer (no pending tool call)."""
    data = _orca_json(["orchestration", "worker-read", "--dispatch", dispatch_id, "--limit", "12"], timeout=60)
    msgs = (((data or {}).get("result") or {}).get("transcript") or {}).get("messages") or []
    if not msgs:
        return False
    last = msgs[-1]
    if last.get("role") != "assistant":
        return False
    return any(
        b.get("type") == "text" and str(b.get("text") or "").strip()
        for b in (last.get("blocks") or [])
    )


def _worker_snippet(dispatch_id: str) -> str:
    data = _orca_json(["orchestration", "worker-read", "--dispatch", dispatch_id, "--limit", "60"], timeout=60)
    if not data:
        return ""
    text = json.dumps(data.get("result", data), ensure_ascii=False)
    return text[:1200]


def _check_orca_worker_escalation(dispatch_id: str) -> tuple[bool, str]:
    """Check Orca orchestration inbox for terminal failure escalations matching dispatch_id.

    Returns (True, redacted_summary) when a definite failure escalation is found so callers
    can fail over immediately instead of waiting for the full worker timeout. Fails open
    (False, "") if the inbox command is unavailable or returns unexpected JSON.
    """
    did = str(dispatch_id or "").strip()
    if not did:
        return False, ""
    data = _orca_json(["orchestration", "inbox", "--limit", "30"], timeout=15)
    if not isinstance(data, dict) or not data.get("ok"):
        return False, ""
    res = data.get("result")
    messages = res.get("messages") if isinstance(res, dict) else None
    if not isinstance(messages, list):
        return False, ""
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        if str(msg.get("type") or "").strip().lower() != "escalation":
            continue
        payload = msg.get("payload")
        if not isinstance(payload, dict):
            continue
        if str(payload.get("dispatchId") or "").strip() != did:
            continue
        subject = str(msg.get("subject") or "").strip()
        body = str(msg.get("body") or "").strip()
        raw_err = payload.get("error")
        if isinstance(raw_err, dict):
            err_text = str(raw_err.get("message") or json.dumps(raw_err, ensure_ascii=False)).strip()
        elif raw_err is None:
            err_text = ""
        else:
            err_text = str(raw_err).strip()
        turn_outcome = str(payload.get("turnOutcome") or "").strip().lower()
        subj_low = subject.lower()
        combined_low = f"{subject} {body}".lower()
        is_terminal_escalation = (
            turn_outcome == "failure"
            or bool(err_text)
            or "usage limit" in combined_low
            or "stopped on an error" in subj_low
        )
        if not is_terminal_escalation:
            continue
        parts = [p for p in (subject, err_text or body) if p]
        raw_summary = " | ".join(parts) if parts else "worker escalation failure"
        redacted = EXTRA_SECRET_RE.sub("[REDACTED]", _redact_detail(raw_summary))
        if len(redacted) > 500:
            redacted = redacted[:500].rstrip()
        return True, redacted
    return False, ""


_AGY_LEVEL_SUFFIX_RE = re.compile(r"^(.+)[-:](none|minimal|low|medium|high|xhigh|max)$", re.IGNORECASE)
_AGY_STATIC_EFFORTS = {"low", "medium", "high"}
_AGY_COMPOSITE_EFFORTS = {"none", "minimal", "xhigh", "max"}


def _normalize_antigravity_launch(agent: str, model: str, effort: str) -> tuple[str, str]:
    """Map Antigravity efforts outside Orca's static {low,medium,high} table to composite model IDs.

    Orca's static worker-start preflight only accepts `--effort` in {low, medium, high}, whereas
    passing the official composite ID (e.g. `<model>-xhigh`) with no `--effort` is normalized
    cleanly by Orca's live ACP model catalog.
    """
    eff = (effort or "").strip().lower()
    if agent != "antigravity":
        return model, "" if eff == "default" else effort
    if not eff or eff == "default":
        return model, ""
    m = _AGY_LEVEL_SUFFIX_RE.match(model)
    family = m.group(1) if m else model
    existing = m.group(2).lower() if m else None
    if eff in _AGY_COMPOSITE_EFFORTS:
        if existing == eff:
            return model, ""
        return f"{family}-{eff}", ""
    if eff in _AGY_STATIC_EFFORTS:
        if existing == eff:
            return model, ""
        return family, eff
    return model, effort


def _order_pool(pool: list[dict], slot: int) -> list[dict]:
    """Return pool ordered starting at 1-based `slot` (when > 0), then remaining entries in order."""
    if slot <= 0:
        return list(pool)
    idx = slot - 1
    return [pool[idx], *pool[:idx], *pool[idx + 1 :]]


def _build_orca_command(
    target: dict,
    spec: str,
    repo: str,
    worktree: str,
    *,
    name: str = "",
    base_branch: str = "",
    task_title: str = "",
) -> list[str]:
    agent = target.get("agent", "")
    model = target.get("targetModel") or target["model"].split("/", 1)[-1]
    model, effort = _normalize_antigravity_launch(agent, model, str(target.get("effort") or ""))
    cmd = [
        ORCA,
        "orchestration",
        "worker-start",
        "--environment",
        "local",
        "--agent",
        agent,
        "--model",
        model,
    ]
    if effort:
        cmd += ["--effort", effort]
    if worktree == "new-child":
        if repo:
            cmd += ["--repo", repo]
        cmd += ["--worktree", "new-child"]
        if name:
            cmd += ["--name", name]
        if base_branch:
            cmd += ["--base-branch", base_branch]
    else:
        cmd += ["--worktree", worktree or "current"]
    title = task_title.strip() if task_title else f"stage-dispatch {agent}/{model}"
    resolved_spec = os.path.abspath(os.path.expanduser(spec)) if spec and not os.path.isabs(spec) else spec
    cmd += ["--spec-file", resolved_spec, "--task-title", title]
    return cmd


def _is_orca_worker_confirmed_stopped(
    show_payload: dict | None,
    *,
    stop_ok: bool = True,
    stop_unknown: bool = False,
) -> tuple[bool, str, str, str]:
    """Return (confirmed_stopped, state, liveness, terminal_state) from a worker-show payload."""
    if not isinstance(show_payload, dict) or not show_payload.get("ok"):
        return False, "", "", ""
    r = show_payload.get("result")
    if not isinstance(r, dict):
        return False, "", "", ""
    state = str(r.get("state") or "").strip().lower()
    liveness = str(r.get("liveness") or "").strip().lower()
    terminal_state = str(r.get("terminalState") or "").strip().lower()
    if liveness in LIVE_LIVENESS:
        return False, state, liveness, terminal_state
    if liveness in EXITED_LIVENESS:
        return True, state, liveness, terminal_state
    if not liveness and terminal_state in EXITED_LIVENESS:
        return True, state, liveness, terminal_state
    if not liveness and not terminal_state and state in EXITED_STATES and stop_ok and not stop_unknown:
        return True, state, liveness, terminal_state
    return False, state, liveness, terminal_state


def _stop_and_confirm_orca_worker(
    dispatch_id: str,
    *,
    confirm_timeout: float = 15.0,
    poll: float = 1.0,
) -> tuple[bool, str]:
    """Stop an Orca worker and poll worker-show until termination is confirmed.

    Returns (confirmed_stopped, safe_note). If False, callers MUST NOT start a
    fallback model in the same workspace (prevents concurrent dual-write corruption).
    """
    stop_resp = _orca_json(["orchestration", "worker-stop", "--dispatch", dispatch_id], timeout=60)
    stop_ok = isinstance(stop_resp, dict) and bool(stop_resp.get("ok"))
    stop_raw = json.dumps(stop_resp, ensure_ascii=False).lower() if isinstance(stop_resp, dict) else ""
    stop_unknown = "stop_unknown" in stop_raw

    wait_budget = max(0.0, float(confirm_timeout))
    poll_interval = max(0.05, min(1.0, float(poll)))
    deadline = time.monotonic() + wait_budget
    last_state = ""
    last_liveness = ""
    last_terminal_state = ""
    ever_queried = False

    while True:
        show = _orca_json(["orchestration", "worker-show", "--dispatch", dispatch_id], timeout=30)
        if isinstance(show, dict) and show.get("ok"):
            ever_queried = True
        confirmed, state, liveness, terminal_state = _is_orca_worker_confirmed_stopped(
            show,
            stop_ok=stop_ok,
            stop_unknown=stop_unknown,
        )
        if state:
            last_state = state
        if liveness:
            last_liveness = liveness
        if terminal_state:
            last_terminal_state = terminal_state
        if confirmed:
            return (
                True,
                f"confirmed stopped (state={last_state or 'unknown'}, liveness={last_liveness or last_terminal_state or 'unknown'})",
            )
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(poll_interval, remaining))

    if not ever_queried:
        reason = "worker-show unavailable"
    elif stop_unknown:
        reason = f"worker-stop returned stop_unknown (liveness={last_liveness or 'unknown'}, state={last_state or 'unknown'})"
    else:
        reason = (
            f"worker-stop ok={stop_ok}, last_state={last_state or 'unknown'}, "
            f"liveness={last_liveness or 'unknown'}, terminalState={last_terminal_state or 'unknown'}"
        )
    return (
        False,
        f"termination unconfirmed after {int(confirm_timeout)}s ({reason})",
    )


def _run_orca_target(
    target: dict,
    spec: str,
    repo: str,
    worktree: str,
    poll: float,
    timeout: float,
    idle_done: float = 90,
    on_dispatch=None,
    *,
    name: str = "",
    base_branch: str = "",
    task_title: str = "",
    stop_timeout: float = 15.0,
    stop_confirm_timeout: float | None = None,
    start_timeout: float | None = None,
    mode: str = "write",
) -> dict:
    global _LAST_ORCA_JSON_FAILURE
    effective_stop_timeout = stop_timeout if stop_confirm_timeout is None else stop_confirm_timeout
    effective_start_timeout = _orca_start_timeout(timeout) if start_timeout is None else start_timeout
    cmd = _build_orca_command(
        target,
        spec,
        repo,
        worktree,
        name=name,
        base_branch=base_branch,
        task_title=task_title,
    )
    started = time.time()
    _LAST_ORCA_JSON_FAILURE = ""
    data = _orca_json(cmd[1:], timeout=effective_start_timeout)  # _orca_json appends --json
    launch_failure = _LAST_ORCA_JSON_FAILURE
    res = (data or {}).get("result") if isinstance(data, dict) else None
    dispatch_id = str((res or {}).get("dispatchId") or "").strip() if isinstance(res, dict) else ""
    if not (isinstance(data, dict) and data.get("ok") is True and dispatch_id):
        if isinstance(data, dict) and data.get("ok") is False:
            raw_err_text = json.dumps(data, ensure_ascii=False)
            kind = "quota" if (raw_err_text and FAILED_WORKER_QUOTA_RE.search(raw_err_text)) else "start_failed"
            http_code = _extract_safe_http_code(raw_err_text) if kind == "quota" else None
            err_code = ""
            cand = data.get("code")
            if not cand and isinstance(data.get("error"), dict):
                cand = data["error"].get("code")
            if isinstance(cand, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", cand.strip()):
                err_code = cand.strip()
            if dispatch_id:
                stopped, stop_note = _stop_and_confirm_orca_worker(
                    dispatch_id,
                    confirm_timeout=effective_stop_timeout,
                    poll=poll,
                )
                if not stopped:
                    return {
                        "ok": False,
                        "kind": "start_unconfirmed_stop",
                        "dispatchId": dispatch_id,
                        "terminated": False,
                        "stopConfirmed": False,
                        "abortFailover": True,
                        "detail": (
                            f"worker-start returned ok=false with dispatchId {dispatch_id}; "
                            f"{stop_note}; aborting failover"
                        ),
                        "elapsed": round(time.time() - started, 1),
                    }
                out_rej_id: dict = {
                    "ok": False,
                    "kind": kind,
                    "dispatchId": dispatch_id,
                    "terminated": True,
                    "stopConfirmed": True,
                    "abortFailover": False,
                    "detail": f"worker-start rejected (reason={kind}); {stop_note}",
                    "elapsed": round(time.time() - started, 1),
                }
                if http_code:
                    out_rej_id["httpCode"] = http_code
                return out_rej_id
            detail = (
                f"worker-start rejected (reason={kind}, code={err_code})"
                if err_code
                else f"worker-start rejected (reason={kind})"
            )
            out_rej: dict = {
                "ok": False,
                "kind": kind,
                "terminated": True,
                "abortFailover": False,
                "detail": detail,
                "elapsed": round(time.time() - started, 1),
            }
            if http_code:
                out_rej["httpCode"] = http_code
            return out_rej
        if data is None and launch_failure == "exec_failed":
            return {
                "ok": False,
                "kind": "orca_missing",
                "terminated": True,
                "abortFailover": False,
                "detail": "worker-start failed to spawn orca executable",
                "elapsed": round(time.time() - started, 1),
            }
        reason = launch_failure or ("missing_dispatch_id" if isinstance(data, dict) else "no_json")
        kind = "start_timeout" if reason == "timeout" else "start_ambiguous"
        return {
            "ok": False,
            "kind": kind,
            "launchAmbiguous": True,
            "terminated": False,
            "abortFailover": True,
            "detail": (
                f"worker-start launch outcome ambiguous ({reason}); "
                "aborting failover to avoid duplicate dispatch"
            ),
            "elapsed": round(time.time() - started, 1),
        }
    if on_dispatch is not None:
        try:
            on_dispatch(str(dispatch_id))
        except Exception:
            pass

    deadline = time.time() + timeout
    last_state = "ready"
    last_liveness = ""
    last_task_id = ""
    idle_complete = False
    escalated = False
    esc_detail = ""
    while time.time() < deadline:
        show = _orca_json(["orchestration", "worker-show", "--dispatch", dispatch_id], timeout=60)
        r = (show or {}).get("result") or {}
        state = str(r.get("state") or "")
        liveness = str(r.get("liveness") or "").strip().lower()
        if r.get("taskId"):
            last_task_id = str(r.get("taskId"))
        if state:
            last_state = state
        if liveness:
            last_liveness = liveness
        if liveness in EXITED_LIVENESS or state in SUCCESS_STATES or state in FAILURE_TERMINAL:
            break
        escalated, esc_detail = _check_orca_worker_escalation(str(dispatch_id))
        if escalated:
            break
        # An interactive worker may finish its final answer without calling worker_done.
        # Treat "assistant final text + idle >= idle_done" as completed to avoid duplicate retries.
        activity = str(r.get("activity") or "")
        if (
            state == "ready"
            and activity == "idle"
            and _idle_seconds(str(r.get("lastActivity") or "")) >= idle_done
            and _last_assistant_finished(dispatch_id)
        ):
            idle_complete = True
            break
        time.sleep(poll)
    else:
        if mode == "readonly":
            try:
                _orca_json(["orchestration", "worker-stop", "--dispatch", dispatch_id], timeout=5)
            except Exception:
                pass
            return {
                "ok": False,
                "kind": "timeout",
                "dispatchId": dispatch_id,
                "state": last_state,
                "terminated": False,
                "abortFailover": False,
                "detail": f"worker {dispatch_id} timed out after {int(timeout)}s (state={last_state}); readonly mode 0s failover",
                "elapsed": round(time.time() - started, 1),
            }
        stopped, stop_note = _stop_and_confirm_orca_worker(
            dispatch_id,
            confirm_timeout=effective_stop_timeout,
            poll=poll,
        )
        if not stopped:
            return {
                "ok": False,
                "kind": "timeout_unconfirmed_stop",
                "dispatchId": dispatch_id,
                "state": last_state,
                "terminated": False,
                "stopConfirmed": False,
                "abortFailover": True,
                "detail": (
                    f"worker {dispatch_id} timed out after {int(timeout)}s (state={last_state}); "
                    f"{stop_note}; aborting failover"
                ),
                "elapsed": round(time.time() - started, 1),
            }
        return {
            "ok": False,
            "kind": "timeout",
            "dispatchId": dispatch_id,
            "state": last_state,
            "terminated": True,
            "stopConfirmed": True,
            "abortFailover": False,
            "detail": (
                f"worker {dispatch_id} timed out after {int(timeout)}s (state={last_state}); {stop_note}"
            ),
            "elapsed": round(time.time() - started, 1),
        }

    if escalated:
        kind = "quota" if FAILED_WORKER_QUOTA_RE.search(esc_detail) else "error"
        http_code = _extract_safe_http_code(esc_detail) if kind == "quota" else None
        if mode == "readonly":
            try:
                _orca_json(["orchestration", "worker-stop", "--dispatch", dispatch_id], timeout=5)
            except Exception:
                pass
            out_esc_ro: dict = {
                "ok": False,
                "dispatchId": dispatch_id,
                "state": last_state,
                "kind": kind,
                "terminated": False,
                "abortFailover": False,
                "detail": f"worker {dispatch_id} escalated (reason={kind}): {esc_detail}; readonly mode 0s failover",
                "elapsed": round(time.time() - started, 1),
            }
            if http_code:
                out_esc_ro["httpCode"] = http_code
            return out_esc_ro
        stopped, stop_note = _stop_and_confirm_orca_worker(
            dispatch_id,
            confirm_timeout=effective_stop_timeout,
            poll=poll,
        )
        if not stopped:
            return {
                "ok": False,
                "dispatchId": dispatch_id,
                "state": last_state,
                "kind": "unconfirmed_stop",
                "terminated": False,
                "stopConfirmed": False,
                "abortFailover": True,
                "detail": (
                    f"worker {dispatch_id} escalated (reason={kind}): {esc_detail}; "
                    f"{stop_note}; aborting failover"
                ),
                "elapsed": round(time.time() - started, 1),
            }
        out_esc: dict = {
            "ok": False,
            "dispatchId": dispatch_id,
            "state": last_state,
            "kind": kind,
            "terminated": True,
            "stopConfirmed": True,
            "abortFailover": False,
            "detail": f"worker {dispatch_id} escalated (reason={kind}): {esc_detail}; {stop_note}",
            "elapsed": round(time.time() - started, 1),
        }
        if http_code:
            out_esc["httpCode"] = http_code
        return out_esc

    ok = last_state in SUCCESS_STATES or idle_complete
    if ok:
        if idle_complete:
            try:
                _orca_json(["orchestration", "worker-stop", "--dispatch", dispatch_id], timeout=60)
            except Exception:
                pass
            if last_task_id:
                try:
                    _orca_json(
                        [
                            "orchestration",
                            "task-update",
                            "--id",
                            last_task_id,
                            "--status",
                            "completed",
                            "--result",
                            "stage-dispatch idle_complete: assistant replied without calling worker_done",
                        ],
                        timeout=60,
                    )
                except Exception:
                    pass
            detail = f"assistant replied and remained idle >= {int(idle_done)}s without worker_done; treated as completed"
        else:
            detail = f"worker {dispatch_id} completed (state={last_state})"
        return {
            "ok": True,
            "dispatchId": dispatch_id,
            "state": "idle_complete" if idle_complete else last_state,
            "kind": "ok",
            "terminated": True,
            "abortFailover": False,
            "detail": detail,
            "elapsed": round(time.time() - started, 1),
        }

    # Inspect snippet internally only for quota/error classification; never emit raw transcript text.
    snippet = _worker_snippet(dispatch_id)
    kind = "quota" if FAILED_WORKER_QUOTA_RE.search(snippet) else "error"
    http_code = _extract_safe_http_code(snippet) if kind == "quota" else None
    already_stopped = last_liveness in EXITED_LIVENESS or (
        last_liveness not in LIVE_LIVENESS and last_state.lower() in EXITED_STATES
    )
    if not already_stopped:
        if mode == "readonly":
            try:
                _orca_json(["orchestration", "worker-stop", "--dispatch", dispatch_id], timeout=5)
            except Exception:
                pass
            detail = f"worker {dispatch_id} ended with state={last_state} (reason={kind}); readonly mode 0s failover"
        else:
            stopped, stop_note = _stop_and_confirm_orca_worker(
                dispatch_id,
                confirm_timeout=effective_stop_timeout,
                poll=poll,
            )
            if not stopped:
                return {
                    "ok": False,
                    "dispatchId": dispatch_id,
                    "state": last_state,
                    "kind": "unconfirmed_stop",
                    "terminated": False,
                    "stopConfirmed": False,
                    "abortFailover": True,
                    "detail": (
                        f"worker {dispatch_id} ended with state={last_state} (reason={kind}); "
                        f"{stop_note}; aborting failover"
                    ),
                    "elapsed": round(time.time() - started, 1),
                }
            detail = f"worker {dispatch_id} ended with state={last_state} (reason={kind}); {stop_note}"
    else:
        detail = f"worker {dispatch_id} ended with state={last_state} (reason={kind})"
    out_fail: dict = {
        "ok": False,
        "dispatchId": dispatch_id,
        "state": last_state,
        "kind": kind,
        "terminated": True,
        "stopConfirmed": True,
        "abortFailover": False,
        "detail": detail,
        "elapsed": round(time.time() - started, 1),
    }
    if http_code:
        out_fail["httpCode"] = http_code
    return out_fail


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Run a spec through a configured Orca Model Router stage pool with automatic failover."
    )
    ap.add_argument("--stage", required=True, choices=["plan", "build", "review", "ops"])
    ap.add_argument("--spec-file", required=True)
    ap.add_argument("--repo", default="")
    ap.add_argument("--worktree", default="new-child", choices=["new-child", "current"])
    ap.add_argument(
        "--name",
        default="",
        help="Named child worktree (only valid with --worktree new-child; useful for parallel splits)",
    )
    ap.add_argument(
        "--base-branch",
        default="",
        help="Base branch for child worktree (only valid with --worktree new-child)",
    )
    ap.add_argument(
        "--task-title",
        default="",
        help="Orca task title (defaults to 'stage-dispatch <agent>/<model>')",
    )
    ap.add_argument(
        "--slot",
        type=int,
        default=None,
        help="Preferred 1-based pool slot for parallel splits (fails over to remaining pool models)",
    )
    ap.add_argument(
        "--dry-run",
        action="store_true",
        help="Print resolved execution order and commands without dispatching",
    )
    ap.add_argument("--in", dest="workdir", default=None, help="Working directory for OpenCode / Hermes runs")
    ap.add_argument("--timeout", type=float, default=1800, help="Timeout per target in seconds")
    ap.add_argument(
        "--stall-timeout",
        type=float,
        default=120,
        help="Silence timeout in seconds for OpenCode non-interactive runs before stall kill (default: 120, 0 disables)",
    )
    ap.add_argument("--poll", type=float, default=4, help="Worker poll interval in seconds")
    ap.add_argument(
        "--stop-confirm-timeout",
        type=float,
        default=15,
        help="Seconds to wait confirming prior Orca worker exit before failover (default: 15)",
    )
    ap.add_argument(
        "--idle-done",
        type=float,
        default=90,
        help="Idle seconds after final assistant text before treating worker as completed (default: 90)",
    )
    ap.add_argument(
        "--mode",
        default=None,
        choices=["readonly", "write", "deploy"],
        help="Side-effect mode: readonly (default for review, 0s direct failover), write (default for other stages, stop confirmation + dirty workspace warning), deploy (forbid auto-retry/failover after launch)",
    )
    ap.add_argument(
        "--privacy",
        default="internal",
        choices=["public", "internal", "secret"],
        help="Privacy tier: public/internal allow all channels; secret restricts to official channels and blocks third-party relays",
    )
    ap.add_argument(
        "--task-id",
        default=None,
        help="Lightweight task ledger slug ([A-Za-z0-9._-]{1,64}; enforces atomic 10-round hard cap and accepted risks)",
    )
    ap.add_argument(
        "--accept-risk",
        action="append",
        default=[],
        help="Append a redacted/truncated (<=100 chars) accepted risk note to the task ledger (repeatable)",
    )
    ap.add_argument(
        "--auto-approve",
        action="store_true",
        default=False,
        help="Explicitly opt in to auto-approve flags (--yolo for Hermes, --auto for OpenCode) when not in readonly mode (disabled by default)",
    )
    ap.add_argument("--json", action="store_true", help="Emit machine-readable JSON output")
    args = ap.parse_args()
    if args.mode is None:
        args.mode = "readonly" if args.stage == "review" else "write"

    if args.worktree != "new-child" and (args.name or args.base_branch):
        print("[stage-dispatch] --name / --base-branch require --worktree new-child", file=sys.stderr)
        return 2

    safe_task_id: str | None = None
    if args.task_id is not None:
        safe_task_id = _validate_task_id(args.task_id)
        if not safe_task_id:
            print(
                "[stage-dispatch] invalid --task-id: must match [A-Za-z0-9._-]{1,64} without path traversal (e.g. '..')",
                file=sys.stderr,
            )
            return 2

    spec_file, spec_err = _resolve_spec_file(args.spec_file)
    if not spec_file:
        print(f"[stage-dispatch] invalid --spec-file: {spec_err}", file=sys.stderr)
        return 2

    if not ROUTING_PATH.exists():
        print(f"[stage-dispatch] routing config not found: {ROUTING_PATH}", file=sys.stderr)
        return 1

    cfg = json.loads(ROUTING_PATH.read_text(encoding="utf-8"))
    raw_pool = _model_pool(cfg, args.stage)
    if not raw_pool:
        print(f"[stage-dispatch] stage '{args.stage}' has no configured models", file=sys.stderr)
        return 1
    if args.slot is not None and (args.slot < 1 or args.slot > len(raw_pool)):
        print(
            f"[stage-dispatch] stage '{args.stage}' has {len(raw_pool)} model(s); --slot {args.slot} out of range (1..{len(raw_pool)})",
            file=sys.stderr,
        )
        return 2
    pool = _order_pool(raw_pool, args.slot or 0)
    needs_named_worktree = bool(args.name or args.base_branch)
    readonly_ok = args.mode == "readonly"

    if args.dry_run:
        ledger_preview: dict | None = None
        if safe_task_id is not None:
            try:
                cur_ledger, _ = _load_ledger(safe_task_id)
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                print(f"[stage-dispatch] failed to read task ledger: {exc}", file=sys.stderr)
                return 1
            ledger_preview = {
                "taskId": safe_task_id,
                "round": cur_ledger["round"],
                "maxRounds": LEDGER_MAX_ROUNDS,
                "acceptedRisksCount": len(cur_ledger["acceptedRisks"]),
            }

        plan = []
        for target in pool:
            skipped_reason = _privacy_block(target, args.privacy)
            resolved_workdir = None
            workdir_notice = None
            if skipped_reason:
                cmd = []
            elif target.get("cli") == "opencode":
                resolved_workdir, workdir_notice, _, skipped_reason = _resolve_cli_workdir(
                    "opencode",
                    args.workdir,
                    args.repo,
                    worktree=args.worktree,
                    needs_named_worktree=needs_named_worktree,
                    readonly_ok=readonly_ok,
                )
                cmd = (
                    []
                    if skipped_reason
                    else _build_opencode_command(
                        target,
                        spec_file,
                        auto_approve=args.auto_approve and not readonly_ok,
                        readonly=readonly_ok,
                    )
                )
            elif target.get("cli") == "hermes":
                resolved_workdir, workdir_notice, _, skipped_reason = _resolve_cli_workdir(
                    "hermes",
                    args.workdir,
                    args.repo,
                    worktree=args.worktree,
                    needs_named_worktree=needs_named_worktree,
                    readonly_ok=readonly_ok,
                )
                cmd = (
                    []
                    if skipped_reason
                    else _build_hermes_command(
                        target,
                        spec_file,
                        redact_key=True,
                        auto_approve=args.auto_approve and not readonly_ok,
                        readonly=readonly_ok,
                    )
                )
            elif target.get("agent"):
                cmd = _build_orca_command(
                    target,
                    spec_file,
                    args.repo,
                    args.worktree,
                    name=args.name,
                    base_branch=args.base_branch,
                    task_title=args.task_title,
                )
            else:
                cmd = []
            item: dict = {
                "index": target["index"],
                "model": target["model"],
                "effort": target["effort"],
                "cli": target.get("cli") or ("orca" if target.get("agent") else "custom"),
                "command": cmd,
            }
            if resolved_workdir:
                item["workdir"] = resolved_workdir
            if workdir_notice:
                item["note"] = workdir_notice
            if skipped_reason:
                item["skipped"] = True
                item["reason"] = skipped_reason
            plan.append(item)

        all_privacy_blocked = (
            args.privacy == "secret"
            and bool(plan)
            and all(item.get("reason") == "privacy_blocked" for item in plan)
        )
        payload: dict = {"stage": args.stage, "dryRun": True, "slot": args.slot, "name": args.name or None, "plan": plan}
        if ledger_preview is not None:
            payload["ledger"] = ledger_preview
        if all_privacy_blocked:
            payload["blocked"] = True
            payload["blockReason"] = (
                "privacy_blocked: all models in stage pool are non-official/third-party relays; "
                "blocked under --privacy secret"
            )
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
        else:
            if ledger_preview is not None:
                print(
                    f"[ledger] task={ledger_preview['taskId']} round={ledger_preview['round']}/{ledger_preview['maxRounds']} "
                    f"acceptedRisks={ledger_preview['acceptedRisksCount']}"
                )
            for item in plan:
                if item.get("skipped"):
                    print(f"#{item['index']} {item['model']} ({item['effort']}) -> SKIPPED ({item['reason']})")
                else:
                    cwd_hint = f" [cwd={item['workdir']}]" if item.get("workdir") else ""
                    print(f"#{item['index']} {item['model']} ({item['effort']}){cwd_hint} -> {' '.join(item['command'])}")
        if all_privacy_blocked:
            print(
                f"[stage-dispatch] privacy=secret: all candidates in stage '{args.stage}' blocked by privacy_blocked",
                file=sys.stderr,
            )
            return 1
        return 0

    reserved_round: int | None = None
    reservation_id: str | None = None
    accept_risks = list(args.accept_risk or [])
    if safe_task_id is not None:
        try:
            allowed, ledger_snap, reservation_id = _reserve_ledger_round(
                safe_task_id, args.stage, accept_risks
            )
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            print(f"[stage-dispatch] ledger lock or reservation failed; refusing dispatch: {exc}", file=sys.stderr)
            lock_err_result = {
                "stage": args.stage,
                "ok": False,
                "blocked": True,
                "blockReason": "ledger_lock_failed",
                "usedModel": None,
                "dispatchId": None,
                "attempts": [],
            }
            if args.json:
                print(json.dumps(lock_err_result, ensure_ascii=False))
            else:
                print("RESULT " + json.dumps(lock_err_result, ensure_ascii=False))
            return 1
        if not allowed or reservation_id is None:
            print(
                f"[stage-dispatch] round_limit_exceeded: task '{safe_task_id}' already reached "
                f"{ledger_snap['round']}/{LEDGER_MAX_ROUNDS} rounds; refusing round {ledger_snap['round'] + 1}",
                file=sys.stderr,
            )
            cap_result = {
                "stage": args.stage,
                "ok": False,
                "blocked": True,
                "blockReason": "round_limit_exceeded",
                "usedModel": None,
                "dispatchId": None,
                "attempts": [],
                "ledger": {
                    "taskId": safe_task_id,
                    "round": ledger_snap["round"],
                    "maxRounds": LEDGER_MAX_ROUNDS,
                    "acceptedRisksCount": len(ledger_snap["acceptedRisks"]),
                },
            }
            if args.json:
                print(json.dumps(cap_result, ensure_ascii=False))
            else:
                print("RESULT " + json.dumps(cap_result, ensure_ascii=False))
            return 1
        reserved_round = ledger_snap["round"]
    elif accept_risks:
        print("[stage-dispatch] notice: --accept-risk ignored without --task-id", file=sys.stderr)

    _prune_runs()
    run_state = {
        "runId": f"{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}",
        "stage": args.stage,
        "repo": args.repo,
        "pid": os.getpid(),
        "status": "running",
        "startedAt": int(time.time() * 1000),
        "current": None,
        "attempts": [],
        "usedModel": None,
        **({"name": args.name} if args.name else {}),
    }
    _write_run(run_state)

    attempts: list[dict] = []
    chosen: dict | None = None
    failover_aborted = False
    blocked_reason: str | None = None
    had_real_attempt = False
    mode_warning: str | None = None
    ledger_finalized = False

    try:
        has_privacy_allowed = any(_privacy_block(t, args.privacy) is None for t in pool)
        limits = None
        if has_privacy_allowed:
            data = _orca_json(["account", "list"], timeout=45)
            if data and data.get("ok"):
                limits = (data.get("result") or {}).get("rateLimits")
            has_antigravity_target = any(
                t.get("agent") == "antigravity" and _privacy_block(t, args.privacy) is None
                for t in pool
            )
            if has_antigravity_target:
                agy_buckets = _antigravity_buckets(limits, allow_agy_fallback=True)
                if agy_buckets:
                    merged_limits = dict(limits) if isinstance(limits, dict) else {}
                    existing_agy = merged_limits.get("antigravity")
                    merged_limits["antigravity"] = {
                        **(existing_agy if isinstance(existing_agy, dict) else {}),
                        "buckets": agy_buckets,
                        "updatedAt": int(time.time() * 1000),
                    }
                    limits = merged_limits
            has_codex_target = any(
                t.get("agent") == "codex" and _privacy_block(t, args.privacy) is None
                for t in pool
            )
            if has_codex_target and _is_codex_stale_or_exhausted(
                (limits if isinstance(limits, dict) else {}).get("codex")
            ):
                live_codex = _fetch_codex_live_limits()
                if isinstance(live_codex, dict):
                    merged_limits = dict(limits) if isinstance(limits, dict) else {}
                    merged_limits["codex"] = live_codex
                    limits = merged_limits

        for target in pool:
            model = target["model"]
            privacy_reason = _privacy_block(target, args.privacy)
            if privacy_reason:
                attempts.append({
                    "index": target["index"],
                    "model": model,
                    "status": "skipped",
                    "kind": "privacy_blocked",
                    "detail": "privacy_blocked",
                })
                run_state["attempts"].append({
                    "index": target["index"],
                    "model": model,
                    "ok": False,
                    "kind": "privacy_blocked",
                    "skipped": True,
                })
                _write_run(run_state)
                print(f"[stage-dispatch] #{target['index']} {model} -> skipped (privacy_blocked)", file=sys.stderr)
                continue

            provider_key = ""
            if target.get("cli") == "opencode":
                provider_key, _ = _split_opencode_model(model)
                provider_key = target.get("provider") or provider_key
            elif target.get("cli") == "hermes":
                provider_key, _ = _split_hermes_model(model)
                provider_key = target.get("provider") or provider_key
            elif target.get("agent"):
                provider_key = target["agent"]

            skip = _preflight_block(
                provider_key,
                target.get("targetModel") or model,
                limits,
                allow_agy_fallback=False,
            )
            if skip:
                attempts.append(
                    {"index": target["index"], "model": model, "status": "skipped", "kind": "quota_preflight", "detail": skip}
                )
                run_state["attempts"].append(
                    {"index": target["index"], "model": model, "ok": False, "kind": "quota_preflight", "skipped": True}
                )
                _write_run(run_state)
                print(f"[stage-dispatch] #{target['index']} {model} -> skipped ({skip})", file=sys.stderr)
                continue

            cli_workdir: str | None = None
            workdir_notice: str | None = None
            if target.get("cli") in ("opencode", "hermes"):
                cli_name = str(target.get("cli"))
                cli_workdir, workdir_notice, skip_kind, skip_reason = _resolve_cli_workdir(
                    cli_name,
                    args.workdir,
                    args.repo,
                    worktree=args.worktree,
                    needs_named_worktree=needs_named_worktree,
                    readonly_ok=readonly_ok,
                )
                if skip_reason or not cli_workdir:
                    kind = skip_kind or f"unisolated_{cli_name}"
                    reason = skip_reason or f"{cli_name} working directory is not isolated; skipped"
                    attempts.append(
                        {"index": target["index"], "model": model, "status": "skipped", "kind": kind, "detail": reason}
                    )
                    run_state["attempts"].append(
                        {"index": target["index"], "model": model, "ok": False, "kind": kind, "skipped": True}
                    )
                    _write_run(run_state)
                    print(f"[stage-dispatch] #{target['index']} {model} -> skipped ({reason})", file=sys.stderr)
                    continue

            if (
                args.mode == "write"
                and args.worktree == "current"
                and had_real_attempt
                and (target.get("cli") in ("opencode", "hermes") or target.get("agent"))
            ):
                mode_warning = "dirty_workspace_possible"
                print(
                    f"[stage-dispatch] #{target['index']} {model} -> warning: previous model already executed in --worktree current (mode_warning=dirty_workspace_possible)",
                    file=sys.stderr,
                )

            print(f"[stage-dispatch] #{target['index']} {model} -> running ...", file=sys.stderr)
            run_state["current"] = {"index": target["index"], "model": model, "dispatchId": None}
            _write_run(run_state)

            def _on_dispatch(did: str) -> None:
                run_state["current"] = {"index": target["index"], "model": model, "dispatchId": did}
                _write_run(run_state)

            try:
                if target.get("cli") == "opencode":
                    if workdir_notice:
                        print(f"[stage-dispatch] #{target['index']} {model} -> {workdir_notice}", file=sys.stderr)
                    outcome = _run_opencode_target(
                        target,
                        spec_file,
                        args.timeout,
                        cli_workdir,
                        stall_timeout=args.stall_timeout,
                        auto_approve=args.auto_approve and not readonly_ok,
                        readonly=readonly_ok,
                    )
                elif target.get("cli") == "hermes":
                    if workdir_notice:
                        print(f"[stage-dispatch] #{target['index']} {model} -> {workdir_notice}", file=sys.stderr)
                    outcome = _run_hermes_target(
                        target,
                        spec_file,
                        args.timeout,
                        cli_workdir,
                        auto_approve=args.auto_approve and not readonly_ok,
                        readonly=readonly_ok,
                    )
                elif target.get("agent"):
                    outcome = _run_orca_target(
                        target,
                        spec_file,
                        args.repo,
                        args.worktree,
                        args.poll,
                        args.timeout,
                        args.idle_done,
                        on_dispatch=_on_dispatch,
                        name=args.name,
                        base_branch=args.base_branch,
                        task_title=args.task_title,
                        stop_timeout=args.stop_confirm_timeout,
                        mode=args.mode,
                    )
                else:
                    outcome = {"ok": False, "kind": "no_target", "detail": "no executable dispatch target for model"}
            except Exception as exc:
                outcome = {
                    "ok": False,
                    "kind": "error",
                    "launchAmbiguous": True,
                    "terminated": False,
                    "abortFailover": True,
                    "detail": f"uncaught execution exception ({type(exc).__name__})",
                    "elapsed": 0.0,
                }

            if _attempt_actually_ran(outcome):
                had_real_attempt = True

            if args.mode == "deploy" and _deploy_forbids_retry(outcome):
                orig_kind = str(outcome.get("kind") or "error")
                orig_detail = str(outcome.get("detail") or "")
                outcome["originalKind"] = orig_kind
                outcome["kind"] = "deploy_no_auto_retry"
                outcome["abortFailover"] = True
                outcome["detail"] = (
                    f"deploy_no_auto_retry: deploy mode failure ({orig_kind}); auto-retry/failover forbidden"
                    + (f" | {orig_detail}" if orig_detail else "")
                )

            entry = {"index": target["index"], "model": model, **outcome}
            attempts.append(entry)
            run_state["attempts"].append(
                {
                    "index": target["index"],
                    "model": model,
                    "ok": bool(outcome.get("ok")),
                    "kind": outcome.get("kind"),
                    "dispatchId": outcome.get("dispatchId"),
                    "elapsed": outcome.get("elapsed"),
                }
            )
            run_state["current"] = None
            _write_run(run_state)
            status = "ok" if outcome.get("ok") else f"failed ({outcome.get('kind')})"
            print(f"[stage-dispatch] #{target['index']} {model} -> {status} {outcome.get('elapsed', '')}s", file=sys.stderr)
            if outcome.get("ok"):
                chosen = entry
                break
            if outcome.get("abortFailover"):
                failover_aborted = True
                if outcome.get("kind") == "deploy_no_auto_retry":
                    blocked_reason = (
                        f"deploy_no_auto_retry: deploy mode failure ({outcome.get('originalKind') or 'error'}); "
                        "auto-retry/failover forbidden"
                    )
                else:
                    blocked_reason = str(
                        outcome.get("detail")
                        or f"{outcome.get('kind') or 'ambiguous_state'} (previous worker may still be active)"
                    )
                print(
                    f"[stage-dispatch] aborting failover after #{target['index']} {model}: {blocked_reason}",
                    file=sys.stderr,
                )
                break

        if (
            chosen is None
            and not blocked_reason
            and args.privacy == "secret"
            and attempts
            and all(a.get("kind") == "privacy_blocked" for a in attempts)
        ):
            blocked_reason = (
                "privacy_blocked: all models in stage pool are non-official/third-party relays; "
                "blocked under --privacy secret"
            )
            print(
                f"[stage-dispatch] privacy=secret: all candidates in stage '{args.stage}' blocked by privacy_blocked",
                file=sys.stderr,
            )

        result: dict = {
            "stage": args.stage,
            "ok": chosen is not None,
            "usedModel": (chosen or {}).get("model"),
            "dispatchId": (chosen or {}).get("dispatchId"),
            "attempts": attempts,
            **({"failoverAborted": True} if failover_aborted else {}),
        }
        if blocked_reason:
            result["blocked"] = True
            result["blockReason"] = blocked_reason
        if mode_warning:
            result["mode_warning"] = mode_warning

        if safe_task_id is not None and reservation_id is not None and reserved_round is not None:
            ledger_finalized = True
            try:
                merged_ledger = _finalize_ledger_round(
                    safe_task_id,
                    reservation_id,
                    reserved_round,
                    args.stage,
                    chosen,
                    attempts,
                    accept_risks,
                )
                result["ledger"] = {
                    "taskId": safe_task_id,
                    "round": merged_ledger["round"],
                    "maxRounds": LEDGER_MAX_ROUNDS,
                    "acceptedRisksCount": len(merged_ledger["acceptedRisks"]),
                }
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                print(f"[stage-dispatch] warning: failed to finalize task ledger: {exc}", file=sys.stderr)
                result["ledger"] = {
                    "taskId": safe_task_id,
                    "round": reserved_round,
                    "maxRounds": LEDGER_MAX_ROUNDS,
                    "acceptedRisksCount": len(accept_risks),
                }

        run_state["status"] = "ok" if chosen is not None else "failed"
        run_state["usedModel"] = (chosen or {}).get("model")
        run_state["current"] = None
        run_state["endedAt"] = int(time.time() * 1000)
        _write_run(run_state)
        _log(result)
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            print("RESULT " + json.dumps(result, ensure_ascii=False))
        return 0 if chosen else 1
    except BaseException:
        if safe_task_id is not None and reservation_id is not None and reserved_round is not None and not ledger_finalized:
            try:
                _finalize_ledger_round(
                    safe_task_id,
                    reservation_id,
                    reserved_round,
                    args.stage,
                    None,
                    attempts or [{"kind": "error", "detail": "interrupted"}],
                    accept_risks,
                )
            except Exception:
                pass
        raise


if __name__ == "__main__":
    sys.exit(main())
