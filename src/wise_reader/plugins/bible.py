"""Read local scripture resources only on demand."""

import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query

from wise_reader.plugins.runtime import PluginContext, require_plugin

DATA = Path(__file__).resolve().parents[1] / "bible_data"
DEFAULT_VERSION = "cuvs"
VERSIONS = {
    "cuvs": {
        "label": "和合本", "script": "Hans",
        "source_url": "https://github.com/Ezra-Zhao/bible-cuv-dataset/tree/v1.0.0",
        "rights_notice": "1919 年官话和合本（简体）；数字底本：Ezra-Zhao/bible-cuv-dataset（MIT）。",
    },
    "cnv": {
        "label": "新译本", "script": None,
        "source_url": "https://wwbible.org/download/category/12927",
        "rights_notice": "《圣经新译本》版权属于环球圣经公会。© 1976、1992、1999、2001、2005、2010。",
    },
}
BOOKS = frozenset("""
Gen Exod Lev Num Deut Josh Judg Ruth 1Sam 2Sam 1Kgs 2Kgs 1Chr 2Chr Ezra Neh Esth Job Ps Prov Eccl Song
Isa Jer Lam Ezek Dan Hos Joel Amos Obad Jonah Mic Nah Hab Zeph Hag Zech Mal Matt Mark Luke John Acts
Rom 1Cor 2Cor Gal Eph Phil Col 1Thess 2Thess 1Tim 2Tim Titus Phlm Heb Jas 1Pet 2Pet 1John 2John 3John Jude Rev
""".split())


def error(status, code, message):
    return HTTPException(status, detail={"code": code, "message": message})


def database(version):
    return DATA / f"{version}.sqlite3"


def register(app: FastAPI, ctx: PluginContext) -> None:
    router = APIRouter(prefix="/api/bible", dependencies=[Depends(require_plugin("bible"))])

    @router.get("/versions")
    def versions():
        return {"default_version": DEFAULT_VERSION, "versions": [
            {"id": key, "language": "zh", "available": database(key).is_file(), **entry}
            for key, entry in VERSIONS.items()
        ]}

    @router.get("/passage")
    def passage(
        version: Annotated[str, Query(min_length=1, max_length=12)],
        book: Annotated[str, Query(min_length=1, max_length=8)],
        chapter: Annotated[int, Query(ge=1, le=150)],
        start: Annotated[int, Query(ge=1, le=176)],
        end: Annotated[int | None, Query(ge=1, le=176)] = None,
    ):
        end = start if end is None else end
        if book not in BOOKS or start > end:
            raise error(422, "invalid_reference", "经文引用无效。")
        if version not in VERSIONS:
            raise error(404, "unknown_version", "未找到该译本。")
        path = database(version)
        if not path.is_file() and version != DEFAULT_VERSION:
            raise error(503, "version_unavailable", "新译本正文需授权后提供。")
        try:
            with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro&immutable=1", uri=True)) as db:
                label = db.execute("SELECT label FROM book WHERE id = ?", (book,)).fetchone()
                rows = db.execute(
                    """SELECT start_verse, end_verse, text FROM verse
                    WHERE book = ? AND chapter = ? AND start_verse <= ? AND end_verse >= ?
                    ORDER BY start_verse""", (book, chapter, end, start),
                ).fetchall()
        except sqlite3.DatabaseError as exc:
            raise error(503, "bible_data_unavailable", "暂时无法读取该译本的数据。") from exc
        if not rows or not label:
            raise error(404, "verse_not_found", "该译本未找到所引经文。")
        present = {n for first, last, _ in rows for n in range(first, last + 1)}
        return {
            "version": version, "book": book, "book_label": label[0], "chapter": chapter,
            "start": start, "end": end,
            "verses": [{"start": first, "end": last, "text": text} for first, last, text in rows],
            "missing_verses": [n for n in range(start, end + 1) if n not in present],
        }

    app.include_router(router)
