"""Phase-1 backend contracts: reading states, /api/progress/reading-now, and list_books N+1 elimination."""

from __future__ import annotations

from fastapi.testclient import TestClient

from wise_reader.app import create_app


def _add_doc(c: TestClient, title: str, text: str) -> dict:
    res = c.post("/api/documents", json={"title": title, "text": text})
    assert res.status_code == 200
    return res.json()


def _create_book_with_chapters(
    c: TestClient,
    title: str,
    author: str,
    source: str,
    chapters: list[tuple[str, str]],
) -> tuple[dict, list[dict]]:
    book = c.post(
        "/api/library/books",
        json={"title": title, "author": author, "source": source},
    ).json()
    docs = []
    for ch_title, text in chapters:
        doc = _add_doc(c, ch_title, text)
        adopt = c.post(f"/api/library/books/{book['id']}/adopt/{doc['id']}")
        assert adopt.status_code == 200
        docs.append(doc)
    return book, docs


def test_reading_now_dedupes_chapters_and_includes_snippet():
    with TestClient(create_app()) as c:
        book, docs = _create_book_with_chapters(
            c,
            "Dune",
            "Frank Herbert",
            "epub",
            [
                ("Chapter 1", "A beginning is the time for taking the most delicate care that the balances are correct."),
                ("Chapter 2", "The old woman let her hand remain on the boy's shoulder for a quiet moment."),
                ("Chapter 3", "Soon he would have to choose, and the choice would bind him more tightly to this desert planet."),
            ],
        )
        store = c.app.state.store
        store.execute(
            "INSERT INTO wr_progress(doc_id, scroll_ratio, updated_at) VALUES (?,?,?)",
            (docs[0]["id"], 0.99, "2026-12-08T10:00:00+00:00"),
        )
        store.execute(
            "INSERT INTO wr_progress(doc_id, scroll_ratio, updated_at) VALUES (?,?,?)",
            (docs[1]["id"], 0.60, "2026-12-09T10:00:00+00:00"),
        )
        store.execute(
            "INSERT INTO wr_progress(doc_id, scroll_ratio, updated_at) VALUES (?,?,?)",
            (docs[2]["id"], 0.37, "2026-12-10T14:22:08+00:00"),
        )

        res = c.get("/api/progress/reading-now")
        assert res.status_code == 200
        items = res.json()["items"]
        assert len(items) == 1
        entry = items[0]
        assert entry["item_type"] == "book"
        assert entry["book_id"] == book["id"]
        assert entry["doc_id"] == docs[2]["id"]
        assert entry["title"] == "Dune"
        assert entry["author"] == "Frank Herbert"
        assert entry["source"] == "epub"
        assert entry["chapter_index"] == 2
        assert entry["chapter_count"] == 3
        assert entry["chapter_title"] == "Chapter 3"
        assert entry["scroll_ratio"] == 0.37
        assert 0 <= entry["book_percent"] <= 99
        assert entry["snippet"]
        assert "Soon he would have to choose" in entry["snippet"]
        assert entry["updated_at"] == "2026-12-10T14:22:08+00:00"

        # Index check
        idx = store.query_one(
            "SELECT name FROM sqlite_master WHERE type='index' AND name='wr_progress_updated'"
        )
        assert idx is not None


def test_finish_book_removes_from_reading_now_and_marks_finished():
    with TestClient(create_app()) as c:
        book, docs = _create_book_with_chapters(
            c,
            "Foundation",
            "Isaac Asimov",
            "epub",
            [
                ("Part 1", "His name was Gaal Dornick and he was just a country boy."),
                ("Part 2", "Trantor was the capital of the Galactic Empire."),
            ],
        )
        c.put(f"/api/documents/{docs[0]['id']}/progress", json={"scroll_ratio": 0.4})
        assert len(c.get("/api/progress/reading-now").json()["items"]) == 1

        fin = c.post(
            f"/api/documents/{docs[0]['id']}/finish",
            json={"annotation_count": 3, "manual_lookups": 1},
        )
        assert fin.status_code == 200

        assert c.get("/api/progress/reading-now").json()["items"] == []

        books = c.get("/api/library/books").json()
        target_book = next(b for b in books if b["id"] == book["id"])
        assert target_book["reading_state"] == "finished"
        assert target_book["progress_percent"] == 100
        assert target_book["last_read_at"]

        listed_docs = c.get("/api/documents").json()
        target_doc = next(d for d in listed_docs if d["id"] == docs[0]["id"])
        assert target_doc["reading_state"] == "finished"
        assert target_doc["progress_percent"] == 100
        assert target_doc["last_read_at"]


def test_archive_and_children_documents_excluded_from_reading_now():
    with TestClient(create_app()) as c:
        article = _add_doc(c, "Solo Essay", "Solitude clarifies what hurried days obscure.")
        c.put(f"/api/documents/{article['id']}/progress", json={"scroll_ratio": 0.3})

        _, pb_docs = _create_book_with_chapters(
            c,
            "Little Fox",
            "Storyteller",
            "picturebook:test",
            [("Scene 1", "The little fox trotted along the mossy forest path.")],
        )
        c.put(f"/api/documents/{pb_docs[0]['id']}/progress", json={"scroll_ratio": 0.5})

        items = c.get("/api/progress/reading-now").json()["items"]
        assert [i["doc_id"] for i in items] == [article["id"]]
        assert items[0]["item_type"] == "article"
        assert items[0]["book_id"] is None
        assert items[0]["chapter_index"] is None
        assert items[0]["chapter_count"] is None
        assert items[0]["chapter_title"] == ""
        assert items[0]["book_percent"] == 30

        assert c.post(f"/api/documents/{article['id']}/archive").status_code == 200
        assert c.get("/api/progress/reading-now").json()["items"] == []


