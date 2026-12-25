"""Unified multi-source public-domain book search, on-device ThML→EPUB
conversion, automatic local quality inspection, and 1–5 star edition ratings.

Sources (V1):
- Standard Ebooks (editorial handcrafted EPUB, tier 1)
- CCEL / Christian Classics Ethereal Library (native EPUB or ThML XML→EPUB, tier 2)
- Project Gutenberg (synced offline catalog EPUB, tier 3)
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
from functools import lru_cache
import gzip
import html
import io
import json
import os
from pathlib import Path
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from typing import Any, Callable

from fastapi import HTTPException
import httpx

from wise_reader import diagnostics_log, gutenberg_catalog, source_plugins

USER_AGENT = "EasySink/1.5 (+https://github.com/Coraia/EasySink)"
CACHE_TTL_DAYS = 7
MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
DEFAULT_TIMEOUT_S = 25.0
MAX_REDIRECTS = 5
FAILED_EDITION_COOLDOWN_S = 1800.0
DEGRADED_UPSTREAM_COOLDOWN_S = 300.0

_channel_lock = threading.Lock()
_failed_editions: dict[tuple[str, str], float] = {}
_degraded_upstreams: dict[str, float] = {}
_health_cache_lock = threading.Lock()
_health_cache: dict[str, Any] = {"checked_at": 0.0, "key": "", "data": None}
HEALTH_CACHE_TTL_S = 300.0

_UPSTREAM_NAME_MAP = {
    "standard ebooks": "standard_ebooks",
    "standard_ebooks": "standard_ebooks",
    "ccel": "ccel",
    "gutenberg": "gutenberg",
}


def clear_channel_cooldowns() -> None:
    with _channel_lock:
        _failed_editions.clear()
        _degraded_upstreams.clear()
    with _health_cache_lock:
        _health_cache["checked_at"] = 0.0
        _health_cache["key"] = ""
        _health_cache["data"] = None


def mark_edition_failed(source_id: str, edition_key: str) -> None:
    now = time.monotonic()
    with _channel_lock:
        _failed_editions[(source_id, edition_key)] = now + FAILED_EDITION_COOLDOWN_S


def _mark_upstream_health(name: str, ok: bool) -> None:
    key = _UPSTREAM_NAME_MAP.get(str(name or "").strip().lower(), str(name or "").strip().lower())
    if not key:
        return
    now = time.monotonic()
    with _channel_lock:
        if ok:
            _degraded_upstreams.pop(key, None)
        else:
            _degraded_upstreams[key] = now + DEGRADED_UPSTREAM_COOLDOWN_S


def _edition_upstream(source_id: str, edition_key: str) -> str:
    if source_id in ("standard_ebooks", "ccel", "gutenberg"):
        return source_id
    head = str(edition_key or "").lstrip("/").split("/", 1)[0].lower()
    if head in ("standard_ebooks", "ccel", "gutenberg"):
        return head
    return ""


def is_edition_in_cooldown(source_id: str, edition_key: str) -> bool:
    now = time.monotonic()
    upstream = _edition_upstream(source_id, edition_key)
    with _channel_lock:
        exp = _failed_editions.get((source_id, edition_key))
        if exp is not None:
            if now < exp:
                return True
            _failed_editions.pop((source_id, edition_key), None)
        if upstream:
            u_exp = _degraded_upstreams.get(upstream)
            if u_exp is not None:
                if now < u_exp:
                    return True
                _degraded_upstreams.pop(upstream, None)
    return False
RETRYABLE_STATUSES = frozenset({429, 502, 503, 504})

SE_HOSTS = frozenset({"standardebooks.org", "www.standardebooks.org"})
CCEL_HOSTS = frozenset({"www.ccel.org", "ccel.org"})
GUTENBERG_HOSTS = frozenset({"www.gutenberg.org", "gutenberg.org"})
_BUNDLED_CCEL_INDEX_PATH = Path(__file__).resolve().parent / "data" / "ccel_index.json.gz"

_STOP_WORDS = frozenset({
    "the", "a", "an", "of", "and", "in", "on", "to", "for", "by", "with", "at", "from",
})
_TOKEN_RE = re.compile(r"[a-z0-9]+", re.IGNORECASE)
_NOISE_CHAR_RE = re.compile(r"[\ufffd\x00-\x08\x0b\x0c\x0e-\x1f]")


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def migrate(store) -> None:
    source_plugins.migrate(store)
    store.executescript(
        """
        CREATE TABLE IF NOT EXISTS wr_source_cache(
          cache_key TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          fetched_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS wr_edition_quality(
          source_id TEXT NOT NULL,
          edition_key TEXT NOT NULL,
          book_id INTEGER,
          title TEXT NOT NULL DEFAULT '',
          author TEXT NOT NULL DEFAULT '',
          format_kind TEXT NOT NULL DEFAULT 'native_epub',
          format_label TEXT NOT NULL DEFAULT 'EPUB',
          chapter_count INTEGER NOT NULL DEFAULT 0,
          word_count INTEGER NOT NULL DEFAULT 0,
          noise_ratio REAL NOT NULL DEFAULT 0,
          quality_score INTEGER NOT NULL DEFAULT 0,
          quality_summary TEXT NOT NULL DEFAULT '',
          rating INTEGER,
          rating_note TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (source_id, edition_key)
        );
        CREATE INDEX IF NOT EXISTS idx_wr_edition_quality_book
          ON wr_edition_quality(book_id);
        """
    )


def _build_ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    try:
        import certifi
        ctx.load_verify_locations(cafile=certifi.where())
    except Exception:
        pass
    return ctx


def _validate_host(url: str, allowed_hosts: frozenset[str]) -> str:
    parsed = urllib.parse.urlsplit(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in allowed_hosts:
        raise ValueError(f"不允许访问的书源地址：{url}")
    return url


def _has_env_proxy() -> bool:
    return any(
        os.environ.get(k, "").strip()
        for k in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy")
    )


def _make_httpx_client(ssl_ctx: ssl.SSLContext, timeout: float, *, ipv4_only: bool = False) -> httpx.Client:
    kwargs: dict[str, Any] = {
        "verify": ssl_ctx,
        "timeout": httpx.Timeout(timeout, connect=min(6.0, timeout)),
        "follow_redirects": False,
        "trust_env": True,
    }
    if ipv4_only and not _has_env_proxy():
        kwargs["transport"] = httpx.HTTPTransport(verify=ssl_ctx, local_address="0.0.0.0")
    return httpx.Client(**kwargs)


def _classify_network_error(exc: Exception, source_label: str, host: str) -> str:
    if isinstance(exc, httpx.ConnectTimeout):
        return (
            f"当前网络暂时连不上 {source_label}。"
            "可点上方「书库连接」启用官方直连，或改试下方其他版本 / 导入本地文件。"
        )
    if isinstance(exc, httpx.ReadTimeout):
        return (
            f"{source_label} 下载等待超时，建议稍后重试或改试下方其他版本。"
        )
    if isinstance(exc, (httpx.ConnectError, ssl.SSLError, OSError)):
        return (
            f"当前网络暂时无法直连 {source_label}。"
            "可点上方「书库连接」启用官方直连，或导入本地 EPUB / PDF。"
        )
    if isinstance(exc, httpx.HTTPStatusError):
        code = exc.response.status_code
        if code in (403, 451):
            return (
                f"当前网络暂时无法直接访问 {source_label}，建议改用官方直连书库或尝试其他版本。"
            )
        return f"{source_label} 暂时繁忙，无法下载此版本，建议稍后重试或改试下方其他版本。"
    return f"{source_label} 暂时无法下载此版本，请稍后重试或改试下方其他版本。"


def _fetch_bytes(
    url: str,
    allowed_hosts: frozenset[str],
    *,
    timeout: float = DEFAULT_TIMEOUT_S,
    retries: int = 1,
    progress_fn: Callable[[int, int | None], None] | None = None,
    retry_fn: Callable[[int, int], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[bytes, str]:
    """Bounded HTTPS GET with certifi trust, IPv4-first fallback, per-hop host allowlist & retry."""
    _validate_host(url, allowed_hosts)
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml,application/epub+zip,*/*;q=0.8",
        "Accept-Encoding": "gzip, deflate",
    }
    last_exc: Exception | None = None
    attempts = max(1, retries + 1)
    ssl_ctx = _build_ssl_context()

    for attempt in range(attempts):
        if cancel_event is not None and cancel_event.is_set():
            raise HTTPException(499, "下载已取消")
        if attempt > 0 and retry_fn:
            retry_fn(attempt + 1, attempts)
        # Prefer IPv4 on attempt 0 to bypass 5G IPv6 blackholes; fall back to dual-stack on retry.
        use_ipv4 = attempt == 0
        try:
            current_url = url
            with _make_httpx_client(ssl_ctx, timeout, ipv4_only=use_ipv4) as client:
                for _hop in range(MAX_REDIRECTS + 1):
                    if cancel_event is not None and cancel_event.is_set():
                        raise HTTPException(499, "下载已取消")
                    _validate_host(current_url, allowed_hosts)
                    with client.stream("GET", current_url, headers=headers) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308):
                            loc = resp.headers.get("location", "").strip()
                            if not loc:
                                raise ValueError("书源返回空重定向地址")
                            current_url = urllib.parse.urljoin(current_url, loc)
                            continue
                        if resp.status_code in RETRYABLE_STATUSES and attempt + 1 < attempts:
                            last_exc = httpx.HTTPStatusError(
                                f"HTTP {resp.status_code}", request=resp.request, response=resp
                            )
                            break
                        if resp.status_code >= 400:
                            raise httpx.HTTPStatusError(
                                f"HTTP {resp.status_code}", request=resp.request, response=resp
                            )
                        ctype = resp.headers.get("content-type", "")
                        raw_cl = resp.headers.get("content-length", "").strip()
                        has_encoding = bool(resp.headers.get("content-encoding", "").strip())
                        bytes_total = int(raw_cl) if (raw_cl.isdigit() and not has_encoding) else None
                        if progress_fn:
                            progress_fn(0, bytes_total)
                        chunks: list[bytes] = []
                        total = 0
                        last_emit = 0.0
                        for chunk in resp.iter_bytes():
                            if cancel_event is not None and cancel_event.is_set():
                                raise HTTPException(499, "下载已取消")
                            total += len(chunk)
                            if total > MAX_DOWNLOAD_BYTES:
                                raise HTTPException(413, "远端书籍文件超过 20 MB 上限")
                            chunks.append(chunk)
                            if progress_fn:
                                now = time.monotonic()
                                if now - last_emit >= 0.08 or (bytes_total and total >= bytes_total):
                                    last_emit = now
                                    progress_fn(total, bytes_total)
                        if progress_fn:
                            progress_fn(total, bytes_total or total)
                        return b"".join(chunks), ctype
                else:
                    raise ValueError("书源重定向次数过多")
        except HTTPException:
            raise
        except ValueError:
            raise
        except (httpx.TransportError, ssl.SSLError, OSError) as exc:
            last_exc = exc
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code in RETRYABLE_STATUSES and attempt + 1 < attempts:
                last_exc = exc
            else:
                raise
        if attempt + 1 < attempts:
            time.sleep(0.35 * (attempt + 1))

    raise last_exc or RuntimeError(f"书源请求失败：{url}")


def probe_sources_health(store=None, timeout: float = 6.0, *, force: bool = False) -> dict:
    """Fast parallel reachability probe for enabled built-in and external book source plugins."""
    enabled_builtins = (
        source_plugins.enabled_builtin_sources(store)
        if store is not None
        else {"standard_ebooks", "ccel", "gutenberg"}
    )
    externals = source_plugins.enabled_external_plugins(store) if store is not None else []
    cache_key = ",".join(sorted(enabled_builtins)) + "|" + ",".join(
        f"{p['plugin_id']}:{p.get('manifest_url', '')}" for p in externals
    )
    if not force:
        with _health_cache_lock:
            cached = _health_cache["data"]
            if (
                cached is not None
                and _health_cache["key"] == cache_key
                and (time.monotonic() - _health_cache["checked_at"]) < HEALTH_CACHE_TTL_S
            ):
                return cached
    builtin_targets = [
        item
        for item in (
            ("standard_ebooks", "Standard Ebooks", "https://standardebooks.org/ebooks", "standardebooks.org"),
            ("ccel", "CCEL", "https://www.ccel.org/", "www.ccel.org"),
            ("gutenberg", "Gutenberg", "https://www.gutenberg.org/", "www.gutenberg.org"),
        )
        if item[0] in enabled_builtins
    ]
    ssl_ctx = _build_ssl_context()
    headers = {"User-Agent": USER_AGENT, "Accept": "text/html,*/*;q=0.5"}

    def check_builtin(item: tuple[str, str, str, str]) -> tuple[str, dict]:
        sid, label, url, host = item
        t0 = time.monotonic()
        try:
            with _make_httpx_client(ssl_ctx, timeout, ipv4_only=True) as client:
                resp = client.head(url, headers=headers)
            ms = round((time.monotonic() - t0) * 1000)
            ok = 200 <= resp.status_code < 400
            err_kind = "" if ok else ("blocked" if resp.status_code in (403, 429, 451) else "http")
            return sid, {
                "ok": ok,
                "label": label,
                "host": host,
                "latency_ms": ms,
                "status_code": resp.status_code,
                "error_kind": err_kind,
                "kind": "builtin",
            }
        except (httpx.ConnectTimeout, httpx.ReadTimeout):
            return sid, {"ok": False, "label": label, "host": host, "latency_ms": None, "error_kind": "timeout", "kind": "builtin"}
        except Exception:
            return sid, {"ok": False, "label": label, "host": host, "latency_ms": None, "error_kind": "network", "kind": "builtin"}

    results: dict[str, dict] = {}
    max_workers = max(1, min(6, len(builtin_targets) + len(externals)))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futs = [pool.submit(check_builtin, item) for item in builtin_targets]
        ext_futs = [(p["plugin_id"], pool.submit(source_plugins.probe_external_plugin, p, timeout)) for p in externals]
        for f in futs:
            sid, info = f.result()
            results[sid] = info
            if not externals:
                _mark_upstream_health(sid, bool(info.get("ok")))
        for pid, ef in ext_futs:
            ext_info = ef.result()
            results[pid] = ext_info
            for up_k, up_ok in (ext_info.get("upstreams") or {}).items():
                _mark_upstream_health(up_k, bool(up_ok))
            for deg in (ext_info.get("degraded_upstreams") or []):
                _mark_upstream_health(deg, False)

    ok_count = sum(1 for v in results.values() if v["ok"])
    ext_ok = sum(1 for pid, _ in ext_futs if results.get(pid, {}).get("ok"))
    payload = {
        "all_ok": bool(results) and ok_count == len(results),
        "any_ok": ok_count > 0,
        "enabled_count": len(results),
        "external_count": len(externals),
        "external_ok": ext_ok,
        "sources": results,
    }
    with _health_cache_lock:
        _health_cache["checked_at"] = time.monotonic()
        _health_cache["key"] = cache_key
        _health_cache["data"] = payload
    return payload


def _cache_get(store, key: str) -> Any | None:
    row = store.query_one(
        "SELECT payload, fetched_at FROM wr_source_cache WHERE cache_key=?",
        (key,),
    )
    if not row:
        return None
    try:
        ts = datetime.fromisoformat(row["fetched_at"])
        if datetime.now(timezone.utc) - ts > timedelta(days=CACHE_TTL_DAYS):
            return None
        return json.loads(row["payload"])
    except (ValueError, TypeError):
        return None


def _cache_set(store, key: str, payload: Any) -> None:
    store.execute(
        "INSERT OR REPLACE INTO wr_source_cache(cache_key, payload, fetched_at) VALUES(?,?,?)",
        (key, json.dumps(payload, ensure_ascii=False), _utc_now()),
    )


def _tokenize(text: str) -> list[str]:
    return [m.group(0).lower() for m in _TOKEN_RE.finditer(text or "")]


def _significant_tokens(text: str) -> list[str]:
    tokens = _tokenize(text)
    filtered = [t for t in tokens if t not in _STOP_WORDS]
    return filtered or tokens


def _match_score(query: str, title: str, author: str) -> float:
    """Return relevance score 0..100 with typo & voice-dictation tolerance."""
    q_norm = " ".join(_tokenize(query))
    if not q_norm:
        return 0.0
    t_norm = " ".join(_tokenize(title))
    a_norm = " ".join(_tokenize(author))
    haystack = f"{t_norm} {a_norm}".strip()
    if not haystack:
        return 0.0

    if q_norm == t_norm:
        return 100.0
    t_tokens_list = _tokenize(t_norm)
    q_tokens_raw = _tokenize(q_norm)
    _derivative_words = {"index", "illustrations", "abridged", "companion", "commentary", "workbook"}
    has_derivative = any(w in t_tokens_list and w not in q_tokens_raw for w in _derivative_words)
    if q_norm in t_norm:
        base = 94.0 if len(t_tokens_list) <= len(q_tokens_raw) + 2 else 85.0
        return round(base - (14.0 if has_derivative else 0.0), 2)

    q_tokens = _significant_tokens(query)
    raw_tokens = _tokenize(query)
    hay_tokens = _tokenize(haystack)
    title_tokens = set(t_tokens_list)
    author_tokens = set(_tokenize(a_norm))

    if not q_tokens:
        return 0.0

    # Also build adjacent merged pairs from raw query tokens so voice-to-text
    # splits like "book of" -> "bookof" can match "berkhof".
    merged_pairs = {
        raw_tokens[i] + raw_tokens[i + 1]
        for i in range(len(raw_tokens) - 1)
        if len(raw_tokens[i]) <= 5 and len(raw_tokens[i + 1]) <= 4
    }

    matched = 0.0
    title_hits = 0
    author_hits = 0
    for qt in q_tokens:
        if qt in title_tokens:
            matched += 1.0
            title_hits += 1
        elif qt in author_tokens:
            matched += 1.0
            author_hits += 1
        elif any(ht.startswith(qt) or (len(qt) >= 4 and qt in ht) for ht in hay_tokens):
            matched += 0.85
            if any(ht.startswith(qt) for ht in author_tokens):
                author_hits += 1
            else:
                title_hits += 1
        else:
            best = max((SequenceMatcher(None, qt, ht).ratio() for ht in hay_tokens), default=0.0)
            if best >= 0.74:
                matched += best * 0.85
                if any(SequenceMatcher(None, qt, at).ratio() >= 0.74 for at in author_tokens):
                    author_hits += 1

    # Bonus if an adjacent voice-split token pair closely matches the author (e.g. "book of" -> "berkhof").
    if author_hits == 0 and merged_pairs and author_tokens:
        pair_best = max(
            (
                SequenceMatcher(None, mp, at).ratio()
                for mp in merged_pairs
                for at in author_tokens
                if mp[0] == at[0] and len(at) >= 5
            ),
            default=0.0,
        )
        if pair_best >= 0.60:
            matched += 0.9
            author_hits += 1

    coverage = min(1.0, matched / len(q_tokens))
    if coverage < 0.45:
        return 0.0

    score = coverage * 84.0
    if title_hits > 0 and author_hits > 0:
        score += 12.0
    elif t_norm.startswith(" ".join(q_tokens[:2])):
        score += 6.0
    # Slight preference for core works over indexes/illustrations/abridgements when tied.
    if has_derivative:
        score -= 10.0
    return round(min(99.0, max(0.0, score)), 2)


# ---------------------------------------------------------------------------
# Source 1: Standard Ebooks (tier 1 — handcrafted editorial EPUB)
# ---------------------------------------------------------------------------

_SE_ITEM_RE = re.compile(
    r'<li\s+typeof="schema:Book"\s+about="(/ebooks/[^"]+)"[^>]*>(.*?)</li>',
    re.S,
)
_SE_NAME_RE = re.compile(r'property="schema:name">([^<]+)<')


def _relaxed_remote_query(query: str) -> str | None:
    """When a 3+ word query has a typo or extra words, build a shorter 2-token probe."""
    sig = _significant_tokens(query)
    if len(sig) < 3:
        return None
    top = sorted(sig, key=lambda t: (-len(t), sig.index(t)))[:2]
    relaxed = " ".join(top)
    return relaxed if relaxed.lower() != " ".join(sig).lower() else None


def _parse_standard_ebooks_hits(page: str, query: str, limit: int) -> list[dict]:
    results: list[dict] = []
    for slug, block in _SE_ITEM_RE.findall(page):
        names = [html.unescape(n).strip() for n in _SE_NAME_RE.findall(block)]
        if not names:
            continue
        title = names[0]
        author = ", ".join(names[1:]) if len(names) > 1 else ""
        score = _match_score(query, title, author)
        if score <= 0:
            continue
        results.append(
            {
                "source_id": "standard_ebooks",
                "source_label": "Standard Ebooks",
                "edition_key": slug,
                "title": title,
                "author": author,
                "format_kind": "native_epub",
                "format_label": "精排 EPUB",
                "quality_tier": 1,
                "relevance": score,
                "detail_url": f"https://standardebooks.org{slug}",
            }
        )
        if len(results) >= limit:
            break
    return results


def _search_standard_ebooks(query: str, limit: int = 8) -> list[dict]:
    url = "https://standardebooks.org/ebooks?query=" + urllib.parse.quote_plus(query)
    raw, _ = _fetch_bytes(url, SE_HOSTS, timeout=12.0, retries=1)
    results = _parse_standard_ebooks_hits(raw.decode("utf-8", "replace"), query, limit)
    if not results:
        relaxed = _relaxed_remote_query(query)
        if relaxed:
            r_url = "https://standardebooks.org/ebooks?query=" + urllib.parse.quote_plus(relaxed)
            raw2, _ = _fetch_bytes(r_url, SE_HOSTS, timeout=10.0, retries=1)
            results = _parse_standard_ebooks_hits(raw2.decode("utf-8", "replace"), query, limit)
    return results


def _download_standard_ebooks_epub(
    slug: str,
    *,
    progress_fn: Callable[[int, int | None], None] | None = None,
    retry_fn: Callable[[int, int], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> bytes:
    if not slug.startswith("/ebooks/") or ".." in slug:
        raise HTTPException(400, "无效的 Standard Ebooks 书籍标识")
    stem = slug[len("/ebooks/"):].strip("/").replace("/", "_")
    page_url = f"https://standardebooks.org{slug}/downloads/{stem}.epub"
    try:
        data, ctype = _fetch_bytes(
            page_url, SE_HOSTS, timeout=20.0, retries=1, retry_fn=retry_fn, cancel_event=cancel_event
        )
        if data[:2] == b"PK":
            if progress_fn:
                progress_fn(len(data), len(data))
            return data
        text = data.decode("utf-8", "replace")
        match = re.search(
            r'<meta[^>]+http-equiv="refresh"[^>]+url=([^"\s>]+)',
            text,
            re.IGNORECASE,
        )
        if not match:
            raise HTTPException(502, "未能从 Standard Ebooks 获取 EPUB 下载地址")
        next_url = urllib.parse.urljoin("https://standardebooks.org", html.unescape(match.group(1)))
        epub_bytes, _ = _fetch_bytes(
            next_url, SE_HOSTS, timeout=25.0, retries=1, progress_fn=progress_fn, retry_fn=retry_fn, cancel_event=cancel_event
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(502, _classify_network_error(exc, "Standard Ebooks", "standardebooks.org")) from exc
    if epub_bytes[:2] != b"PK":
        raise HTTPException(502, "Standard Ebooks 返回的文件不是有效的 EPUB")
    return epub_bytes


# ---------------------------------------------------------------------------
# Source 2: CCEL (tier 2 — native EPUB or on-device ThML XML → EPUB)
# ---------------------------------------------------------------------------

_CCEL_TITLE_ENTRY_RE = re.compile(
    r'<a\s+href="/ccel/([^/"]+)/([^/"]+)\.html">\s*([^<]+?)\s*</a>\s*'
    r'<span\s+class="authorName">\s*\(\s*<a[^>]*>\s*([^<]+?)\s*</a>\s*\)',
    re.S,
)
_CCEL_AUTHOR_ENTRY_RE = re.compile(
    r'id="author_link_([a-z0-9_-]+)"[^>]*>([^<]+)<',
    re.S | re.IGNORECASE,
)
_CCEL_WORK_LINK_RE = re.compile(
    r'href="(?:https?://(?:www\.)?ccel\.org)?/ccel/([a-z0-9_-]+)/([a-z0-9_-]+)(?:/\2|\.html)?"[^>]*>\s*([^<]{2,140}?)\s*<',
    re.IGNORECASE,
)


def _ccel_title_letter_entries(store, letter: str) -> list[dict]:
    letter = letter.upper()
    if not ("A" <= letter <= "Z"):
        return []
    key = f"ccel:title:{letter}"
    cached = _cache_get(store, key)
    if cached is not None:
        return cached
    raw, _ = _fetch_bytes(f"https://www.ccel.org/index/title/{letter}", CCEL_HOSTS, timeout=15.0)
    text = raw.decode("utf-8", "replace")
    entries = []
    seen = set()
    for author_slug, work_slug, title, author in _CCEL_TITLE_ENTRY_RE.findall(text):
        ek = f"{author_slug.lower()}/{work_slug.lower()}"
        if ek in seen:
            continue
        seen.add(ek)
        entries.append(
            {
                "edition_key": ek,
                "author_slug": author_slug.lower(),
                "work_slug": work_slug.lower(),
                "title": " ".join(html.unescape(title).split()),
                "author": " ".join(html.unescape(author).split()),
            }
        )
    _cache_set(store, key, entries)
    return entries


def _ccel_author_letter_entries(store, letter: str) -> list[dict]:
    letter = letter.upper()
    if not ("A" <= letter <= "Z"):
        return []
    key = f"ccel:author:{letter}"
    cached = _cache_get(store, key)
    if cached is not None:
        return cached
    raw, _ = _fetch_bytes(f"https://www.ccel.org/index/author/{letter}", CCEL_HOSTS, timeout=15.0)
    text = raw.decode("utf-8", "replace")
    entries = []
    seen = set()
    for slug, label in _CCEL_AUTHOR_ENTRY_RE.findall(text):
        slug_l = slug.lower()
        if slug_l in seen:
            continue
        seen.add(slug_l)
        clean = " ".join(html.unescape(label).split())
        clean = re.sub(r"\s*\([^)]*\)\s*$", "", clean).strip()
        if "," in clean:
            parts = [p.strip() for p in clean.split(",", 1)]
            clean = f"{parts[1]} {parts[0]}".strip()
        entries.append({"author_slug": slug_l, "author": clean})
    _cache_set(store, key, entries)
    return entries


def _ccel_author_works(store, author_slug: str, author_name: str) -> list[dict]:
    key = f"ccel:works:{author_slug}"
    cached = _cache_get(store, key)
    if cached is not None:
        return cached
    raw, _ = _fetch_bytes(f"https://www.ccel.org/ccel/{author_slug}", CCEL_HOSTS, timeout=15.0)
    text = raw.decode("utf-8", "replace")
    works = []
    seen = set()
    for a_slug, w_slug, title in _CCEL_WORK_LINK_RE.findall(text):
        if a_slug.lower() != author_slug:
            continue
        w_l = w_slug.lower()
        t_clean = " ".join(html.unescape(title).split())
        if w_l in seen or not t_clean or t_clean.lower() in {"info", "read", "author info"}:
            continue
        seen.add(w_l)
        works.append(
            {
                "edition_key": f"{author_slug}/{w_l}",
                "author_slug": author_slug,
                "work_slug": w_l,
                "title": t_clean,
                "author": author_name,
            }
        )
    _cache_set(store, key, works)
    return works


@lru_cache(maxsize=1)
def _load_bundled_ccel_index() -> list[dict]:
    if not _BUNDLED_CCEL_INDEX_PATH.is_file():
        return []
    try:
        rows = json.loads(gzip.decompress(_BUNDLED_CCEL_INDEX_PATH.read_bytes()).decode("utf-8"))
    except Exception:
        return []
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 3:
            continue
        ek = str(row[0]).strip().lower()
        parts = ek.split("/", 1)
        if len(parts) != 2:
            continue
        out.append(
            {
                "edition_key": ek,
                "author_slug": parts[0],
                "work_slug": parts[1],
                "title": str(row[1]),
                "author": str(row[2]),
            }
        )
    return out


def _search_ccel(store, query: str, limit: int = 8) -> list[dict]:
    sig = _significant_tokens(query)
    if not sig:
        return []
    candidates: dict[str, dict] = {}

    bundled = _load_bundled_ccel_index()
    if bundled:
        for item in bundled:
            candidates[item["edition_key"]] = item
    else:
        title_letter = sig[0][0].upper() if "A" <= sig[0][0].upper() <= "Z" else ""
        author_letter = ""
        for tok in reversed(sig):
            ch = tok[0].upper()
            if "A" <= ch <= "Z":
                author_letter = ch
                break

        title_entries: list[dict] = []
        author_entries: list[dict] = []
        errors: list[Exception] = []
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_title = pool.submit(_ccel_title_letter_entries, store, title_letter) if title_letter else None
            f_author = pool.submit(_ccel_author_letter_entries, store, author_letter) if author_letter else None
            if f_title:
                try:
                    title_entries = f_title.result(timeout=14.0)
                except Exception as exc:
                    errors.append(exc)
            if f_author:
                try:
                    author_entries = f_author.result(timeout=14.0)
                except Exception as exc:
                    errors.append(exc)
        if not title_entries and not author_entries and errors:
            raise errors[0]

        for item in title_entries:
            candidates[item["edition_key"]] = item

        matched_authors = []
        for au in author_entries:
            au_tokens = _tokenize(au["author"]) + [au["author_slug"]]
            if any(
                t in au_tokens or SequenceMatcher(None, t, at).ratio() >= 0.8
                for t in sig
                for at in au_tokens
            ):
                matched_authors.append(au)
        for au in matched_authors[:2]:
            try:
                for item in _ccel_author_works(store, au["author_slug"], au["author"]):
                    candidates.setdefault(item["edition_key"], item)
            except Exception:
                continue

    scored: list[dict] = []
    for item in candidates.values():
        score = _match_score(query, item["title"], item["author"])
        if score <= 0:
            continue
        scored.append(
            {
                "source_id": "ccel",
                "source_label": "CCEL 经典书库",
                "edition_key": item["edition_key"],
                "title": item["title"],
                "author": item["author"],
                "format_kind": "native_epub",
                "format_label": "权威 EPUB",
                "quality_tier": 2,
                "relevance": score,
                "detail_url": f"https://www.ccel.org/ccel/{item['edition_key']}.html",
            }
        )
    scored.sort(key=lambda r: (-r["relevance"], r["title"]))
    return scored[:limit]


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if isinstance(tag, str) else ""


def _thml_inner_text(node: ET.Element) -> str:
    parts: list[str] = []
    if node.text:
        parts.append(node.text)
    for child in node:
        ctag = _local_tag(child.tag)
        if ctag in {"note", "pb", "index"}:
            if child.tail:
                parts.append(child.tail)
            continue
        parts.append(_thml_inner_text(child))
        if child.tail:
            parts.append(child.tail)
    return " ".join("".join(parts).split())


def thml_xml_to_epub_bytes(
    xml_bytes: bytes,
    *,
    fallback_title: str = "Untitled",
    fallback_author: str = "",
) -> bytes:
    """Convert CCEL ThML XML into a clean, chaptered standard EPUB zip in memory."""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise HTTPException(502, f"CCEL XML 解析失败：{exc}") from exc

    title = fallback_title
    author = fallback_author
    for elem in root.iter():
        tag = _local_tag(elem.tag)
        if tag == "dc.title" and (elem.text or "").strip():
            title = " ".join(elem.text.split())
        elif tag == "dc.creator" and (elem.text or "").strip() and not author:
            author = " ".join(elem.text.split())

    body = None
    for elem in root.iter():
        if _local_tag(elem.tag) == "thml.body":
            body = elem
            break
    if body is None:
        body = root

    chapters: list[tuple[str, list[tuple[str, str]]]] = []

    def collect_blocks(container: ET.Element) -> list[tuple[str, str]]:
        blocks: list[tuple[str, str]] = []
        for child in container:
            tag = _local_tag(child.tag)
            if tag in {"div1", "div2", "div3", "div4", "div5"}:
                continue
            if tag in {"h1", "h2", "h3", "h4"}:
                txt = _thml_inner_text(child)
                if txt:
                    blocks.append((tag, txt))
            elif tag in {"p", "blockquote"}:
                txt = _thml_inner_text(child)
                if txt:
                    blocks.append((tag, txt))
            elif tag in {"ul", "ol"}:
                for li in child:
                    if _local_tag(li.tag) == "li":
                        txt = _thml_inner_text(li)
                        if txt:
                            blocks.append(("li", txt))
            elif tag in {"div", "verse", "l"}:
                blocks.extend(collect_blocks(child))
                if not blocks:
                    txt = _thml_inner_text(child)
                    if txt:
                        blocks.append(("p", txt))
        return blocks

    def walk_div(node: ET.Element, ancestors: list[str]) -> None:
        div_title = " ".join((node.attrib.get("title") or "").split())
        own_blocks = collect_blocks(node)
        child_divs = [c for c in node if _local_tag(c.tag) in {"div1", "div2", "div3", "div4", "div5"}]
        label = div_title or (ancestors[-1] if ancestors else title)
        if own_blocks:
            heading = label if not ancestors or label == ancestors[-1] else f"{ancestors[-1]} — {label}"
            chapters.append((heading[:180], own_blocks))
        next_anc = ancestors + ([div_title] if div_title else [])
        for cdiv in child_divs:
            walk_div(cdiv, next_anc[-2:])

    top_divs = [c for c in body if _local_tag(c.tag) in {"div1", "div2", "div3"}]
    if top_divs:
        for d in top_divs:
            walk_div(d, [])
    else:
        blocks = collect_blocks(body)
        if blocks:
            chapters.append((title, blocks))

    if not chapters:
        raise HTTPException(502, "CCEL XML 中未提取到有效章节正文")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>'
            "</rootfiles></container>",
        )
        manifest_items = ['<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>']
        spine_items = []
        nav_points = []
        for idx, (ch_title, blocks) in enumerate(chapters, start=1):
            fname = f"ch_{idx:03d}.xhtml"
            item_id = f"ch{idx:03d}"
            manifest_items.append(f'<item id="{item_id}" href="{fname}" media-type="application/xhtml+xml"/>')
            spine_items.append(f'<itemref idref="{item_id}"/>')
            esc_title = html.escape(ch_title)
            nav_points.append(
                f'<navPoint id="nav{idx}" playOrder="{idx}">'
                f'<navLabel><text>{esc_title}</text></navLabel>'
                f'<content src="{fname}"/></navPoint>'
            )
            body_html = [f"<h1>{esc_title}</h1>"]
            for btag, btxt in blocks:
                safe = html.escape(btxt)
                if btag == "li":
                    body_html.append(f"<p>• {safe}</p>")
                elif btag in {"h1", "h2", "h3", "h4"}:
                    body_html.append(f"<h2>{safe}</h2>")
                elif btag == "blockquote":
                    body_html.append(f"<blockquote><p>{safe}</p></blockquote>")
                else:
                    body_html.append(f"<p>{safe}</p>")
            xhtml = (
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<!DOCTYPE html>'
                '<html xmlns="http://www.w3.org/1999/xhtml" lang="en">'
                f"<head><title>{esc_title}</title></head>"
                f"<body>{''.join(body_html)}</body></html>"
            )
            zf.writestr(f"OEBPS/{fname}", xhtml)

        esc_book_title = html.escape(title)
        esc_book_author = html.escape(author)
        opf = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">'
            '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
            '<dc:identifier id="uid">easysink-ccel-converted</dc:identifier>'
            f"<dc:title>{esc_book_title}</dc:title>"
            f"<dc:creator>{esc_book_author}</dc:creator>"
            "<dc:language>en</dc:language>"
            "</metadata>"
            f"<manifest>{''.join(manifest_items)}</manifest>"
            f'<spine toc="ncx">{"".join(spine_items)}</spine>'
            "</package>"
        )
        ncx = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
            f"<docTitle><text>{esc_book_title}</text></docTitle>"
            f"<navMap>{''.join(nav_points)}</navMap>"
            "</ncx>"
        )
        zf.writestr("OEBPS/content.opf", opf)
        zf.writestr("OEBPS/toc.ncx", ncx)
    return buf.getvalue()


def _download_ccel_epub(
    edition_key: str,
    *,
    fallback_title: str = "",
    fallback_author: str = "",
    progress_fn: Callable[[int, int | None], None] | None = None,
    stage_fn: Callable[[str], None] | None = None,
    retry_fn: Callable[[int, int], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[bytes, str, str]:
    """Download CCEL native EPUB if available, else convert CCEL ThML XML → EPUB."""
    force_xml = edition_key.endswith(":xml")
    clean_key = edition_key[:-4] if force_xml else edition_key
    parts = clean_key.strip("/").split("/")
    if len(parts) != 2 or not all(re.fullmatch(r"[a-z0-9_-]+", p) for p in parts):
        raise HTTPException(400, f"无效的 CCEL 书籍标识：{edition_key}")
    author_slug, work_slug = parts

    if not force_xml:
        epub_url = f"https://www.ccel.org/ccel/{author_slug}/{work_slug}/cache/{work_slug}.epub"
        try:
            data, _ = _fetch_bytes(
                epub_url,
                CCEL_HOSTS,
                timeout=25.0,
                retries=1,
                progress_fn=progress_fn,
                retry_fn=retry_fn,
                cancel_event=cancel_event,
            )
            if data[:2] == b"PK":
                return data, "native_epub", "权威 EPUB"
        except HTTPException as exc:
            if exc.status_code == 499:
                raise
        except httpx.HTTPStatusError as exc:
            # Only fall back to ThML XML when the cached EPUB does not exist (404/410).
            # 403/429/451 means the host blocked direct access—surface cleanly without retrying .xml.
            if exc.response.status_code not in (404, 410):
                raise HTTPException(502, _classify_network_error(exc, "CCEL", "www.ccel.org")) from exc
        except (httpx.TransportError, ssl.SSLError, OSError) as exc:
            # Fail fast: if www.ccel.org itself is unreachable/timed out, trying .xml on the
            # same unreachable host would only double the hang.
            raise HTTPException(502, _classify_network_error(exc, "CCEL", "www.ccel.org")) from exc

    xml_url = f"https://www.ccel.org/ccel/{author_slug}/{work_slug}.xml"
    try:
        xml_bytes, _ = _fetch_bytes(
            xml_url,
            CCEL_HOSTS,
            timeout=25.0,
            retries=1,
            progress_fn=progress_fn,
            retry_fn=retry_fn,
            cancel_event=cancel_event,
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(502, _classify_network_error(exc, "CCEL", "www.ccel.org")) from exc
    if stage_fn:
        stage_fn("converting")
    epub_bytes = thml_xml_to_epub_bytes(
        xml_bytes,
        fallback_title=fallback_title or work_slug,
        fallback_author=fallback_author or author_slug,
    )
    return epub_bytes, "converted_epub", "校对转 EPUB"


# ---------------------------------------------------------------------------
# Source 3: Project Gutenberg (tier 3 — synced offline catalog or live search)
# ---------------------------------------------------------------------------

_GB_BOOKLINK_RE = re.compile(r'<li\s+class="booklink">(.*?)</li>', re.S)
_GB_EBOOK_ID_RE = re.compile(r'href="/ebooks/(\d+)"')
_GB_TITLE_RE = re.compile(r'<span\s+class="title">(.*?)</span>', re.S)
_GB_SUBTITLE_RE = re.compile(r'<span\s+class="subtitle">(.*?)</span>', re.S)
_TAG_STRIP_RE = re.compile(r"<[^>]+>")


def _parse_gutenberg_live_hits(body: str, query: str, limit: int) -> list[dict]:
    results: list[dict] = []
    seen_ids: set[str] = set()
    for block in _GB_BOOKLINK_RE.findall(body):
        m_id = _GB_EBOOK_ID_RE.search(block)
        m_title = _GB_TITLE_RE.search(block)
        if not m_id or not m_title:
            continue
        gid = m_id.group(1)
        if gid in seen_ids:
            continue
        seen_ids.add(gid)
        title = " ".join(html.unescape(_TAG_STRIP_RE.sub("", m_title.group(1))).split())
        m_sub = _GB_SUBTITLE_RE.search(block)
        author = " ".join(html.unescape(_TAG_STRIP_RE.sub("", m_sub.group(1))).split()) if m_sub else ""
        score = _match_score(query, title, author)
        if score <= 0:
            continue
        results.append(
            {
                "source_id": "gutenberg",
                "source_label": "Project Gutenberg",
                "edition_key": gid,
                "title": title,
                "author": author,
                "format_kind": "native_epub",
                "format_label": "公版 EPUB",
                "quality_tier": 3,
                "relevance": score,
                "detail_url": f"https://www.gutenberg.org/ebooks/{gid}",
            }
        )
        if len(results) >= limit:
            break
    return results


def _search_gutenberg_live(query: str, limit: int = 8) -> list[dict]:
    url = "https://www.gutenberg.org/ebooks/search/?query=" + urllib.parse.quote_plus(query)
    raw, _ = _fetch_bytes(url, GUTENBERG_HOSTS, timeout=12.0, retries=1)
    results = _parse_gutenberg_live_hits(raw.decode("utf-8", "replace"), query, limit)
    if not results:
        relaxed = _relaxed_remote_query(query)
        if relaxed:
            r_url = "https://www.gutenberg.org/ebooks/search/?query=" + urllib.parse.quote_plus(relaxed)
            raw2, _ = _fetch_bytes(r_url, GUTENBERG_HOSTS, timeout=10.0, retries=1)
            results = _parse_gutenberg_live_hits(raw2.decode("utf-8", "replace"), query, limit)
    return results


def _search_gutenberg(store, query: str, limit: int = 8) -> tuple[list[dict], dict]:
    status = gutenberg_catalog.catalog_status(store)
    if not status.get("synced"):
        try:
            live_items = _search_gutenberg_live(query, limit=limit)
            return live_items, {"ok": True, "synced": False, "live": True, "count": len(live_items)}
        except Exception as exc:
            return [], {
                "ok": False,
                "synced": False,
                "live": True,
                "error": str(exc)[:120] or type(exc).__name__,
                "count": 0,
            }
    res = gutenberg_catalog.search_catalog(store, query=query, limit=limit)
    results = []
    for item in res.get("items", []):
        gid = str(item["gutenberg_id"])
        title = item.get("title") or ""
        author = item.get("author") or ""
        score = _match_score(query, title, author)
        if score <= 0:
            score = 62.0
        results.append(
            {
                "source_id": "gutenberg",
                "source_label": "Project Gutenberg",
                "edition_key": gid,
                "title": title,
                "author": author,
                "format_kind": "native_epub",
                "format_label": "公版 EPUB",
                "quality_tier": 3,
                "relevance": score,
                "detail_url": f"https://www.gutenberg.org/ebooks/{gid}",
            }
        )
    return results, {"ok": True, "synced": True, "live": False, "count": len(results)}


# ---------------------------------------------------------------------------
# Automatic Local Quality Inspection & 1–5 Star Rating
# ---------------------------------------------------------------------------

def inspect_book_quality(store, book_id: int) -> dict:
    """Compute objective local readability & structure metrics for an imported book."""
    rows = store.query(
        "SELECT c.idx, c.title, d.word_count, d.text "
        "FROM wr_chapter c JOIN document d ON d.id=c.doc_id "
        "WHERE c.book_id=? ORDER BY c.idx",
        (book_id,),
    )
    chapter_count = len(rows)
    word_count = sum(int(r["word_count"] or 0) for r in rows)
    sampled_chars = 0
    noise_chars = 0
    # Sample up to 12 chapters evenly to keep inspection <30ms even for 100+ chapter tomes.
    step = max(1, chapter_count // 12) if chapter_count else 1
    for r in rows[::step][:12]:
        txt = (r["text"] or "")[:8000]
        sampled_chars += len(txt)
        noise_chars += len(_NOISE_CHAR_RE.findall(txt))
    noise_ratio = round(noise_chars / max(1, sampled_chars), 5)

    score = 88
    if chapter_count >= 5:
        score += 8
    elif chapter_count == 1 and word_count > 30000:
        score -= 22
    if word_count < 300:
        score -= 25
    if noise_ratio > 0.005:
        score -= min(40, int(noise_ratio * 3000))
    score = max(10, min(100, score))

    if word_count >= 10000:
        words_lbl = f"约 {word_count / 10000:.1f} 万词"
    else:
        words_lbl = f"{word_count} 词"

    parts = [f"{chapter_count} 章", words_lbl]
    if chapter_count == 1 and word_count > 30000:
        parts.append("缺少分章目录")
    elif chapter_count >= 3:
        parts.append("目录完整")
    if noise_ratio > 0.005:
        parts.append("含异常字符")
    else:
        parts.append("排版清晰")

    return {
        "chapter_count": chapter_count,
        "word_count": word_count,
        "noise_ratio": noise_ratio,
        "quality_score": score,
        "quality_summary": " · ".join(parts),
    }


def _existing_quality_map(store) -> dict[tuple[str, str], dict]:
    rows = store.query(
        "SELECT q.*, b.id AS live_book_id "
        "FROM wr_edition_quality q "
        "LEFT JOIN wr_book b ON b.id = q.book_id"
    )
    return {(r["source_id"], r["edition_key"]): dict(r) for r in rows}


_CHINESE_CLASSIC_ALIASES: dict[str, str] = {
    "罪与罚": "Crime and Punishment",
    "傲慢与偏见": "Pride and Prejudice",
    "系统神学": "Systematic Theology",
    "沉思录": "Meditations Marcus Aurelius",
    "小王子": "The Little Prince",
    "简爱": "Jane Eyre",
    "简·爱": "Jane Eyre",
    "呼啸山庄": "Wuthering Heights",
    "双城记": "A Tale of Two Cities",
    "远大前程": "Great Expectations",
    "雾都孤儿": "Oliver Twist",
    "基督山伯爵": "The Count of Monte Cristo",
    "战争与和平": "War and Peace",
    "安娜卡列尼娜": "Anna Karenina",
    "安娜·卡列尼娜": "Anna Karenina",
    "卡拉马佐夫兄弟": "The Brothers Karamazov",
    "白鲸": "Moby-Dick",
    "瓦尔登湖": "Walden",
    "天路历程": "The Pilgrim's Progress",
    "忏悔录": "Confessions Augustine",
    "上帝之城": "City of God",
    "基督教要义": "Institutes of the Christian Religion",
    "理想国": "The Republic Plato",
    "神曲": "Divine Comedy",
    "浮士德": "Faust",
    "道德经": "Tao Te Ching",
    "孙子兵法": "The Art of War",
    "悲惨世界": "Les Miserables",
    "福尔摩斯": "Sherlock Holmes",
    "福尔摩斯探案集": "Adventures of Sherlock Holmes",
    "爱丽丝梦游仙境": "Alice's Adventures in Wonderland",
    "鲁滨逊漂流记": "Robinson Crusoe",
    "格林童话": "Grimm's Fairy Tales",
    "伊索寓言": "Aesop's Fables",
    "了不起的盖茨比": "The Great Gatsby",
    "飘": "Gone with the Wind",
    "月亮与六便士": "The Moon and Sixpence",
    "动物农场": "Animal Farm",
    "1984": "Nineteen Eighty-Four",
    "道德情操论": "The Theory of Moral Sentiments",
    "国富论": "The Wealth of Nations",
    "物种起源": "On the Origin of Species",
    "荷马史诗": "The Odyssey",
    "奥德赛": "The Odyssey",
    "伊利亚特": "The Iliad",
    "哈姆雷特": "Hamlet",
    "麦克白": "Macbeth",
    "罗密欧与朱丽叶": "Romeo and Juliet",
    "堂吉诃德": "Don Quixote",
    "变形记": "The Metamorphosis",
    "审判": "The Trial Kafka",
    "道林格雷的画像": "The Picture of Dorian Gray",
    "科学怪人": "Frankenstein",
    "弗兰肯斯坦": "Frankenstein",
    "德古拉": "Dracula",
    "金银岛": "Treasure Island",
    "汤姆索亚历险记": "Adventures of Tom Sawyer",
    "哈克贝利费恩历险记": "Adventures of Huckleberry Finn",
    "小妇人": "Little Women",
    "绿山墙的安妮": "Anne of Green Gables",
    "秘密花园": "The Secret Garden",
    "柳林风声": "The Wind in the Willows",
    "彼得潘": "Peter Pan",
    "时间机器": "The Time Machine",
    "海底两万里": "Twenty Thousand Leagues Under the Sea",
    "环游地球八十天": "Around the World in Eighty Days",
    "茶花女": "The Lady of the Camellias",
    "红与黑": "The Red and the Black",
    "包法利夫人": "Madame Bovary",
    "人间喜剧": "Pere Goriot",
    "死魂灵": "Dead Souls",
    "父与子": "Fathers and Sons",
    "理智与情感": "Sense and Sensibility",
    "爱玛": "Emma Austen",
    "劝导": "Persuasion Austen",
    "大卫科波菲尔": "David Copperfield",
    "圣诞颂歌": "A Christmas Carol",
    "名利场": "Vanity Fair",
    "红字": "The Scarlet Letter",
    "野性的呼唤": "The Call of the Wild",
}


def resolve_search_query(raw_query: str) -> tuple[str, str | None]:
    """Resolve common Chinese classic book titles to English originals for public-domain search."""
    clean = " ".join((raw_query or "").split())
    if not clean:
        return "", None
    key = clean.strip("《》\"' ")
    compact = key.replace(" ", "")
    mapped = _CHINESE_CLASSIC_ALIASES.get(key) or _CHINESE_CLASSIC_ALIASES.get(compact)
    if mapped:
        return mapped, mapped
    for zh, en in _CHINESE_CLASSIC_ALIASES.items():
        if zh in compact and len(zh) >= 2:
            tail = compact.replace(zh, "").strip()
            if not tail or re.fullmatch(r"[A-Za-z0-9\s._-]+", tail):
                resolved = f"{en} {tail}".strip()
                return resolved, resolved
    return clean, None


def search_sources(store, query: str, *, limit: int = 12) -> dict:
    raw_q = " ".join((query or "").split())
    if len(raw_q) < 2:
        raise HTTPException(400, "请输入至少 2 个字符的书名或作者")
    clean_q, resolved_query = resolve_search_query(raw_q)

    enabled_builtins = source_plugins.enabled_builtin_sources(store)
    externals = source_plugins.enabled_external_plugins(store)
    source_status: dict[str, dict] = {}
    all_results: list[dict] = []

    # When an enabled direct relay plugin already aggregates built-in public
    # catalogs, skip redundant direct upstream fetches on the fast path so
    # networks with slow/blocked direct routes don't wait 4-8s on timeouts.
    covered_by_plugin: dict[str, set[str]] = {}
    for p in externals:
        pid = p["plugin_id"]
        cfg = p.get("config") or {}
        covers = set(cfg.get("covers") or [])
        if not covers and (
            pid == "ext:easysink-public-direct"
            or (
                p.get("kind") == source_plugins.PROTOCOL_V1
                and "books.notingwinds.com" in str(p.get("manifest_url") or "")
            )
        ):
            covers = {"standard_ebooks", "ccel", "gutenberg"}
        if covers:
            covered_by_plugin[pid] = covers
    deferred_builtins = set().union(*covered_by_plugin.values()) & set(enabled_builtins)
    direct_builtins = [s for s in enabled_builtins if s not in deferred_builtins]

    def run_se():
        return _search_standard_ebooks(clean_q, limit=6)

    def run_gb():
        return _search_gutenberg(store, clean_q, limit=6)

    def run_ccel():
        return _search_ccel(store, clean_q, limit=8)

    def run_builtins(targets: list[str]) -> None:
        if not targets:
            return
        with ThreadPoolExecutor(max_workers=max(1, min(3, len(targets)))) as bpool:
            f_se = bpool.submit(run_se) if "standard_ebooks" in targets else None
            f_gb = bpool.submit(run_gb) if "gutenberg" in targets else None
            f_ccel = bpool.submit(run_ccel) if "ccel" in targets else None

            if f_ccel:
                try:
                    ccel_items = f_ccel.result(timeout=18.0)
                    all_results.extend(ccel_items)
                    source_status["ccel"] = {"ok": True, "label": "CCEL", "count": len(ccel_items)}
                except Exception as exc:
                    source_status["ccel"] = {
                        "ok": False,
                        "label": "CCEL",
                        "error": str(exc)[:120] or type(exc).__name__,
                        "count": 0,
                    }

            if f_gb:
                try:
                    gb_items, gb_status = f_gb.result(timeout=16.0)
                    source_status["gutenberg"] = {"label": "Gutenberg", **gb_status}
                    all_results.extend(gb_items)
                except Exception as exc:
                    source_status["gutenberg"] = {
                        "ok": False,
                        "label": "Gutenberg",
                        "synced": False,
                        "live": True,
                        "error": str(exc)[:120] or type(exc).__name__,
                        "count": 0,
                    }

            if f_se:
                try:
                    se_items = f_se.result(timeout=16.0)
                    all_results.extend(se_items)
                    source_status["standard_ebooks"] = {"ok": True, "label": "Standard Ebooks", "count": len(se_items)}
                except Exception as exc:
                    source_status["standard_ebooks"] = {
                        "ok": False,
                        "label": "Standard Ebooks",
                        "error": str(exc)[:120] or type(exc).__name__,
                        "count": 0,
                    }

    max_workers = max(1, min(6, len(direct_builtins) + len(externals)))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        f_direct = pool.submit(run_builtins, direct_builtins) if direct_builtins else None
        f_exts = [
            (p, pool.submit(source_plugins.search_external_plugin, p, clean_q, _match_score, limit=6))
            for p in externals
        ]

        if f_direct:
            f_direct.result()

        failed_covered: set[str] = set()
        succeeded_covered: set[str] = set()
        for p, f_ext in f_exts:
            pid = p["plugin_id"]
            try:
                ext_items = f_ext.result(timeout=14.0)
                all_results.extend(ext_items)
                source_status[pid] = {"ok": True, "label": p["name"], "count": len(ext_items), "external": True}
                succeeded_covered.update(covered_by_plugin.get(pid, ()))
            except Exception as exc:
                source_status[pid] = {
                    "ok": False,
                    "label": p["name"],
                    "error": str(exc)[:120] or type(exc).__name__,
                    "count": 0,
                    "external": True,
                }
                failed_covered.update(covered_by_plugin.get(pid, ()))

    # If a covering relay plugin failed and no other relay succeeded for those
    # built-in sources, fall back to direct built-in search automatically.
    fallback_builtins = [s for s in enabled_builtins if s in (failed_covered - succeeded_covered)]
    if fallback_builtins:
        run_builtins(fallback_builtins)

    # Deduplicate built-in editions that are already served through an enabled direct relay plugin
    # (e.g. relay edition_key "ccel/berkhof/systematictheology" supersedes built-in ccel).
    relay_covered: set[str] = set()
    for item in all_results:
        if item["source_id"].startswith("ext:"):
            ek = str(item.get("edition_key") or "").lstrip("/")
            if "/" in ek:
                relay_covered.add(ek)
    if relay_covered:
        all_results = [
            item
            for item in all_results
            if item["source_id"].startswith(("ext:", "opds:"))
            or f"{item['source_id']}/{str(item.get('edition_key') or '').lstrip('/')}" not in relay_covered
        ]

    qmap = _existing_quality_map(store)
    for item in all_results:
        saved = qmap.get((item["source_id"], item["edition_key"]))
        item["existing_book_id"] = saved["live_book_id"] if saved else None
        item["local_rating"] = saved["rating"] if saved else None
        item["quality_summary"] = saved["quality_summary"] if saved else ""
        if saved and saved.get("format_label"):
            item["format_label"] = saved["format_label"]
            item["format_kind"] = saved["format_kind"]

    def rank_key(item: dict) -> tuple:
        rel = float(item.get("relevance") or 0.0)
        # Bucket relevance into strong (>=86), good (>=70), partial (<70) so
        # within equally strong hits, higher editorial quality & user/community ratings win.
        rel_bucket = 0 if rel >= 86 else (1 if rel >= 70 else 2)
        rating = item.get("local_rating")
        if rating is None:
            rating = item.get("community_rating")
        rating_rank = 0 if (rating is not None and float(rating) >= 4.0) else (2 if (rating is not None and float(rating) <= 2.5) else 1)
        return (rel_bucket, rating_rank, int(item["quality_tier"]), -rel, item["title"])

    all_results.sort(key=rank_key)
    # Hide editions/channels already known to be failing or degraded so users never click dead links.
    # Keep raw results only as a last resort if every single candidate is currently in cooldown.
    healthy_results = [
        item for item in all_results if not is_edition_in_cooldown(item["source_id"], item["edition_key"])
    ]
    visible_pool = healthy_results if healthy_results else all_results
    trimmed = visible_pool[: max(1, min(limit, 24))]
    for idx, item in enumerate(trimmed):
        item["recommended"] = idx == 0 and item.get("relevance", 0) >= 70 and (item.get("local_rating") or 5) >= 3

    diagnostics_log.record_event(
        "source.search",
        "search_completed",
        q=clean_q[:60],
        resolved=resolved_query[:60] if resolved_query else None,
        results=len(trimmed),
        sources=",".join(f"{k}:{'ok' if v.get('ok') else 'fail'}" for k, v in source_status.items()),
    )
    return {
        "query": clean_q,
        "resolved_query": resolved_query,
        "results": trimmed,
        "sources": source_status,
    }


def _fmt_bytes(n: int) -> str:
    if n >= 1024 * 1024:
        return f"{n / (1024 * 1024):.1f} MB"
    return f"{max(1, n // 1024)} KB"


def import_source_edition(
    store,
    engine,
    import_epub_fn,
    *,
    source_id: str,
    edition_key: str,
    title: str = "",
    author: str = "",
    replace_book_id: int | None = None,
    fallback_candidates: list[dict] | None = None,
    progress_cb: Callable[[dict], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict:
    format_kind = "native_epub"
    format_label = "EPUB"

    def emit(
        stage: str,
        percent: int | None,
        label: str,
        *,
        bytes_done: int = 0,
        bytes_total: int | None = None,
        chapters_done: int = 0,
        chapters_total: int = 0,
    ) -> None:
        if progress_cb:
            progress_cb(
                {
                    "stage": stage,
                    "percent": percent,
                    "label": label,
                    "bytes_done": bytes_done,
                    "bytes_total": bytes_total,
                    "chapters_done": chapters_done,
                    "chapters_total": chapters_total,
                }
            )

    def on_download(done: int, total: int | None) -> None:
        if total and total > 0:
            pct = 5 + round(60 * min(1.0, done / total))
            lbl = f"正在下载 · {_fmt_bytes(done)} / {_fmt_bytes(total)}"
        else:
            pct = None
            lbl = f"正在下载 · 已获取 {_fmt_bytes(done)}" if done else "正在获取电子书…"
        emit("downloading", pct, lbl, bytes_done=done, bytes_total=total)

    def on_chapters(done: int, total: int) -> None:
        pct = 70 + round(25 * min(1.0, done / max(1, total)))
        emit(
            "importing",
            pct,
            f"正在整理章节 · {done} / {total} 章",
            chapters_done=done,
            chapters_total=total,
        )

    def on_retry(attempt: int, total_attempts: int) -> None:
        emit("connecting", 4, "正在获取电子书…")

    def download_one(cand_sid: str, cand_key: str, cand_title: str, cand_author: str) -> tuple[bytes, str, str]:
        if cand_sid == "standard_ebooks":
            raw = _download_standard_ebooks_epub(
                cand_key, progress_fn=on_download, retry_fn=on_retry, cancel_event=cancel_event
            )
            return raw, "native_epub", "精排 EPUB"
        if cand_sid == "ccel":
            return _download_ccel_epub(
                cand_key,
                fallback_title=cand_title,
                fallback_author=cand_author,
                progress_fn=on_download,
                stage_fn=lambda st: emit("converting", 68, "正在整理电子书格式…") if st == "converting" else None,
                retry_fn=on_retry,
                cancel_event=cancel_event,
            )
        if cand_sid == "gutenberg":
            try:
                gid = int(cand_key)
            except ValueError as exc:
                raise HTTPException(400, "无效的书籍编号") from exc
            try:
                downloaded = gutenberg_catalog.download_gutenberg_epub(
                    gid, cancel_event=cancel_event, progress_fn=on_download
                )
            except gutenberg_catalog.DownloadError as exc:
                raise HTTPException(
                    exc.status_code,
                    "当前网络暂时无法下载该版本，请稍后再试或导入本地 EPUB / PDF",
                ) from exc
            return downloaded.body, "native_epub", "公版 EPUB"
        ext_plugin = source_plugins.get_external_plugin(store, cand_sid)
        if not ext_plugin:
            raise HTTPException(400, "当前书库连接不可用，请检查设置")
        return source_plugins.download_external_plugin_epub(
            ext_plugin,
            cand_key,
            progress_fn=on_download,
            cancel_event=cancel_event,
        )

    # Build ordered deduplicated failover queue: primary candidate followed by same-book alternates.
    candidates: list[tuple[str, str, str, str]] = [(source_id, edition_key, title, author)]
    seen_pairs = {(source_id, edition_key)}
    for fb in fallback_candidates or []:
        if not isinstance(fb, dict):
            continue
        fsid = str(fb.get("source_id") or "").strip()
        fkey = str(fb.get("edition_key") or "").strip()
        if not fsid or not fkey or (fsid, fkey) in seen_pairs:
            continue
        seen_pairs.add((fsid, fkey))
        candidates.append((fsid, fkey, str(fb.get("title") or title), str(fb.get("author") or author)))

    emit("connecting", 3, "正在获取电子书…")
    epub_bytes: bytes | None = None
    used_sid, used_key, used_title, used_author = source_id, edition_key, title, author
    failover_used = False
    last_http_exc: HTTPException | None = None

    for idx, (cand_sid, cand_key, cand_title, cand_author) in enumerate(candidates):
        if cancel_event is not None and cancel_event.is_set():
            raise HTTPException(499, "下载已取消")
        if idx > 0:
            failover_used = True
            emit("connecting", 5, "正在获取电子书…")
        try:
            epub_bytes, format_kind, format_label = download_one(cand_sid, cand_key, cand_title, cand_author)
            used_sid, used_key, used_title, used_author = cand_sid, cand_key, cand_title, cand_author
            break
        except HTTPException as exc:
            if exc.status_code == 499:
                raise
            mark_edition_failed(cand_sid, cand_key)
            last_http_exc = exc
            remaining = len(candidates) - idx - 1
            diagnostics_log.record_event(
                "source.failover",
                "candidate_failed",
                source=cand_sid,
                key=cand_key[:80],
                status=exc.status_code,
                remaining=remaining,
            )
            if remaining <= 0:
                if len(candidates) > 1:
                    raise HTTPException(502, "这本书当前所有可用书库暂时都无法下载，请稍后再试或导入本地文件") from exc
                raise

    assert epub_bytes is not None
    source_id, edition_key, title, author = used_sid, used_key, used_title, used_author

    if cancel_event is not None and cancel_event.is_set():
        raise HTTPException(499, "下载已取消")

    emit("importing", 70, "正在整理章节…")
    try:
        result = import_epub_fn(store, engine, epub_bytes, progress_fn=on_chapters)
    except TypeError:
        result = import_epub_fn(store, engine, epub_bytes)

    emit("inspecting", 97, "即将完成…")
    book_id = int(result["book_id"])
    quality = inspect_book_quality(store, book_id)

    prev = store.query_one(
        "SELECT rating, rating_note FROM wr_edition_quality WHERE source_id=? AND edition_key=?",
        (source_id, edition_key),
    )
    existing_rating = prev["rating"] if prev else None
    existing_note = prev["rating_note"] if prev else ""

    store.execute(
        """
        INSERT OR REPLACE INTO wr_edition_quality(
          source_id, edition_key, book_id, title, author, format_kind, format_label,
          chapter_count, word_count, noise_ratio, quality_score, quality_summary,
          rating, rating_note, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            source_id,
            edition_key,
            book_id,
            result.get("title") or title,
            result.get("author") or author,
            format_kind,
            format_label,
            quality["chapter_count"],
            quality["word_count"],
            quality["noise_ratio"],
            quality["quality_score"],
            quality["quality_summary"],
            existing_rating,
            existing_note,
            _utc_now(),
        ),
    )

    replaced_archived = False
    replaced_preserved = False
    if replace_book_id and replace_book_id != book_id:
        old = store.query_one("SELECT id FROM wr_book WHERE id=?", (replace_book_id,))
        if old:
            # Never hard-delete a superseded edition. If the old edition owns any
            # active collections or notes, keep it unarchived so every "回原文"
            # jump stays available=True; otherwise archive its chapters cleanly.
            now_iso = _utc_now()
            with store.transaction():
                doc_ids = [
                    r["doc_id"]
                    for r in store.query("SELECT doc_id FROM wr_chapter WHERE book_id=?", (replace_book_id,))
                ]
                has_user_records = False
                if doc_ids:
                    placeholders = ",".join("?" for _ in doc_ids)
                    for tbl, where in (
                        ("wr_collection", f"deleted=0 AND doc_id IN ({placeholders})"),
                        ("wr_note", f"doc_id IN ({placeholders})"),
                    ):
                        exists_tbl = store.query_one(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (tbl,)
                        )
                        if exists_tbl and store.query_one(f"SELECT 1 FROM {tbl} WHERE {where} LIMIT 1", tuple(doc_ids)):
                            has_user_records = True
                            break
                if has_user_records:
                    replaced_preserved = True
                else:
                    for did in doc_ids:
                        store.execute(
                            "INSERT OR IGNORE INTO wr_archive(doc_id, archived_at) VALUES(?,?)",
                            (did, now_iso),
                        )
                    replaced_archived = bool(doc_ids)

    emit("done", 100, "导入完成")
    return {
        **result,
        "source_id": source_id,
        "edition_key": edition_key,
        "format_kind": format_kind,
        "format_label": format_label,
        "failover_used": failover_used,
        "replaced_book_archived": replaced_archived,
        "replaced_book_preserved": replaced_preserved,
        "quality": {
            **quality,
            "rating": existing_rating,
            "rating_note": existing_note,
        },
    }


