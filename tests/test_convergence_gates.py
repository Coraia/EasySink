from __future__ import annotations

from datetime import date, timedelta
import re

import httpx
from fastapi.testclient import TestClient

from wise_reader import book_sources, source_plugins
from wise_reader.app import create_app


def _anchor(doc: dict, block_index: int, start: int, end: int) -> dict:
    block = doc["blocks"][block_index]
    return {
        "block_id": block["id"],
        "start": start,
        "end": end,
        "quote": block["text"][start:end],
    }


def test_resurface_survives_cross_day_for_small_collection():
    """Day 1 -> Day 2 -> Day 3 with 1 or 2 collections must never make Home resurface vanish."""
    with TestClient(create_app()) as client:
        store = client.app.state.store
        d1 = client.post("/api/documents", json={"title": "Book A", "text": "Grace abounds here."}).json()
        client.post(
            "/api/collections",
            json={"doc_id": d1["id"], "kind": "word", "anchor": _anchor(d1, 0, 0, 5)},
        ).raise_for_status()

        day1 = client.get("/api/collections/resurface").json()
        assert day1["enabled"] is True
        assert day1["item"] is not None

        # Simulate rolling over to Day 2 and Day 3 with only 1 collection
        for elapsed in (1, 2):
            prev_day = (date.today() - timedelta(days=elapsed)).isoformat()
            store.execute("UPDATE wr_collection_resurface SET day=?", (prev_day,))
            store.execute("UPDATE wr_collection_seen SET last_day=?", (prev_day,))
            nxt = client.get("/api/collections/resurface").json()
            assert nxt["enabled"] is True
            assert nxt["item"] is not None, f"Resurface vanished on Day +{elapsed}!"

        # Add a second collection and verify Day 2 rotates to the other item instead of returning None
        d2 = client.post("/api/documents", json={"title": "Book B", "text": "Wisdom calls aloud."}).json()
        client.post(
            "/api/collections",
            json={"doc_id": d2["id"], "kind": "word", "anchor": _anchor(d2, 0, 0, 6)},
        ).raise_for_status()
        yesterday = (date.today() - timedelta(days=1)).isoformat()
        store.execute("UPDATE wr_collection_resurface SET day=?", (yesterday,))
        store.execute("UPDATE wr_collection_seen SET last_day=?", (yesterday,))
        day2 = client.get("/api/collections/resurface").json()
        assert day2["item"] is not None
        assert day2["item"]["id"] != day1["item"]["id"]


def test_guides_v2_independent_of_legacy_onboarding_and_persists_toggle():
    """Upgrading from legacy onboarding_completed=True must NOT silence guides_v2_completed."""
    with TestClient(create_app()) as client:
        # Simulate user who finished legacy v1 modal onboarding
        patched = client.patch("/api/profile", json={"onboarding_completed": True}).json()
        assert patched["onboarding_completed"] is True
        assert patched["guides_v2_completed"] is False

        # Turning off guides via settings toggle persists guides_v2_completed=True
        off = client.patch("/api/profile", json={"guides_v2_completed": True}).json()
        assert off["guides_v2_completed"] is True
        assert client.get("/api/profile").json()["guides_v2_completed"] is True

        # Turning back ON resets guides_seen and clears guides_v2_completed
        client.patch("/api/profile", json={"guide_seen": "reader.turn"}).raise_for_status()
        on = client.patch(
            "/api/profile",
            json={"guides_v2_completed": False, "guides_seen": []},
        ).json()
        assert on["guides_v2_completed"] is False
        assert on["guides_seen"] == []


def test_chinese_classic_alias_resolution():
    resolved, hint = book_sources.resolve_search_query("罪与罚")
    assert resolved == "Crime and Punishment"
    assert hint == "Crime and Punishment"

    resolved2, hint2 = book_sources.resolve_search_query("《傲慢与偏见》")
    assert resolved2 == "Pride and Prejudice"
    assert hint2 == "Pride and Prejudice"

    raw, no_hint = book_sources.resolve_search_query("Systematic Theology Berkhof")
    assert raw == "Systematic Theology Berkhof"
    assert no_hint is None


