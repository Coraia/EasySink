"""Reading timeline and relationship facts; only an explicit POST contacts text AI."""

import json
import re
import sqlite3
from contextlib import closing
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from wise_reader.content import Anchor, get_content
from wise_reader.plugins.bible import database
from wise_reader.plugins.runtime import require_plugin
from wise_reader.plugins.timeline_facts import SYSTEM, facts, identity
from wise_reader.reading_assist import (
    bind_assist_receipt, ensure_active, has_connected_consumer, model_json,
    offset_index, receipt, require_provider_open, shared, utf16,
)

SCHEMA = 1
CHUNK_SIZE = 8000
PARALLEL = {
    ("Gen", 19, 24): "sodom",
    ("Luke", 17, 29): "sodom",
}


class Generate(BaseModel):
    position: Anchor
    request_id: str = Field(pattern=r"^[A-Za-z0-9-]{1,80}$")
    authorization: str = Field(pattern=r"^[0-9a-f]{64}$")


class Correction(BaseModel):
    separated: bool


def book_at(store, doc_id):
    book = store.query_one(
        """SELECT b.id, b.title FROM wr_book b JOIN wr_chapter c ON c.book_id=b.id
        WHERE c.doc_id=? AND b.source='epub' ORDER BY c.id LIMIT 1""", (doc_id,),
    )
    if not book:
        raise HTTPException(404, "年表与人物关系目前仅支持 EPUB")
    chapters = store.query(
        """SELECT c.doc_id, c.title, content.version FROM wr_chapter c
        JOIN document d ON d.id=c.doc_id LEFT JOIN wr_content content ON content.doc_id=d.id
        WHERE c.book_id=? ORDER BY c.idx,c.id""", (book["id"],),
    )
    return book, list({row["doc_id"]: row for row in chapters}.values())


def source_at(store, doc_id):
    doc = store.get_document(doc_id)
    if doc is None:
        raise HTTPException(404, "原文不存在")
    version, blocks = get_content(store, doc)
    return version, [block for block in blocks if block["type"] != "image"]


def cutoff(store, doc_id, position):
    version, blocks = source_at(store, doc_id)
    if version != position.version:
        raise HTTPException(409, "原文版本已变化，请重新打开年表")
    cursor = 0
    for block in blocks:
        if block["id"] == position.block_id:
            offset_index(block["text"], position.start)
            return blocks, cursor + position.start
        cursor += utf16(block["text"])
    raise HTTPException(400, "找不到当前阅读位置")


def verse_rows(blocks):
    candidate = {}
    for block in blocks:
        text = block["text"]
        prefix = re.match(r"^\s*(?:(?:\d+:)?\d+[.、]?\s+)?", text)[0]
        stripped = text[len(prefix):].rstrip()
        if len(stripped) >= 8:
            candidate[block["id"]] = stripped, utf16(prefix)
    if not candidate:
        return {}
    with closing(sqlite3.connect(f"{database('cuvs').as_uri()}?mode=ro&immutable=1", uri=True)) as db:
        rows = {}
        keys = {text for text, _ in candidate.values()}
        for text, book, label, chapter, first, last in db.execute(
            """SELECT v.text,v.book,b.label,v.chapter,v.start_verse,v.end_verse
            FROM verse v JOIN book b ON b.id=v.book WHERE v.text IN
            (SELECT value FROM json_each(?))""", (json.dumps(list(keys), ensure_ascii=False),),
        ):
            rows.setdefault(text, []).append((book, label, chapter, first, last))
    result = {}
    for key, (text, offset) in candidate.items():
        matches = rows.get(text, [])
        if len(matches) == 1:
            book, label, chapter, first, last = matches[0]
            result[key] = dict(book=book, label=label, chapter=chapter, start=first, end=last,
                               offset=offset, length=utf16(text))
    return result if len(result) >= 2 else {}


def parts(blocks, verses, start, end):
    cursor = 0
    chunk, size = [], 0
    chunk_start = start
    for block in blocks:
        text = block["text"]
        length = utf16(text)
        block_end = cursor + length
        if cursor >= end:
            break
        if block_end > start:
            left, right = max(0, start - cursor), min(length, end - cursor)
            if right <= left:
                continue
            i, limit = offset_index(text, left), offset_index(text, right)
            while i < limit:
                if size == CHUNK_SIZE or (chunk and limit - i > CHUNK_SIZE - size):
                    yield chunk_start, cursor + left, chunk
                    chunk, size, chunk_start = [], 0, cursor + left
                k = min(limit, i + CHUNK_SIZE - size)
                item = dict(id=block["id"], offset=left, text=text[i:k])
                if verse := verses.get(block["id"]):
                    item["verse"] = verse
                chunk.append(item)
                left += utf16(item["text"])
                size += k - i
                i = k
        cursor = block_end
    if chunk:
        yield chunk_start, end, chunk


def model_key(p):
    return identity(p["base_url"], p["model"])


