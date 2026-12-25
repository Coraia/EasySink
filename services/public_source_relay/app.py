"""EasySink Official Public-Domain Direct Relay & Community Rating Service.

Implements the open, neutral ``easysink-source-v1`` Book Source Protocol for
100% public-domain catalogs (Standard Ebooks, CCEL, Project Gutenberg):

- ``GET /manifest.json``: declarative plugin manifest for one-tap install
- ``GET /v1/health``: service health & catalog stats
- ``GET /v1/search?q=...&limit=...``: unified search + community 1–5★ ratings
- ``GET /v1/download/{source_id}/{edition_key}``: cached, allowlisted EPUB stream
- ``POST /v1/rate``: anonymous per-client 1–5★ edition quality rating upsert

Run locally or behind any HTTPS reverse proxy / CDN:
    uvicorn services.public_source_relay.app:app --host 0.0.0.0 --port 8787
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import html
import os
from pathlib import Path
import sqlite3
from threading import RLock, Thread
import time
import urllib.parse

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from wise_reader import book_sources

ALLOWED_SOURCES = frozenset({"standard_ebooks", "ccel", "gutenberg"})
MAX_CACHE_FILES = 400
SEARCH_CACHE_TTL_SECONDS = 600.0
SEARCH_CACHE_MAX_ENTRIES = 256
SE_CATALOG_REFRESH_SECONDS = 12 * 3600.0
SE_CATALOG_MAX_PAGES = 30


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


class RatingIn(BaseModel):
    edition_key: str = Field(min_length=3, max_length=320)
    title: str = Field(default="", max_length=300)
    author: str = Field(default="", max_length=200)
    rating: int = Field(ge=1, le=5)
    quality_score: int | None = Field(default=None, ge=0, le=100)
    client_id: str = Field(min_length=4, max_length=80)


class RelayStore:
    """Minimal thread-safe SQLite store for community edition ratings & EPUB cache."""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir
        self.cache_dir = data_dir / "epub_cache"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._lock = RLock()
        self._con = sqlite3.connect(str(data_dir / "relay.db"), check_same_thread=False)
        self._con.row_factory = sqlite3.Row
        self._con.execute("PRAGMA journal_mode=WAL")
        self._con.executescript(
            """
            CREATE TABLE IF NOT EXISTS edition_rating(
              edition_key TEXT NOT NULL,
              client_id TEXT NOT NULL,
              rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
              quality_score INTEGER,
              title TEXT NOT NULL DEFAULT '',
              author TEXT NOT NULL DEFAULT '',
              updated_at TEXT NOT NULL,
              PRIMARY KEY (edition_key, client_id)
            );
            CREATE INDEX IF NOT EXISTS idx_edition_rating_key
              ON edition_rating(edition_key);
            """
        )
        self._con.commit()

    def upsert_rating(self, body: RatingIn) -> dict:
        now = _utc_now()
        with self._lock:
            self._con.execute(
                """
                INSERT INTO edition_rating(edition_key, client_id, rating, quality_score, title, author, updated_at)
                VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(edition_key, client_id) DO UPDATE SET
                  rating=excluded.rating,
                  quality_score=COALESCE(excluded.quality_score, edition_rating.quality_score),
                  title=CASE WHEN excluded.title != '' THEN excluded.title ELSE edition_rating.title END,
                  author=CASE WHEN excluded.author != '' THEN excluded.author ELSE edition_rating.author END,
                  updated_at=excluded.updated_at
                """,
                (body.edition_key, body.client_id, body.rating, body.quality_score, body.title, body.author, now),
            )
            self._con.commit()
            row = self._con.execute(
                "SELECT ROUND(AVG(rating), 2) AS avg_rating, COUNT(*) AS cnt FROM edition_rating WHERE edition_key=?",
                (body.edition_key,),
            ).fetchone()
        return {
            "ok": True,
            "edition_key": body.edition_key,
            "rating": float(row["avg_rating"]) if row and row["avg_rating"] is not None else float(body.rating),
            "rating_count": int(row["cnt"]) if row else 1,
        }

    def rating_map(self, keys: list[str]) -> dict[str, tuple[float, int]]:
        if not keys:
            return {}
        placeholders = ",".join("?" for _ in keys)
        with self._lock:
            rows = self._con.execute(
                f"SELECT edition_key, ROUND(AVG(rating), 2) AS avg_rating, COUNT(*) AS cnt "
                f"FROM edition_rating WHERE edition_key IN ({placeholders}) GROUP BY edition_key",
                tuple(keys),
            ).fetchall()
        return {str(r["edition_key"]): (float(r["avg_rating"]), int(r["cnt"])) for r in rows}

    def rated_edition_count(self) -> int:
        with self._lock:
            row = self._con.execute("SELECT COUNT(DISTINCT edition_key) AS n FROM edition_rating").fetchone()
        return int(row["n"]) if row else 0

    def cache_path(self, source_id: str, edition_key: str) -> Path:
        digest = hashlib.sha256(f"{source_id}:{edition_key}".encode("utf-8")).hexdigest()
        return self.cache_dir / f"{digest}.epub"

    def get_cached_epub(self, source_id: str, edition_key: str) -> bytes | None:
        path = self.cache_path(source_id, edition_key)
        if path.is_file():
            try:
                path.touch(exist_ok=True)
                return path.read_bytes()
            except OSError:
                return None
        return None

    def put_cached_epub(self, source_id: str, edition_key: str, data: bytes) -> None:
        path = self.cache_path(source_id, edition_key)
        tmp = path.with_suffix(".tmp")
        with self._lock:
            try:
                tmp.write_bytes(data)
                tmp.replace(path)
                files = sorted(self.cache_dir.glob("*.epub"), key=lambda p: p.stat().st_mtime)
                while len(files) > MAX_CACHE_FILES:
                    old = files.pop(0)
                    old.unlink(missing_ok=True)
            except OSError:
                tmp.unlink(missing_ok=True)


def _public_base_url(request: Request) -> str:
    env_url = os.environ.get("EASYSINK_RELAY_PUBLIC_URL", "").strip().rstrip("/")
    if env_url:
        return env_url
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "http").split(",")[0].strip()
    host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc).split(",")[0].strip()
    return f"{proto}://{host}"


def create_relay_app(data_dir: Path | None = None) -> FastAPI:
    root = data_dir or Path(os.environ.get("EASYSINK_RELAY_DATA_DIR", "/tmp/easysink-public-relay")).resolve()
    store = RelayStore(root)
    relay = FastAPI(title="EasySink Public-Domain Direct Source & Rating Relay", version="1.1.0")
    cache_lock = RLock()
    search_cache: dict[str, tuple[float, list[dict]]] = {}
    se_catalog: list[dict] = []
    se_catalog_refreshed_at = 0.0

    def _refresh_se_catalog() -> None:
        nonlocal se_catalog, se_catalog_refreshed_at
        entries: list[dict] = []
        seen: set[str] = set()
        for page_num in range(1, SE_CATALOG_MAX_PAGES + 1):
            url = f"https://standardebooks.org/ebooks?per-page=48&page={page_num}"
            try:
                raw, _ = book_sources._fetch_bytes(url, book_sources.SE_HOSTS, timeout=10.0, retries=1)
            except Exception:
                break
            text = raw.decode("utf-8", "replace")
            page_hits = 0
            for slug, block in book_sources._SE_ITEM_RE.findall(text):
                if slug in seen:
                    continue
                names = [html.unescape(n).strip() for n in book_sources._SE_NAME_RE.findall(block)]
                if not names:
                    continue
                seen.add(slug)
                page_hits += 1
                entries.append(
                    {
                        "source_id": "standard_ebooks",
                        "source_label": "Standard Ebooks",
                        "edition_key": slug,
                        "title": names[0],
                        "author": ", ".join(names[1:]) if len(names) > 1 else "",
                        "format_kind": "native_epub",
                        "format_label": "精排 EPUB",
                        "quality_tier": 1,
                        "detail_url": f"https://standardebooks.org{slug}",
                    }
                )
            if page_hits < 48:
                break
            time.sleep(0.15)
        if entries:
            with cache_lock:
                se_catalog = entries
                se_catalog_refreshed_at = time.monotonic()

    def _search_se_cached(clean_q: str, limit: int = 6) -> list[dict]:
        with cache_lock:
            snapshot = list(se_catalog)
        if not snapshot:
            return book_sources._search_standard_ebooks(clean_q, limit=limit)
        scored: list[dict] = []
        for entry in snapshot:
            score = book_sources._match_score(clean_q, entry["title"], entry["author"])
            if score > 0:
                scored.append({**entry, "relevance": score})
        scored.sort(key=lambda item: (-item["relevance"], item["title"]))
        return scored[:limit]

    if os.environ.get("EASYSINK_RELAY_WARM_SE", "1") != "0":
        def _se_warmer():
            while True:
                try:
                    _refresh_se_catalog()
                except Exception:
                    pass
                time.sleep(SE_CATALOG_REFRESH_SECONDS)

        Thread(target=_se_warmer, name="se-catalog-warmer", daemon=True).start()

    @relay.get("/manifest.json")
    def manifest(request: Request):
        base = _public_base_url(request)
        return {
            "protocol": "easysink-source-v1",
            "id": "easysink-public-direct",
            "name": "官方公版书直连与评分",
            "summary": "免配置直连 Standard Ebooks / CCEL / Gutenberg 公版 EPUB，并同步全网 1–5★ 质量评分",
            "version": "1.1.0",
            "quality_tier": 1,
            "format_label": "直连 EPUB",
            "covers": ["standard_ebooks", "ccel", "gutenberg"],
            "search_url": f"{base}/v1/search?q={{query}}&limit={{limit}}",
            "download_url": f"{base}/v1/download/{{edition_key}}",
            "health_url": f"{base}/v1/health",
            "rate_url": f"{base}/v1/rate",
        }

    upstream_health_cache: dict[str, Any] = {"checked_at": 0.0, "upstreams": {}}
    UPSTREAM_HEALTH_TTL_SECONDS = 300.0

    def _probe_upstreams_cached() -> dict[str, bool]:
        now = time.monotonic()
        with cache_lock:
            if upstream_health_cache["upstreams"] and now - upstream_health_cache["checked_at"] < UPSTREAM_HEALTH_TTL_SECONDS:
                return dict(upstream_health_cache["upstreams"])
        targets = {
            "standard_ebooks": "https://standardebooks.org/ebooks",
            "ccel": "https://www.ccel.org/",
            "gutenberg": "https://www.gutenberg.org/",
        }
        status: dict[str, bool] = {}
        ssl_ctx = book_sources._build_ssl_context()

        def check_one(item: tuple[str, str]) -> tuple[str, bool]:
            sid, url = item
            try:
                with book_sources._make_httpx_client(ssl_ctx, 4.5, ipv4_only=True) as client:
                    resp = client.head(url, headers={"User-Agent": book_sources.USER_AGENT})
                return sid, 200 <= resp.status_code < 400
            except Exception:
                return sid, False

        with ThreadPoolExecutor(max_workers=3) as pool:
            for sid, ok in pool.map(check_one, targets.items()):
                status[sid] = ok
        with cache_lock:
            upstream_health_cache["checked_at"] = now
            upstream_health_cache["upstreams"] = dict(status)
        return status

    @relay.get("/v1/health")
    def health():
        with cache_lock:
            se_count = len(se_catalog)
            cache_entries = len(search_cache)
        upstreams = _probe_upstreams_cached()
        degraded = [k for k, ok in upstreams.items() if not ok]
        return {
            "ok": any(upstreams.values()) if upstreams else True,
            "protocol": "easysink-source-v1",
            "ccel_works": len(book_sources._load_bundled_ccel_index()),
            "se_works": se_count,
            "search_cache_entries": cache_entries,
            "rated_editions": store.rated_edition_count(),
            "upstreams": upstreams,
            "degraded_upstreams": degraded,
        }

    @relay.get("/v1/search")
    def search(q: str = Query(..., min_length=2, max_length=160), limit: int = Query(12, ge=1, le=24)):
        clean_q, _ = book_sources.resolve_search_query(q)
        cache_key = clean_q.lower()
        now = time.monotonic()
        all_items: list[dict] | None = None
        with cache_lock:
            hit = search_cache.get(cache_key)
            if hit and now - hit[0] < SEARCH_CACHE_TTL_SECONDS:
                all_items = list(hit[1])

        if all_items is None:
            all_items = []

            def run_ccel():
                return book_sources._search_ccel(None, clean_q, limit=8)

            def run_se():
                try:
                    return _search_se_cached(clean_q, limit=6)
                except Exception:
                    return []

            def run_gb():
                try:
                    return book_sources._search_gutenberg_live(clean_q, limit=6)
                except Exception:
                    return []

            with ThreadPoolExecutor(max_workers=3) as pool:
                f_ccel = pool.submit(run_ccel)
                f_se = pool.submit(run_se)
                f_gb = pool.submit(run_gb)
                for f in (f_ccel, f_se, f_gb):
                    try:
                        all_items.extend(f.result(timeout=8.0))
                    except Exception:
                        continue

            with cache_lock:
                if len(search_cache) >= SEARCH_CACHE_MAX_ENTRIES:
                    oldest_key = min(search_cache, key=lambda k: search_cache[k][0])
                    search_cache.pop(oldest_key, None)
                search_cache[cache_key] = (now, list(all_items))

        composite_keys = [f"{it['source_id']}/{it['edition_key'].lstrip('/')}" for it in all_items]
        rmap = store.rating_map(composite_keys)

        results: list[dict] = []
        for it, ckey in zip(all_items, composite_keys):
            avg_r, cnt = rmap.get(ckey, (None, 0))
            results.append(
                {
                    "edition_key": ckey,
                    "title": it["title"],
                    "author": it["author"],
                    "format_kind": it.get("format_kind", "native_epub"),
                    "format_label": it.get("format_label", "直连 EPUB"),
                    "quality_tier": int(it.get("quality_tier") or 2),
                    "relevance": float(it.get("relevance") or 0.0),
                    "rating": avg_r,
                    "rating_count": cnt,
                    "detail_url": it.get("detail_url", ""),
                }
            )

        def rank_key(item: dict):
            rel = item["relevance"]
            rel_bucket = 0 if rel >= 86 else (1 if rel >= 70 else 2)
            rating = item["rating"]
            rating_rank = 0 if (rating is not None and rating >= 4.0) else (2 if (rating is not None and rating <= 2.5) else 1)
            return (rel_bucket, rating_rank, item["quality_tier"], -rel, item["title"])

        results.sort(key=rank_key)
        return {"query": clean_q, "results": results[:limit]}

    @relay.get("/v1/download/{source_id}/{edition_key:path}")
    def download(source_id: str, edition_key: str):
        if source_id not in ALLOWED_SOURCES:
            raise HTTPException(400, f"不支持的公版书源：{source_id}")
        clean_key = urllib.parse.unquote(edition_key).strip("/")
        if source_id == "standard_ebooks" and not clean_key.startswith("ebooks/"):
            raise HTTPException(400, "无效的 Standard Ebooks 标识")
        norm_key = f"/{clean_key}" if source_id == "standard_ebooks" else clean_key

        cached = store.get_cached_epub(source_id, norm_key)
        if cached is not None:
            return Response(
                content=cached,
                media_type="application/epub+zip",
                headers={
                    "Content-Length": str(len(cached)),
                    "Cache-Control": "public, max-age=86400",
                    "X-EasySink-Cache": "HIT",
                },
            )

        try:
            if source_id == "standard_ebooks":
                epub_bytes = book_sources._download_standard_ebooks_epub(norm_key)
            elif source_id == "ccel":
                epub_bytes, _, _ = book_sources._download_ccel_epub(norm_key)
            else:
                try:
                    gid = int(norm_key)
                except ValueError as exc:
                    raise HTTPException(400, "无效的 Gutenberg 编号") from exc
                from wise_reader import gutenberg_catalog
                epub_bytes = gutenberg_catalog.download_gutenberg_epub(gid).body
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(502, "该版本所在书库暂时繁忙或无法下载，建议改试下方其他版本") from exc

        store.put_cached_epub(source_id, norm_key, epub_bytes)
        return Response(
            content=epub_bytes,
            media_type="application/epub+zip",
            headers={
                "Content-Length": str(len(epub_bytes)),
                "Cache-Control": "public, max-age=86400",
                "X-EasySink-Cache": "MISS",
            },
        )

    @relay.post("/v1/rate")
    def submit_rating(body: RatingIn):
        src = body.edition_key.split("/", 1)[0]
        if src not in ALLOWED_SOURCES:
            raise HTTPException(400, "仅支持对公版书源条目评分")
        return store.upsert_rating(body)

    return relay


app = create_relay_app()
