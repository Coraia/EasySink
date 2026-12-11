from __future__ import annotations

import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query
from pydantic import BaseModel

from wise_reader.content import Anchor, get_content, save_anchor, with_anchor
from wise_reader.picturebook_edition import children_document_ids
from wise_reader.plugins.runtime import PluginContext, require_plugin
from wise_reader.reading_state import compute_reading_states
from wise_reader.store import Store
from wise_reader.url_commit import URLCommitter
from wise_reader.url_transport import ImportFailure

PLUGIN_ID = "progress"
# Enough source for one printed page on the home screen, never the whole chapter.
EXCERPT_CHARS = 1200
SNIPPET_MAX_CHARS = 120


class ProgressIn(BaseModel):
    anchor: Anchor | None = None
    scroll_ratio: float = 0.0


def migrate(store: Store) -> None:
    store.executescript(
        """
        CREATE TABLE IF NOT EXISTS wr_progress (
            doc_id INTEGER PRIMARY KEY,
            scroll_ratio REAL NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS wr_progress_updated ON wr_progress(updated_at DESC);
        """
    )


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _excerpt(blocks: list[dict], version: str, anchor: dict | None, ratio: float) -> dict:
    """Blocks from the resume position onward; approximate by ratio when the anchor is stale."""
    if anchor and anchor.get("segments"):
        anchor = {**anchor, **anchor["segments"][0]}
    ids = [b["id"] for b in blocks]
    if anchor and anchor.get("version") == version and anchor.get("block_id") in ids:
        first = ids.index(anchor["block_id"])
        resume = {"block_id": anchor["block_id"], "start": anchor["start"]}
    else:
        target = ratio * sum(len(b["text"]) for b in blocks)
        seen = 0
        first = len(blocks) - 1
        for i, b in enumerate(blocks):
            seen += len(b["text"])
            if seen >= target:
                first = i
                break
        resume = None
    page, size = [], 0
    for b in blocks[first:]:
        page.append({"id": b["id"], "type": b["type"], "text": b["text"]})
        size += len(b["text"])
        if size >= EXCERPT_CHARS:
            break
    return {"resume": resume, "blocks": page}


def _snippet(blocks: list[dict], version: str, anchor: dict | None, ratio: float) -> str:
    """Short resume sentence (~80-120 chars) derived from _excerpt()."""
    if not blocks:
        return ""
    ex = _excerpt(blocks, version, anchor, ratio)
    text = ""
    resume = ex["resume"]
    for idx, b in enumerate(ex["blocks"]):
        raw = b["text"]
        if idx == 0 and resume and isinstance(resume.get("start"), int) and resume["start"] > 0:
            tail = raw[resume["start"] :].strip()
            if len(tail) >= 20:
                raw = tail
        cleaned = re.sub(r"\s+", " ", raw).strip()
        if cleaned:
            text = cleaned
            break
    if not text:
        return ""
    if len(text) <= SNIPPET_MAX_CHARS:
        return text
    match = re.search(r"[.!?](?:\s|$)", text[:SNIPPET_MAX_CHARS])
    if match and match.end() >= 40:
        return text[: match.end()].strip()
    cut = text[: SNIPPET_MAX_CHARS - 1]
    if " " in cut[60:]:
        cut = cut.rsplit(" ", 1)[0]
    return cut.rstrip(" ,;:-") + "…"


