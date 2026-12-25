"""Phase-1 backend contracts: GET /api/collections?kind=word understood feedback join & week_new_count."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from fastapi.testclient import TestClient

from wise_reader.app import create_app
from wise_reader.reading_assist import utf16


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


def test_collections_word_returns_week_new_count_across_pagination_and_understood_feedback():
    with TestClient(create_app()) as c:
        text = "Ephemeral serendipity illuminates ubiquitous resilience."
        doc = c.post("/api/documents", json={"title": "Vocab Test", "text": text}).json()

        a_ephemeral = _anchor(doc, 0, 0, 9)
        a_serendipity = _anchor(doc, 0, 10, 21)
        a_ubiquitous = _anchor(doc, 0, 34, 44)

        r1 = c.post("/api/collections", json={"doc_id": doc["id"], "kind": "word", "anchor": a_ephemeral})
        r2 = c.post("/api/collections", json={"doc_id": doc["id"], "kind": "word", "anchor": a_serendipity})
        r3 = c.post("/api/collections", json={"doc_id": doc["id"], "kind": "word", "anchor": a_ubiquitous})
        assert r1.status_code == 200 and r2.status_code == 200 and r3.status_code == 200

        # Backdate the first word to 10 days ago so only 2 words are within the last 7 days.
        old_ts = (datetime.now(timezone.utc) - timedelta(days=10)).isoformat(timespec="microseconds")
        c.app.state.store.execute(
            "UPDATE wr_collection SET created_at = ? WHERE id = ?",
            (old_ts, r1.json()["item"]["id"]),
        )

        # Submit mastery feedback: understood=True for serendipity, understood=False for ephemeral, none for ubiquitous.
        fb1 = c.post(
            "/api/collections/feedback",
            json={"doc_id": doc["id"], "anchor": a_serendipity, "understood": True},
        )
        fb2 = c.post(
            "/api/collections/feedback",
            json={"doc_id": doc["id"], "anchor": a_ephemeral, "understood": False},
        )
        assert fb1.status_code == 200 and fb2.status_code == 200

        # Paginated with limit=1 must still return accurate full-library week_new_count == 2.
        paged = c.get("/api/collections", params={"kind": "word", "limit": 1}).json()
        assert paged["total"] == 3
        assert len(paged["items"]) == 1
        assert paged["week_new_count"] == 2
        assert paged["items"][0]["quote"] == "ubiquitous"
        assert paged["items"][0]["understood"] is None

        # Full page checks all three understood states with a single feedback query.
        store = c.app.state.store
        original_query = store.query
        fb_queries: list[str] = []

        def tracked_query(sql: str, params: tuple = ()):
            if "wr_collection_feedback" in sql:
                fb_queries.append(sql)
            return original_query(sql, params)

        store.query = tracked_query
        try:
            full = c.get("/api/collections", params={"kind": "word", "limit": 10}).json()
        finally:
            store.query = original_query

        assert len(fb_queries) == 1
        assert full["week_new_count"] == 2
        by_quote = {entry["quote"]: entry for entry in full["items"]}
        assert by_quote["serendipity"]["understood"] is True
        assert by_quote["Ephemeral"]["understood"] is False
        assert by_quote["ubiquitous"]["understood"] is None


def test_resurface_cadence_counts_available_items_and_keeps_manual_choice():
    with TestClient(create_app()) as c:
        url = "/api/collections/resurface"
        store = c.app.state.store
        for n in range(1, 6):
            doc = c.post("/api/documents", json={"title": str(n), "text": f"Hello world {n}."}).json()
            c.post("/api/collections", json={
                "doc_id": doc["id"], "kind": "word", "anchor": _anchor(doc, 0, 0, 5),
            }).raise_for_status()
            if n not in (1, 2, 5):
                continue
            pick = c.get(url).json()
            assert pick["interval_days"] == 1
            assert pick["item"] is not None
            assert pick["item"] == c.get(url).json()["item"]
            if n == 1:
                assert c.post(url, json={"action": "next"}).json()["item"] is None
                assert c.get(url).json()["item"] == pick["item"]
            # Cross-day (Day 1 -> Day 2 -> Day 3): Home resurface must NEVER disappear into a 7-day blackout
            prev_id = pick["item"]["id"]
            for elapsed in (1, 2):
                day = (date.today() - timedelta(days=elapsed)).isoformat()
                store.execute("UPDATE wr_collection_resurface SET day=?", (day,))
                store.execute("UPDATE wr_collection_seen SET last_day=? WHERE item_id=?", (day, prev_id))
                result = c.get(url).json()
                assert result["item"] is not None
                if n > 1:
                    assert result["item"]["id"] != prev_id
                prev_id = result["item"]["id"]
        assert not c.post(url, json={"action": "hide"}).json()["enabled"]
        shown = c.post(url, json={"action": "show"}).json()
        other = c.post(url, json={"action": "next"}).json()
        assert other["item"] != shown["item"]
        assert c.get(url).json()["item"] == other["item"]
        assert c.post(url, json={"action": "snooze"}).json()["interval_days"] == 1
