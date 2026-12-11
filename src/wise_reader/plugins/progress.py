from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from pydantic import BaseModel

from wise_reader.content import Anchor, get_content, save_anchor, with_anchor
from wise_reader.plugins.runtime import PluginContext, require_plugin
from wise_reader.store import Store
from wise_reader.url_commit import URLCommitter
from wise_reader.url_transport import ImportFailure

PLUGIN_ID = "progress"
# Enough source for one printed page on the home screen, never the whole chapter.
EXCERPT_CHARS = 1200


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
