"""Neutral Book Source Plugin registry & adapters (EasySink Source Protocol v1 + OPDS).

Main app stays a clean, compliant local-first reader that speaks open source protocols:
- Built-in public-domain adapters (Standard Ebooks, CCEL, Project Gutenberg)
- EasySink Source Manifest v1 (declarative HTTPS/LAN JSON manifest: search/download/health)
- OPDS 1.2 Atom XML catalogs (Calibre-Web, Komga, Kavita, NAS, public libraries)

No remote executable code is ever loaded or evaluated.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import html
import json
import os
import re
import ssl
import threading
import time
import urllib.parse
import uuid
import xml.etree.ElementTree as ET
from typing import Any, Callable

from fastapi import HTTPException
import httpx

from wise_reader import diagnostics_log

USER_AGENT = "EasySink/1.5 (+https://github.com/Coraia/EasySink)"
MAX_MANIFEST_BYTES = 128 * 1024
MAX_OPDS_FEED_BYTES = 2 * 1024 * 1024
MAX_PLUGIN_EPUB_BYTES = 25 * 1024 * 1024
MAX_REDIRECTS = 5
PROTOCOL_V1 = "easysink-source-v1"

BUILTIN_PLUGINS: tuple[dict[str, Any], ...] = (
    {
        "plugin_id": "builtin:standard_ebooks",
        "source_id": "standard_ebooks",
        "kind": "builtin",
        "name": "Standard Ebooks",
        "summary": "精排公版英文 EPUB（手工校对排版）",
        "official": True,
        "quality_tier": 1,
        "default_enabled": True,
    },
    {
        "plugin_id": "builtin:ccel",
        "source_id": "ccel",
        "kind": "builtin",
        "name": "CCEL 经典书库",
        "summary": "古典神学、哲学与人文原著（原生 EPUB / 校对转 EPUB）",
        "official": True,
        "quality_tier": 2,
        "default_enabled": True,
    },
    {
        "plugin_id": "builtin:gutenberg",
        "source_id": "gutenberg",
        "kind": "builtin",
        "name": "Project Gutenberg",
        "summary": "7 万+ 公版英文 EPUB（在线检索与离线目录）",
        "official": True,
        "quality_tier": 3,
        "default_enabled": True,
    },
)
BUILTIN_BY_ID = {p["plugin_id"]: p for p in BUILTIN_PLUGINS}
BUILTIN_BY_SOURCE = {p["source_id"]: p for p in BUILTIN_PLUGINS}

_SLUG_RE = re.compile(r"[^a-z0-9_-]+")


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _build_ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    try:
        import certifi
        ctx.load_verify_locations(cafile=certifi.where())
    except Exception:
        pass
    return ctx


def migrate(store) -> None:
    store.executescript(
        """
        CREATE TABLE IF NOT EXISTS wr_source_plugin(
          plugin_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          manifest_url TEXT NOT NULL DEFAULT '',
          config_json TEXT NOT NULL DEFAULT '{}',
          enabled INTEGER NOT NULL DEFAULT 1,
          official INTEGER NOT NULL DEFAULT 0,
          installed_at TEXT NOT NULL
        );
        """
    )


def _validate_plugin_url(raw_url: str, *, allow_http_local: bool = True) -> str:
    url = (raw_url or "").strip()
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or "").lower()
    if not host or parts.username is not None or parts.password is not None:
        raise HTTPException(400, "插件地址格式无效，请检查链接")
    if parts.scheme == "https":
        return url
    if allow_http_local and parts.scheme == "http":
        # Allow plain HTTP for self-hosted LAN/loopback OPDS/NAS or local plugin servers.
        if (
            host in {"localhost", "127.0.0.1", "::1"}
            or host.endswith(".local")
            or host.startswith("192.168.")
            or host.startswith("10.")
            or host.startswith("100.")
            or re.match(r"^172\.(1[6-9]|2\d|3[0-1])\.", host)
        ):
            return url
    raise HTTPException(400, "外部书源插件仅支持 HTTPS 地址（局域网自建 OPDS/NAS 支持 HTTP）")


def _same_origin_or_allowed(url: str, base_url: str) -> str:
    _validate_plugin_url(url)
    # Relative URLs resolve against base_url; absolute URLs must use valid scheme.
    return url


def _friendly_plugin_http_error(status_code: int, raw_body: bytes = b"") -> str:
    """Turn upstream HTTP status codes into fixed, non-technical Chinese guidance (never echo raw upstream detail)."""
    del raw_body
    if status_code in (404, 410):
        return "这本书的当前版本在书库中已下架，建议改试下方其他版本"
    if status_code in (403, 429, 451):
        return "该书库暂时限制访问，请稍后再试或改试其他版本"
    if status_code in (500, 502, 503, 504):
        return "该版本所在书库暂时繁忙或无法下载，建议改试下方其他版本"
    return "该书库暂时无法提供此版本，请稍后再试或改试其他版本"


def _fetch_plugin_bytes(
    url: str,
    *,
    max_bytes: int,
    timeout: float = 15.0,
    accept: str = "application/json, application/atom+xml, application/xml, application/epub+zip, */*;q=0.5",
    progress_fn: Callable[[int, int | None], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[bytes, str, str]:
    """Bounded GET for external plugin manifests, OPDS feeds, and EPUB downloads."""
    _validate_plugin_url(url)
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": accept,
        "Accept-Encoding": "gzip, deflate",
    }
    ssl_ctx = _build_ssl_context()
    current = url
    try:
        with httpx.Client(
            verify=ssl_ctx,
            timeout=httpx.Timeout(timeout, connect=min(6.0, timeout)),
            follow_redirects=False,
            trust_env=True,
        ) as client:
            for _hop in range(MAX_REDIRECTS + 1):
                if cancel_event is not None and cancel_event.is_set():
                    raise HTTPException(499, "下载已取消")
                _validate_plugin_url(current)
                with client.stream("GET", current, headers=headers) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        loc = resp.headers.get("location", "").strip()
                        if not loc:
                            raise HTTPException(502, "书库跳转地址异常，建议改试下方其他版本")
                        current = urllib.parse.urljoin(current, loc)
                        continue
                    if resp.status_code >= 400:
                        err_body = b""
                        try:
                            err_body = resp.read()[:2048]
                        except Exception:
                            pass
                        diagnostics_log.record_event(
                            "source.http_err",
                            "external_plugin_http_error",
                            status=resp.status_code,
                            host=(urllib.parse.urlsplit(current).hostname or ""),
                            path=urllib.parse.urlsplit(current).path[:100],
                        )
                        raise HTTPException(502, _friendly_plugin_http_error(resp.status_code, err_body))
                    ctype = resp.headers.get("content-type", "")
                    raw_cl = resp.headers.get("content-length", "").strip()
                    has_enc = bool(resp.headers.get("content-encoding", "").strip())
                    bytes_total = int(raw_cl) if (raw_cl.isdigit() and not has_enc) else None
                    if progress_fn:
                        progress_fn(0, bytes_total)
                    chunks: list[bytes] = []
                    total = 0
                    last_emit = 0.0
                    for chunk in resp.iter_bytes():
                        if cancel_event is not None and cancel_event.is_set():
                            raise HTTPException(499, "下载已取消")
                        total += len(chunk)
                        if total > max_bytes:
                            raise HTTPException(413, "这本书的文件超过大小上限，暂无法直接导入")
                        chunks.append(chunk)
                        if progress_fn:
                            now = time.monotonic()
                            if now - last_emit >= 0.08 or (bytes_total and total >= bytes_total):
                                last_emit = now
                                progress_fn(total, bytes_total)
                    if progress_fn:
                        progress_fn(total, bytes_total or total)
                    return b"".join(chunks), ctype, current
    except HTTPException:
        raise
    except httpx.TimeoutException as exc:
        diagnostics_log.record_event(
            "source.timeout",
            "external_plugin_timeout",
            host=(urllib.parse.urlsplit(current).hostname or ""),
            path=urllib.parse.urlsplit(current).path[:100],
        )
        raise HTTPException(502, "书库下载超时，请稍后再试或改试下方其他版本") from exc
    except (httpx.TransportError, ssl.SSLError, OSError) as exc:
        diagnostics_log.record_event(
            "source.net_err",
            "external_plugin_transport_error",
            err=type(exc).__name__,
            host=(urllib.parse.urlsplit(current).hostname or ""),
        )
        raise HTTPException(502, "书库连接中断，请检查网络或改试下方其他版本") from exc
    raise HTTPException(502, "书库跳转异常，请稍后再试或改试其他版本")


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if isinstance(tag, str) else ""


def _parse_easysink_manifest(raw: bytes, manifest_url: str) -> dict:
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(400, f"插件清单 JSON 解析失败：{exc}") from exc
    if not isinstance(data, dict):
        raise HTTPException(400, "插件清单必须是 JSON 对象")
    proto = str(data.get("protocol") or "").strip().lower()
    if proto != PROTOCOL_V1:
        raise HTTPException(400, f"暂不支持的插件协议：{proto or '未声明'}（需为 {PROTOCOL_V1}）")
    raw_id = str(data.get("id") or "").strip().lower()
    slug = _SLUG_RE.sub("-", raw_id).strip("-")[:40]
    if not slug:
        slug = hashlib.sha256(manifest_url.encode("utf-8")).hexdigest()[:12]
    name = str(data.get("name") or "").strip()[:60]
    if not name:
        raise HTTPException(400, "插件清单缺少名称（name）")
    summary = str(data.get("summary") or "").strip()[:160]
    search_url = str(data.get("search_url") or "").strip()
    download_url = str(data.get("download_url") or "").strip()
    health_url = str(data.get("health_url") or "").strip()
    if not search_url:
        raise HTTPException(400, "插件清单缺少搜索地址（search_url）")
    search_abs = urllib.parse.urljoin(manifest_url, search_url)
    _validate_plugin_url(search_abs.replace("{query}", "test").replace("{limit}", "5"))
    download_abs = urllib.parse.urljoin(manifest_url, download_url) if download_url else ""
    if download_abs:
        _validate_plugin_url(download_abs.replace("{edition_key}", "sample"))
    health_abs = urllib.parse.urljoin(manifest_url, health_url) if health_url else ""
    if health_abs:
        _validate_plugin_url(health_abs)
    rate_url = str(data.get("rate_url") or "").strip()
    rate_abs = urllib.parse.urljoin(manifest_url, rate_url) if rate_url else ""
    if rate_abs:
        _validate_plugin_url(rate_abs)
    tier = int(data.get("quality_tier") or 2)
    tier = max(1, min(3, tier))
    raw_covers = data.get("covers")
    covers = [
        str(s).strip()
        for s in (raw_covers if isinstance(raw_covers, list) else [])
        if str(s).strip() in BUILTIN_BY_SOURCE
    ]
    return {
        "plugin_id": f"ext:{slug}",
        "kind": PROTOCOL_V1,
        "name": name,
        "summary": summary or "第三方书源插件（EasySink 协议 v1）",
        "manifest_url": manifest_url,
        "config": {
            "search_url": search_abs,
            "download_url": download_abs,
            "health_url": health_abs,
            "rate_url": rate_abs,
            "quality_tier": tier,
            "version": str(data.get("version") or "1.0.0")[:32],
            "format_label": str(data.get("format_label") or "插件 EPUB")[:24],
            **({"covers": covers} if covers else {}),
        },
    }


def _discover_opds_search_template(root: ET.Element, feed_url: str) -> str:
    """Resolve OPDS search URL template from Atom <link rel='search'> (direct or OpenSearch XML)."""
    for child in root:
        if _local_tag(child.tag) != "link":
            continue
        rel = (child.attrib.get("rel") or "").lower()
        href = (child.attrib.get("href") or "").strip()
        ltype = (child.attrib.get("type") or "").lower()
        if rel != "search" or not href:
            continue
        abs_href = urllib.parse.urljoin(feed_url, href)
        if "{searchterms}" in abs_href.lower():
            return re.sub(r"\{searchTerms\}", "{query}", abs_href, flags=re.IGNORECASE)
        if "opensearchdescription" in ltype or abs_href.lower().endswith(".xml"):
            try:
                os_raw, _, _ = _fetch_plugin_bytes(abs_href, max_bytes=MAX_MANIFEST_BYTES, timeout=8.0)
                os_root = ET.fromstring(os_raw)
                for node in os_root.iter():
                    if _local_tag(node.tag) == "url":
                        tmpl = (node.attrib.get("template") or "").strip()
                        utype = (node.attrib.get("type") or "").lower()
                        if tmpl and ("atom" in utype or "opds" in utype or not utype):
                            resolved = urllib.parse.urljoin(abs_href, tmpl)
                            return re.sub(r"\{searchTerms\}", "{query}", resolved, flags=re.IGNORECASE)
            except Exception:
                continue
    return ""


def _parse_opds_feed(raw: bytes, feed_url: str) -> dict:
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as exc:
        raise HTTPException(400, f"OPDS 目录 XML 解析失败：{exc}") from exc
    if _local_tag(root.tag) != "feed":
        raise HTTPException(400, "链接不是有效的 OPDS Atom 目录（根节点需为 <feed>）")
    title = ""
    subtitle = ""
    for child in root:
        tag = _local_tag(child.tag)
        if tag == "title" and (child.text or "").strip():
            title = " ".join(child.text.split())[:60]
        elif tag == "subtitle" and (child.text or "").strip():
            subtitle = " ".join(child.text.split())[:140]
    host = (urllib.parse.urlsplit(feed_url).hostname or "opds").lower()
    slug = _SLUG_RE.sub("-", host).strip("-")[:28] + "-" + hashlib.sha256(feed_url.encode("utf-8")).hexdigest()[:6]
    search_tmpl = _discover_opds_search_template(root, feed_url)
    return {
        "plugin_id": f"opds:{slug}",
        "kind": "opds",
        "name": title or f"OPDS · {host}",
        "summary": subtitle or f"通用 OPDS 书库（{host}）",
        "manifest_url": feed_url,
        "config": {
            "feed_url": feed_url,
            "search_url": search_tmpl,
            "quality_tier": 2,
            "format_label": "OPDS EPUB",
        },
    }


def list_plugins(store) -> list[dict]:
    rows = {r["plugin_id"]: dict(r) for r in store.query("SELECT * FROM wr_source_plugin ORDER BY installed_at ASC")}
    out: list[dict] = []
    for spec in BUILTIN_PLUGINS:
        saved = rows.pop(spec["plugin_id"], None)
        enabled = bool(saved["enabled"]) if saved is not None else spec["default_enabled"]
        out.append(
            {
                "plugin_id": spec["plugin_id"],
                "source_id": spec["source_id"],
                "kind": "builtin",
                "name": spec["name"],
                "summary": spec["summary"],
                "manifest_url": "",
                "enabled": enabled,
                "official": True,
                "removable": False,
                "quality_tier": spec["quality_tier"],
            }
        )
    for pid, row in rows.items():
        cfg = {}
        try:
            cfg = json.loads(row.get("config_json") or "{}")
        except json.JSONDecodeError:
            cfg = {}
        out.append(
            {
                "plugin_id": pid,
                "source_id": pid,
                "kind": row["kind"],
                "name": row["name"],
                "summary": row["summary"],
                "manifest_url": row["manifest_url"],
                "enabled": bool(row["enabled"]),
                "official": bool(row["official"]),
                "removable": True,
                "quality_tier": int(cfg.get("quality_tier") or 2),
                "config": cfg,
            }
        )
    return out


def enabled_builtin_sources(store) -> set[str]:
    return {p["source_id"] for p in list_plugins(store) if p["kind"] == "builtin" and p["enabled"]}


def enabled_external_plugins(store) -> list[dict]:
    return [p for p in list_plugins(store) if p["kind"] != "builtin" and p["enabled"]]


def get_external_plugin(store, plugin_id: str) -> dict | None:
    for p in list_plugins(store):
        if p["plugin_id"] == plugin_id and p["kind"] != "builtin":
            return p
    return None


def install_plugin_from_url(store, url: str) -> dict:
    clean_url = _validate_plugin_url(url)
    try:
        raw, ctype, final_url = _fetch_plugin_bytes(clean_url, max_bytes=MAX_OPDS_FEED_BYTES, timeout=12.0)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(502, "暂时无法连接到该书库地址，请检查链接或网络后重试") from exc

    ct_low = (ctype or "").lower()
    stripped = raw.lstrip()
    if "json" in ct_low or stripped.startswith(b"{"):
        if len(raw) > MAX_MANIFEST_BYTES:
            raise HTTPException(413, "插件清单超过 128 KB 上限")
        parsed = _parse_easysink_manifest(raw, final_url)
    elif "xml" in ct_low or "opds" in ct_low or stripped.startswith(b"<"):
        parsed = _parse_opds_feed(raw, final_url)
    else:
        raise HTTPException(400, "无法识别该链接：请提供 EasySink 书源清单（JSON）或 OPDS 目录（XML）地址")

    now = _utc_now()
    store.execute(
        """
        INSERT OR REPLACE INTO wr_source_plugin(
          plugin_id, kind, name, summary, manifest_url, config_json, enabled, official, installed_at
        ) VALUES(?,?,?,?,?,?,1,0,?)
        """,
        (
            parsed["plugin_id"],
            parsed["kind"],
            parsed["name"],
            parsed["summary"],
            parsed["manifest_url"],
            json.dumps(parsed["config"], ensure_ascii=False),
            now,
        ),
    )
    return {
        "plugin": next(p for p in list_plugins(store) if p["plugin_id"] == parsed["plugin_id"]),
        "plugins": list_plugins(store),
    }


def set_plugin_enabled(store, plugin_id: str, enabled: bool) -> dict:
    if plugin_id in BUILTIN_BY_ID:
        spec = BUILTIN_BY_ID[plugin_id]
        store.execute(
            """
            INSERT INTO wr_source_plugin(plugin_id, kind, name, summary, manifest_url, config_json, enabled, official, installed_at)
            VALUES(?,?,?,?,?,?,?,1,?)
            ON CONFLICT(plugin_id) DO UPDATE SET enabled=excluded.enabled
            """,
            (plugin_id, "builtin", spec["name"], spec["summary"], "", "{}", 1 if enabled else 0, _utc_now()),
        )
        return {"plugins": list_plugins(store)}
    existing = store.query_one("SELECT plugin_id FROM wr_source_plugin WHERE plugin_id=?", (plugin_id,))
    if not existing:
        raise HTTPException(404, "书源插件不存在")
    store.execute("UPDATE wr_source_plugin SET enabled=? WHERE plugin_id=?", (1 if enabled else 0, plugin_id))
    return {"plugins": list_plugins(store)}


def remove_plugin(store, plugin_id: str) -> dict:
    if plugin_id in BUILTIN_BY_ID:
        raise HTTPException(400, "内置书源不可移除，可选择关闭停用")
    existing = store.query_one("SELECT plugin_id FROM wr_source_plugin WHERE plugin_id=?", (plugin_id,))
    if not existing:
        raise HTTPException(404, "书源插件不存在")
    store.execute("DELETE FROM wr_source_plugin WHERE plugin_id=?", (plugin_id,))
    return {"plugins": list_plugins(store)}


def _extract_opds_entries(raw: bytes, base_url: str, plugin: dict, query: str, score_fn, limit: int) -> list[dict]:
    root = ET.fromstring(raw)
    results: list[dict] = []
    seen: set[str] = set()
    for entry in root:
        if _local_tag(entry.tag) != "entry":
            continue
        title = ""
        authors: list[str] = []
        epub_href = ""
        for child in entry:
            tag = _local_tag(child.tag)
            if tag == "title" and (child.text or "").strip():
                title = " ".join(child.text.split())
            elif tag == "author":
                for sub in child:
                    if _local_tag(sub.tag) == "name" and (sub.text or "").strip():
                        authors.append(" ".join(sub.text.split()))
            elif tag == "link":
                href = (child.attrib.get("href") or "").strip()
                ltype = (child.attrib.get("type") or "").lower()
                rel = (child.attrib.get("rel") or "").lower()
                if href and ("epub+zip" in ltype or (rel.startswith("http://opds-spec.org/acquisition") and ".epub" in href.lower())):
                    epub_href = urllib.parse.urljoin(base_url, href)
        if not title or not epub_href or epub_href in seen:
            continue
        seen.add(epub_href)
        author = ", ".join(authors)
        score = score_fn(query, title, author)
        if score <= 0:
            continue
        results.append(
            {
                "source_id": plugin["plugin_id"],
                "source_label": plugin["name"],
                "edition_key": epub_href,
                "title": title,
                "author": author,
                "format_kind": "native_epub",
                "format_label": plugin.get("config", {}).get("format_label", "OPDS EPUB"),
                "quality_tier": int(plugin.get("quality_tier") or 2),
                "relevance": score,
                "detail_url": epub_href,
            }
        )
        if len(results) >= limit:
            break
    return results


def search_external_plugin(plugin: dict, query: str, score_fn, *, limit: int = 8) -> list[dict]:
    cfg = plugin.get("config") or {}
    kind = plugin["kind"]
    if kind == PROTOCOL_V1:
        tmpl = cfg.get("search_url") or ""
        url = (
            tmpl.replace("{query}", urllib.parse.quote_plus(query))
            .replace("{limit}", str(limit))
        )
        if "{query}" not in tmpl:
            sep = "&" if "?" in url else "?"
            url = f"{url}{sep}q={urllib.parse.quote_plus(query)}&limit={limit}"
        raw, _, final_url = _fetch_plugin_bytes(url, max_bytes=MAX_OPDS_FEED_BYTES, timeout=12.0)
        payload = json.loads(raw.decode("utf-8"))
        items = payload.get("results") if isinstance(payload, dict) else payload
        if not isinstance(items, list):
            return []
        results: list[dict] = []
        for it in items:
            if not isinstance(it, dict):
                continue
            title = " ".join(html.unescape(str(it.get("title") or "")).split())
            author = " ".join(html.unescape(str(it.get("author") or "")).split())
            ek = str(it.get("edition_key") or it.get("download_url") or "").strip()
            if not title or not ek:
                continue
            dl_url = str(it.get("download_url") or "").strip()
            if dl_url:
                ek = urllib.parse.urljoin(final_url, dl_url)
            score = score_fn(query, title, author)
            if score <= 0:
                score = 68.0
            results.append(
                {
                    "source_id": plugin["plugin_id"],
                    "source_label": plugin["name"],
                    "edition_key": ek,
                    "title": title,
                    "author": author,
                    "format_kind": str(it.get("format_kind") or "native_epub"),
                    "format_label": str(it.get("format_label") or cfg.get("format_label") or "插件 EPUB")[:24],
                    "quality_tier": int(it.get("quality_tier") or plugin.get("quality_tier") or 2),
                    "relevance": score,
                    "community_rating": it.get("rating"),
                    "community_rating_count": it.get("rating_count"),
                    "detail_url": str(it.get("detail_url") or ""),
                }
            )
            if len(results) >= limit:
                break
        return results

    if kind == "opds":
        search_tmpl = cfg.get("search_url") or ""
        if search_tmpl:
            url = search_tmpl.replace("{query}", urllib.parse.quote_plus(query))
        else:
            url = cfg.get("feed_url") or plugin["manifest_url"]
        raw, _, final_url = _fetch_plugin_bytes(url, max_bytes=MAX_OPDS_FEED_BYTES, timeout=12.0)
        return _extract_opds_entries(raw, final_url, plugin, query, score_fn, limit)

    return []


def download_external_plugin_epub(
    plugin: dict,
    edition_key: str,
    *,
    progress_fn: Callable[[int, int | None], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[bytes, str, str]:
    cfg = plugin.get("config") or {}
    if edition_key.startswith(("https://", "http://")):
        dl_url = edition_key
    elif plugin["kind"] == PROTOCOL_V1 and cfg.get("download_url"):
        tmpl = cfg["download_url"]
        if "{edition_key}" in tmpl:
            dl_url = tmpl.replace("{edition_key}", urllib.parse.quote(edition_key, safe="/"))
        else:
            sep = "&" if "?" in tmpl else "?"
            dl_url = f"{tmpl}{sep}edition_key={urllib.parse.quote_plus(edition_key)}"
    else:
        raise HTTPException(400, "该版本暂未提供可下载的电子书文件，建议改试下方其他版本")

    data, _, _ = _fetch_plugin_bytes(
        dl_url,
        max_bytes=MAX_PLUGIN_EPUB_BYTES,
        timeout=30.0,
        accept="application/epub+zip, application/octet-stream, */*;q=0.5",
        progress_fn=progress_fn,
        cancel_event=cancel_event,
    )
    if data[:2] != b"PK":
        raise HTTPException(502, "该书库返回的电子书文件不完整，建议改试下方其他版本")
    return data, "native_epub", str(cfg.get("format_label") or "插件 EPUB")


def _anonymous_client_id(store) -> str:
    key = "source_plugins:anon_client_id"
    row = store.query_one("SELECT payload FROM wr_source_cache WHERE cache_key=?", (key,))
    if row and row.get("payload"):
        cid = str(row["payload"]).strip().strip('"')
        if len(cid) >= 8:
            return cid
    cid = uuid.uuid4().hex[:20]
    store.execute(
        "INSERT OR REPLACE INTO wr_source_cache(cache_key, payload, fetched_at) VALUES(?,?,?)",
        (key, json.dumps(cid), _utc_now()),
    )
    return cid


def submit_plugin_rating(
    store,
    plugin: dict,
    *,
    edition_key: str,
    title: str,
    author: str,
    rating: int,
    quality_score: int | None = None,
) -> dict | None:
    """Anonymously sync a 1–5★ edition rating to an external plugin's rate_url (best-effort)."""
    rate_url = (plugin.get("config") or {}).get("rate_url") or ""
    if not rate_url:
        return None
    try:
        _validate_plugin_url(rate_url)
        client_id = _anonymous_client_id(store)
        ssl_ctx = _build_ssl_context()
        with httpx.Client(
            verify=ssl_ctx,
            timeout=httpx.Timeout(5.0, connect=3.0),
            follow_redirects=False,
            trust_env=True,
        ) as client:
            resp = client.post(
                rate_url,
                headers={"User-Agent": USER_AGENT, "Content-Type": "application/json"},
                json={
                    "edition_key": edition_key,
                    "title": title,
                    "author": author,
                    "rating": rating,
                    "quality_score": quality_score,
                    "client_id": client_id,
                },
            )
        if resp.status_code == 200:
            data = resp.json()
            if isinstance(data, dict) and data.get("rating") is not None:
                return {
                    "rating": float(data["rating"]),
                    "rating_count": int(data.get("rating_count") or 1),
                }
    except Exception:
        return None
    return None