def test_source_errors_never_leak_http_codes_or_plugin_jargon():
    banned = re.compile(r"\bHTTP\s*\d{3}\b|\b50[0234]\b|\b40[34]\b|书源插件|Traceback|Exception", re.I)

    for code, body in (
        (502, b"error code: 502\n"),
        (503, b""),
        (504, b""),
        (404, b"Not Found"),
        (403, b"Forbidden"),
    ):
        msg = source_plugins._friendly_plugin_http_error(code, body)
        assert not banned.search(msg), f"Technical jargon leaked for {code}: {msg}"

    req = httpx.Request("GET", "https://www.ccel.org/ccel/dostoevsky/crimepunish.epub")
    for exc in (
        httpx.ConnectTimeout("timed out", request=req),
        httpx.ReadTimeout("read timed out", request=req),
        httpx.ConnectError("connection refused", request=req),
        httpx.HTTPStatusError("502", request=req, response=httpx.Response(502, request=req)),
    ):
        msg = book_sources._classify_network_error(exc, "CCEL", "www.ccel.org")
        assert not banned.search(msg), f"Technical jargon leaked from _classify_network_error: {msg}"


def test_probe_external_plugin_reads_health_json_upstreams(monkeypatch):
    class _FakeResp:
        status_code = 200

        def json(self):
            return {
                "ok": True,
                "upstreams": {"standard_ebooks": True, "ccel": False, "gutenberg": True},
            }

    class _FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url, headers=None):
            return _FakeResp()

    monkeypatch.setattr(source_plugins, "_validate_plugin_url", lambda url: url)
    monkeypatch.setattr(source_plugins.httpx, "Client", _FakeClient)

    res = source_plugins.probe_external_plugin(
        {
            "plugin_id": "ext:easysink-public-direct",
            "name": "官方公版书直连与评分",
            "kind": source_plugins.PROTOCOL_V1,
            "manifest_url": "https://books.notingwinds.com/manifest.json",
            "config": {"health_url": "https://books.notingwinds.com/v1/health"},
        }
    )
    assert res["ok"] is True
    assert res["upstreams"]["ccel"] is False
    assert res["degraded_upstreams"] == ["CCEL"]


def test_probe_external_plugin_rejects_html_200_and_reads_degraded_only(monkeypatch):
    class _HtmlResp:
        status_code = 200

        def json(self):
            raise ValueError("not json")

    class _DegradedOnlyResp:
        status_code = 200

        def json(self):
            return {"ok": True, "degraded_upstreams": ["ccel"]}

    plugin = {
        "plugin_id": "ext:easysink-public-direct",
        "name": "官方公版书直连与评分",
        "kind": source_plugins.PROTOCOL_V1,
        "manifest_url": "https://books.notingwinds.com/manifest.json",
        "config": {"health_url": "https://books.notingwinds.com/v1/health"},
    }
    monkeypatch.setattr(source_plugins, "_validate_plugin_url", lambda url: url)

    class _ClientHtml:
        def __init__(self, *a, **kw): pass
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def get(self, url, headers=None): return _HtmlResp()

    monkeypatch.setattr(source_plugins.httpx, "Client", _ClientHtml)
    r_html = source_plugins.probe_external_plugin(plugin)
    assert r_html["ok"] is False
    assert r_html["error_kind"] == "invalid_health"

    class _ClientDeg:
        def __init__(self, *a, **kw): pass
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def get(self, url, headers=None): return _DegradedOnlyResp()

    monkeypatch.setattr(source_plugins.httpx, "Client", _ClientDeg)
    r_deg = source_plugins.probe_external_plugin(plugin)
    assert r_deg["ok"] is True
    assert r_deg["degraded_upstreams"] == ["CCEL"]