def register(app: FastAPI, ctx: PluginContext) -> None:
    router = APIRouter(dependencies=[Depends(require_plugin(PLUGIN_ID))])

    @router.get("/api/progress")
    def latest():
        rows = ctx.store.query(
            "SELECT p.*, d.title, d.word_count FROM wr_progress p"
            " JOIN document d ON d.id = p.doc_id"
            " ORDER BY p.updated_at DESC LIMIT 8"
        )

        return [with_anchor(ctx.store, "progress", r) for r in rows]

    @router.get("/api/progress/positions")
    def positions():
        return ctx.store.query("SELECT doc_id, scroll_ratio FROM wr_progress")

    @router.get("/api/progress/reading-now")
    def reading_now(limit: int = Query(5, ge=1, le=20)):
        children_ids = children_document_ids(ctx.store)
        archived_ids = {
            r["doc_id"] for r in ctx.store.query("SELECT doc_id FROM wr_archive")
        }
        states = compute_reading_states(ctx.store)
        library_enabled = ctx.store.is_plugin_enabled("library", True)
        pdf = getattr(app.state, "pdf", None)

        books_by_id: dict[int, dict] = {}
        chapter_by_doc: dict[int, dict] = {}
        chapter_count_by_book: dict[int, int] = {}
        if library_enabled:
            books_by_id = {
                b["id"]: b for b in ctx.store.query("SELECT * FROM wr_book")
            }
            for ch in ctx.store.query(
                "SELECT book_id, idx, title, doc_id FROM wr_chapter ORDER BY book_id, idx"
            ):
                chapter_count_by_book[ch["book_id"]] = (
                    chapter_count_by_book.get(ch["book_id"], 0) + 1
                )
                chapter_by_doc.setdefault(ch["doc_id"], ch)

        rows = ctx.store.query(
            "SELECT p.doc_id, p.scroll_ratio, p.updated_at"
            " FROM wr_progress p"
            " JOIN document d ON d.id = p.doc_id"
            " ORDER BY p.updated_at DESC"
        )

        items: list[dict] = []
        seen_books: set[int] = set()
        for row in rows:
            doc_id = row["doc_id"]
            if doc_id in children_ids or doc_id in archived_ids:
                continue

            ch = chapter_by_doc.get(doc_id) if library_enabled else None
            book = books_by_id.get(ch["book_id"]) if ch else None

            if book is not None:
                book_id = book["id"]
                if book_id in seen_books:
                    continue
                if (
                    book["source"] == "pdf"
                    and pdf is not None
                    and not pdf.visible(book_id)
                ):
                    continue
                book_state = states.for_book(book_id)
                if book_state.reading_state != "reading":
                    continue
                seen_books.add(book_id)
                doc = ctx.store.get_document(doc_id)
                if doc is None:
                    continue
                version, blocks = get_content(ctx.store, doc)
                position = with_anchor(ctx.store, "progress", row)
                items.append(
                    {
                        "item_type": "book",
                        "book_id": book_id,
                        "doc_id": doc_id,
                        "title": book["title"],
                        "author": book["author"],
                        "source": book["source"],
                        "chapter_index": ch["idx"],
                        "chapter_count": chapter_count_by_book.get(book_id, 1),
                        "chapter_title": ch["title"],
                        "scroll_ratio": row["scroll_ratio"],
                        "book_percent": book_state.progress_percent,
                        "snippet": _snippet(
                            blocks, version, position["anchor"], row["scroll_ratio"]
                        ),
                        "updated_at": row["updated_at"],
                    }
                )
            else:
                doc_state = states.for_document(doc_id)
                if doc_state.reading_state != "reading":
                    continue
                doc = ctx.store.get_document(doc_id)
                if doc is None:
                    continue
                version, blocks = get_content(ctx.store, doc)
                position = with_anchor(ctx.store, "progress", row)
                items.append(
                    {
                        "item_type": "article",
                        "book_id": None,
                        "doc_id": doc_id,
                        "title": doc["title"],
                        "author": "",
                        "source": "article",
                        "chapter_index": None,
                        "chapter_count": None,
                        "chapter_title": "",
                        "scroll_ratio": row["scroll_ratio"],
                        "book_percent": doc_state.progress_percent,
                        "snippet": _snippet(
                            blocks, version, position["anchor"], row["scroll_ratio"]
                        ),
                        "updated_at": row["updated_at"],
                    }
                )

            if len(items) >= limit:
                break

        return {"items": items}

    @router.get("/api/documents/{doc_id}/progress")
    def get_one(doc_id: int):
        row = ctx.store.query_one(
            "SELECT * FROM wr_progress WHERE doc_id = ?", (doc_id,)
        )
        return with_anchor(ctx.store, "progress", row) or {
            "doc_id": doc_id,
            "scroll_ratio": 0,
            "updated_at": None,
        }

    @router.get("/api/documents/{doc_id}/progress/excerpt")
    def excerpt(doc_id: int):
        try:
            with URLCommitter.document_access(
                ctx.store, doc_id, getattr(app.state, "url_committer", None)
            ) as info:
                if info is not None and info["availability"] != "ready":
                    state = info["availability"]
                    raise HTTPException(
                        {"source_removed": 410, "unavailable": 409}.get(state, 503), state
                    )
                doc = ctx.store.get_document(doc_id)
                row = ctx.store.query_one(
                    "SELECT * FROM wr_progress WHERE doc_id = ?", (doc_id,)
                )
                if doc is None or row is None:
                    raise HTTPException(404, "no resume position")
                version, blocks = get_content(ctx.store, doc)
        except ImportFailure:
            raise HTTPException(503, "URL document state unknown")
        position = with_anchor(ctx.store, "progress", row)
        return {
            "doc_id": doc_id,
            "title": doc["title"],
            "version": version,
            "scroll_ratio": row["scroll_ratio"],
            "updated_at": row["updated_at"],
            **_excerpt(blocks, version, position["anchor"], row["scroll_ratio"]),
        }

    @router.put("/api/documents/{doc_id}/progress")
    def put_one(doc_id: int, body: ProgressIn):
        if ctx.store.get_document(doc_id) is None:
            raise HTTPException(404, "document")
        ratio = max(0.0, min(1.0, body.scroll_ratio))
        ctx.store.execute(
            "INSERT INTO wr_progress(doc_id, scroll_ratio, updated_at) VALUES (?,?,?)"
            " ON CONFLICT(doc_id) DO UPDATE SET scroll_ratio=excluded.scroll_ratio,"
            " updated_at=excluded.updated_at",
            (doc_id, ratio, _now()),
        )
        save_anchor(ctx.store, "progress", doc_id, doc_id, body.anchor)
        return {"ok": True, "scroll_ratio": ratio}

    app.include_router(router)
