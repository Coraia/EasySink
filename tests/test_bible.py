from fastapi.testclient import TestClient

from wise_reader.app import create_app
from wise_reader.plugins import bible
from wise_reader.settings import Settings


def test_bible_versions_ranges_and_gate(tmp_path):
    params = dict(version="cuvs", book="Rom", chapter=5, start=12, end=21)
    with TestClient(create_app(Settings.desktop(tmp_path))) as c:
        assert c.get("/api/bible/versions").status_code == 404
        assert c.get("/api/bible/passage", params=params).status_code == 404
        assert c.patch("/api/plugins/bible", json={"enabled": True}).is_success
        versions = c.get("/api/bible/versions").json()
        assert versions["default_version"] == "cuvs"
        assert [(v["id"], v["available"]) for v in versions["versions"]] == [
            ("cuvs", True), ("cnv", False),
        ]
        assert "环球圣经公会" in versions["versions"][1]["rights_notice"]
        response = c.get("/api/bible/passage", params=params)
        assert response.is_success, response.text
        passage = response.json()
        assert passage["book_label"] == "罗马书"
        assert [v["start"] for v in passage["verses"]] == list(range(12, 22))
        assert "死又是从罪来的" in passage["verses"][0]["text"]
        assert passage["missing_verses"] == []
        assert c.get("/api/bible/passage", params=dict(params, end=22)).json()["missing_verses"] == [22]
        for changes, status, code in [
            (dict(version="cnv"), 503, "version_unavailable"),
            (dict(version="unknown"), 404, "unknown_version"),
            (dict(chapter=150), 404, "verse_not_found"),
            (dict(book="Invalid"), 422, "invalid_reference"),
            (dict(end=11), 422, "invalid_reference"),
        ]:
            result = c.get("/api/bible/passage", params=dict(params, **changes))
            assert result.status_code == status
            assert result.json()["detail"]["code"] == code
        assert c.get("/api/bible/passage", params=dict(params, start=0)).status_code == 422
        assert c.patch("/api/plugins/bible", json={"enabled": False}).is_success
        assert c.get("/api/bible/passage", params=params).status_code == 404


def test_missing_bible_data_does_not_block_reading(tmp_path, monkeypatch):
    monkeypatch.setattr(bible, "DATA", tmp_path / "missing")
    with TestClient(create_app(Settings.desktop(tmp_path))) as c:
        assert c.patch("/api/plugins/bible", json={"enabled": True}).is_success
        response = c.get("/api/bible/passage", params=dict(
            version="cuvs", book="Gen", chapter=1, start=1,
        ))
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "bible_data_unavailable"
        assert c.get("/api/profile").is_success
