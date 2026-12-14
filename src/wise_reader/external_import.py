"""Pure-local external booklist/highlight import (A1) and whole-book anchor matching (A3)."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import math
import re
from datetime import datetime, timezone

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from wise_reader import content
from wise_reader.collections import Collections
from wise_reader.collections import migrate as migrate_collections
from wise_reader.collections_source import content as doc_content
from wise_reader.collections_source import union_anchor, utf16, validate
from wise_reader.content import Anchor, save_anchor
from wise_reader.plugins.notes import migrate as migrate_notes

MAX_BOOKLIST_BYTES = 5 * 1024 * 1024
MAX_BOOKS = 500
MAX_HIGHLIGHTS_PER_BOOK = 2000
MAX_TOTAL_HIGHLIGHTS = 10000
MIN_MATCH_QUOTE_CHARS = 12

QUOTE_TRANSLATION = {
    "\u2018": "'",
    "\u2019": "'",
    "\u201c": '"',
    "\u201d": '"',
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def migrate(store) -> None:
    migrate_collections(store)
    store.executescript(
        """
        CREATE TABLE IF NOT EXISTS wr_external_book (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            book_id INTEGER NOT NULL UNIQUE,
            external_uid TEXT NOT NULL DEFAULT '',
            norm_title TEXT NOT NULL,
            norm_author TEXT NOT NULL,
            isbn TEXT NOT NULL DEFAULT '',
            language TEXT NOT NULL DEFAULT '',
            progress REAL,
            bound_book_id INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS wr_external_book_uid
            ON wr_external_book(external_uid) WHERE external_uid <> '';
        CREATE INDEX IF NOT EXISTS wr_external_book_norm
            ON wr_external_book(norm_title, norm_author);
        CREATE INDEX IF NOT EXISTS wr_external_book_bound
            ON wr_external_book(bound_book_id) WHERE bound_book_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS wr_external_highlight (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            external_book_id INTEGER NOT NULL,
            highlight_uid TEXT NOT NULL,
            chapter_title TEXT NOT NULL DEFAULT '',
            quote TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            source_created_at TEXT NOT NULL DEFAULT '',
            digest_doc_id INTEGER,
            digest_collection_id INTEGER,
            digest_note_id INTEGER,
            match_status TEXT NOT NULL DEFAULT 'unmatched',
            matched_doc_id INTEGER,
            collection_id INTEGER,
            note_id INTEGER,
            imported_at TEXT NOT NULL,
            UNIQUE(external_book_id, highlight_uid)
        );
        CREATE INDEX IF NOT EXISTS wr_external_highlight_book
            ON wr_external_highlight(external_book_id);
        """
    )


def normalize_key(value: str) -> str:
    return re.sub(r"\s+", " ", (value or "").strip()).casefold()


def normalize_for_match(text: str) -> tuple[str, list[int], list[int]]:
    """Conservative normalization: collapse whitespace + curly/straight quotes only."""
    chars: list[str] = []
    starts: list[int] = []
    ends: list[int] = []
    for index, ch in enumerate(text):
        if ch.isspace():
            if chars and chars[-1] != " ":
                chars.append(" ")
                starts.append(index)
                ends.append(index + 1)
            elif chars and chars[-1] == " ":
                ends[-1] = index + 1
            continue
        chars.append(QUOTE_TRANSLATION.get(ch, ch))
        starts.append(index)
        ends.append(index + 1)
    if chars and chars[-1] == " ":
        chars.pop()
        starts.pop()
        ends.pop()
    return "".join(chars), starts, ends


class ExternalHighlightIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    uid: str = Field(default="", max_length=200)
    chapter_title: str = Field(default="", max_length=300)
    quote: str = Field(default="", max_length=10000)
    note: str = Field(default="", max_length=20000)
    created_at: str = Field(default="", max_length=64)

    @field_validator("uid", "chapter_title", "note", "created_at", mode="before")
    @classmethod
    def coerce_optional_text(cls, value):
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError("字段必须是文本")
        return value.strip()

    @field_validator("quote", mode="before")
    @classmethod
    def clean_quote(cls, value):
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError("quote 必须是文本")
        return value.strip()

    @model_validator(mode="after")
    def require_quote(self):
        if not self.quote:
            raise ValueError("划线 quote 不能为空")
        return self


class ExternalBookIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    title: str = Field(min_length=1, max_length=300)
    author: str = Field(default="", max_length=300)
    isbn: str = Field(default="", max_length=64)
    language: str = Field(default="", max_length=32)
    external_uid: str = Field(default="", max_length=200)
    progress: float | None = None
    highlights: list[ExternalHighlightIn] = Field(
        default_factory=list, max_length=MAX_HIGHLIGHTS_PER_BOOK
    )

    @field_validator("title", "author", "isbn", "language", "external_uid", mode="before")
    @classmethod
    def coerce_text(cls, value):
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError("书籍元数据字段必须是文本")
        return value.strip()

    @field_validator("progress", mode="before")
    @classmethod
    def normalize_progress(cls, value):
        if value is None or value == "":
            return None
        if isinstance(value, bool):
            raise ValueError("progress 必须是 0 到 1 或 0 到 100 的数值")
        try:
            numeric = float(value)
        except (TypeError, ValueError) as exc:
            raise ValueError("progress 必须是数值") from exc
        if not math.isfinite(numeric) or numeric < 0 or numeric > 100:
            raise ValueError("progress 超出 0..100 范围")
        if numeric > 1.0:
            numeric = numeric / 100.0
        return round(numeric, 4)

    @model_validator(mode="after")
    def require_title(self):
        if not self.title:
            raise ValueError("书名 title 不能为空")
        return self


class ExternalBooklistIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    books: list[ExternalBookIn] = Field(min_length=1, max_length=MAX_BOOKS)

    @model_validator(mode="after")
    def check_total_highlights(self):
        total = sum(len(book.highlights) for book in self.books)
        if total > MAX_TOTAL_HIGHLIGHTS:
            raise ValueError(f"单次导入划线总数不能超过 {MAX_TOTAL_HIGHLIGHTS} 条")
        return self


class BindBookIn(BaseModel):
    target_book_id: int = Field(ge=1)


def _format_validation_error(exc: ValidationError) -> str:
    first = exc.errors()[0] if exc.errors() else None
    if not first:
        return "外部书单格式校验失败"
    loc = ".".join(str(part) for part in first.get("loc", ()))
    msg = first.get("msg", "字段不合法")
    return f"{loc}: {msg}" if loc else msg


def parse_booklist_json(data: bytes) -> ExternalBooklistIn:
    if len(data) > MAX_BOOKLIST_BYTES:
        raise HTTPException(413, "外部书单文件超过 5 MB")
    try:
        raw = json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(400, "JSON 书单无法解析，请确认是有效的 UTF-8 JSON 文件") from exc
    if isinstance(raw, list):
        payload = {"books": raw}
    elif isinstance(raw, dict) and isinstance(raw.get("books"), list):
        payload = {"books": raw["books"]}
    else:
        raise HTTPException(400, "JSON 书单需要是顶层数组，或包含 books 数组的对象")
    try:
        return ExternalBooklistIn.model_validate(payload)
    except ValidationError as exc:
        raise HTTPException(422, _format_validation_error(exc)) from exc


def parse_booklist_csv(data: bytes) -> ExternalBooklistIn:
    if len(data) > MAX_BOOKLIST_BYTES:
        raise HTTPException(413, "外部书单文件超过 5 MB")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise HTTPException(400, "CSV 书单必须是 UTF-8 编码") from exc
    reader = csv.DictReader(io.StringIO(text, newline=""))
    if not reader.fieldnames:
        raise HTTPException(400, "CSV 书单缺少表头")
    headers = [name.strip().lower() for name in reader.fieldnames if name is not None]
    if "title" not in headers:
        raise HTTPException(422, "CSV 书单必须包含 title 列")
    books_by_key: dict[tuple, dict] = {}
    total_highlights = 0
    for row_index, raw_row in enumerate(reader, start=2):
        row = {
            (key.strip().lower() if isinstance(key, str) else ""): (
                val.strip() if isinstance(val, str) else ""
            )
            for key, val in raw_row.items()
        }
        if not any(row.values()):
            continue
        title = row.get("title", "")
        if not title:
            raise HTTPException(422, f"CSV 第 {row_index} 行缺少 title")
        author = row.get("author", "")
        external_uid = row.get("external_uid", "")
        key = ("uid", external_uid) if external_uid else ("norm", normalize_key(title), normalize_key(author))
        entry = books_by_key.get(key)
        if entry is None:
            if len(books_by_key) >= MAX_BOOKS:
                raise HTTPException(422, f"单次导入书籍不能超过 {MAX_BOOKS} 本")
            entry = {
                "title": title,
                "author": author,
                "isbn": row.get("isbn", ""),
                "language": row.get("language", ""),
                "external_uid": external_uid,
                "progress": row.get("progress", "") or None,
                "highlights": [],
            }
            books_by_key[key] = entry
        else:
            for field in ("isbn", "language", "external_uid"):
                if not entry[field] and row.get(field):
                    entry[field] = row[field]
            if entry["progress"] is None and row.get("progress"):
                entry["progress"] = row["progress"]
        quote = row.get("quote", "")
        note = row.get("note", "")
        highlight_uid = row.get("highlight_uid", "") or row.get("uid", "")
        chapter_title = row.get("chapter_title", "")
        created_at = row.get("created_at", "")
        if quote or note or highlight_uid:
            total_highlights += 1
            if total_highlights > MAX_TOTAL_HIGHLIGHTS:
                raise HTTPException(422, f"单次导入划线总数不能超过 {MAX_TOTAL_HIGHLIGHTS} 条")
            entry["highlights"].append(
                {
                    "uid": highlight_uid,
                    "chapter_title": chapter_title,
                    "quote": quote,
                    "note": note,
                    "created_at": created_at,
                }
            )
    if not books_by_key:
        raise HTTPException(422, "CSV 书单没有可导入的书籍条目")
    try:
        return ExternalBooklistIn.model_validate({"books": list(books_by_key.values())})
    except ValidationError as exc:
        raise HTTPException(422, _format_validation_error(exc)) from exc


def parse_booklist_upload(data: bytes, filename: str, content_type: str | None = None) -> ExternalBooklistIn:
    lower_name = (filename or "").strip().lower()
    mime = (content_type or "").split(";")[0].strip().lower()
    if lower_name.endswith(".json") or mime in ("application/json", "text/json"):
        return parse_booklist_json(data)
    if lower_name.endswith(".csv") or mime in ("text/csv", "application/csv"):
        return parse_booklist_csv(data)
    raise HTTPException(400, "外部书单仅支持 UTF-8 的 JSON 或 CSV 文件")


def highlight_dedupe_uid(item: ExternalHighlightIn) -> str:
    if item.uid:
        return item.uid
    digest = hashlib.sha256(
        "\0".join((item.chapter_title, item.quote, item.note, item.created_at)).encode("utf-8")
    ).hexdigest()[:32]
    return f"auto:{digest}"


def _find_external_book(store, item: ExternalBookIn) -> dict | None:
    if item.external_uid:
        found = store.query_one(
            "SELECT * FROM wr_external_book WHERE external_uid = ?",
            (item.external_uid,),
        )
        if found:
            return found
    return store.query_one(
        "SELECT * FROM wr_external_book WHERE norm_title = ? AND norm_author = ?",
        (normalize_key(item.title), normalize_key(item.author)),
    )


def _upsert_external_note(store, client_id: str, doc_id: int, quote: str, body: str, anchor: Anchor) -> int:
    migrate_notes(store)
    existing = store.query_one(
        "SELECT note_id FROM wr_note_key WHERE client_id = ?", (client_id,)
    )
    if existing:
        note_id = int(existing["note_id"])
        row = store.query_one("SELECT id FROM wr_note WHERE id = ?", (note_id,))
        if row:
            return note_id
        store.execute("DELETE FROM wr_note_key WHERE client_id = ?", (client_id,))
    cur = store.execute(
        "INSERT INTO wr_note(doc_id, quote, body, created_at) VALUES (?,?,?,?)",
        (doc_id, quote, body, _now()),
    )
    note_id = int(cur.lastrowid)
    store.execute("INSERT INTO wr_note_key VALUES(?,?)", (client_id, note_id))
    save_anchor(store, "note", note_id, doc_id, anchor)
    return note_id


def _book_chapters_for_matching(store, target_book_id: int) -> list[dict]:
    chapters = store.query(
        "SELECT c.doc_id, c.idx, c.title FROM wr_chapter c"
        " JOIN wr_content wc ON wc.doc_id = c.doc_id"
        " WHERE c.book_id = ? ORDER BY c.idx",
        (target_book_id,),
    )
    prepared = []
    for chapter in chapters:
        _, version, blocks = doc_content(store, chapter["doc_id"])
        raw_text = "\n\n".join(block["text"] for block in blocks)
        norm_text, starts, ends = normalize_for_match(raw_text)
        prepared.append(
            {
                "doc_id": chapter["doc_id"],
                "version": version,
                "raw_text": raw_text,
                "norm_text": norm_text,
                "starts": starts,
                "ends": ends,
            }
        )
    return prepared


def match_quote_in_book(
    store, quote: str, prepared_chapters: list[dict]
) -> tuple[str, int | None, Anchor | None, str | None]:
    """Conservative whole-book unique quote matcher (Module A3)."""
    norm_quote, _, _ = normalize_for_match(quote)
    if len(norm_quote) < MIN_MATCH_QUOTE_CHARS:
        return "too_short", None, None, None
    hits: list[tuple[dict, int, int]] = []
    for chapter in prepared_chapters:
        text = chapter["norm_text"]
        offset = 0
        while True:
            pos = text.find(norm_quote, offset)
            if pos < 0:
                break
            hits.append((chapter, pos, pos + len(norm_quote)))
            if len(hits) > 1:
                return "ambiguous", None, None, None
            offset = pos + 1
    if not hits:
        return "unmatched", None, None, None
    chapter, norm_start, norm_end = hits[0]
    orig_start = chapter["starts"][norm_start]
    orig_end = chapter["ends"][norm_end - 1]
    raw_text = chapter["raw_text"]
    start_u16 = utf16(raw_text[:orig_start])
    end_u16 = utf16(raw_text[:orig_end])
    try:
        anchor = union_anchor(
            store, chapter["doc_id"], chapter["version"], start_u16, end_u16
        )
        snap = validate(store, chapter["doc_id"], anchor)
    except HTTPException:
        return "unmatched", None, None, None
    return "matched", chapter["doc_id"], Anchor.model_validate(snap["anchor"]), snap["quote"]


def _retire_untouched_digest_records(store, collections: Collections, row: dict) -> None:
    digest_col_id = row.get("digest_collection_id")
    if digest_col_id:
        col_row = store.query_one(
            "SELECT id, revision, deleted, data FROM wr_collection WHERE id = ?",
            (digest_col_id,),
        )
        if col_row and not col_row["deleted"] and col_row["revision"] == 1:
            data = json.loads(col_row["data"])
            if not data.get("my_meaning") and not data.get("explanation"):
                collections.delete(int(col_row["id"]), revision=col_row["revision"])
    digest_note_id = row.get("digest_note_id")
    if digest_note_id:
        note_row = store.query_one(
            "SELECT id, body FROM wr_note WHERE id = ?", (digest_note_id,)
        )
        if note_row and note_row["body"] == row.get("note", ""):
            store.execute("DELETE FROM wr_note WHERE id = ?", (digest_note_id,))
            store.execute("DELETE FROM wr_note_key WHERE note_id = ?", (digest_note_id,))
            store.execute(
                "DELETE FROM wr_anchor WHERE owner = 'note' AND owner_id = ?",
                (digest_note_id,),
            )


def _create_digest_documents(
    store,
    engine,
    collections: Collections,
    book_id: int,
    external_book_id: int,
    entries: list[tuple[str, ExternalHighlightIn, str]],
) -> list[tuple[str, int, int, int | None]]:
    """Persist new unmatched highlights as immutable reading documents under ``book_id``."""
    if not entries:
        return []
    grouped: list[tuple[str, list[tuple[str, ExternalHighlightIn, str]]]] = []
    index_by_title: dict[str, int] = {}
    for uid, item, status in entries:
        label = item.chapter_title or "外部摘读"
        if label not in index_by_title:
            index_by_title[label] = len(grouped)
            grouped.append((label, []))
        grouped[index_by_title[label]][1].append((uid, item, status))

    existing_count_row = store.query_one(
        "SELECT COUNT(*) AS count, COALESCE(MAX(idx), -1) AS max_idx FROM wr_chapter WHERE book_id = ?",
        (book_id,),
    )
    next_idx = int(existing_count_row["max_idx"]) + 1 if existing_count_row else 0
    existing_titles = {
        row["title"]
        for row in store.query(
            "SELECT title FROM wr_chapter WHERE book_id = ?", (book_id,)
        )
    }

    prepared_groups = []
    for raw_label, group_items in grouped:
        base_title = (
            raw_label if raw_label.startswith("外部摘读") else f"外部摘读 · {raw_label}"
        )
        chapter_title = base_title
        suffix = 2
        while chapter_title in existing_titles:
            chapter_title = f"{base_title} ({suffix})"
            suffix += 1
        existing_titles.add(chapter_title)

        raw_blocks = [{"type": "heading", "text": chapter_title}]
        for _, item, _ in group_items:
            raw_blocks.append({"type": "paragraph", "text": item.quote})
        cursor = 0
        for block in raw_blocks:
            block["start"] = cursor
            block["end"] = cursor + len(block["text"])
            cursor = block["end"] + 2
        blocks = content.identify(raw_blocks)
        text = "\n\n".join(block["text"] for block in blocks)
        prepared = engine.prepare_import(chapter_title, text, blocks)
        prepared_groups.append((chapter_title, prepared, blocks, group_items))

    created: list[tuple[str, int, int, int | None]] = []
    with store.transaction():
        for chapter_title, prepared, _blocks, group_items in prepared_groups:
            doc = engine.persist_import(prepared)
            doc_id = int(doc["id"])
            content.add_chapter(store, book_id, next_idx, chapter_title, doc_id)
            next_idx += 1
            _, version, saved_blocks = doc_content(store, doc_id)
            for offset, (uid, item, _status) in enumerate(group_items):
                block = saved_blocks[offset + 1]
                anchor = Anchor(
                    block_id=block["id"],
                    start=0,
                    end=utf16(block["text"]),
                    version=version,
                )
                saved_col = collections.save(doc_id, "excerpt", anchor)
                col_id = int(saved_col["item"]["id"])
                note_id = None
                if item.note:
                    note_id = _upsert_external_note(
                        store,
                        f"ext-digest:{external_book_id}:{uid}",
                        doc_id,
                        block["text"],
                        item.note,
                        anchor,
                    )
                created.append((uid, doc_id, col_id, note_id))
    return created


def import_external_booklist(store, engine, booklist: ExternalBooklistIn) -> dict:
    migrate(store)
    collections = Collections(store)
    books_created = 0
    books_updated = 0
    highlights_added = 0
    highlights_skipped = 0
    highlights_matched = 0
    book_receipts = []

    for item in booklist.books:
        now = _now()
        with store.transaction():
            existing = _find_external_book(store, item)
            if existing:
                external_book_id = int(existing["id"])
                book_id = int(existing["book_id"])
                created_book = False
                books_updated += 1
                store.execute(
                    "UPDATE wr_external_book SET external_uid = COALESCE(NULLIF(?, ''), external_uid),"
                    " isbn = COALESCE(NULLIF(?, ''), isbn),"
                    " language = COALESCE(NULLIF(?, ''), language),"
                    " progress = COALESCE(?, progress),"
                    " updated_at = ? WHERE id = ?",
                    (
                        item.external_uid,
                        item.isbn,
                        item.language,
                        item.progress,
                        now,
                        external_book_id,
                    ),
                )
                bound_book_id = existing["bound_book_id"]
            else:
                book_id = content.add_book(store, item.title, item.author, "external")
                cur = store.execute(
                    "INSERT INTO wr_external_book("
                    "book_id, external_uid, norm_title, norm_author, isbn, language, progress, created_at, updated_at"
                    ") VALUES (?,?,?,?,?,?,?,?,?)",
                    (
                        book_id,
                        item.external_uid,
                        normalize_key(item.title),
                        normalize_key(item.author),
                        item.isbn,
                        item.language,
                        item.progress,
                        now,
                        now,
                    ),
                )
                external_book_id = int(cur.lastrowid)
                created_book = True
                books_created += 1
                bound_book_id = None

            seen_uids = {
                row["highlight_uid"]
                for row in store.query(
                    "SELECT highlight_uid FROM wr_external_highlight WHERE external_book_id = ?",
                    (external_book_id,),
                )
            }

        bound_exists = (
            bound_book_id is not None
            and store.query_one("SELECT id FROM wr_book WHERE id = ?", (bound_book_id,))
            is not None
        )
        prepared_chapters = (
            _book_chapters_for_matching(store, int(bound_book_id))
            if bound_exists
            else []
        )

        new_for_digest: list[tuple[str, ExternalHighlightIn, str]] = []
        matched_now: list[tuple[str, ExternalHighlightIn, int, Anchor, str]] = []
        book_added = 0
        book_skipped = 0
        book_matched = 0

        for hl in item.highlights:
            uid = highlight_dedupe_uid(hl)
            if uid in seen_uids:
                book_skipped += 1
                continue
            seen_uids.add(uid)
            book_added += 1
            if bound_exists:
                status, m_doc_id, m_anchor, m_quote = match_quote_in_book(
                    store, hl.quote, prepared_chapters
                )
                if status == "matched" and m_doc_id is not None and m_anchor is not None:
                    matched_now.append((uid, hl, m_doc_id, m_anchor, m_quote or hl.quote))
                    book_matched += 1
                else:
                    new_for_digest.append((uid, hl, status))
            else:
                new_for_digest.append((uid, hl, "unmatched"))

        digest_results = _create_digest_documents(
            store, engine, collections, book_id, external_book_id, new_for_digest
        )
        digest_by_uid = {
            uid: (doc_id, col_id, note_id)
            for uid, doc_id, col_id, note_id in digest_results
        }
        digest_doc_ids = list(dict.fromkeys(doc_id for _, doc_id, _, _ in digest_results))

        with store.transaction():
            for uid, hl, status in new_for_digest:
                d_doc_id, d_col_id, d_note_id = digest_by_uid[uid]
                store.execute(
                    "INSERT INTO wr_external_highlight("
                    "external_book_id, highlight_uid, chapter_title, quote, note, source_created_at,"
                    " digest_doc_id, digest_collection_id, digest_note_id, match_status, imported_at"
                    ") VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        external_book_id,
                        uid,
                        hl.chapter_title,
                        hl.quote,
                        hl.note,
                        hl.created_at,
                        d_doc_id,
                        d_col_id,
                        d_note_id,
                        status,
                        now,
                    ),
                )
            for uid, hl, m_doc_id, m_anchor, m_quote in matched_now:
                saved_col = collections.save(m_doc_id, "excerpt", m_anchor)
                col_id = int(saved_col["item"]["id"])
                note_id = None
                if hl.note:
                    note_id = _upsert_external_note(
                        store,
                        f"ext-bound:{external_book_id}:{uid}",
                        m_doc_id,
                        m_quote,
                        hl.note,
                        m_anchor,
                    )
                store.execute(
                    "INSERT INTO wr_external_highlight("
                    "external_book_id, highlight_uid, chapter_title, quote, note, source_created_at,"
                    " match_status, matched_doc_id, collection_id, note_id, imported_at"
                    ") VALUES (?,?,?,?,?,?,'matched',?,?,?,?)",
                    (
                        external_book_id,
                        uid,
                        hl.chapter_title,
                        hl.quote,
                        hl.note,
                        hl.created_at,
                        m_doc_id,
                        col_id,
                        note_id,
                        now,
                    ),
                )

        highlights_added += book_added
        highlights_skipped += book_skipped
        highlights_matched += book_matched
        book_receipts.append(
            {
                "book_id": int(bound_book_id) if bound_exists else book_id,
                "external_book_id": external_book_id,
                "digest_book_id": book_id,
                "title": item.title,
                "author": item.author,
                "created": created_book,
                "bound_book_id": int(bound_book_id) if bound_exists else None,
                "highlights_added": book_added,
                "highlights_skipped": book_skipped,
                "highlights_matched": book_matched,
                "digest_doc_ids": digest_doc_ids,
            }
        )

    return {
        "books_created": books_created,
        "books_updated": books_updated,
        "highlights_added": highlights_added,
        "highlights_skipped": highlights_skipped,
        "highlights_matched": highlights_matched,
        "books": book_receipts,
    }


def match_external_book(store, external_book_id: int) -> dict:
    migrate(store)
    ext = store.query_one(
        "SELECT * FROM wr_external_book WHERE id = ?", (external_book_id,)
    )
    if not ext:
        raise HTTPException(404, "外部书单条目不存在")
    target_book_id = ext["bound_book_id"]
    if not target_book_id or not store.query_one(
        "SELECT id FROM wr_book WHERE id = ?", (target_book_id,)
    ):
        raise HTTPException(409, "该外部书目尚未关联本地书籍")

    prepared_chapters = _book_chapters_for_matching(store, int(target_book_id))
    rows = store.query(
        "SELECT * FROM wr_external_highlight WHERE external_book_id = ? ORDER BY id",
        (external_book_id,),
    )
    collections = Collections(store)
    counts = {"total": len(rows), "matched": 0, "unmatched": 0, "ambiguous": 0, "too_short": 0}
    newly_matched = 0

    with store.transaction():
        for row in rows:
            if row["match_status"] == "matched" and row["collection_id"]:
                counts["matched"] += 1
                continue
            status, m_doc_id, m_anchor, m_quote = match_quote_in_book(
                store, row["quote"], prepared_chapters
            )
            if status == "matched" and m_doc_id is not None and m_anchor is not None:
                saved_col = collections.save(m_doc_id, "excerpt", m_anchor)
                col_id = int(saved_col["item"]["id"])
                note_id = None
                if row["note"]:
                    note_id = _upsert_external_note(
                        store,
                        f"ext-bound:{external_book_id}:{row['highlight_uid']}",
                        m_doc_id,
                        m_quote or row["quote"],
                        row["note"],
                        m_anchor,
                    )
                _retire_untouched_digest_records(store, collections, row)
                store.execute(
                    "UPDATE wr_external_highlight SET match_status = 'matched',"
                    " matched_doc_id = ?, collection_id = ?, note_id = ? WHERE id = ?",
                    (m_doc_id, col_id, note_id, row["id"]),
                )
                counts["matched"] += 1
                newly_matched += 1
            else:
                store.execute(
                    "UPDATE wr_external_highlight SET match_status = ? WHERE id = ?",
                    (status, row["id"]),
                )
                counts[status] += 1

    return {
        "external_book_id": external_book_id,
        "book_id": int(target_book_id),
        "digest_book_id": int(ext["book_id"]),
        "newly_matched": newly_matched,
        "counts": counts,
    }


def bind_external_book(store, book_id: int, target_book_id: int) -> dict:
    migrate(store)
    ext = store.query_one(
        "SELECT * FROM wr_external_book WHERE book_id = ? OR bound_book_id = ?",
        (book_id, book_id),
    )
    if not ext:
        raise HTTPException(404, "外部书单条目不存在")
    target = store.query_one("SELECT * FROM wr_book WHERE id = ?", (target_book_id,))
    if not target:
        raise HTTPException(404, "目标本地书籍不存在")
    if target["source"] == "external" or str(target["source"]).startswith("picturebook:"):
        raise HTTPException(409, "只能关联本地导入的 EPUB、PDF 或文本书籍")
    other = store.query_one(
        "SELECT id FROM wr_external_book WHERE bound_book_id = ? AND id <> ?",
        (target_book_id, ext["id"]),
    )
    if other:
        raise HTTPException(409, "目标书籍已关联其他外部书目")
    with store.transaction():
        store.execute(
            "UPDATE wr_external_book SET bound_book_id = ?, updated_at = ? WHERE id = ?",
            (target_book_id, _now(), ext["id"]),
        )
    return match_external_book(store, int(ext["id"]))


def _summarize_external(store, ext: dict, *, include_highlights: bool = False) -> dict:
    rows = store.query(
        "SELECT * FROM wr_external_highlight WHERE external_book_id = ? ORDER BY id",
        (ext["id"],),
    )
    counts = {"total": len(rows), "matched": 0, "unmatched": 0, "ambiguous": 0, "too_short": 0}
    unmatched_by_doc: dict[int, int] = {}
    for row in rows:
        status = row["match_status"] if row["match_status"] in counts else "unmatched"
        counts[status] += 1
        if status != "matched" and row["digest_doc_id"]:
            doc_id = int(row["digest_doc_id"])
            unmatched_by_doc[doc_id] = unmatched_by_doc.get(doc_id, 0) + 1

    digest_chapters = []
    for ch in store.query(
        "SELECT c.doc_id, c.idx, c.title, d.word_count FROM wr_chapter c"
        " JOIN document d ON d.id = c.doc_id WHERE c.book_id = ? ORDER BY c.idx",
        (ext["book_id"],),
    ):
        digest_chapters.append(
            {
                "doc_id": ch["doc_id"],
                "idx": ch["idx"],
                "title": ch["title"],
                "word_count": ch["word_count"],
                "unmatched_count": unmatched_by_doc.get(int(ch["doc_id"]), 0),
            }
        )

    payload = {
        "id": int(ext["id"]),
        "book_id": int(ext["book_id"]),
        "bound_book_id": int(ext["bound_book_id"]) if ext["bound_book_id"] else None,
        "external_uid": ext["external_uid"],
        "isbn": ext["isbn"],
        "language": ext["language"],
        "progress": ext["progress"],
        "counts": counts,
        "digest_chapters": digest_chapters,
    }
    if include_highlights:
        payload["highlights"] = [
            {
                "id": int(row["id"]),
                "uid": row["highlight_uid"],
                "chapter_title": row["chapter_title"],
                "quote": row["quote"],
                "note": row["note"],
                "created_at": row["source_created_at"],
                "match_status": row["match_status"],
                "digest_doc_id": row["digest_doc_id"],
                "matched_doc_id": row["matched_doc_id"],
                "collection_id": row["collection_id"],
                "note_id": row["note_id"],
            }
            for row in rows
        ]
    return payload


def decorate_books(store, books: list[dict]) -> list[dict]:
    """Attach external booklist metadata and collapse bound shadow books on the shelf."""
    if not store.query_one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wr_external_book'"
    ):
        return books
    ext_rows = store.query("SELECT * FROM wr_external_book")
    if not ext_rows:
        return books
    visible_ids = {int(book["id"]) for book in books}
    by_book_id = {int(row["book_id"]): row for row in ext_rows}
    by_bound_id = {
        int(row["bound_book_id"]): row
        for row in ext_rows
        if row["bound_book_id"] is not None and int(row["bound_book_id"]) in visible_ids
    }
    hidden_shadow_ids = {
        int(row["book_id"])
        for row in ext_rows
        if row["bound_book_id"] is not None and int(row["bound_book_id"]) in visible_ids
    }
    out = []
    for book in books:
        bid = int(book["id"])
        if bid in hidden_shadow_ids:
            continue
        ext = by_bound_id.get(bid) or by_book_id.get(bid)
        if ext:
            out.append({**book, "external": _summarize_external(store, ext)})
        else:
            out.append(book)
    return out


def decorate_single_book(store, book: dict) -> dict:
    if not store.query_one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wr_external_book'"
    ):
        return book
    bid = int(book["id"])
    ext = store.query_one(
        "SELECT * FROM wr_external_book WHERE bound_book_id = ? OR book_id = ?",
        (bid, bid),
    )
    if not ext:
        return book
    return {**book, "external": _summarize_external(store, ext, include_highlights=True)}


def cleanup_deleted_book(store, book_id: int) -> None:
    if not store.query_one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wr_external_book'"
    ):
        return
    ext = store.query_one("SELECT id FROM wr_external_book WHERE book_id = ?", (book_id,))
    if ext:
        store.execute(
            "DELETE FROM wr_external_highlight WHERE external_book_id = ?", (ext["id"],)
        )
        store.execute("DELETE FROM wr_external_book WHERE id = ?", (ext["id"],))
    store.execute(
        "UPDATE wr_external_book SET bound_book_id = NULL, updated_at = ? WHERE bound_book_id = ?",
        (_now(), book_id),
    )


def bound_book_aliases(store) -> dict[int, tuple[int, str]]:
    """Map bound shadow external book_id -> (bound_book_id, bound_book_title)."""
    if not store.query_one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wr_external_book'"
    ):
        return {}
    rows = store.query(
        "SELECT eb.book_id AS shadow_id, wb.id AS target_id, wb.title AS target_title"
        " FROM wr_external_book eb"
        " JOIN wr_book wb ON wb.id = eb.bound_book_id"
        " WHERE eb.bound_book_id IS NOT NULL"
    )
    return {int(row["shadow_id"]): (int(row["target_id"]), row["target_title"]) for row in rows}


def shadow_book_ids(store, target_book_id: int) -> list[int]:
    if not store.query_one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wr_external_book'"
    ):
        return []
    rows = store.query(
        "SELECT book_id FROM wr_external_book WHERE bound_book_id = ?",
        (target_book_id,),
    )
    return [int(row["book_id"]) for row in rows]


def remap_book_refs(store, items: list[dict]) -> list[dict]:
    """Normalize bound shadow external book references to the bound target book."""
    aliases = bound_book_aliases(store)
    if not aliases:
        return items
    for item in items:
        bid = item.get("book_id")
        if bid is not None and int(bid) in aliases:
            target_id, target_title = aliases[int(bid)]
            item["book_id"] = target_id
            item["book_title"] = target_title
    return items
