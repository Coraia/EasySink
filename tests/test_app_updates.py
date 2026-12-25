"""Web overlay update endpoints: gated to embedded runtime, zip validation,
monotonic build numbers, atomic swap of the runtime web tree."""

import io
import json
import zipfile
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import wise_reader.app_update as app_update


def make_web_root(tmp_path: Path, build: int = 1501) -> Path:
    web = tmp_path / "runtime" / "web"
    web.mkdir(parents=True)
    (web / "index.html").write_text("<html>old</html>")
    (web / "build-number.txt").write_text(str(build))
    return web


def overlay_zip_bytes(build: int, files: dict[str, str] | None = None) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("web/overlay.json", json.dumps({"overlay_build": build}))
        archive.writestr("web/index.html", "<html>new</html>")
        for name, content in (files or {}).items():
            archive.writestr(name, content)
    return buffer.getvalue()


@pytest.fixture
def overlay_env(tmp_path, monkeypatch):
    monkeypatch.setattr(app_update, "embedded_runtime", lambda: True)
    web = make_web_root(tmp_path)
    app = FastAPI()
    app_update.register_app_updates(app, web)
    return TestClient(app), web


def test_build_endpoint_reports_apk_and_overlay(overlay_env):
    client, web = overlay_env
    payload = client.get("/api/app/build").json()
    assert payload == {"embedded": True, "apk_build": 1501, "overlay_build": 0}


def test_install_overlay_swaps_web_tree(overlay_env, tmp_path):
    client, web = overlay_env
    data = overlay_zip_bytes(1502, {"web/study-now.js": "// updated"})
    zip_path = tmp_path / "overlay.zip"
    zip_path.write_bytes(data)
    response = client.post("/api/app/install-overlay", json={"url": zip_path.as_uri()})
    assert response.status_code == 200, response.text
    assert response.json() == {"installed": True, "overlay_build": 1502, "reload_required": True}
    assert (web / "index.html").read_text() == "<html>new</html>"
    assert (web / "study-now.js").read_text() == "// updated"
    assert json.loads((web / "overlay.json").read_text())["overlay_build"] == 1502
    assert client.get("/api/app/build").json()["overlay_build"] == 1502


def test_install_rejects_stale_build(overlay_env, tmp_path):
    client, web = overlay_env
    zip_path = tmp_path / "overlay.zip"
    zip_path.write_bytes(overlay_zip_bytes(1501))
    response = client.post("/api/app/install-overlay", json={"url": zip_path.as_uri()})
    assert response.status_code == 409
    assert (web / "index.html").read_text() == "<html>old</html>"


def test_install_rejects_path_traversal(overlay_env, tmp_path):
    client, web = overlay_env
    zip_path = tmp_path / "evil.zip"
    zip_path.write_bytes(overlay_zip_bytes(1502, {"web/../evil.txt": "x"}))
    response = client.post("/api/app/install-overlay", json={"url": zip_path.as_uri()})
    assert response.status_code == 400
    assert not (tmp_path / "runtime" / "evil.txt").exists()
    assert (web / "index.html").read_text() == "<html>old</html>"


def test_install_rejects_corrupt_zip(overlay_env, tmp_path):
    client, web = overlay_env
    zip_path = tmp_path / "junk.zip"
    zip_path.write_bytes(b"not a zip at all")
    response = client.post("/api/app/install-overlay", json={"url": zip_path.as_uri()})
    assert response.status_code == 400


def test_endpoints_absent_off_embedded(tmp_path, monkeypatch):
    monkeypatch.setattr(app_update, "embedded_runtime", lambda: False)
    web = make_web_root(tmp_path)
    app = FastAPI()
    app_update.register_app_updates(app, web)
    client = TestClient(app)
    assert client.get("/api/app/build").status_code == 404


def test_check_update_compares_against_newer_of_apk_and_overlay(overlay_env, tmp_path):
    client, web = overlay_env
    zip_path = tmp_path / "overlay.zip"
    zip_path.write_bytes(overlay_zip_bytes(1502))
    client.post("/api/app/install-overlay", json={"url": zip_path.as_uri()})
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"overlay_build": 1502, "zip_url": zip_path.as_uri()}))
    result = client.post("/api/app/check-update", json={"url": manifest.as_uri()}).json()
    assert result["update_available"] is False
    assert result["current_build"] == 1502
    manifest.write_text(json.dumps({"overlay_build": 1503, "zip_url": zip_path.as_uri()}))
    result = client.post("/api/app/check-update", json={"url": manifest.as_uri()}).json()
    assert result["update_available"] is True


def test_install_preserves_apk_build_stamp(overlay_env, tmp_path):
    client, web = overlay_env
    zip_path = tmp_path / "overlay.zip"
    zip_path.write_bytes(overlay_zip_bytes(1502))
    response = client.post("/api/app/install-overlay", json={"url": zip_path.as_uri()})
    assert response.status_code == 200
    assert (web / "build-number.txt").read_text() == "1501"


def test_install_preserves_omitted_bundled_assets_and_vendor(overlay_env, tmp_path):
    client, web = overlay_env
    pb_dir = web / "assets" / "picturebook-full"
    pb_dir.mkdir(parents=True)
    (pb_dir / "book.json").write_text('{"id":"fox"}')
    brand_dir = web / "assets" / "brand"
    brand_dir.mkdir(parents=True)
    (brand_dir / "logo.svg").write_text("<svg>old</svg>")
    vendor_dir = web / "vendor" / "pdfjs"
    vendor_dir.mkdir(parents=True)
    (vendor_dir / "pdf.mjs").write_text("// pdfjs")

    zip_path = tmp_path / "overlay.zip"
    zip_path.write_bytes(
        overlay_zip_bytes(
            1502,
            {
                "web/assets/brand/logo.svg": "<svg>new</svg>",
                "web/assets/paper-grain.png": "pngdata",
            },
        )
    )
    response = client.post("/api/app/install-overlay", json={"url": zip_path.as_uri()})
    assert response.status_code == 200, response.text
    assert (web / "assets" / "picturebook-full" / "book.json").read_text() == '{"id":"fox"}'
    assert (web / "vendor" / "pdfjs" / "pdf.mjs").read_text() == "// pdfjs"
    assert (web / "assets" / "brand" / "logo.svg").read_text() == "<svg>new</svg>"
    assert (web / "assets" / "paper-grain.png").read_text() == "pngdata"
    assert client.get("/api/app/build").json()["apk_build"] == 1501