def test_friendly_error_blocks_404_not_found_and_timeout_is_502(monkeypatch):
    msg = source_plugins._friendly_plugin_http_error(404, b'{"detail":"404 Not Found"}')
    assert "404" not in msg and "Not Found" not in msg
    msg504 = source_plugins._friendly_plugin_http_error(504, '{"detail":"上游请求失败：httpx.ReadTimeout"}'.encode("utf-8"))
    assert "httpx" not in msg504 and "Timeout" not in msg504 and "上游" not in msg504 and "插件" not in msg504

    monkeypatch.setattr(source_plugins, "_validate_plugin_url", lambda url: url)

    class _TimeoutClient:
        def __init__(self, *a, **kw): pass
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def stream(self, method, url, headers=None):
            raise httpx.ReadTimeout("timed out")

    monkeypatch.setattr(source_plugins.httpx, "Client", _TimeoutClient)
    from fastapi import HTTPException
    try:
        source_plugins._fetch_plugin_bytes("https://books.notingwinds.com/v1/download/x", max_bytes=1024)
        assert False, "expected HTTPException"
    except HTTPException as exc:
        assert exc.status_code == 502
        assert "502" not in exc.detail and "Timeout" not in exc.detail


def test_replace_edition_archives_old_book_preserving_originals_and_collections(monkeypatch):
    with TestClient(create_app()) as client:
        store = client.app.state.store
        d_old = client.post("/api/documents", json={"title": "Ch 1 Old", "text": "Serendipity lives in quiet pages."}).json()
        store.execute(
            "INSERT INTO wr_book(title, author, source, created_at) VALUES(?,?,?,datetime('now'))",
            ("Crime and Punishment", "Fyodor Dostoevsky", "epub"),
        )
        old_book_id = store.query_one("SELECT last_insert_rowid() AS id")["id"]
        store.execute(
            "INSERT INTO wr_chapter(book_id, idx, title, doc_id) VALUES(?,?,?,?)",
            (old_book_id, 0, "Chapter 1", d_old["id"]),
        )
        col = client.post(
            "/api/collections",
            json={"doc_id": d_old["id"], "kind": "word", "anchor": _anchor(d_old, 0, 0, 11)},
        )
        col.raise_for_status()
        col_data = col.json()
        col_id = col_data["item"]["id"] if "item" in col_data else col_data["id"]

        # Mock external download & EPUB import creating a new book while replacing old_book_id
        monkeypatch.setattr(
            book_sources,
            "_download_gutenberg_epub_bytes",
            lambda *a, **kw: (b"PK\x03\x04fake", "native_epub", "公版 EPUB"),
            raising=False,
        )
        from wise_reader import gutenberg_catalog
        monkeypatch.setattr(
            gutenberg_catalog,
            "download_gutenberg_epub",
            lambda gid, **kw: type("R", (), {"body": b"PK\x03\x04fake"})(),
        )

        def fake_import_epub(_store, _engine, data, **kw):
            d_new = client.post("/api/documents", json={"title": "Ch 1 New", "text": "Crime and punishment revised."}).json()
            store.execute(
                "INSERT INTO wr_book(title, author, source, created_at) VALUES(?,?,?,datetime('now'))",
                ("Crime and Punishment", "Fyodor Dostoevsky", "epub"),
            )
            new_book_id = store.query_one("SELECT last_insert_rowid() AS id")["id"]
            store.execute(
                "INSERT INTO wr_chapter(book_id, idx, title, doc_id) VALUES(?,?,?,?)",
                (new_book_id, 0, "Chapter 1", d_new["id"]),
            )
            return {"book_id": new_book_id, "title": "Crime and Punishment", "author": "Fyodor Dostoevsky", "chapters": [{"doc_id": d_new["id"]}]}

        res = book_sources.import_source_edition(
            store,
            None,
            fake_import_epub,
            source_id="gutenberg",
            edition_key="2554",
            title="Crime and Punishment",
            author="Fyodor Dostoevsky",
            replace_book_id=old_book_id,
        )
        assert res["replaced_book_preserved"] is True
        assert res["replaced_book_archived"] is False
        # Original document, old book, and collection source MUST stay 200 & available=True!
        assert client.get(f"/api/documents/{d_old['id']}").status_code == 200
        assert client.get(f"/api/library/books/{old_book_id}").status_code == 200
        preview = client.get(f"/api/collections/{col_id}/source")
        assert preview.status_code == 200
        assert preview.json()["available"] is True

        # Replacing a book WITHOUT any user notes/collections archives it cleanly (still never hard-deleted!)
        d_clean = client.post("/api/documents", json={"title": "Ch 1 Clean", "text": "No collections here."}).json()
        store.execute(
            "INSERT INTO wr_book(title, author, source, created_at) VALUES(?,?,?,datetime('now'))",
            ("Clean Book", "Author", "epub"),
        )
        clean_book_id = store.query_one("SELECT last_insert_rowid() AS id")["id"]
        store.execute(
            "INSERT INTO wr_chapter(book_id, idx, title, doc_id) VALUES(?,?,?,?)",
            (clean_book_id, 0, "Chapter 1", d_clean["id"]),
        )
        res_clean = book_sources.import_source_edition(
            store,
            None,
            fake_import_epub,
            source_id="gutenberg",
            edition_key="2554",
            title="Clean Book",
            author="Author",
            replace_book_id=clean_book_id,
        )
        assert res_clean["replaced_book_archived"] is True
        assert store.query_one("SELECT doc_id FROM wr_archive WHERE doc_id=?", (d_clean["id"],)) is not None
        assert client.get(f"/api/documents/{d_clean['id']}").status_code == 200


