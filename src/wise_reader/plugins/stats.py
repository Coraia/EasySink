from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query
from pydantic import BaseModel, Field

from wise_reader.picturebook_edition import children_document_ids
from wise_reader.plugins.runtime import PluginContext, require_plugin
from wise_reader.store import Store

PLUGIN_ID = "stats"
QUOTE_MAX_CHARS = 140


class HeartbeatIn(BaseModel):
    doc_id: int
    seconds: int = Field(ge=1, le=120)


def migrate(store: Store) -> None:
    store.executescript(
        """
        CREATE TABLE IF NOT EXISTS wr_session_time (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id INTEGER NOT NULL,
            seconds INTEGER NOT NULL,
            at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS wr_session_time_at ON wr_session_time(at);
        CREATE INDEX IF NOT EXISTS wr_session_time_doc ON wr_session_time(doc_id);
        """
    )


def _trim_quote(raw: str | None) -> str | None:
    if not raw:
        return None
    text = re.sub(r"\s+", " ", raw).strip()
    if not text:
        return None
    if len(text) <= QUOTE_MAX_CHARS:
        return text
    cut = text[: QUOTE_MAX_CHARS - 1]
    if text[len(cut)] != " ":
        cut = cut.rpartition(" ")[0]
        if not cut:
            return None
    return cut.rstrip(" ,;:-") + "…"