def cache_rows(store, book, model):
    return store.query(
        """SELECT * FROM wr_timeline_cache WHERE book_id=? AND model=? AND schema=?
        ORDER BY doc_id, first_offset""", (book["id"], model, SCHEMA),
    )


def plan(ctx, doc_id, position, p):
    store = ctx.store
    book, chapters = book_at(store, doc_id)
    current, end = cutoff(store, doc_id, position)
    rows = cache_rows(store, book, model_key(p))
    pending = []
    manifest = []
    for chapter in chapters:
        key = chapter["doc_id"]
        version, blocks = source_at(store, key) if key != doc_id else (position.version, current)
        target = end if key == doc_id else sum(utf16(block["text"]) for block in blocks)
        start = max((row["end_offset"] for row in rows if row["doc_id"] == key
                     and row["version"] == version), default=0)
        manifest.append((key, version, target))
        if start < target:
            pending.append((chapter, version, start, target))
        if key == doc_id:
            break
    auth = identity(book["id"], model_key(p), SCHEMA, manifest)
    return book, pending, auth


def visible_facts(store, doc_id, position, p, spoiler):
    book, chapters = book_at(store, doc_id)
    blocks, _ = cutoff(store, doc_id, position)
    verses = verse_rows(blocks)
    current_verse = verses.get(position.block_id) or next(iter(verses.values()), None)
    bible = bool(verses)
    chapter_map = {c["doc_id"]: (index, c) for index, c in enumerate(chapters)}
    boundary = (
        chapter_map[doc_id][0],
        next(i for i, b in enumerate(blocks) if b["id"] == position.block_id),
        position.start,
    )
    block_indexes = {doc_id: {b["id"]: i for i, b in enumerate(blocks)}}

    def order(anchor):
        key = anchor["doc_id"]
        if key not in block_indexes:
            _, source = source_at(store, key)
            block_indexes[key] = {b["id"]: i for i, b in enumerate(source)}
        return chapter_map[key][0], block_indexes[key][anchor["block_id"]], anchor["end"]

    def allowed(anchor):
        if bible and not spoiler:
            return True
        if bible and (verse := anchor.get("verse")) and verse["book"] != current_verse["book"]:
            return True
        return order(anchor) <= boundary

    collections = {kind: {} for kind in ("people", "events", "relationships", "aliases")}
    for row in cache_rows(store, book, model_key(p)):
        chapter = chapter_map.get(row["doc_id"])
        if not chapter or row["version"] != chapter[1]["version"]:
            continue
        # Do not expose even a title, label, or count when one part of a claim
        # was established later than the active reading boundary.
        for kind, items in json.loads(row["payload"]).items():
            for item in items:
                if not all(allowed(anchor) for anchor in item["evidence"]):
                    continue
                group = item["id"]
                if kind == "events":
                    for anchor in item["evidence"]:
                        verse = anchor.get("verse")
                        if verse and (parallel := PARALLEL.get((verse["book"], verse["chapter"], verse["start"]))):
                            group = identity("parallel", parallel)
                            break
                old = collections[kind].get(group)
                if old is None:
                    collections[kind][group] = {**item, "id": group}
                else:
                    old["evidence"].extend(a for a in item["evidence"] if a not in old["evidence"])
                    if kind == "events":
                        old["people"] = list(dict.fromkeys(old["people"] + item["people"]))

    separated = {row["alias_id"] for row in store.query(
        "SELECT alias_id FROM wr_timeline_correction WHERE book_id=?", (book["id"],),
    )}
    people = collections["people"]
    for key in ("relationships", "aliases", "events"):
        collections[key] = {
            id_: item for id_, item in collections[key].items()
            if all(person in people for person in item["people"])
        }
    aliases = collections["aliases"]
    for alias in aliases.values():
        alias["separated"] = alias["id"] in separated
    result = {kind: sorted(items.values(), key=lambda item: min(map(order, item["evidence"])))
              for kind, items in collections.items()}
    for items in result.values():
        for item in items:
            item["evidence"].sort(key=order)
            for anchor in item["evidence"]:
                anchor["chapter_title"] = chapter_map[anchor["doc_id"]][1]["title"]
    return dict(**result, title=book["title"], bible=bible, current_verse=current_verse,
                ai=bool(p["enabled"] and p["api_key"]))


