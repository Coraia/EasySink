"""Project Gutenberg official offline catalog index and bounded EPUB binary downloader (Module A2)."""
from __future__ import annotations

import csv
from dataclasses import dataclass
from datetime import datetime, timezone
import gzip
import http.client
import io
import ipaddress
import re
import socket
import ssl
import sys
import threading
import time
from typing import Callable
from urllib.parse import quote_plus, urljoin, urlsplit, urlunsplit
from urllib.request import getproxies, proxy_bypass

from fastapi import HTTPException
from pydantic import BaseModel, Field

if sys.platform == "darwin":
    from urllib.request import getproxies_macosx_sysconf as getproxies
    from urllib.request import proxy_bypass_macosx_sysconf as proxy_bypass

OFFICIAL_CATALOG_URL = "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz"
ALLOWED_HOSTS = frozenset({"www.gutenberg.org", "gutenberg.org"})
_TUN_FAKE_IP_NETWORK = ipaddress.ip_network("198.18.0.0/15")

MAX_EPUB_BYTES = 20 * 1024 * 1024
MAX_CATALOG_GZ_BYTES = 20 * 1024 * 1024
MAX_CATALOG_CSV_BYTES = 80 * 1024 * 1024
MAX_REDIRECTS = 5
DEFAULT_TIMEOUT_S = 30.0
HEADER_COUNT_LIMIT = 100

LICENSE_NOTICE = (
    "Project Gutenberg 官方公版目录条目（主要依据美国公版规则）；"
    "实际版权与许可状态请结合具体版本与所在地区确认。"
)
EMPTY_SEARCH_MESSAGE = "公版库未找到"

_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)


class DownloadError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 502):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


@dataclass(frozen=True)
class HopResult:
    status: int
    headers: tuple[tuple[str, str], ...]
    body: bytes = b""
    redirect_location: str = ""


@dataclass(frozen=True)
class DownloadedBinary:
    original_url: str
    final_url: str
    body: bytes
    content_type: str


class GutenbergImportIn(BaseModel):
    gutenberg_id: int = Field(..., ge=1, le=9_999_999)
    bind_book_id: int | None = Field(default=None, ge=1)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def migrate(store) -> None:
    store.executescript(
        """
        CREATE TABLE IF NOT EXISTS wr_gutenberg_catalog_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            updated_at TEXT NOT NULL,
            source_url TEXT NOT NULL,
            book_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS wr_gutenberg_book (
            gutenberg_id INTEGER PRIMARY KEY,
            title TEXT NOT NULL,
            authors TEXT NOT NULL DEFAULT '',
            language TEXT NOT NULL DEFAULT '',
            issued TEXT NOT NULL DEFAULT '',
            subjects TEXT NOT NULL DEFAULT '',
            bookshelves TEXT NOT NULL DEFAULT '',
            norm_title TEXT NOT NULL DEFAULT '',
            norm_authors TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS wr_gutenberg_book_lang
            ON wr_gutenberg_book(language);
        CREATE VIRTUAL TABLE IF NOT EXISTS wr_gutenberg_fts USING fts5(
            title,
            authors,
            subjects,
            content='wr_gutenberg_book',
            content_rowid='gutenberg_id',
            tokenize='unicode61 remove_diacritics 2'
        );
        """
    )


def _normalize_space(text: str) -> str:
    return " ".join((text or "").replace("\r", " ").replace("\n", " ").split())


def _normalize_search(text: str) -> str:
    return " ".join(_TOKEN_RE.findall((text or "").lower()))


def standard_ebooks_search_url(query: str) -> str:
    cleaned = _normalize_space(query)
    if not cleaned:
        return "https://standardebooks.org/ebooks"
    return f"https://standardebooks.org/ebooks?query={quote_plus(cleaned)}"


def gutenberg_ebook_url(gutenberg_id: int) -> str:
    return f"https://www.gutenberg.org/ebooks/{int(gutenberg_id)}"


def gutenberg_epub_urls(gutenberg_id: int) -> tuple[str, str]:
    gid = int(gutenberg_id)
    return (
        f"https://www.gutenberg.org/cache/epub/{gid}/pg{gid}.epub",
        f"https://www.gutenberg.org/ebooks/{gid}.epub3.images",
    )


