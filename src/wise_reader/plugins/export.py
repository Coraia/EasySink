from __future__ import annotations

import csv
import io
import re
import sqlite3

from fastapi import APIRouter, Depends, FastAPI, Query
from fastapi.responses import PlainTextResponse

from wise_reader.collections import Collections
from wise_reader.plugins.runtime import PluginContext, require_plugin

PLUGIN_ID = "export"
_SENTENCE_BOUNDARY = re.compile(r'[.!?。！？]["”’)]?\s|\n')
_TSV_FOLD = re.compile(r"[\t\r\n]+")


def migrate(_store) -> None:
    return


def _csv_escape(s: str) -> str:
    s = s.replace('"', '""')
    if any(c in s for c in '",\n\r'):
        return f'"{s}"'
    return s


def _tsv_cell(value: str) -> str:
    return _TSV_FOLD.sub(" ", value).strip()


def _explanation_text(explanation) -> str:
    if isinstance(explanation, str):
        return explanation.strip()
    if isinstance(explanation, dict):
        text = explanation.get("text")
        if isinstance(text, str) and text.strip():
            return text.strip()
        payload = explanation.get("payload")
        if isinstance(payload, dict):
            parts = [
                part.strip()
                for part in (payload.get("meaning"), payload.get("explanation"))
                if isinstance(part, str) and part.strip()
            ]
            return "\n".join(parts)
    return ""


def _primary_meaning(entry: dict) -> str:
    my_meaning = entry.get("my_meaning")
    if isinstance(my_meaning, str) and my_meaning.strip():
        return my_meaning.strip()
    exp_text = _explanation_text(entry.get("explanation"))
    if exp_text:
        return exp_text
    dict_meaning = entry.get("dictionary_meaning")
    return dict_meaning.strip() if isinstance(dict_meaning, str) else ""


def _context_plain(context) -> str:
    if isinstance(context, str):
        return context
    if isinstance(context, list):
        parts = []
        for part in context:
            if isinstance(part, str):
                text = part
            elif isinstance(part, dict):
                text = part.get("text") or part.get("quote") or ""
            else:
                text = ""
            if text:
                parts.append(text)
        return "\n\n".join(parts)
    if isinstance(context, dict):
        return str(context.get("text") or context.get("quote") or "")
    return ""


def _context_sentence(entry: dict) -> str:
    text = _context_plain(entry.get("context"))
    quote = str(entry.get("quote") or "")
    if not text or not quote:
        return text.strip()
    anchor = entry.get("anchor")
    lead = str(anchor.get("prefix") or "")[-24:] if isinstance(anchor, dict) else ""
    with_lead = text.find(lead + quote) if lead else -1
    at = with_lead + len(lead) if with_lead >= 0 else text.find(quote)
    if at < 0:
        return text.strip()
    start = 0
    for match in _SENTENCE_BOUNDARY.finditer(text[:at]):
        start = match.end()
    end_match = _SENTENCE_BOUNDARY.search(text, at + len(quote))
    end = end_match.start() + len(end_match.group(0).rstrip()) if end_match else len(text)
    return text[start:end].strip()


def _source_label(entry: dict) -> str:
    book = str(entry.get("book_title") or "").strip()
    chapter = str(entry.get("title") or "").strip()
    if not book or chapter == book or chapter.startswith(f"{book} · "):
        return chapter
    return f"{book} · {chapter}" if chapter else book


def _status_label(understood) -> str:
    if understood is True:
        return "已掌握"
    if understood is False:
        return "待巩固"
    return "未反馈"


def _glossary_rows(ctx: PluginContext) -> list[list[str]]:
    service = Collections(ctx.store, ctx.engine.lexicon)
    items: list[dict] = []
    offset = 0
    page_size = 200
    try:
        while True:
            batch = service.list(kind="word", limit=page_size, offset=offset)
            chunk = batch["items"]
            items.extend(chunk)
            if len(items) >= batch["total"] or not chunk:
                break
            offset += len(chunk)
    except sqlite3.OperationalError as exc:
        if "no such table" not in str(exc):
            raise
        items = []
    items.sort(key=lambda entry: (str(entry.get("quote") or "").lower(), entry.get("id", 0)))
    rows: list[list[str]] = [
        ["word", "phonetic", "meaning", "context_sentence", "source", "status"]
    ]
    for entry in items:
        rows.append(
            [
                str(entry.get("quote") or "").strip(),
                str(entry.get("phonetic") or "").strip(),
                _primary_meaning(entry),
                _context_sentence(entry),
                _source_label(entry),
                _status_label(entry.get("understood")),
            ]
        )
    return rows


def _glossary_response(ctx: PluginContext, fmt: str) -> PlainTextResponse:
    rows = _glossary_rows(ctx)
    if fmt == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\n")
        writer.writerows(rows)
        return PlainTextResponse(
            buf.getvalue(),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="easysink-glossary.csv"'},
        )
    lines = ["\t".join(_tsv_cell(cell) for cell in row) for row in rows]
    return PlainTextResponse(
        "\n".join(lines) + "\n",
        media_type="text/tab-separated-values; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="easysink-glossary.tsv"'},
    )


def register(app: FastAPI, ctx: PluginContext) -> None:
    router = APIRouter(dependencies=[Depends(require_plugin(PLUGIN_ID))])

    @router.get("/api/export/vocab.csv")
    def vocab_csv():
        rows = ctx.store.query(
            "SELECT lemma, verdict, source, updated_at FROM word_verdict ORDER BY verdict, lemma"
        )
        lines = ["lemma,verdict,source,updated_at"]
        for r in rows:
            lines.append(
                ",".join(
                    _csv_escape(str(r[k]))
                    for k in ("lemma", "verdict", "source", "updated_at")
                )
            )
        return PlainTextResponse("\n".join(lines) + "\n", media_type="text/csv")

    @router.get("/api/export/glossary.tsv")
    def glossary_tsv(format: str = Query("tsv", pattern="^(tsv|csv)$")):
        return _glossary_response(ctx, format)

    @router.get("/api/export/glossary.csv")
    def glossary_csv():
        return _glossary_response(ctx, "csv")

    @router.get("/api/export/notes.md")
    def notes_md():
        try:
            rows = ctx.store.query(
                "SELECT n.*, COALESCE(d.title,json_extract(NULLIF(n.source_snapshot,''),'$.title')) AS title FROM wr_note n"
                " LEFT JOIN document d ON d.id = n.doc_id ORDER BY n.id"
            )
        except sqlite3.OperationalError as exc:
            if "no such table" not in str(exc):
                raise
            rows = []
        parts = ["# Wise Reader 笔记\n"]
        for r in rows:
            parts.append(f"## {r.get('title') or '#' + str(r['doc_id'])}\n")
            if r.get("quote"):
                parts.append(f"> {r['quote']}\n")
            parts.append(f"{r['body']}\n")
        return PlainTextResponse("\n".join(parts), media_type="text/markdown")

    app.include_router(router)