def register(app, ctx):
    store = ctx.store
    store.executescript("""
    CREATE TABLE IF NOT EXISTS wr_timeline_cache (
        book_id INTEGER NOT NULL, doc_id INTEGER NOT NULL, version TEXT NOT NULL,
        model TEXT NOT NULL, schema INTEGER NOT NULL,
        first_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (book_id, doc_id, version, model, schema, first_offset)
    );
    CREATE TABLE IF NOT EXISTS wr_timeline_correction (
        book_id INTEGER NOT NULL, alias_id TEXT NOT NULL, PRIMARY KEY (book_id, alias_id)
    );
    CREATE TRIGGER IF NOT EXISTS wr_timeline_delete_chapter AFTER DELETE ON document BEGIN
        DELETE FROM wr_timeline_cache WHERE doc_id=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS wr_timeline_delete_book AFTER DELETE ON wr_book BEGIN
        DELETE FROM wr_timeline_cache WHERE book_id=old.id;
        DELETE FROM wr_timeline_correction WHERE book_id=old.id;
    END;
    """)
    router = APIRouter(prefix="/api/documents/{doc_id}/timeline",
                       dependencies=[Depends(require_plugin("timeline"))])

    @router.post("/view")
    def view(doc_id: int, position: Anchor, spoiler: bool = False):
        return visible_facts(store, doc_id, position, app.state.ai.snapshot("text"), spoiler)

    @router.post("/preview")
    def preview(doc_id: int, position: Anchor):
        p = app.state.ai.snapshot("text")
        _, pending, auth = plan(ctx, doc_id, position, p)
        return dict(authorization=auth, model=p["model"],
                    chapters=[c["title"] for c, _, _, _ in pending])

    @router.post("/generate")
    async def generate(doc_id: int, body: Generate, request: Request):
        p = app.state.ai.snapshot("text")
        book, pending, auth = await run_in_threadpool(plan, ctx, doc_id, body.position, p)
        if auth != body.authorization:
            raise HTTPException(409, "原文或模型已变化，请重新确认发送范围")
        state = receipt(app, doc_id, body.request_id)
        bind_assist_receipt(state, ("timeline", auth))
        ensure_active(state)
        if not pending:
            return {"ok": True, "cached": True}
        if not p["enabled"] or not p["api_key"]:
            raise HTTPException(400, "请先在 AI 与语音中配置并启用文本 AI")
        model = model_key(p)

        for chapter, version, begin, end in pending:
            key = chapter["doc_id"]
            seen_version, blocks = await run_in_threadpool(source_at, store, key)
            if version != seen_version:
                raise HTTPException(409, "原文已变化，请重新确认发送范围")
            verses = await run_in_threadpool(verse_rows, blocks)
            for first, last, chunk in parts(blocks, verses, begin, end):
                ensure_active(state)
                args = (book["id"], key, version, model, SCHEMA, first, last)
                if store.query_one(
                    """SELECT 1 FROM wr_timeline_cache WHERE book_id=? AND doc_id=? AND version=?
                    AND model=? AND schema=? AND first_offset=? AND end_offset>=?""", args,
                ):
                    continue

                async def produce(flight, args=args, chunk=chunk, key=key, version=version):
                    if not await has_connected_consumer(flight):
                        raise HTTPException(499, "已取消请求")
                    require_provider_open(app)
                    flight["sent"] = True
                    output = await model_json(app, request, SYSTEM, {"task": "reading-timeline", "blocks": chunk}, p,
                                              strict_json=True, max_tokens=8000, timeout=90)
                    try:
                        verified = facts(output, chunk, key, version)
                    except ValidationError:
                        raise HTTPException(502, "AI 返回的年表格式无效；已完成的范围已保留。") from None
                    with store.transaction():
                        if store.query_one("SELECT version FROM wr_content WHERE doc_id=?", (key,)) != {"version": version}:
                            raise HTTPException(409, "原文已变化，未保存过期结果")
                        store.execute(
                            """INSERT INTO wr_timeline_cache VALUES(?,?,?,?,?,?,?,?)
                            ON CONFLICT(book_id,doc_id,version,model,schema,first_offset)
                            DO UPDATE SET end_offset=excluded.end_offset,payload=excluded.payload
                            WHERE excluded.end_offset > wr_timeline_cache.end_offset""",
                            (*args, json.dumps(verified, ensure_ascii=False)),
                        )

                await shared(app, "timeline:" + identity(*args), state, request, produce,
                             retain_disconnected=True)
        return {"ok": True, "cached": False}

    @router.put("/aliases/{alias_id}")
    def correct(doc_id: int, alias_id: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")],
                position: Anchor, correction: Correction, spoiler: bool = False):
        p = app.state.ai.snapshot("text")
        if not any(alias["id"] == alias_id for alias in visible_facts(
            store, doc_id, position, p, spoiler,
        )["aliases"]):
            raise HTTPException(404, "找不到可核对的别名")
        book, _ = book_at(store, doc_id)
        with store.transaction():
            if correction.separated:
                store.execute("INSERT OR IGNORE INTO wr_timeline_correction VALUES(?,?)", (book["id"], alias_id))
            else:
                store.execute("DELETE FROM wr_timeline_correction WHERE book_id=? AND alias_id=?", (book["id"], alias_id))
        return visible_facts(store, doc_id, position, p, spoiler)

    @router.delete("")
    def clear(doc_id: int):
        book, _ = book_at(store, doc_id)
        with store.transaction():
            store.execute("DELETE FROM wr_timeline_cache WHERE book_id=?", (book["id"],))
            store.execute("DELETE FROM wr_timeline_correction WHERE book_id=?", (book["id"],))
        return {"ok": True}

    app.include_router(router)