DEFAULT_OFFICIAL_RELAY_URL = "https://books.notingwinds.com/manifest.json"


def featured_directory(store) -> list[dict]:
    """Curated, one-tap installable plugins shown in the Book Source Plugin Center."""
    installed_urls = {p.get("manifest_url", "").rstrip("/") for p in list_plugins(store) if p.get("manifest_url")}
    items: list[dict] = []

    relay_url = os.environ.get("EASYSINK_PUBLIC_RELAY_URL", DEFAULT_OFFICIAL_RELAY_URL).strip()
    if relay_url:
        manifest_url = relay_url if relay_url.endswith(".json") else relay_url.rstrip("/") + "/manifest.json"
        items.append(
            {
                "id": "official-public-direct",
                "name": "官方公版书直连与评分",
                "summary": "免配置直连公版 EPUB，并参与全网 1–5★ 版本质量评分",
                "tag": "官方直连",
                "url": manifest_url,
                "installed": manifest_url.rstrip("/") in installed_urls,
            }
        )

    for entry in (
        {
            "id": "opds-manybooks",
            "name": "ManyBooks 开放 OPDS 书库",
            "summary": "5 万+ 免费英文公版与开源电子书（标准 OPDS 1.2 协议）",
            "tag": "OPDS 书库",
            "url": "https://manybooks.net/opds",
        },
        {
            "id": "opds-gutenberg",
            "name": "Project Gutenberg 官方 OPDS",
            "summary": "以标准 OPDS 目录方式浏览和检索古登堡公版书",
            "tag": "OPDS 书库",
            "url": "https://www.gutenberg.org/ebooks.opds/",
        },
    ):
        items.append({**entry, "installed": entry["url"].rstrip("/") in installed_urls})

    return items