def validate_allowed_https_url(
    raw_url: str,
    allowed_hosts: frozenset[str] = ALLOWED_HOSTS,
) -> tuple[str, str, int, str]:
    """Validate that URL is strict HTTPS on port 443 targeting an allowlisted host."""
    try:
        parts = urlsplit((raw_url or "").strip())
    except ValueError as exc:
        raise DownloadError("invalid_url", "下载地址格式无效", 400) from exc

    scheme = parts.scheme.lower()
    if scheme != "https":
        raise DownloadError("disallowed_scheme", "仅允许通过 HTTPS 下载官方公版书资源", 400)
    if not parts.netloc or parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise DownloadError("invalid_url", "下载地址包含不允许的凭据或主机信息", 400)
    if parts.port not in (None, 443) or parts.netloc.endswith(":"):
        raise DownloadError("disallowed_port", "仅允许标准 HTTPS 443 端口", 400)

    raw_host = parts.hostname
    if not raw_host or "%" in parts.netloc:
        raise DownloadError("invalid_url", "下载地址缺少合法主机名", 400)
    try:
        host = raw_host.encode("idna").decode("ascii").lower().rstrip(".")
    except UnicodeError as exc:
        raise DownloadError("invalid_url", "下载地址主机名编码无效", 400) from exc

    if host not in allowed_hosts:
        raise DownloadError(
            "disallowed_host",
            f"已拦截非官方白名单域名：{host}",
            400,
        )

    path = parts.path or "/"
    request_target = path + (f"?{parts.query}" if parts.query else "")
    try:
        request_target.encode("ascii")
    except UnicodeEncodeError as exc:
        raise DownloadError("invalid_url", "下载地址路径包含非法字符", 400) from exc

    canonical = urlunsplit(("https", host, path, parts.query, ""))
    return canonical, host, 443, request_target


def _resolve_public_ip(host: str, port: int) -> str:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise DownloadError("dns_failed", f"无法解析官方域名 {host}", 502) from exc
    if not infos:
        raise DownloadError("dns_failed", f"官方域名 {host} 未返回地址", 502)
    for _family, _socktype, _proto, _canon, sockaddr in infos:
        ip_str = sockaddr[0]
        addr = ipaddress.ip_address(ip_str)
        is_tun_fake_ip = isinstance(addr, ipaddress.IPv4Address) and addr in _TUN_FAKE_IP_NETWORK
        if not addr.is_global and not is_tun_fake_ip:
            raise DownloadError("disallowed_ip", f"已拦截非公网目标地址：{ip_str}", 400)
    return infos[0][4][0]