def test_reading_now_degrades_when_library_plugin_disabled():
    with TestClient(create_app()) as c:
        _, docs = _create_book_with_chapters(
            c,
            "Book A",
            "Author A",
            "epub",
            [("Ch 1", "First chapter text for degradation check.")],
        )
        c.put(f"/api/documents/{docs[0]['id']}/progress", json={"scroll_ratio": 0.45})

        c.patch("/api/plugins/library", json={"enabled": False})
        res = c.get("/api/progress/reading-now")
        assert res.status_code == 200
        items = res.json()["items"]
        assert len(items) == 1
        assert items[0]["item_type"] == "article"
        assert items[0]["book_id"] is None
        assert items[0]["doc_id"] == docs[0]["id"]


def test_progress_disabled_never_reads_wr_progress_and_never_returns_reading():
    with TestClient(create_app()) as c:
        book_reading, reading_docs = _create_book_with_chapters(
            c,
            "In Progress Book",
            "Author",
            "epub",
            [("Ch 1", "Some text being read right now.")],
        )
        book_done, done_docs = _create_book_with_chapters(
            c,
            "Finished Book",
            "Author",
            "epub",
            [("Ch 1", "Some text already finished.")],
        )
        c.put(f"/api/documents/{reading_docs[0]['id']}/progress", json={"scroll_ratio": 0.5})
        c.post(
            f"/api/documents/{done_docs[0]['id']}/finish",
            json={"annotation_count": 0, "manual_lookups": 0},
        )

        c.patch("/api/plugins/progress", json={"enabled": False})

        store = c.app.state.store
        original_query = store.query
        seen_sql: list[str] = []

        def tracked_query(sql: str, params: tuple = ()):
            seen_sql.append(sql)
            return original_query(sql, params)

        store.query = tracked_query
        try:
            docs_res = c.get("/api/documents")
            books_res = c.get("/api/library/books")
        finally:
            store.query = original_query

        assert docs_res.status_code == 200
        assert books_res.status_code == 200
        assert not any("wr_progress" in sql for sql in seen_sql)

        docs_by_id = {d["id"]: d for d in docs_res.json()}
        assert docs_by_id[reading_docs[0]["id"]]["reading_state"] == "unread"
        assert docs_by_id[reading_docs[0]["id"]]["progress_percent"] == 0
        assert docs_by_id[reading_docs[0]["id"]]["last_read_at"] is None
        assert docs_by_id[done_docs[0]["id"]]["reading_state"] == "finished"
        assert docs_by_id[done_docs[0]["id"]]["progress_percent"] == 100
        assert docs_by_id[done_docs[0]["id"]]["last_read_at"] is not None

        books_by_id = {b["id"]: b for b in books_res.json()}
        assert books_by_id[book_reading["id"]]["reading_state"] == "unread"
        assert books_by_id[book_reading["id"]]["progress_percent"] == 0
        assert books_by_id[book_done["id"]]["reading_state"] == "finished"
        assert books_by_id[book_done["id"]]["progress_percent"] == 100
        assert books_by_id[book_done["id"]]["last_read_at"] is not None


def test_list_books_avoids_per_book_chapter_n_plus_1():
    with TestClient(create_app()) as c:
        for i in range(6):
            _create_book_with_chapters(
                c,
                f"Book {i}",
                f"Author {i}",
                "epub",
                [(f"Ch 1 of {i}", f"Content for book {i} chapter 1.")],
            )

        store = c.app.state.store
        original_query = store.query
        chapter_queries: list[str] = []

        def tracked_query(sql: str, params: tuple = ()):
            if "wr_chapter" in sql:
                chapter_queries.append(sql)
            return original_query(sql, params)

        store.query = tracked_query
        try:
            res = c.get("/api/library/books")
        finally:
            store.query = original_query

        assert res.status_code == 200
        assert len(res.json()) == 6
        # Constant number of wr_chapter queries (list_books batch + compute_reading_states batch), not O(N).
        assert len(chapter_queries) <= 2

def test_notes_and_bookmarks_carry_their_book():
    with TestClient(create_app()) as c:
        book, docs = _create_book_with_chapters(
            c,
            "The Happy Prince",
            "Oscar Wilde",
            "epub",
            [
                ("The Happy Prince", "High above the city, on a tall column, stood the statue."),
                ("The Nightingale", "She said that she would dance with me if I brought her red roses."),
            ],
        )
        essay = _add_doc(c, "An Essay", "Attention is the rarest and purest form of generosity.")
        for doc in (*docs, essay):
            assert c.post("/api/notes", json={"doc_id": doc["id"], "body": "note"}).status_code == 200
            assert c.post("/api/bookmarks", json={"doc_id": doc["id"], "label": "mark"}).status_code == 200

        for path in ("/api/notes", "/api/bookmarks"):
            rows = {row["doc_id"]: row for row in c.get(path).json()}
            for doc in docs:
                assert rows[doc["id"]]["book_id"] == book["id"]
                assert rows[doc["id"]]["book_title"] == "The Happy Prince"
            assert rows[essay["id"]]["book_id"] is None
            assert rows[essay["id"]]["book_title"] is None