def get_book_edition_quality(store, book_id: int) -> dict:
    book = store.query_one("SELECT id, title, author, source FROM wr_book WHERE id=?", (book_id,))
    if not book:
        raise HTTPException(404, "书籍不存在")
    saved = store.query_one(
        "SELECT * FROM wr_edition_quality WHERE book_id=? ORDER BY updated_at DESC LIMIT 1",
        (book_id,),
    )
    if saved:
        return dict(saved)
    quality = inspect_book_quality(store, book_id)
    return {
        "source_id": "local",
        "edition_key": f"book:{book_id}",
        "book_id": book_id,
        "title": book["title"],
        "author": book["author"],
        "format_kind": book["source"] or "local",
        "format_label": "本地导入",
        **quality,
        "rating": None,
        "rating_note": "",
    }


def rate_book_edition(store, book_id: int, *, rating: int, note: str = "") -> dict:
    if not (1 <= rating <= 5):
        raise HTTPException(422, "评分需在 1 到 5 星之间")
    book = store.query_one("SELECT id, title, author, source FROM wr_book WHERE id=?", (book_id,))
    if not book:
        raise HTTPException(404, "书籍不存在")
    saved = store.query_one(
        "SELECT * FROM wr_edition_quality WHERE book_id=? ORDER BY updated_at DESC LIMIT 1",
        (book_id,),
    )
    if saved:
        source_id = saved["source_id"]
        edition_key = saved["edition_key"]
        format_kind = saved["format_kind"]
        format_label = saved["format_label"]
        quality = {
            "chapter_count": saved["chapter_count"],
            "word_count": saved["word_count"],
            "noise_ratio": saved["noise_ratio"],
            "quality_score": saved["quality_score"],
            "quality_summary": saved["quality_summary"],
        }
    else:
        source_id = "local"
        edition_key = f"book:{book_id}"
        format_kind = book["source"] or "local"
        format_label = "本地导入"
        quality = inspect_book_quality(store, book_id)

    clean_note = (note or "").strip()[:200]
    now = _utc_now()
    store.execute(
        """
        INSERT OR REPLACE INTO wr_edition_quality(
          source_id, edition_key, book_id, title, author, format_kind, format_label,
          chapter_count, word_count, noise_ratio, quality_score, quality_summary,
          rating, rating_note, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            source_id,
            edition_key,
            book_id,
            book["title"],
            book["author"],
            format_kind,
            format_label,
            quality["chapter_count"],
            quality["word_count"],
            quality["noise_ratio"],
            quality["quality_score"],
            quality["quality_summary"],
            rating,
            clean_note,
            now,
        ),
    )
    community = None
    ext_plugin = source_plugins.get_external_plugin(store, source_id)
    if ext_plugin:
        community = source_plugins.submit_plugin_rating(
            store,
            ext_plugin,
            edition_key=edition_key,
            title=book["title"],
            author=book["author"],
            rating=rating,
            quality_score=quality["quality_score"],
        )

    return {
        "source_id": source_id,
        "edition_key": edition_key,
        "book_id": book_id,
        "title": book["title"],
        "author": book["author"],
        "format_kind": format_kind,
        "format_label": format_label,
        **quality,
        "rating": rating,
        "rating_note": clean_note,
        "community_rating": community["rating"] if community else None,
        "community_rating_count": community["rating_count"] if community else None,
        "updated_at": now,
    }