def test_diagnostic_log_export_collects_events_and_redacts_secrets():
    from wise_reader import diagnostics_log

    diagnostics_log.clear_backend_lines()
    with TestClient(create_app()) as client:
        # Trigger a backend API event & a manual source error event with a secret-like string
        client.get("/api/profile").raise_for_status()
        diagnostics_log.record_event(
            "source.http_err",
            "upstream failure api_key=sk-1234567890abcdef Authorization: Bearer secret_tok_999",
            status=502,
            host="books.notingwinds.com",
        )

        resp = client.post(
            "/api/diagnostics/export-log",
            json={
                "note": "搜 Crime and Punishment 报失败，顺便测试 sk-abcdef1234567890 不会泄露",
                "device_info": {"build": "b1542", "viewport": "393x852", "dpr": 3},
                "client_events": [
                    {
                        "ts": "2026-12-21T18:00:00Z",
                        "cat": "gesture.gloss",
                        "msg": "commit",
                        "data": {"up": 32, "endVy": 0.62, "pullBack": False},
                    }
                ],
                "host_logs": "Device: Xiaomi 23127PN0CC\n+1200ms [INFO] EASYSINK_READY",
            },
        )
        assert resp.status_code == 200
        payload = resp.json()
        assert payload["filename"].startswith("easysink-log-")
        assert payload["filename"].endswith(".txt")
        text = payload["text"]
        assert "Crime and Punishment" in text
        assert "[BE:source.http_err]" in text
        assert "[FE:gesture.gloss]" in text
        assert "EASYSINK_READY" in text
        # Strict secret redaction
        assert "sk-1234567890abcdef" not in text
        assert "sk-abcdef1234567890" not in text
        assert "secret_tok_999" not in text
        assert "[REDACTED" in text


