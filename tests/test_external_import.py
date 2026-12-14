"""Backend tests for v1.4 (#138): A1 external booklist import & A3 whole-book unique matching."""

from __future__ import annotations

import io
import json
import zipfile
from html import escape

from fastapi.testclient import TestClient

from wise_reader.app import create_app
from wise_reader.settings import Settings


def make_epub(title: str, author: str, chapters: list[tuple[str, list[str]]]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("mimetype", "application/epub+zip")
        archive.writestr(
            "META-INF/container.xml",
            '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        )
        manifest = []
        spine = []
        for idx, (heading, paragraphs) in enumerate(chapters, start=1):
            filename = f"ch{idx}.xhtml"
            manifest.append(
                f'<item id="c{idx}" href="{filename}" media-type="application/xhtml+xml"/>'
            )
            spine.append(f'<itemref idref="c{idx}"/>')
            body = f"<h1>{escape(heading)}</h1>" + "".join(
                f"<p>{escape(para)}</p>" for para in paragraphs
            )
            archive.writestr(
                filename,
                f"<html><head><title>{escape(heading)}</title></head><body>{body}</body></html>",
            )
        opf = (
            "<package>"
            f"<metadata><title>{escape(title)}</title><creator>{escape(author)}</creator></metadata>"
            f"<manifest>{''.join(manifest)}</manifest>"
            f"<spine>{''.join(spine)}</spine>"
            "</package>"
        )
        archive.writestr("book.opf", opf)
    return out.getvalue()


def test_external_booklist_validation_boundaries(tmp_path):
    with TestClient(create_app(Settings.desktop(tmp_path))) as client:
        bad_json = client.post(
            "/api/external/import",
            files={"file": ("list.json", b"{not-json", "application/json")},
        )
        assert bad_json.status_code == 400

        empty_title = client.post(
            "/api/external/import",
            json={"books": [{"title": "   ", "author": "Ada"}]},
        )
        assert empty_title.status_code == 422

        empty_quote = client.post(
            "/api/external/import",
            json={"books": [{"title": "Valid", "highlights": [{"quote": "   ", "note": "hi"}]}]},
        )
        assert empty_quote.status_code == 422

        bad_progress = client.post(
            "/api/external/import",
            json={"books": [{"title": "Valid", "progress": 150}]},
        )
        assert bad_progress.status_code == 422

        bad_csv = client.post(
            "/api/external/import",
            files={"file": ("list.csv", b"author,quote\nAda,hello world sentence\n", "text/csv")},
        )
        assert bad_csv.status_code == 422

        wrong_ext = client.post(
            "/api/external/import",
            files={"file": ("list.txt", b"hello", "text/plain")},
        )
        assert wrong_ext.status_code == 400

        too_large = client.post(
            "/api/external/import",
            files={"file": ("big.json", b" " * (5 * 1024 * 1024 + 16), "application/json")},
        )
        assert too_large.status_code == 413


def test_a1_json_and_csv_idempotent_import_and_immutable_digests(tmp_path):
    with TestClient(create_app(Settings.desktop(tmp_path))) as client:
        payload = {
            "books": [
                {
                    "title": "The Craft of Clear Prose",
                    "author": "Clara Sterling",
                    "isbn": "978-0-123456-47-2",
                    "language": "en",
                    "external_uid": "ext-book-001",
                    "progress": 42,
                    "highlights": [
                        {
                            "uid": "hl-1",
                            "chapter_title": "Chapter 1",
                            "quote": "Vigorous writing is concise and direct in every sentence.",
                            "note": "Core style rule",
                            "created_at": "2026-12-01T10:00:00Z",
                        },
                        {
                            "uid": "hl-2",
                            "chapter_title": "Chapter 1",
                            "quote": "A sentence should contain no unnecessary words at all.",
                            "note": "",
                            "created_at": "2026-12-01T10:05:00Z",
                        },
                    ],
                }
            ]
        }
        first = client.post("/api/external/import", json=payload)
        assert first.status_code == 200, first.text
        data1 = first.json()
        assert data1["books_created"] == 1
        assert data1["highlights_added"] == 2
        assert data1["highlights_skipped"] == 0
        book_id = data1["books"][0]["book_id"]
        digest_doc_id = data1["books"][0]["digest_doc_ids"][0]

        doc_before = client.get(f"/api/documents/{digest_doc_id}").json()
        assert doc_before["version"]

        # Re-importing the exact same payload is idempotent.
        second = client.post("/api/external/import", json=payload)
        assert second.status_code == 200
        data2 = second.json()
        assert data2["books_created"] == 0
        assert data2["books_updated"] == 1
        assert data2["highlights_added"] == 0
        assert data2["highlights_skipped"] == 2
        assert data2["books"][0]["book_id"] == book_id

        # Incremental import adds a new immutable digest chapter without touching the first.
        payload_inc = {
            "books": [
                {
                    **payload["books"][0],
                    "highlights": [
                        *payload["books"][0]["highlights"],
                        {
                            "uid": "hl-3",
                            "chapter_title": "Chapter 2",
                            "quote": "Make the paragraph the unit of composition throughout.",
                            "note": "Paragraph structure",
                        },
                    ],
                }
            ]
        }
        third = client.post("/api/external/import", json=payload_inc)
        assert third.status_code == 200
        data3 = third.json()
        assert data3["highlights_added"] == 1
        assert data3["highlights_skipped"] == 2
        new_doc_id = data3["books"][0]["digest_doc_ids"][0]
        assert new_doc_id != digest_doc_id
        doc_after = client.get(f"/api/documents/{digest_doc_id}").json()
        assert doc_after["version"] == doc_before["version"]
        assert doc_after["text"] == doc_before["text"]

        # Collections & notes work natively through standard doc_id + Anchor & export.
        excerpts = client.get("/api/collections", params={"kind": "excerpt"}).json()["items"]
        assert len(excerpts) == 3
        notes = client.get("/api/notes", params={"book_id": book_id}).json()
        assert {note["body"] for note in notes} == {"Core style rule", "Paragraph structure"}
        exported = client.post(
            "/api/collections/export",
            json={"format": "json", "collections": True, "notes": True},
        ).json()
        assert len(exported["collections"]) == 3
        assert len(exported["notes"]) == 2

        # CSV import with UTF-8 BOM, multi-row aggregation, and a book-only row.
        csv_body = (
            "\ufefftitle,author,progress,uid,chapter_title,quote,note\n"
            'CSV Reader Book,Alan Turing,75,c1,Intro,"Machines can follow clear symbolic rules reliably.",Note A\n'
            'CSV Reader Book,Alan Turing,75,c2,Intro,"Computable numbers admit a rigorous mechanical definition.",\n'
            "Standalone Wishlist Book,Grace Hopper,0,,,,\n"
        ).encode("utf-8")
        csv_res = client.post(
            "/api/external/import",
            files={"file": ("shelf.csv", csv_body, "text/csv")},
        )
        assert csv_res.status_code == 200, csv_res.text
        csv_data = csv_res.json()
        assert csv_data["books_created"] == 2
        assert csv_data["highlights_added"] == 2

        books = client.get("/api/library/books").json()
        csv_book = next(b for b in books if b["title"] == "CSV Reader Book")
        assert csv_book["external"]["progress"] == 0.75
        assert csv_book["external"]["counts"]["total"] == 2


def test_a3_conservative_whole_book_unique_matching_and_binding(tmp_path):
    epub_bytes = make_epub(
        "Elements of Thought",
        "Jane Author",
        [
            (
                "Chapter One",
                [
                    "Opening line with an emoji 📘 and “curved quotes” that tests UTF-16 offsets accurately.",
                    "This repeated refrain appears across multiple chapters verbatim.",
                    "Short phrase.",
                ],
            ),
            (
                "Chapter Two",
                [
                    "First paragraph of a two-paragraph unique passage.",
                    "Second paragraph concluding the unique thought cleanly.",
                    "This repeated refrain appears across multiple chapters verbatim.",
                ],
            ),
        ],
    )

    with TestClient(create_app(Settings.desktop(tmp_path))) as client:
        imported = client.post(
            "/api/external/import",
            json={
                "books": [
                    {
                        "title": "Elements of Thought",
                        "author": "Jane Author",
                        "external_uid": "ext-elements-1",
                        "highlights": [
                            {
                                "uid": "unique-quotes-utf16",
                                "chapter_title": "Ch 1",
                                # Straight quotes & collapsed whitespace should match curly quotes in Ch 1.
                                "quote": 'an emoji 📘 and "curved quotes"   that tests UTF-16 offsets',
                                "note": "Curly quote + emoji match",
                            },
                            {
                                "uid": "unique-multiline",
                                "chapter_title": "Ch 2",
                                # Cross-paragraph quote normalized with single space.
                                "quote": "First paragraph of a two-paragraph unique passage. Second paragraph concluding the unique thought cleanly.",
                                "note": "",
                            },
                            {
                                "uid": "ambiguous-repeat",
                                "chapter_title": "Ch 1",
                                "quote": "This repeated refrain appears across multiple chapters verbatim.",
                                "note": "Should stay on digest",
                            },
                            {
                                "uid": "too-short",
                                "chapter_title": "Ch 1",
                                "quote": "Short phra",
                                "note": "",
                            },
                            {
                                "uid": "missing-quote",
                                "chapter_title": "Ch 3",
                                "quote": "This quotation does not exist anywhere inside the local EPUB file.",
                                "note": "Keep unlocated",
                            },
                        ],
                    }
                ]
            },
        )
        assert imported.status_code == 200, imported.text
        ext_book_id = imported.json()["books"][0]["book_id"]

        bound = client.post(
            f"/api/external/books/{ext_book_id}/bind-file",
            files={"file": ("elements.epub", epub_bytes, "application/epub+zip")},
        )
        assert bound.status_code == 200, bound.text
        result = bound.json()
        target_book_id = result["book_id"]
        assert target_book_id != ext_book_id
        assert result["newly_matched"] == 2
        assert result["counts"] == {
            "total": 5,
            "matched": 2,
            "unmatched": 1,
            "ambiguous": 1,
            "too_short": 1,
        }

        # Verify formal wr_collection excerpts resolve to the real EPUB chapters.
        book_detail = client.get(f"/api/library/books/{target_book_id}").json()
        by_uid = {hl["uid"]: hl for hl in book_detail["external"]["highlights"]}
        assert by_uid["unique-quotes-utf16"]["match_status"] == "matched"
        assert by_uid["unique-multiline"]["match_status"] == "matched"
        assert by_uid["ambiguous-repeat"]["match_status"] == "ambiguous"
        assert by_uid["too-short"]["match_status"] == "too_short"
        assert by_uid["missing-quote"]["match_status"] == "unmatched"

        ch1_doc = book_detail["chapters"][0]["doc_id"]
        ch2_doc = book_detail["chapters"][1]["doc_id"]
        assert by_uid["unique-quotes-utf16"]["matched_doc_id"] == ch1_doc
        assert by_uid["unique-multiline"]["matched_doc_id"] == ch2_doc

        src1 = client.get(
            f"/api/collections/{by_uid['unique-quotes-utf16']['collection_id']}/source"
        ).json()
        assert src1["available"] is True
        assert src1["doc_id"] == ch1_doc
        assert "“curved quotes”" in src1["anchor"]["quote"]

        src2 = client.get(
            f"/api/collections/{by_uid['unique-multiline']['collection_id']}/source"
        ).json()
        assert src2["available"] is True
        assert src2["doc_id"] == ch2_doc
        assert len(src2["anchor"]["segments"]) == 2

        # Associated note is written to the matched EPUB chapter, without duplicating digest note.
        ch1_notes = client.get("/api/notes", params={"doc_id": ch1_doc}).json()
        assert [n["body"] for n in ch1_notes] == ["Curly quote + emoji match"]
        target_notes = client.get("/api/notes", params={"book_id": target_book_id}).json()
        assert {n["body"] for n in target_notes} == {
            "Curly quote + emoji match",
            "Should stay on digest",
            "Keep unlocated",
        }
        digest_notes = client.get("/api/notes", params={"book_id": ext_book_id}).json()
        assert {n["body"] for n in digest_notes} == {"Should stay on digest", "Keep unlocated"}

        # Total active excerpts == 5 (2 on EPUB + 3 unmatched kept on digest, zero duplicates!).
        active_excerpts = client.get("/api/collections", params={"kind": "excerpt"}).json()["items"]
        assert len(active_excerpts) == 5

        # Shelf collapses bound shadow book into a single entry for the EPUB.
        shelf = client.get("/api/library/books").json()
        assert len(shelf) == 1
        assert shelf[0]["id"] == target_book_id
        assert shelf[0]["external"]["counts"]["matched"] == 2

        # Rematching is strictly idempotent.
        rematch = client.post(f"/api/external/books/{target_book_id}/rematch").json()
        assert rematch["newly_matched"] == 0
        assert rematch["counts"] == result["counts"]
        assert len(client.get("/api/collections", params={"kind": "excerpt"}).json()["items"]) == 5

        # Incremental import AFTER binding matches new unique highlight directly onto the EPUB.
        inc = client.post(
            "/api/external/import",
            json={
                "books": [
                    {
                        "title": "Elements of Thought",
                        "author": "Jane Author",
                        "external_uid": "ext-elements-1",
                        "highlights": [
                            {
                                "uid": "unique-after-bind",
                                "chapter_title": "Ch 1",
                                "quote": "Opening line with an emoji 📘 and",
                                "note": "Incremental post-bind match",
                            }
                        ],
                    }
                ]
            },
        )
        assert inc.status_code == 200
        assert inc.json()["highlights_matched"] == 1
        assert inc.json()["books"][0]["book_id"] == target_book_id

        # Bound collections and notes unify both matched EPUB and unmatched digest items under target_book_id.
        bound_excerpts = client.get("/api/collections", params={"kind": "excerpt"}).json()["items"]
        assert {item["book_id"] for item in bound_excerpts} == {target_book_id}
        bound_notes = client.get("/api/notes").json()
        assert {item["book_id"] for item in bound_notes} == {target_book_id}
        assert len(client.get("/api/notes", params={"book_id": target_book_id}).json()) == len(bound_notes)

        # Deleting the bound EPUB restores the external book cleanly on the shelf.
        deleted = client.delete(f"/api/library/books/{target_book_id}")
        assert deleted.status_code == 200
        shelf_after = client.get("/api/library/books").json()
        assert len(shelf_after) == 1
        assert shelf_after[0]["id"] == ext_book_id
        assert shelf_after[0]["source"] == "external"
        restored_excerpts = client.get("/api/collections", params={"kind": "excerpt"}).json()["items"]
        digest_doc_ids = {ch["doc_id"] for ch in shelf_after[0]["chapters"]}
        live_digest_excerpts = [item for item in restored_excerpts if item["doc_id"] in digest_doc_ids]
        assert live_digest_excerpts and {item["book_id"] for item in live_digest_excerpts} == {ext_book_id}