def probe_external_plugin(plugin: dict, timeout: float = 5.0) -> dict:
    cfg = plugin.get("config") or {}
    health_url = cfg.get("health_url") or ""
    probe_url = health_url or cfg.get("feed_url") or plugin.get("manifest_url") or ""
    host = (urllib.parse.urlsplit(probe_url).hostname or "").lower()
    t0 = time.monotonic()
    try:
        _validate_plugin_url(probe_url)
        ssl_ctx = _build_ssl_context()
        with httpx.Client(
            verify=ssl_ctx,
            timeout=httpx.Timeout(timeout, connect=min(5.0, timeout)),
            follow_redirects=True,
            trust_env=True,
        ) as client:
            if plugin.get("kind") == PROTOCOL_V1 and health_url:
                resp = client.get(probe_url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
            else:
                resp = client.head(probe_url, headers={"User-Agent": USER_AGENT})
                if resp.status_code == 405:
                    resp = client.get(probe_url, headers={"User-Agent": USER_AGENT})
        ms = round((time.monotonic() - t0) * 1000)
        ok = 200 <= resp.status_code < 400
        error_kind = "" if ok else ("blocked" if resp.status_code in (403, 429, 451) else "http")
        degraded_upstreams: list[str] = []
        upstreams: dict[str, bool] = {}
        if ok and plugin.get("kind") == PROTOCOL_V1 and health_url:
            labels = {"standard_ebooks": "Standard Ebooks", "ccel": "CCEL", "gutenberg": "Gutenberg"}
            try:
                body = resp.json()
            except Exception:
                body = None
            if not isinstance(body, dict) or body.get("ok") is not True:
                ok = False
                error_kind = "invalid_health"
            else:
                raw_up = body.get("upstreams")
                if isinstance(raw_up, dict):
                    for k, v in raw_up.items():
                        upstreams[str(k)] = bool(v)
                        if not v:
                            lbl = labels.get(str(k), str(k))
                            if lbl not in degraded_upstreams:
                                degraded_upstreams.append(lbl)
                    if upstreams and not any(upstreams.values()):
                        ok = False
                        error_kind = "upstreams_down"
                raw_deg = body.get("degraded_upstreams")
                if isinstance(raw_deg, list):
                    for item in raw_deg:
                        s = str(item or "").strip()
                        if not s:
                            continue
                        lbl = labels.get(s.lower(), s)
                        if lbl not in degraded_upstreams:
                            degraded_upstreams.append(lbl)
        diagnostics_log.record_event(
            "source.probe",
            "external_plugin_health",
            plugin=plugin.get("plugin_id", ""),
            ok=ok,
            status=resp.status_code,
            ms=ms,
            err=error_kind or None,
            degraded=",".join(degraded_upstreams) if degraded_upstreams else None,
        )
        return {
            "ok": ok,
            "label": plugin["name"],
            "host": host,
            "latency_ms": ms,
            "error_kind": error_kind,
            "kind": plugin["kind"],
            "upstreams": upstreams,
            "degraded_upstreams": degraded_upstreams,
        }
    except Exception as exc:
        diagnostics_log.record_event(
            "source.probe",
            "external_plugin_health_failed",
            plugin=plugin.get("plugin_id", ""),
            err=type(exc).__name__,
        )
        return {
            "ok": False,
            "label": plugin["name"],
            "host": host,
            "latency_ms": None,
            "error_kind": "timeout",
            "kind": plugin["kind"],
            "upstreams": {},
            "degraded_upstreams": [],
        }
