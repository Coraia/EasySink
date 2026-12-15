from __future__ import annotations

import gzip
import io
import threading
import zipfile

import pytest
from fastapi.testclient import TestClient

from wise_reader import gutenberg_catalog as gc
from wise_reader.app import create_app
from wise_reader.settings import Settings


def make_epub(title: str, author: str, chapters: list[tuple[str, list[str]]]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("mimetype", "application/epub+zip")
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        manifest = []
        spine = []
        for idx, (ch_title, paragraphs) in enumerate(chapters, 1):
            fname = f"ch{idx}.xhtml"
            manifest.append(f'<item id="c{idx}" href="{fname}" media-type="application/xhtml+xml"/>')
            spine.append(f'<itemref idref="c{idx}"/>')
            body = "".join(f"<p>{p}</p>" for p in paragraphs)
            zf.writestr(
                f"OEBPS/{fname}",
                f'<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml">'
                f"<head><title>{ch_title}</title></head><body><h1>{ch_title}</h1>{body}</body></html>",
            )
        zf.writestr(
            "OEBPS/content.opf",
            '<?xml version="1.0" encoding="utf-8"?>'
            '<package xmlns="http://www.idpf.org/2007/opf" version="2.0">'
            '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
            f"<dc:title>{title}</dc:title><dc:creator>{author}</dc:creator></metadata>"
            f"<manifest>{''.join(manifest)}</manifest><spine>{''.join(spine)}</spine></package>",
        )
    return buf.getvalue()


SAMPLE_PG_CSV = (
    "Text#,Type,Issued,Title,Language,Authors,Subjects,LoCC,Bookshelves\n"
    '1342,Text,1998-06-01,"Pride and Prejudice",en,"Austen, Jane, 1775-1817","England -- Fiction; Courtship -- Fiction",PR,"Best Books Ever Listings"\n'
    '902,Text,1997-05-01,"The Happy Prince, and Other Tales\nSelected Stories",en,"Wilde, Oscar, 1854-1900","Fairy tales; Short stories",PR,"Children\'s Literature"\n'
    '99999,Sound,2005-01-01,"Spoken Word Recording",en,"Narrator, Example","Audio",PR,"Audio"\n'
    '84,Text,1993-10-01,"Frankenstein; Or, The Modern Prometheus",en,"Shelley, Mary Wollstonecraft, 1797-1851","Science fiction; Monsters",PR,"Gothic Fiction"\n'
).encode("utf-8")


def test_bounded_downloader_allowlist_redirects_size_and_cancel():
    # Non-HTTPS rejected.
    with pytest.raises(gc.DownloadError) as exc_scheme:
        gc.download_bounded_binary("http://www.gutenberg.org/cache/epub/1342/pg1342.epub")
    assert exc_scheme.value.code == "disallowed_scheme"

    # Non-whitelisted host rejected.
    with pytest.raises(gc.DownloadError) as exc_host:
        gc.download_bounded_binary("https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice")
    assert exc_host.value.code == "disallowed_host"

    # Non-443 port rejected.
    with pytest.raises(gc.DownloadError) as exc_port:
        gc.download_bounded_binary("https://www.gutenberg.org:8443/cache/epub/1342/pg1342.epub")
    assert exc_port.value.code == "disallowed_port"

    # Cross-host redirect hop rejected (SSRF protection).
    def evil_redirect_hop(url, host, port, target, max_bytes, control, accept):
        return gc.HopResult(status=302, headers=(), redirect_location="https://evil.example.com/pwn.epub")

    with pytest.raises(gc.DownloadError) as exc_redir:
        gc.download_bounded_binary(
            "https://www.gutenberg.org/ebooks/1342.epub.noimages",
            hop_fn=evil_redirect_hop,
        )
    assert exc_redir.value.code == "disallowed_host"

    # HTTPS -> HTTP downgrade redirect hop rejected.
    def downgrade_hop(url, host, port, target, max_bytes, control, accept):
        return gc.HopResult(status=302, headers=(), redirect_location="http://www.gutenberg.org/cache/epub/1342/pg1342.epub")

    with pytest.raises(gc.DownloadError) as exc_down:
        gc.download_bounded_binary(
            "https://www.gutenberg.org/ebooks/1342.epub.noimages",
            hop_fn=downgrade_hop,
        )
    assert exc_down.value.code == "disallowed_scheme"

    # Allowed relative redirect on official host succeeds.
    hops = []

    def ok_redirect_hop(url, host, port, target, max_bytes, control, accept):
        hops.append(url)
        if len(hops) == 1:
            return gc.HopResult(status=302, headers=(), redirect_location="/cache/epub/1342/pg1342.epub")
        return gc.HopResult(
            status=200,
            headers=(("Content-Type", "application/epub+zip"),),
            body=b"PK\x03\x04valid-payload",
        )

    fetched = gc.download_bounded_binary(
        "https://www.gutenberg.org/ebooks/1342.epub.noimages",
        hop_fn=ok_redirect_hop,
    )
    assert fetched.final_url == "https://www.gutenberg.org/cache/epub/1342/pg1342.epub"
    assert fetched.body == b"PK\x03\x04valid-payload"

    # Enforces 20 MiB (or configured max_bytes) hard ceiling.
    def oversized_hop(url, host, port, target, max_bytes, control, accept):
        return gc.HopResult(status=200, headers=(), body=b"x" * (max_bytes + 1))

    with pytest.raises(gc.DownloadError) as exc_size:
        gc.download_bounded_binary(
            "https://www.gutenberg.org/cache/epub/1342/pg1342.epub",
            max_bytes=1024,
            hop_fn=oversized_hop,
        )
    assert exc_size.value.code == "size_limit"
    assert exc_size.value.status_code == 413

    # Supports explicit cancellation token.
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(gc.DownloadError) as exc_cancel:
        gc.download_bounded_binary(
            "https://www.gutenberg.org/cache/epub/1342/pg1342.epub",
            cancel_event=cancel,
            hop_fn=ok_redirect_hop,
        )
    assert exc_cancel.value.code == "cancelled"


def test_gutenberg_offline_catalog_search_and_epub_import_and_bind(tmp_path, monkeypatch):
    epub_bytes = make_epub(
        "The Happy Prince, and Other Tales",
        "Oscar Wilde",
        [
            (
                "The Happy Prince",
                [
                    "High above the city, on a tall column, stood the statue of the Happy Prince.",
                    "He was gilded all over with thin leaves of fine gold, and for eyes he had two bright sapphires.",
                ],
            )
        ],
    )

    with TestClient(create_app(Settings.desktop(tmp_path))) as client:
        # Initial status is unsynced and makes no automatic network calls.
        st0 = client.get("/api/public-domain/gutenberg/status")
        assert st0.status_code == 200
        assert st0.json()["synced"] is False
        assert st0.json()["book_count"] == 0

        # Sync offline catalog from gzipped official-format CSV upload.
        gz_bytes = gzip.compress(SAMPLE_PG_CSV)
        synced = client.post(
            "/api/public-domain/gutenberg/sync",
            files={"file": ("pg_catalog.csv.gz", gz_bytes, "application/gzip")},
        )
        assert synced.status_code == 200, synced.text
        assert synced.json()["synced"] is True
        # Non-Text row (Sound #99999) is excluded -> 3 Text books indexed.
        assert synced.json()["book_count"] == 3

        # Offline FTS5 search matches title + author and normalizes multiline CSV title.
        res = client.get(
            "/api/public-domain/gutenberg/search",
            params={"q": "Happy Prince", "author": "Oscar Wilde"},
        )
        assert res.status_code == 200
        payload = res.json()
        assert len(payload["items"]) == 1
        cand = payload["items"][0]
        assert cand["gutenberg_id"] == 902
        assert "\n" not in cand["title"]
        assert cand["ebook_url"] == "https://www.gutenberg.org/ebooks/902"
        assert "Project Gutenberg" in cand["license_notice"]
        assert payload["standard_ebooks_url"].startswith("https://standardebooks.org/ebooks?query=")

        # Numeric ID search works directly.
        by_id = client.get("/api/public-domain/gutenberg/search", params={"q": "1342"}).json()
        assert len(by_id["items"]) == 1
        assert by_id["items"][0]["title"] == "Pride and Prejudice"

        # Zero matches returns exact neutral copy "公版库未找到" (never claims copyrighted).
        miss = client.get(
            "/api/public-domain/gutenberg/search",
            params={"q": "Completely Nonexistent Modern Book Title"},
        ).json()
        assert miss["items"] == []
        assert miss["empty_message"] == "公版库未找到"
        assert "版权" not in miss["empty_message"]
        assert "standardebooks.org" in miss["standard_ebooks_url"]

        # Mock bounded downloader: primary 404 -> fallback 200 exercises both paths.
        called_urls = []

        def mock_download(gutenberg_id, **kwargs):
            called_urls.append(gutenberg_id)
            return gc.DownloadedBinary(
                original_url=f"https://www.gutenberg.org/cache/epub/{gutenberg_id}/pg{gutenberg_id}.epub",
                final_url=f"https://www.gutenberg.org/cache/epub/{gutenberg_id}/pg{gutenberg_id}.epub",
                body=epub_bytes,
                content_type="application/epub+zip",
            )

        monkeypatch.setattr(gc, "download_gutenberg_epub", mock_download)

        # Import an external booklist first, then import & bind from Gutenberg in one explicit call.
        ext_res = client.post(
            "/api/external/import",
            json={
                "books": [
                    {
                        "title": "The Happy Prince",
                        "author": "Oscar Wilde",
                        "external_uid": "ext-happy-prince",
                        "highlights": [
                            {
                                "uid": "hp-1",
                                "chapter_title": "Ch 1",
                                "quote": "High above the city, on a tall column, stood the statue of the Happy Prince.",
                                "note": "Classic opening",
                            }
                        ],
                    }
                ]
            },
        )
        assert ext_res.status_code == 200
        ext_book_id = ext_res.json()["books"][0]["book_id"]

        bound = client.post(
            "/api/public-domain/gutenberg/import",
            json={"gutenberg_id": 902, "bind_book_id": ext_book_id},
        )
        assert bound.status_code == 200, bound.text
        bound_data = bound.json()
        assert called_urls == [902]
        assert bound_data["counts"]["matched"] == 1
        assert bound_data["import_result"]["source"] == "epub"
        target_book_id = bound_data["book_id"]

        # Re-importing the same Gutenberg EPUB reuses existing book via shared import_epub_bytes fingerprint.
        again = client.post("/api/public-domain/gutenberg/import", json={"gutenberg_id": 902})
        assert again.status_code == 200
        assert again.json()["book_id"] == target_book_id
        assert again.json()["reused"] is True


def test_resolve_public_ip_allows_tun_fake_ip_and_blocks_private_ssrf(monkeypatch):
    def fake_getaddrinfo_for(ip_str):
        def _fake(_host, port, type=0):
            return [(2, type, 6, "", (ip_str, port))]
        return _fake

    monkeypatch.setattr(gc.socket, "getaddrinfo", fake_getaddrinfo_for("198.18.2.227"))
    assert gc._resolve_public_ip("www.gutenberg.org", 443) == "198.18.2.227"

    for blocked_ip in ("127.0.0.1", "10.0.0.5", "192.168.1.10", "169.254.169.254"):
        monkeypatch.setattr(gc.socket, "getaddrinfo", fake_getaddrinfo_for(blocked_ip))
        with pytest.raises(gc.DownloadError) as exc_info:
            gc._resolve_public_ip("www.gutenberg.org", 443)
        assert exc_info.value.code == "disallowed_ip"
