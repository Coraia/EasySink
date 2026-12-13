"""Phase-1 backend contracts: /api/stats/summary local day buckets, book aggregation, space isolation, plugin gate."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from wise_reader.app import create_app
from wise_reader.plugins.stats import _trim_quote
from wise_reader.reading_assist import utf16


def _add_doc(c: TestClient, title: str, text: str) -> dict:
    res = c.post("/api/documents", json={"title": title, "text": text})
    assert res.status_code == 200
    return res.json()


def _create_book(c: TestClient, title: str, author: str, source: str, chapters: list[tuple[str, str]]):
    book = c.post(
        "/api/library/books",
        json={"title": title, "author": author, "source": source},
    ).json()
    docs = []
    for ch_title, text in chapters:
        doc = _add_doc(c, ch_title, text)
        assert c.post(f"/api/library/books/{book['id']}/adopt/{doc['id']}").status_code == 200
        docs.append(doc)
    return book, docs


def _anchor(doc: dict, block_idx: int, start_char: int, end_char: int) -> dict:
    block = doc["blocks"][block_idx]
    text = block["text"]
    return {
        "version": doc["version"],
        "block_id": block["id"],
        "start": utf16(text[:start_char]),
        "end": utf16(text[:end_char]),
        "quote": text[start_char:end_char],
    }


def test_stats_summary_local_day_crossing_utc_midnight_and_daily_length():
    with TestClient(create_app()) as c:
        doc = _add_doc(c, "Night Reading", "The stars were unusually bright over the quiet ridge.")
        store = c.app.state.store

        # Pick local today in UTC+8 (tz_offset_minutes=480).
        tz = timezone(timedelta(minutes=480))
        local_today = datetime.now(timezone.utc).astimezone(tz).date()

        # 00:30 local time is 16:30 UTC of the previous UTC date!
        early_local = datetime(local_today.year, local_today.month, local_today.day, 0, 30, tzinfo=tz)
        late_local = datetime(local_today.year, local_today.month, local_today.day, 22, 15, tzinfo=tz)
        three_days_ago = early_local - timedelta(days=3)

        for dt, sec in [(early_local, 120), (late_local, 180), (three_days_ago, 240)]:
            store.execute(
                "INSERT INTO wr_session_time(doc_id, seconds, at) VALUES (?,?,?)",
                (doc["id"], sec, dt.astimezone(timezone.utc).isoformat(timespec="seconds")),
            )

        res = c.get("/api/stats/summary", params={"days": 7, "tz_offset_minutes": 480, "space": "standard"})
        assert res.status_code == 200
        data = res.json()
        assert data["space"] == "standard"
        assert data["today_seconds"] == 300
        assert data["period_seconds"] == 540
        assert data["total_seconds"] == 540
        assert len(data["daily"]) == 7

        daily_by_date = {d["date"]: d for d in data["daily"]}
        assert daily_by_date[local_today.isoformat()]["seconds"] == 300
        assert daily_by_date[local_today.isoformat()]["weekday"] == (local_today.weekday() + 1) % 7
        assert daily_by_date[(local_today - timedelta(days=3)).isoformat()]["seconds"] == 240
        assert daily_by_date[(local_today - timedelta(days=1)).isoformat()]["seconds"] == 0

        # Indexes exist
        idx_names = {
            r["name"]
            for r in store.query("SELECT name FROM sqlite_master WHERE type='index'")
        }
        assert "wr_session_time_at" in idx_names
        assert "wr_session_time_doc" in idx_names


def test_stats_summary_merges_book_chapters_and_isolates_children_space():
    with TestClient(create_app()) as c:
        book, ch_docs = _create_book(
            c,
            "Dune",
            "Frank Herbert",
            "epub",
            [
                ("Chapter 1", "A prophecy can be a powerful thing when spoken in the desert."),
                ("Chapter 2", "The spice must flow across the dunes of Arrakis."),
            ],
        )
        _, pb_docs = _create_book(
            c,
            "Fox Tale",
            "Author",
            "picturebook:test",
            [("Page 1", "A small red fox hopped across the wooden bridge.")],
        )

        # Heartbeats across both chapters of Dune + children picturebook
        assert c.post("/api/stats/heartbeat", json={"doc_id": ch_docs[0]["id"], "seconds": 90}).status_code == 200
        assert c.post("/api/stats/heartbeat", json={"doc_id": ch_docs[1]["id"], "seconds": 110}).status_code == 200
        assert c.post("/api/stats/heartbeat", json={"doc_id": pb_docs[0]["id"], "seconds": 75}).status_code == 200

        standard = c.get("/api/stats/summary", params={"days": 7, "space": "standard"}).json()
        assert standard["today_seconds"] == 200
        assert standard["total_seconds"] == 200
        assert len(standard["top_books"]) == 1
        assert standard["top_books"][0]["item_type"] == "book"
        assert standard["top_books"][0]["book_id"] == book["id"]
        assert standard["top_books"][0]["title"] == "Dune"
        assert standard["top_books"][0]["author"] == "Frank Herbert"
        assert standard["top_books"][0]["seconds"] == 200

        children = c.get("/api/stats/summary", params={"days": 1, "space": "children"}).json()
        assert children["space"] == "children"
        assert children["today_seconds"] == 75
        assert children["total_seconds"] == 75
        assert len(children["daily"]) == 1
        assert len(children["top_books"]) == 1
        assert children["top_books"][0]["title"] == "Fox Tale"

        all_space = c.get("/api/stats/summary", params={"days": 7, "space": "all"}).json()
        assert all_space["today_seconds"] == 275


def test_stats_summary_respects_collections_plugin_switch_for_quote():
    with TestClient(create_app()) as c:
        book, ch_docs = _create_book(
            c,
            "Dune",
            "Frank Herbert",
            "epub",
            [("Chapter 1", "A prophecy can be a powerful thing in the desert.")],
        )
        assert c.post("/api/stats/heartbeat", json={"doc_id": ch_docs[0]["id"], "seconds": 60}).status_code == 200

        saved = c.post(
            "/api/collections",
            json={
                "doc_id": ch_docs[0]["id"],
                "kind": "excerpt",
                "anchor": _anchor(ch_docs[0], 0, 0, 34),
            },
        )
        assert saved.status_code == 200

        on_data = c.get("/api/stats/summary").json()
        assert on_data["top_books"][0]["book_id"] == book["id"]
        assert on_data["top_books"][0]["quote"] == "A prophecy can be a powerful thing"

        c.patch("/api/plugins/collections", json={"enabled": False})
        store = c.app.state.store
        original_query_one = store.query_one
        seen_sql: list[str] = []

        def tracked_query_one(sql: str, params: tuple = ()):
            seen_sql.append(sql)
            return original_query_one(sql, params)

        store.query_one = tracked_query_one
        try:
            off_data = c.get("/api/stats/summary").json()
        finally:
            store.query_one = original_query_one

        assert off_data["top_books"][0]["quote"] is None
        assert not any("wr_collection" in sql for sql in seen_sql)


def test_ranking_threshold_is_per_book_not_per_chapter_or_period():
    with TestClient(create_app()) as c:
        _, chapters = _create_book(c, "Two halves", "", "epub", [
            ("One", "The first chapter."), ("Two", "The second chapter."),
        ])
        short = _add_doc(c, "Just opened", "A short essay.")
        for doc, seconds in [(chapters[0], 30), (chapters[1], 30), (short, 59)]:
            c.post("/api/stats/heartbeat", json={"doc_id": doc["id"], "seconds": seconds}).raise_for_status()
        data = c.get("/api/stats/summary").json()
        assert data["period_seconds"] == 119
        assert [book["title"] for book in data["top_books"]] == ["Two halves"]


def test_record_quote_never_splits_a_long_word():
    assert _trim_quote("One " + "a" * 141) == "One…"
    assert _trim_quote("a" * 141) is None
    assert _trim_quote("a" * 139 + " more") == "a" * 139 + "…"
