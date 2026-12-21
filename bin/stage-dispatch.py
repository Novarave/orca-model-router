#!/usr/bin/env python3
"""Stage dispatcher with primary -> fallback automatic failover.

Reads ~/.orca/model-routing.json (stages + dispatch targets) and runs one spec
through the stage's configured model pool **in order**, moving to the next
configured model automatically when the current one fails (quota / credits /
rate-limit / auth / worker failure). Never invokes models outside the stage pool.

Usage:
  stage-dispatch.py --stage <plan|build|review|ops> --spec-file <path> --repo <repo>
      [--worktree new-child|current] [--name <worktree>] [--base-branch <branch>]
      [--task-title <title>] [--slot <1..N>] [--in <dir>] [--timeout <sec-per-target>]
      [--poll <sec>] [--idle-done <sec>] [--dry-run] [--json]

Exit codes:
  0  one configured model succeeded
  1  all configured models failed, were skipped, or stage pool is empty
  2  invalid CLI arguments
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

HOME = Path.home()
ROUTING_PATH = Path(os.environ.get("ORCA_MODEL_ROUTING_JSON", HOME / ".orca" / "model-routing.json"))
LOG_PATH = Path(os.environ.get("STAGE_DISPATCH_LOG", HOME / ".orca" / "stage-dispatch.log"))
RUNS_DIR = Path(os.environ.get("STAGE_DISPATCH_RUNS_DIR", HOME / ".orca" / "stage-dispatch-runs"))

QUOTA_RE = re.compile(
    r"quota|rate.?limit|429|credits? (?:balance|low|exhausted)|insufficient|allowance|"
    r"too many requests|overloaded|usage limit|exceeded|no api key|unauthor|forbidden|"
    r"额度|限流|余额|已用尽|超出",
    re.IGNORECASE,
)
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


def _orca_bin() -> str:
    cand = os.environ.get("ORCA_CLI_COMMAND", "orca")
    if shutil.which(cand):
        return cand
    mac = "/Applications/Orca.app/Contents/Resources/bin/orca"
    if os.path.exists(mac):
        return mac
    return cand


ORCA = _orca_bin()


def _log(entry: dict) -> None:
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        with LOG_PATH.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"ts": time.time(), **entry}, ensure_ascii=False) + "\n")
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
            if p.stat().st_mtime < cutoff:
                p.unlink(missing_ok=True)
    except OSError:
        pass


_LAST_ORCA_JSON_FAILURE = ""


def _run(cmd: list[str], *, timeout: float, cwd: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=cwd)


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


def _model_pool(cfg: dict, stage: str) -> list[dict]:
    """Ordered pool entries: model string + effort + dispatch target fields."""
    stages = cfg.get("stages") or {}
    stage_cfg = stages.get(stage) or {}
    pool = list(stage_cfg.get("models") or [])
    targets = ((cfg.get("dispatch") or {}).get(stage) or {}).get("targets") or []
    out: list[dict] = []
    for i, entry in enumerate(pool):
        target = targets[i] if i < len(targets) else {}
        model_str = str(entry.get("model", ""))
        inferred_agent = ""
        if "/" in model_str:
            prefix = model_str.split("/", 1)[0]
            if prefix in {"antigravity", "codex", "claude"}:
                inferred_agent = prefix
        out.append({
            "index": i + 1,
            "model": model_str,
            "effort": entry.get("effort", ""),
            "cli": target.get("cli") or ("hermes" if model_str.startswith("hermes/") else ""),
            "agent": target.get("agent") or inferred_agent,
            "provider": target.get("provider", ""),
            "targetModel": target.get("model", ""),
        })
    return out


def _split_hermes_model(model: str) -> tuple[str, str]:
    """hermes/<provider>/<rest...> -> (provider, model)."""
    parts = model.split("/")
    if len(parts) >= 3 and parts[0] == "hermes":
        return parts[1], "/".join(parts[2:])
    return "", ""


def _preflight_block(provider_key: str, model: str, limits: dict | None) -> str | None:
    """Return a skip reason when local quota data already proves this model bucket is drained."""
    if not limits:
        return None
    low = model.lower()
    if provider_key == "antigravity":
        buckets = (limits.get("antigravity") or {}).get("buckets") or []
        if not buckets:
            return None
        want = "claude" if ("claude" in low or "gpt" in low or "opus" in low) else (
            "gemini" if ("gemini" in low or "helium" in low) else None
        )
        if not want:
            return None
        for b in buckets:
            label = f"{b.get('name', '')} {b.get('group', '')} {b.get('windowName', '')}".lower()
            if want in label and float(b.get("usedPercent") or 0) >= 100:
                return f"antigravity {b.get('name') or label.strip()} 100% used"
        return None
    if provider_key in {"codex", "claude"}:
        provider_limits = limits.get(provider_key) or {}
        for key in ("session", "weekly", "monthly"):
            w = provider_limits.get(key) or {}
            if float(w.get("usedPercent") or 0) >= 100:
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


def _build_hermes_command(target: dict, spec: str, *, redact_key: bool = False) -> list[str]:
    provider, model = _split_hermes_model(target["model"])
    if not provider:
        provider, model = target.get("provider", ""), target.get("targetModel", "")
    cmd = ["hermes", "chat", "-Q", "--oneshot"]
    isolated = False
    # Isolate Hermes targets from the user's global fallback_providers chain so stage-dispatch
    # strictly controls failover order within the configured stage pool.
    if provider and provider != "custom":
        base_url, key_env = _read_provider_config(provider)
        if base_url:
            key = _dotenv_value(key_env) if key_env else ""
            if key:
                cmd += [
                    "--ignore-user-config",
                    "--yolo",
                    "--provider",
                    "custom",
                    "--base-url",
                    "<redacted>" if redact_key else base_url,
                    "--api-key",
                    "<redacted>" if redact_key else key,
                ]
                isolated = True
        else:
            # Built-in / OAuth Hermes provider (no custom base_url in config.yaml)
            cmd += ["--ignore-user-config", "--yolo", "--provider", provider]
            isolated = True
    if not isolated:
        cmd += ["--provider", provider]
    cmd += ["-m", model]
    effort = str(target.get("effort") or "").strip().lower()
    if effort and effort != "default":
        cmd += ["--reasoning", effort]
    cmd += ["--query-file", spec]
    return cmd


def _terminate_process(proc: subprocess.Popen, *, grace: float = 5.0) -> bool:
    """Terminate a subprocess cleanly (SIGTERM -> wait -> SIGKILL -> wait). Returns True only when exited."""
    if proc.poll() is not None:
        return True
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=grace)
    except subprocess.TimeoutExpired:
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


def _run_hermes_process(
    cmd: list[str],
    *,
    timeout: float,
    cwd: str | None = None,
    terminate_grace: float = 5.0,
) -> tuple[int | None, str, str, bool, bool]:
    """Run Hermes subprocess with guaranteed terminate/kill + wait on timeout.

    Returns (returncode, stdout, stderr, timed_out, terminated).
    """
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=cwd,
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
) -> dict:
    _, model = _split_hermes_model(target["model"])
    if not model:
        model = target.get("targetModel", "")
    cmd = _build_hermes_command(target, spec, redact_key=False)
    started = time.time()
    try:
        returncode, stdout, stderr, timed_out, terminated = _run_hermes_process(
            cmd,
            timeout=timeout,
            cwd=workdir,
            terminate_grace=terminate_grace,
        )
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
    out = stdout + ("\n" + stderr if stderr else "")
    sid_m = re.search(r"session_id:\s*(local-[0-9a-f]+)", out)
    sid = sid_m.group(1) if sid_m else None
    actual = _hermes_last_model(sid)
    kind = "ok" if returncode == 0 else ("quota" if QUOTA_RE.search(out) else "error")
    # Never emit verbatim stdout/stderr tail or model/prompt content; report safe classified summary only.
    if returncode == 0:
        detail = f"hermes exited 0 (session={sid})" if sid else "hermes exited 0"
    else:
        detail = f"hermes exited {returncode} (reason={kind})"
    result = {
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
    return [pool[idx], *pool[:idx], *pool[idx + 1:]]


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
    cmd += ["--spec-file", spec, "--task-title", title]
    return cmd


def _is_orca_worker_confirmed_stopped(show_payload: dict | None) -> tuple[bool, str, str]:
    """Return (confirmed_stopped, state, liveness) from an `orca orchestration worker-show` payload."""
    if not isinstance(show_payload, dict) or not show_payload.get("ok"):
        return False, "", ""
    r = show_payload.get("result")
    if not isinstance(r, dict):
        return False, "", ""
    state = str(r.get("state") or "").strip().lower()
    liveness = str(r.get("liveness") or "").strip().lower()
    if liveness == "live":
        return False, state, liveness
    if liveness == "exited":
        return True, state, liveness
    if state in STOPPED_STATES:
        return True, state, liveness
    if liveness != "live" and state in EXITED_STATES:
        return True, state, liveness
    return False, state, liveness


def _stop_and_confirm_orca_worker(
    dispatch_id: str,
    *,
    confirm_timeout: float = 15.0,
    poll: float = 1.0,
) -> tuple[bool, str]:
    """Stop an Orca worker and poll worker-show until termination is confirmed."""
    stop_resp = _orca_json(["orchestration", "worker-stop", "--dispatch", dispatch_id], timeout=60)
    deadline = time.time() + max(0.0, confirm_timeout)
    poll_interval = max(0.05, min(poll, 1.0))
    last_state = ""
    last_liveness = ""
    while True:
        show = _orca_json(["orchestration", "worker-show", "--dispatch", dispatch_id], timeout=60)
        confirmed, state, liveness = _is_orca_worker_confirmed_stopped(show)
        if state:
            last_state = state
        if liveness:
            last_liveness = liveness
        if confirmed:
            return (
                True,
                f"confirmed stopped (state={last_state or 'unknown'}, liveness={last_liveness or 'unknown'})",
            )
        if time.time() >= deadline:
            break
        time.sleep(poll_interval)
    stop_ok = isinstance(stop_resp, dict) and bool(stop_resp.get("ok"))
    return (
        False,
        f"termination unconfirmed after {int(confirm_timeout)}s "
        f"(worker-stop ok={stop_ok}, last_state={last_state or 'unknown'}, liveness={last_liveness or 'unknown'})",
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
    start_timeout: float = 120.0,
) -> dict:
    global _LAST_ORCA_JSON_FAILURE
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
    data = _orca_json(cmd[1:], timeout=start_timeout)  # _orca_json appends --json
    launch_failure = _LAST_ORCA_JSON_FAILURE
    res = (data or {}).get("result") if isinstance(data, dict) else None
    dispatch_id = str((res or {}).get("dispatchId") or "").strip() if isinstance(res, dict) else ""
    if not (isinstance(data, dict) and data.get("ok") is True and dispatch_id):
        if isinstance(data, dict) and data.get("ok") is False:
            raw_err_text = json.dumps(data, ensure_ascii=False)
            kind = "quota" if (raw_err_text and QUOTA_RE.search(raw_err_text)) else "start_failed"
            err_code = ""
            cand = data.get("code")
            if not cand and isinstance(data.get("error"), dict):
                cand = data["error"].get("code")
            if isinstance(cand, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", cand.strip()):
                err_code = cand.strip()
            if dispatch_id:
                stopped, stop_note = _stop_and_confirm_orca_worker(
                    dispatch_id,
                    confirm_timeout=stop_timeout,
                    poll=poll,
                )
                if not stopped:
                    return {
                        "ok": False,
                        "kind": "start_unconfirmed_stop",
                        "dispatchId": dispatch_id,
                        "terminated": False,
                        "abortFailover": True,
                        "detail": (
                            f"worker-start returned ok=false with dispatchId {dispatch_id}; "
                            f"{stop_note}; aborting failover"
                        ),
                        "elapsed": round(time.time() - started, 1),
                    }
                return {
                    "ok": False,
                    "kind": kind,
                    "dispatchId": dispatch_id,
                    "terminated": True,
                    "abortFailover": False,
                    "detail": f"worker-start rejected (reason={kind}); {stop_note}",
                    "elapsed": round(time.time() - started, 1),
                }
            detail = (
                f"worker-start rejected (reason={kind}, code={err_code})"
                if err_code
                else f"worker-start rejected (reason={kind})"
            )
            return {
                "ok": False,
                "kind": kind,
                "terminated": True,
                "abortFailover": False,
                "detail": detail,
                "elapsed": round(time.time() - started, 1),
            }
        if data is None and launch_failure == "exec_failed":
            return {
                "ok": False,
                "kind": "start_failed",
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
    while time.time() < deadline:
        show = _orca_json(["orchestration", "worker-show", "--dispatch", dispatch_id], timeout=60)
        r = (show or {}).get("result") or {}
        state = str(r.get("state") or "")
        liveness = str(r.get("liveness") or "")
        if r.get("taskId"):
            last_task_id = str(r.get("taskId"))
        if state:
            last_state = state
        if liveness:
            last_liveness = liveness
        if liveness == "exited" or state in SUCCESS_STATES or state in FAILURE_TERMINAL:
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
        stopped, stop_note = _stop_and_confirm_orca_worker(
            dispatch_id,
            confirm_timeout=stop_timeout,
            poll=poll,
        )
        if not stopped:
            return {
                "ok": False,
                "kind": "timeout_unconfirmed_stop",
                "dispatchId": dispatch_id,
                "state": last_state,
                "terminated": False,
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
            "abortFailover": False,
            "detail": (
                f"worker {dispatch_id} timed out after {int(timeout)}s (state={last_state}); {stop_note}"
            ),
            "elapsed": round(time.time() - started, 1),
        }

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
    kind = "quota" if QUOTA_RE.search(snippet) else "error"
    already_stopped = last_liveness.lower() == "exited" or (
        last_liveness.lower() != "live" and last_state.lower() in EXITED_STATES
    )
    if not already_stopped:
        stopped, stop_note = _stop_and_confirm_orca_worker(
            dispatch_id,
            confirm_timeout=stop_timeout,
            poll=poll,
        )
        if not stopped:
            return {
                "ok": False,
                "dispatchId": dispatch_id,
                "state": last_state,
                "kind": "unconfirmed_stop",
                "terminated": False,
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
    return {
        "ok": False,
        "dispatchId": dispatch_id,
        "state": last_state,
        "kind": kind,
        "terminated": True,
        "abortFailover": False,
        "detail": detail,
        "elapsed": round(time.time() - started, 1),
    }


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
    ap.add_argument("--in", dest="workdir", default=None, help="Working directory for Hermes runs")
    ap.add_argument("--timeout", type=float, default=1800, help="Timeout per target in seconds")
    ap.add_argument("--poll", type=float, default=4, help="Worker poll interval in seconds")
    ap.add_argument(
        "--idle-done",
        type=float,
        default=90,
        help="Idle seconds after final assistant text before treating worker as completed (default: 90)",
    )
    ap.add_argument("--json", action="store_true", help="Emit machine-readable JSON output")
    args = ap.parse_args()

    if args.worktree != "new-child" and (args.name or args.base_branch):
        print("[stage-dispatch] --name / --base-branch require --worktree new-child", file=sys.stderr)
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

    if args.dry_run:
        plan = []
        for target in pool:
            skipped_reason = None
            if target.get("cli") == "hermes":
                if needs_named_worktree and not args.workdir:
                    skipped_reason = (
                        "Hermes cannot auto-create a named child worktree (--name/--base-branch); "
                        "skipping to avoid polluting shared workspace (pass --in <worktree-dir> to enable)"
                    )
                    cmd = []
                else:
                    cmd = _build_hermes_command(target, args.spec_file, redact_key=True)
            elif target.get("agent"):
                cmd = _build_orca_command(
                    target,
                    args.spec_file,
                    args.repo,
                    args.worktree,
                    name=args.name,
                    base_branch=args.base_branch,
                    task_title=args.task_title,
                )
            else:
                cmd = []
            item = {
                "index": target["index"],
                "model": target["model"],
                "effort": target["effort"],
                "cli": target.get("cli") or ("orca" if target.get("agent") else "custom"),
                "command": cmd,
            }
            if skipped_reason:
                item["skipped"] = True
                item["reason"] = skipped_reason
            plan.append(item)
        payload = {"stage": args.stage, "dryRun": True, "slot": args.slot, "name": args.name or None, "plan": plan}
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
        else:
            for item in plan:
                if item.get("skipped"):
                    print(f"#{item['index']} {item['model']} ({item['effort']}) -> SKIPPED ({item['reason']})")
                else:
                    print(f"#{item['index']} {item['model']} ({item['effort']}) -> {' '.join(item['command'])}")
        return 0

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

    limits = None
    data = _orca_json(["account", "list"], timeout=45)
    if data and data.get("ok"):
        limits = (data.get("result") or {}).get("rateLimits")

    attempts: list[dict] = []
    chosen: dict | None = None
    failover_aborted = False
    for target in pool:
        model = target["model"]
        provider_key = ""
        if target.get("cli") == "hermes":
            provider_key, _ = _split_hermes_model(model)
            provider_key = target.get("provider") or provider_key
        elif target.get("agent"):
            provider_key = target["agent"]

        skip = _preflight_block(provider_key, target.get("targetModel") or model, limits)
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

        print(f"[stage-dispatch] #{target['index']} {model} -> running ...", file=sys.stderr)
        run_state["current"] = {"index": target["index"], "model": model, "dispatchId": None}
        _write_run(run_state)

        def _on_dispatch(did: str) -> None:
            run_state["current"] = {"index": target["index"], "model": model, "dispatchId": did}
            _write_run(run_state)

        if target.get("cli") == "hermes":
            if needs_named_worktree and not args.workdir:
                reason = (
                    "Hermes cannot auto-create a named child worktree (--name/--base-branch); "
                    "skipped to avoid polluting shared workspace (pass --in <worktree-dir> to enable)"
                )
                attempts.append(
                    {"index": target["index"], "model": model, "status": "skipped", "kind": "unisolated_hermes", "detail": reason}
                )
                run_state["attempts"].append(
                    {"index": target["index"], "model": model, "ok": False, "kind": "unisolated_hermes", "skipped": True}
                )
                _write_run(run_state)
                print(f"[stage-dispatch] #{target['index']} {model} -> skipped ({reason})", file=sys.stderr)
                continue
            outcome = _run_hermes_target(target, args.spec_file, args.timeout, args.workdir)
        elif target.get("agent"):
            outcome = _run_orca_target(
                target,
                args.spec_file,
                args.repo,
                args.worktree,
                args.poll,
                args.timeout,
                args.idle_done,
                on_dispatch=_on_dispatch,
                name=args.name,
                base_branch=args.base_branch,
                task_title=args.task_title,
            )
        else:
            outcome = {"ok": False, "kind": "no_target", "detail": "no executable dispatch target for model"}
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
            print(
                f"[stage-dispatch] aborting failover after #{target['index']} {model}: "
                f"{outcome.get('kind') or 'ambiguous_state'} (previous worker may still be active)",
                file=sys.stderr,
            )
            break

    result = {
        "stage": args.stage,
        "ok": chosen is not None,
        "usedModel": (chosen or {}).get("model"),
        "dispatchId": (chosen or {}).get("dispatchId"),
        "attempts": attempts,
        **({"failoverAborted": True} if failover_aborted else {}),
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


if __name__ == "__main__":
    sys.exit(main())