class _DeadlineControl:
    def __init__(self, timeout_s: float, cancel_event: threading.Event | None):
        self.deadline = time.monotonic() + max(0.5, float(timeout_s))
        self.cancel_event = cancel_event
        self.progress: Callable[[int, int | None], None] | None = None
        self._lock = threading.Lock()
        self._sock = None

    def check(self) -> float:
        if self.cancel_event is not None and self.cancel_event.is_set():
            self.abort_socket()
            raise DownloadError("cancelled", "下载已取消", 499)
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            self.abort_socket()
            raise DownloadError("timeout", "官方公版书下载超时，请稍后重试", 504)
        return remaining

    def bind(self, sock) -> None:
        with self._lock:
            self._sock = sock

    def abort_socket(self) -> None:
        with self._lock:
            sock = self._sock
            self._sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection that connects directly to a pre-validated IP with TLS SNI."""

    def __init__(self, connect_ip: str, sni_host: str, port: int, timeout: float, context: ssl.SSLContext):
        super().__init__(sni_host, port=port, timeout=timeout, context=context)
        self._connect_ip = connect_ip
        self._sni_host = sni_host

    def connect(self):
        raw_sock = socket.create_connection((self._connect_ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(raw_sock, server_hostname=self._sni_host)


def _build_ssl_context() -> ssl.SSLContext:
    context = ssl.create_default_context()
    try:
        import certifi
    except ImportError:
        return context
    context.load_verify_locations(cafile=certifi.where())
    return context


def _default_https_hop(
    url: str,
    host: str,
    port: int,
    request_target: str,
    max_bytes: int,
    control: _DeadlineControl,
    accept: str,
) -> HopResult:
    remaining = control.check()
    proxy = getproxies().get("https") if not proxy_bypass(host) else None
    ssl_ctx = _build_ssl_context()

    if proxy:
        parsed_proxy = urlsplit(proxy if "://" in proxy else "http://" + proxy)
        if (
            parsed_proxy.scheme != "http"
            or not parsed_proxy.hostname
            or parsed_proxy.username is not None
            or parsed_proxy.password is not None
        ):
            raise DownloadError("unsupported_proxy", "系统代理配置不支持此 HTTPS 下载", 502)
        conn = http.client.HTTPSConnection(
            parsed_proxy.hostname,
            parsed_proxy.port or 80,
            timeout=remaining,
            context=ssl_ctx,
        )
        conn.set_tunnel(host, port)
    else:
        connect_ip = _resolve_public_ip(host, port)
        conn = _PinnedHTTPSConnection(connect_ip, host, port, remaining, ssl_ctx)

    try:
        conn.connect()
        control.bind(conn.sock)
        control.check()
        conn.putrequest("GET", request_target, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", host)
        conn.putheader("User-Agent", "EasySink/1.4 (Local-first Public Domain Reader)")
        conn.putheader("Accept", accept)
        conn.putheader("Accept-Encoding", "identity")
        conn.putheader("Connection", "close")
        conn.endheaders()

        response = conn.getresponse()
        headers = tuple(response.getheaders())
        if len(headers) > HEADER_COUNT_LIMIT:
            raise DownloadError("invalid_headers", "上游响应头数量超限", 502)

        if response.status in (301, 302, 303, 307, 308):
            locations = response.headers.get_all("Location", [])
            if len(locations) != 1 or not locations[0].strip():
                raise DownloadError("invalid_redirect", "上游返回了无效的重定向地址", 502)
            return HopResult(status=response.status, headers=headers, redirect_location=locations[0].strip())

        if response.status != 200:
            return HopResult(status=response.status, headers=headers)

        lengths = response.headers.get_all("Content-Length", [])
        if len(lengths) > 1:
            raise DownloadError("invalid_framing", "上游返回了冲突的内容长度头", 502)
        declared_total: int | None = None
        if lengths:
            if not re.fullmatch(r"[0-9]{1,12}", lengths[0].strip()):
                raise DownloadError("invalid_framing", "上游返回了非法的内容长度头", 502)
            declared_total = int(lengths[0].strip())
            if declared_total > max_bytes:
                raise DownloadError(
                    "size_limit",
                    f"文件超过 {max_bytes // (1024 * 1024)} MB 上限，已停止下载",
                    413,
                )

        body = bytearray()
        progress = control.progress
        if progress is not None:
            progress(0, declared_total)
        while True:
            rem = control.check()
            if conn.sock is not None:
                conn.sock.settimeout(min(0.25, rem))
            try:
                chunk = response.read(min(16384, max_bytes - len(body) + 1))
            except TimeoutError:
                control.check()
                continue
            if not chunk:
                break
            body.extend(chunk)
            if progress is not None:
                progress(len(body), declared_total)
            if len(body) > max_bytes:
                raise DownloadError(
                    "size_limit",
                    f"文件超过 {max_bytes // (1024 * 1024)} MB 上限，已停止下载",
                    413,
                )
        return HopResult(status=200, headers=headers, body=bytes(body))
    except DownloadError:
        raise
    except TimeoutError as exc:
        raise DownloadError("timeout", "官方公版书下载超时，请稍后重试", 504) from exc
    except (OSError, http.client.HTTPException, ssl.SSLError) as exc:
        if control.cancel_event is not None and control.cancel_event.is_set():
            raise DownloadError("cancelled", "下载已取消", 499) from exc
        raise DownloadError("network_error", f"连接 Project Gutenberg 失败：{exc}", 502) from exc
    finally:
        control.bind(None)
        try:
            conn.close()
        except OSError:
            pass


def download_bounded_binary(
    url: str,
    *,
    max_bytes: int = MAX_EPUB_BYTES,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    cancel_event: threading.Event | None = None,
    progress_fn: Callable[[int, int | None], None] | None = None,
    allowed_hosts: frozenset[str] = ALLOWED_HOSTS,
    accept: str = "application/epub+zip, application/octet-stream",
    hop_fn: Callable[[str, str, int, str, int, _DeadlineControl, str], HopResult] | None = None,
) -> DownloadedBinary:
    """Dedicated HTTPS binary downloader with host allowlist, hop-by-hop redirect checks, and strict byte cap."""
    control = _DeadlineControl(timeout_s=timeout_s, cancel_event=cancel_event)
    control.progress = progress_fn
    execute_hop = hop_fn or _default_https_hop
    current_url = url

    for _hop_idx in range(MAX_REDIRECTS + 1):
        control.check()
        canonical, host, port, request_target = validate_allowed_https_url(
            current_url, allowed_hosts=allowed_hosts
        )
        result = execute_hop(canonical, host, port, request_target, max_bytes, control, accept)
        if result.status in (301, 302, 303, 307, 308):
            if not result.redirect_location:
                raise DownloadError("invalid_redirect", "上游重定向缺少目标地址", 502)
            current_url = urljoin(canonical, result.redirect_location)
            continue
        if result.status == 404:
            raise DownloadError("not_found", "官方公版库中未找到该版本文件", 404)
        if result.status != 200:
            raise DownloadError("http_status", f"官方站点返回 HTTP {result.status}", 502)
        if len(result.body) > max_bytes:
            raise DownloadError(
                "size_limit",
                f"文件超过 {max_bytes // (1024 * 1024)} MB 上限，已停止下载",
                413,
            )
        if not result.body:
            raise DownloadError("empty_body", "下载内容为空", 502)
        content_type = ""
        for header_name, header_val in result.headers:
            if header_name.lower() == "content-type":
                content_type = header_val.split(";", 1)[0].strip().lower()
                break
        return DownloadedBinary(
            original_url=url,
            final_url=canonical,
            body=result.body,
            content_type=content_type,
        )

    raise DownloadError("too_many_redirects", "重定向次数超过上限，已中止下载", 502)


def _decompress_bounded_gzip(data: bytes, max_output_bytes: int = MAX_CATALOG_CSV_BYTES) -> bytes:
    if data[:2] != b"\x1f\x8b":
        if len(data) > max_output_bytes:
            raise ValueError("离线目录文件超出大小上限")
        return data
    out = bytearray()
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
        while True:
            chunk = gz.read(65536)
            if not chunk:
                break
            out.extend(chunk)
            if len(out) > max_output_bytes:
                raise ValueError("解压后的离线目录文件超出大小上限")
    return bytes(out)


def parse_pg_catalog_csv(data: bytes) -> list[tuple[int, str, str, str, str, str, str, str, str]]:
    """Parse official Project Gutenberg pg_catalog.csv (or .csv.gz) into indexable Text rows."""
    raw = _decompress_bounded_gzip(data)
    text = raw.decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames or "Text#" not in reader.fieldnames or "Title" not in reader.fieldnames:
        raise ValueError("不是有效的 Project Gutenberg 官方目录 CSV（缺少 Text# 或 Title 列）")

    rows: list[tuple[int, str, str, str, str, str, str, str, str]] = []
    seen: set[int] = set()
    for record in reader:
        kind = (record.get("Type") or "Text").strip()
        if kind and kind.lower() != "text":
            continue
        raw_id = (record.get("Text#") or "").strip()
        if not raw_id.isdigit():
            continue
        gid = int(raw_id)
        if gid <= 0 or gid in seen:
            continue
        title = _normalize_space(record.get("Title") or "")
        if not title:
            continue
        authors = _normalize_space(record.get("Authors") or "")
        language = _normalize_space(record.get("Language") or "").lower()
        issued = _normalize_space(record.get("Issued") or "")
        subjects = _normalize_space(record.get("Subjects") or "")
        bookshelves = _normalize_space(record.get("Bookshelves") or "")
        seen.add(gid)
        rows.append(
            (
                gid,
                title,
                authors,
                language,
                issued,
                subjects,
                bookshelves,
                _normalize_search(title),
                _normalize_search(authors),
            )
        )
    return rows


def import_catalog_bytes(store, data: bytes, *, source_url: str = OFFICIAL_CATALOG_URL) -> dict:
    """Replace the local offline Project Gutenberg SQLite index atomically."""
    migrate(store)
    rows = parse_pg_catalog_csv(data)
    if not rows:
        raise HTTPException(400, "离线目录中没有可索引的文本书籍条目")
    now = _now()
    with store.transaction():
        store.execute("DELETE FROM wr_gutenberg_book")
        store.executemany(
            "INSERT INTO wr_gutenberg_book("
            "gutenberg_id, title, authors, language, issued, subjects, bookshelves, norm_title, norm_authors"
            ") VALUES(?,?,?,?,?,?,?,?,?)",
            rows,
        )
        store.execute("INSERT INTO wr_gutenberg_fts(wr_gutenberg_fts) VALUES('rebuild')")
        store.execute(
            "INSERT INTO wr_gutenberg_catalog_meta(id, updated_at, source_url, book_count)"
            " VALUES(1, ?, ?, ?)"
            " ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,"
            " source_url=excluded.source_url, book_count=excluded.book_count",
            (now, source_url, len(rows)),
        )
    return catalog_status(store)


def sync_official_catalog(
    store,
    *,
    catalog_url: str = OFFICIAL_CATALOG_URL,
    timeout_s: float = 45.0,
    cancel_event: threading.Event | None = None,
    progress_fn: Callable[[int, int | None], None] | None = None,
    hop_fn: Callable | None = None,
    allowed_hosts: frozenset[str] = ALLOWED_HOSTS,
) -> dict:
    downloaded = download_bounded_binary(
        catalog_url,
        max_bytes=MAX_CATALOG_GZ_BYTES,
        timeout_s=timeout_s,
        cancel_event=cancel_event,
        progress_fn=progress_fn,
        allowed_hosts=allowed_hosts,
        accept="application/gzip, application/octet-stream, text/csv",
        hop_fn=hop_fn,
    )
    try:
        return import_catalog_bytes(store, downloaded.body, source_url=downloaded.final_url)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


def catalog_status(store) -> dict:
    migrate(store)
    meta = store.query_one("SELECT * FROM wr_gutenberg_catalog_meta WHERE id = 1")
    if not meta:
        return {
            "synced": False,
            "updated_at": None,
            "source_url": OFFICIAL_CATALOG_URL,
            "book_count": 0,
        }
    return {
        "synced": int(meta["book_count"]) > 0,
        "updated_at": meta["updated_at"],
        "source_url": meta["source_url"],
        "book_count": int(meta["book_count"]),
    }


def _format_candidate(row: dict) -> dict:
    gid = int(row["gutenberg_id"])
    primary_url, fallback_url = gutenberg_epub_urls(gid)
    return {
        "gutenberg_id": gid,
        "title": row["title"],
        "authors": row["authors"],
        "language": row["language"],
        "issued": row["issued"],
        "subjects": row["subjects"],
        "edition_label": f"Project Gutenberg #{gid} · EPUB（官方文本版）",
        "license_notice": LICENSE_NOTICE,
        "ebook_url": gutenberg_ebook_url(gid),
        "epub_url": primary_url,
        "fallback_epub_url": fallback_url,
    }


def _build_fts_query(tokens: list[str]) -> str:
    return " AND ".join(f'"{tok}"*' for tok in tokens[:8])


def search_catalog(
    store,
    query: str,
    *,
    author: str = "",
    language: str = "",
    limit: int = 12,
) -> dict:
    status = catalog_status(store)
    cleaned_q = _normalize_space(query)
    cleaned_author = _normalize_space(author)
    cleaned_lang = _normalize_space(language).lower()
    se_query = " ".join(part for part in (cleaned_q, cleaned_author) if part)
    base_resp = {
        **status,
        "query": cleaned_q,
        "author": cleaned_author,
        "standard_ebooks_url": standard_ebooks_search_url(se_query),
        "items": [],
        "empty_message": "",
    }
    if not status["synced"]:
        return base_resp
    if not cleaned_q and not cleaned_author:
        return base_resp

    limit = max(1, min(30, int(limit)))

    if cleaned_q.isdigit() and not cleaned_author:
        exact = store.query_one(
            "SELECT * FROM wr_gutenberg_book WHERE gutenberg_id = ?",
            (int(cleaned_q),),
        )
        items = [_format_candidate(exact)] if exact else []
        return {
            **base_resp,
            "items": items,
            "empty_message": "" if items else EMPTY_SEARCH_MESSAGE,
        }

    q_tokens = _TOKEN_RE.findall(cleaned_q.lower())
    a_tokens = _TOKEN_RE.findall(cleaned_author.lower())
    combined_tokens = list(dict.fromkeys([*q_tokens, *a_tokens]))
    if not combined_tokens:
        return {**base_resp, "empty_message": EMPTY_SEARCH_MESSAGE}

    def _run_fts(tokens: list[str]) -> list[dict]:
        fts_expr = _build_fts_query(tokens)
        sql = (
            "SELECT b.*, bm25(wr_gutenberg_fts, 4.0, 2.5, 0.5) AS rank"
            " FROM wr_gutenberg_fts f"
            " JOIN wr_gutenberg_book b ON b.gutenberg_id = f.rowid"
            " WHERE wr_gutenberg_fts MATCH ?"
        )
        params: list = [fts_expr]
        if cleaned_lang:
            sql += " AND (b.language = ? OR b.language LIKE ?)"
            params.extend([cleaned_lang, f"{cleaned_lang};%"])
        sql += " ORDER BY rank ASC, b.gutenberg_id ASC LIMIT ?"
        params.append(limit * 3)
        return store.query(sql, tuple(params))

    rows = _run_fts(combined_tokens)
    if not rows and q_tokens and a_tokens:
        rows = _run_fts(q_tokens)

    norm_q = _normalize_search(cleaned_q)
    norm_a = _normalize_search(cleaned_author)

    def _score(row: dict) -> tuple[int, int, int, float, int]:
        exact_title = 0 if (norm_q and row["norm_title"] == norm_q) else 1
        prefix_title = 0 if (norm_q and row["norm_title"].startswith(norm_q)) else 1
        author_hit = 0 if (norm_a and norm_a in row["norm_authors"]) else 1
        en_pref = 0 if row["language"] == "en" else 1
        return (
            exact_title,
            prefix_title,
            author_hit,
            float(row.get("rank") or 0.0) + en_pref * 0.2,
            int(row["gutenberg_id"]),
        )

    rows.sort(key=_score)
    items = [_format_candidate(row) for row in rows[:limit]]
    return {
        **base_resp,
        "items": items,
        "empty_message": "" if items else EMPTY_SEARCH_MESSAGE,
    }


def download_gutenberg_epub(
    gutenberg_id: int,
    *,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    cancel_event: threading.Event | None = None,
    progress_fn: Callable[[int, int | None], None] | None = None,
    hop_fn: Callable | None = None,
    allowed_hosts: frozenset[str] = ALLOWED_HOSTS,
) -> DownloadedBinary:
    """Download official Project Gutenberg EPUB (text edition first, falling back to EPUB3 on 404)."""
    primary_url, fallback_url = gutenberg_epub_urls(gutenberg_id)
    try:
        return download_bounded_binary(
            primary_url,
            max_bytes=MAX_EPUB_BYTES,
            timeout_s=timeout_s,
            cancel_event=cancel_event,
            progress_fn=progress_fn,
            allowed_hosts=allowed_hosts,
            hop_fn=hop_fn,
        )
    except DownloadError as exc:
        if exc.code != "not_found":
            raise
    return download_bounded_binary(
        fallback_url,
        max_bytes=MAX_EPUB_BYTES,
        timeout_s=timeout_s,
        cancel_event=cancel_event,
        progress_fn=progress_fn,
        allowed_hosts=allowed_hosts,
        hop_fn=hop_fn,
    )
