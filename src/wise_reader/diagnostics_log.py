"""Lightweight, bounded in-memory diagnostic log collector for user bug reports.

Privacy & safety invariants:
- Bounded ring buffers only (zero persistent disk growth).
- Never records book prose, user notes, or credentials.
- Every exported line passes through a strict secret-redaction filter.
"""

from __future__ import annotations

from collections import deque
from datetime import datetime, timezone
import logging
import platform
import re
import threading
from typing import Any


MAX_BACKEND_EVENTS = 250
MAX_CLIENT_EVENTS = 250
MAX_EXPORT_CHARS = 180_000

_SECRET_PATTERNS = (
    # Bearer / Authorization tokens
    (re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._~+/=-]{6,}"), r"\1[REDACTED]"),
    # Common API key prefixes (OpenAI / DeepSeek / Anthropic / Google / generic sk-)
    (re.compile(r"\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|ghp_[A-Za-z0-9]{16,})\b"), "[REDACTED_KEY]"),
    # JSON / query key=value secrets
    (
        re.compile(
            r'(?i)(["\']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|cookie|x-api-key|easysink_token)["\']?\s*[:=]\s*["\']?)([^"\'\s,&;}\]]+)'
        ),
        r"\1[REDACTED]",
    ),
)

_lock = threading.Lock()
_events: deque[str] = deque(maxlen=MAX_BACKEND_EVENTS)
_handler_installed = False


def _utc_ts() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def redact_secrets(text: str) -> str:
    out = str(text or "")
    for pat, repl in _SECRET_PATTERNS:
        out = pat.sub(repl, out)
    return out


def record_event(category: str, message: str, **fields: Any) -> None:
    """Append one compact, scrubbed diagnostic event line to the in-memory ring buffer."""
    parts = [f"{k}={v}" for k, v in fields.items() if v is not None and v != ""]
    suffix = (" " + " ".join(parts)) if parts else ""
    line = redact_secrets(f"{_utc_ts()} [BE:{category}] {message}{suffix}")[:500]
    with _lock:
        _events.append(line)


def recent_backend_lines(limit: int = MAX_BACKEND_EVENTS) -> list[str]:
    with _lock:
        items = list(_events)
    return items[-max(1, limit) :]


def clear_backend_lines() -> None:
    with _lock:
        _events.clear()


class _RingLogHandler(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        try:
            if record.levelno < logging.WARNING:
                return
            msg = record.getMessage()
            record_event(
                f"log.{record.levelname.lower()}",
                msg[:240],
                logger=record.name,
            )
        except Exception:
            pass


def install_log_handler() -> None:
    global _handler_installed
    if _handler_installed:
        return
    _handler_installed = True
    logger = logging.getLogger("wise_reader")
    logger.addHandler(_RingLogHandler())


def sanitize_path(path: str, query: str = "") -> str:
    clean_p = redact_secrets(path or "/")[:180]
    if not query:
        return clean_p
    clean_q = redact_secrets(query)[:140]
    return f"{clean_p}?{clean_q}"


def build_export_bundle(
    *,
    note: str = "",
    device_info: dict[str, Any] | None = None,
    client_events: list[dict[str, Any]] | None = None,
    host_logs: str = "",
    app_version: str = "",
) -> dict[str, Any]:
    now_dt = datetime.now(timezone.utc)
    stamp = now_dt.strftime("%Y%m%d-%H%M%S")
    filename = f"easysink-log-{stamp}.txt"

    lines: list[str] = [
        "============================================================",
        "EasySink Diagnostic Log (Privacy-Scrubbed)",
        f"Exported (UTC): {_utc_ts()}",
        f"Python: {platform.python_version()} ({platform.system()} {platform.machine()})",
    ]
    if app_version:
        lines.append(f"App Version: {redact_secrets(app_version)}")

    dev = device_info if isinstance(device_info, dict) else {}
    if dev:
        lines.append("--- Device & Viewport ---")
        for k in (
            "build",
            "route",
            "viewport",
            "dpr",
            "insets",
            "theme",
            "online",
            "userAgent",
        ):
            val = dev.get(k)
            if val not in (None, ""):
                lines.append(f"{k}: {redact_secrets(str(val))[:260]}")

    clean_note = redact_secrets((note or "").strip())[:1000]
    if clean_note:
        lines.append("")
        lines.append("--- User Feedback Note ---")
        lines.append(clean_note)

    if host_logs and host_logs.strip():
        lines.append("")
        lines.append("--- Android Host Logs ---")
        for raw_line in host_logs.splitlines()[-150:]:
            s = redact_secrets(raw_line.strip())
            if s:
                lines.append(s[:400])

    be = recent_backend_lines()
    lines.append("")
    lines.append(f"--- Backend API & Source Logs ({len(be)}) ---")
    if be:
        lines.extend(be)
    else:
        lines.append("(no recent backend events)")

    fe_list = (client_events or [])[-MAX_CLIENT_EVENTS:]
    lines.append("")
    lines.append(f"--- Frontend Gesture, Error & UI Logs ({len(fe_list)}) ---")
    if fe_list:
        for item in fe_list:
            if not isinstance(item, dict):
                continue
            ts = str(item.get("ts") or "")[:32]
            cat = str(item.get("cat") or "ui")[:32]
            msg = str(item.get("msg") or "")[:240]
            data = item.get("data")
            extra = ""
            if isinstance(data, dict) and data:
                kv = [f"{k}={v}" for k, v in list(data.items())[:12] if v is not None and v != ""]
                if kv:
                    extra = " " + " ".join(kv)
            lines.append(redact_secrets(f"{ts} [FE:{cat}] {msg}{extra}")[:500])
    else:
        lines.append("(no recent frontend events)")

    text = redact_secrets("\n".join(lines) + "\n")
    if len(text) > MAX_EXPORT_CHARS:
        text = text[:MAX_EXPORT_CHARS] + "\n... [truncated]\n"

    return {
        "filename": filename,
        "line_count": text.count("\n"),
        "size_bytes": len(text.encode("utf-8")),
        "text": text,
    }