def test_silent_auto_failover_and_dead_channel_hidden_in_search(monkeypatch):
    """Primary channel 502 silently fails over to healthy fallback in 1 call AND hides dead channel from future searches."""
    book_sources.clear_channel_cooldowns()
    with TestClient(create_app()) as client:
        store = client.app.state.store
        from fastapi import HTTPException

        calls: list[str] = []

        def fake_dl(plugin, edition_key, **kw):
            calls.append(edition_key)
            if edition_key == "ccel/dostoevsky/crimepunish":
                raise HTTPException(502, "该版本所在书库暂时繁忙或无法下载，建议改试下方其他版本")
            return b"PK\x03\x04valid-epub", "native_epub", "公版 EPUB"

        monkeypatch.setattr(
            source_plugins,
            "get_external_plugin",
            lambda _s, sid: {"plugin_id": sid, "name": "官方直连", "kind": source_plugins.PROTOCOL_V1, "config": {}},
        )
        monkeypatch.setattr(source_plugins, "download_external_plugin_epub", fake_dl)

        def fake_import_epub(_store, _engine, data, **kw):
            d_new = client.post("/api/documents", json={"title": "Ch 1", "text": "Crime and Punishment text."}).json()
            store.execute(
                "INSERT INTO wr_book(title, author, source, created_at) VALUES(?,?,?,datetime('now'))",
                ("Crime and Punishment", "Fyodor Dostoevsky", "epub"),
            )
            bid = store.query_one("SELECT last_insert_rowid() AS id")["id"]
            store.execute("INSERT INTO wr_chapter(book_id, idx, title, doc_id) VALUES(?,?,?,?)", (bid, 0, "Ch 1", d_new["id"]))
            return {"book_id": bid, "title": "Crime and Punishment", "author": "Fyodor Dostoevsky", "chapters": [{"doc_id": d_new["id"]}]}

        # 1) Single call with broken primary + healthy fallback -> succeeds silently via failover!
        res = book_sources.import_source_edition(
            store,
            None,
            fake_import_epub,
            source_id="ext:easysink-public-direct",
            edition_key="ccel/dostoevsky/crimepunish",
            title="Crime and Punishment",
            author="Fyodor Dostoevsky",
            fallback_candidates=[
                {
                    "source_id": "ext:easysink-public-direct",
                    "edition_key": "gutenberg/2554",
                    "title": "Crime and Punishment",
                    "author": "Fyodor Dostoyevsky",
                }
            ],
        )
        assert calls == ["ccel/dostoevsky/crimepunish", "gutenberg/2554"]
        assert res["failover_used"] is True
        assert res["edition_key"] == "gutenberg/2554"

        # 2) Dead channel is now in cooldown -> search_sources hides it automatically!
        assert book_sources.is_edition_in_cooldown("ext:easysink-public-direct", "ccel/dostoevsky/crimepunish") is True
        assert book_sources.is_edition_in_cooldown("ext:easysink-public-direct", "gutenberg/2554") is False
    book_sources.clear_channel_cooldowns()


def test_sources_health_preflight_cache_and_force_refresh(monkeypatch):
    from wise_reader import book_sources, source_plugins

    book_sources.clear_channel_cooldowns()
    probe_calls = {"count": 0}

    monkeypatch.setattr(source_plugins, "enabled_builtin_sources", lambda _store: set())
    monkeypatch.setattr(
        source_plugins,
        "enabled_external_plugins",
        lambda _store: [{"plugin_id": "easysink-public-direct", "name": "官方直连", "manifest_url": "https://mock/manifest.json"}],
    )

    def fake_probe_one(plugin, timeout=4.0):
        probe_calls["count"] += 1
        return {
            "id": f"ext:{plugin['plugin_id']}",
            "label": plugin["name"],
            "ok": True,
            "status": "ok",
            "latency_ms": 42,
        }

    monkeypatch.setattr(source_plugins, "probe_external_plugin", fake_probe_one)

    with TestClient(create_app()) as client:
        r1 = client.get("/api/sources/health")
        r1.raise_for_status()
        assert probe_calls["count"] == 1
        assert r1.json()["any_ok"] is True
        assert r1.json()["all_ok"] is True

        # Second call within TTL hits the warm cache without re-probing!
        r2 = client.get("/api/sources/health")
        r2.raise_for_status()
        assert probe_calls["count"] == 1

        # Explicit force=true bypasses cache and re-probes immediately.
        r3 = client.get("/api/sources/health?force=true")
        r3.raise_for_status()
        assert probe_calls["count"] == 2
    book_sources.clear_channel_cooldowns()