def _latest_quote(store: Store, book_id: int | None, doc_ids: list[int]) -> str | None:
    if book_id is not None:
        if doc_ids:
            placeholders = ",".join("?" for _ in doc_ids)
            row = store.query_one(
                "SELECT data FROM wr_collection"
                f" WHERE deleted = 0 AND kind = 'excerpt' AND (book_id = ? OR doc_id IN ({placeholders}))"
                " ORDER BY id DESC LIMIT 1",
                (book_id, *doc_ids),
            )
        else:
            row = store.query_one(
                "SELECT data FROM wr_collection"
                " WHERE deleted = 0 AND kind = 'excerpt' AND book_id = ?"
                " ORDER BY id DESC LIMIT 1",
                (book_id,),
            )
    else:
        if not doc_ids:
            return None
        row = store.query_one(
            "SELECT data FROM wr_collection"
            " WHERE deleted = 0 AND kind = 'excerpt' AND doc_id = ?"
            " ORDER BY id DESC LIMIT 1",
            (doc_ids[0],),
        )
    if not row:
        return None
    return _trim_quote(json.loads(row["data"]).get("quote"))


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def register(app: FastAPI, ctx: PluginContext) -> None:
    router = APIRouter(dependencies=[Depends(require_plugin(PLUGIN_ID))])

    @router.post("/api/stats/heartbeat")
    def heartbeat(body: HeartbeatIn):
        if ctx.store.get_document(body.doc_id) is None:
            raise HTTPException(404, "document")
        ctx.store.execute(
            "INSERT INTO wr_session_time(doc_id, seconds, at) VALUES (?,?,?)",
            (body.doc_id, body.seconds, _now()),
        )
        return {"ok": True}

    @router.get("/api/stats")
    def summary():
        total = ctx.store.query_one(
            "SELECT COALESCE(SUM(seconds),0) AS s FROM wr_session_time"
        )
        docs = ctx.store.query_one("SELECT COUNT(*) AS n FROM document")
        unknown = ctx.store.query_one(
            "SELECT COUNT(*) AS n FROM word_verdict WHERE verdict = 'unknown'"
        )
        known = ctx.store.query_one(
            "SELECT COUNT(*) AS n FROM word_verdict WHERE verdict = 'known'"
        )
        by_doc = ctx.store.query(
            "SELECT d.title, SUM(s.seconds) AS seconds FROM wr_session_time s"
            " JOIN document d ON d.id = s.doc_id"
            " GROUP BY s.doc_id ORDER BY seconds DESC LIMIT 12"
        )
        return {
            "seconds": int(total["s"]) if total else 0,
            "document_count": int(docs["n"]) if docs else 0,
            "known_count": int(known["n"]) if known else 0,
            "unknown_count": int(unknown["n"]) if unknown else 0,
            "by_document": by_doc,
        }

    @router.get("/api/stats/summary")
    def stats_summary(
        days: int = Query(7, ge=1, le=90),
        tz_offset_minutes: int = Query(0, ge=-840, le=840),
        space: Literal["standard", "children", "all"] = "standard",
    ):
        children_ids = children_document_ids(ctx.store)
        tz = timezone(timedelta(minutes=tz_offset_minutes))
        today_local = datetime.now(timezone.utc).astimezone(tz).date()
        daily_dates = [
            today_local - timedelta(days=offset) for offset in range(days - 1, -1, -1)
        ]
        window_start = daily_dates[0]
        daily_seconds = {d: 0 for d in daily_dates}

        rows = ctx.store.query("SELECT doc_id, seconds, at FROM wr_session_time")

        today_seconds = 0
        period_seconds = 0
        total_seconds = 0
        doc_seconds: dict[int, int] = {}
        doc_latest_at: dict[int, str] = {}

        for row in rows:
            doc_id = row["doc_id"]
            if space == "children" and doc_id not in children_ids:
                continue
            if space == "standard" and doc_id in children_ids:
                continue

            sec = int(row["seconds"])
            at_str = row["at"]
            dt = datetime.fromisoformat(at_str)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            local_day = dt.astimezone(tz).date()

            total_seconds += sec
            if local_day == today_local:
                today_seconds += sec
            if window_start <= local_day <= today_local:
                period_seconds += sec
                daily_seconds[local_day] += sec

            doc_seconds[doc_id] = doc_seconds.get(doc_id, 0) + sec
            if doc_id not in doc_latest_at or at_str > doc_latest_at[doc_id]:
                doc_latest_at[doc_id] = at_str

        library_enabled = ctx.store.is_plugin_enabled("library", True)
        books_by_id: dict[int, dict] = {}
        book_by_doc: dict[int, int] = {}
        docs_by_book: dict[int, list[int]] = {}
        if library_enabled and doc_seconds:
            books_by_id = {
                b["id"]: b for b in ctx.store.query("SELECT * FROM wr_book")
            }
            for ch in ctx.store.query("SELECT book_id, doc_id FROM wr_chapter ORDER BY book_id, idx"):
                if ch["book_id"] in books_by_id:
                    book_by_doc.setdefault(ch["doc_id"], ch["book_id"])
                    docs_by_book.setdefault(ch["book_id"], []).append(ch["doc_id"])

        doc_titles: dict[int, str] = {}
        if doc_seconds:
            placeholders = ",".join("?" for _ in doc_seconds)
            for d in ctx.store.query(
                f"SELECT id, title FROM document WHERE id IN ({placeholders})",
                tuple(doc_seconds.keys()),
            ):
                doc_titles[d["id"]] = d["title"]

        book_agg: dict[int, dict] = {}
        article_entries: list[dict] = []
        for doc_id, sec in doc_seconds.items():
            book_id = book_by_doc.get(doc_id) if library_enabled else None
            if book_id is not None:
                entry = book_agg.get(book_id)
                at_str = doc_latest_at[doc_id]
                if entry is None:
                    book = books_by_id[book_id]
                    book_agg[book_id] = {
                        "item_type": "book",
                        "book_id": book_id,
                        "doc_id": doc_id,
                        "title": book["title"],
                        "author": book["author"],
                        "seconds": sec,
                        "_latest_at": at_str,
                    }
                else:
                    entry["seconds"] += sec
                    if at_str > entry["_latest_at"]:
                        entry["_latest_at"] = at_str
                        entry["doc_id"] = doc_id
            elif doc_id in doc_titles:
                article_entries.append(
                    {
                        "item_type": "article",
                        "book_id": None,
                        "doc_id": doc_id,
                        "title": doc_titles[doc_id],
                        "author": "",
                        "seconds": sec,
                    }
                )

        combined = list(book_agg.values()) + article_entries
        combined.sort(key=lambda item: (-item["seconds"], item["title"]))
        top_raw = [entry for entry in combined[:5] if entry["seconds"] >= 60]

        collections_enabled = ctx.store.is_plugin_enabled("collections", True)
        top_books: list[dict] = []
        for entry in top_raw:
            book_id = entry["book_id"]
            if collections_enabled:
                quote_docs = (
                    docs_by_book.get(book_id, [entry["doc_id"]])
                    if book_id is not None
                    else [entry["doc_id"]]
                )
                quote = _latest_quote(ctx.store, book_id, quote_docs)
            else:
                quote = None
            top_books.append(
                {
                    "item_type": entry["item_type"],
                    "book_id": book_id,
                    "doc_id": entry["doc_id"],
                    "title": entry["title"],
                    "author": entry["author"],
                    "seconds": entry["seconds"],
                    "quote": quote,
                }
            )

        return {
            "space": space,
            "today_seconds": today_seconds,
            "period_seconds": period_seconds,
            "total_seconds": total_seconds,
            "daily": [
                {
                    "date": d.isoformat(),
                    "weekday": (d.weekday() + 1) % 7,
                    "seconds": daily_seconds[d],
                }
                for d in daily_dates
            ],
            "top_books": top_books,
        }

    app.include_router(router)