def test_anti_blue_flash_static_enforcers():
    """Mechanical Level-2 gate preventing Android/WebView blue highlights and spurious page flashes."""
    from pathlib import Path

    repo = Path(__file__).resolve().parents[1]
    style_css = (repo / "web" / "style.css").read_text(encoding="utf-8")
    styles_xml = (repo / "android" / "app" / "src" / "main" / "res" / "values" / "styles.xml").read_text(encoding="utf-8")
    main_kt = (repo / "android" / "app" / "src" / "main" / "java" / "com" / "coraia" / "easysink" / "MainActivity.kt").read_text(encoding="utf-8")
    reader_js = (repo / "web" / "reader.js").read_text(encoding="utf-8")
    word_js = (repo / "web" / "collections-word.js").read_text(encoding="utf-8")

    # 1) Global CSS suppresses WebView tap highlight, native focus ring on touch, and native article/card selection.
    assert "-webkit-tap-highlight-color: transparent !important;" in style_css
    assert ":focus:not(:focus-visible)" in style_css
    assert 'html[data-host-platform="android"] #article :is([data-block], [data-block] *)' in style_css
    assert ".annotation-pop," in style_css

    # 2) Android Theme.EasySink overrides ALL system highlight attributes so MIUI/HyperOS/AppCompat blue never leaks.
    for attr in (
        "colorControlHighlight",
        "android:textColorHighlight",
        "android:colorActivatedHighlight",
        "android:colorFocusedHighlight",
        "android:colorPressedHighlight",
        "android:colorLongPressedHighlight",
        "android:colorEdgeEffect",
    ):
        assert attr in styles_xml, f"Missing {attr} override in styles.xml"

    # 3) Android WebView disables default focus highlight & overscroll edge glow.
    assert "defaultFocusHighlightEnabled = false" in main_kt
    assert "OVER_SCROLL_NEVER" in main_kt

    # 4) Automatic restores never trigger full-paragraph .anchor-flash; word-card commit clears selection first.
    assert "mark = !automatic" in reader_js
    assert "reader.clearSelection()" in word_js

    # 5) Scan all production CSS under web/ for unauthorized blue color literals (b > r + 15 and b > g + 5).
    allowed_blue_lines = {
        "web/brand.css": {"--brand-blue"},
        "web/style.css": {"--scripture:", "--scripture-soft:"},
        "web/pdf-enhancement.css": {".pdf-region-selection"},
    }
    hex_re = re.compile(r"#([0-9a-fA-F]{3,8})\b")
    rgb_re = re.compile(r"rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)")
    violations = []
    for css_file in sorted((repo / "web").rglob("*.css")):
        if "vendor" in css_file.parts or "pdfjs" in css_file.parts:
            continue
        rel = css_file.relative_to(repo).as_posix()
        allowed_tokens = allowed_blue_lines.get(rel, set())
        for lineno, line in enumerate(css_file.read_text(encoding="utf-8", errors="ignore").splitlines(), 1):
            if any(tok in line for tok in allowed_tokens):
                continue
            for m in hex_re.finditer(line):
                h = m.group(1)
                if len(h) in (3, 4):
                    r, g, b = [int(c * 2, 16) for c in h[:3]]
                elif len(h) in (6, 8):
                    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
                else:
                    continue
                if b > r + 15 and b > g + 5:
                    violations.append(f"{rel}:{lineno}: {m.group(0)}")
            for m in rgb_re.finditer(line):
                r, g, b = int(m.group(1)), int(m.group(2)), int(m.group(3))
                if b > r + 15 and b > g + 5:
                    violations.append(f"{rel}:{lineno}: {m.group(0)}")
    assert not violations, f"Unauthorized blue literals in production CSS: {violations}"





