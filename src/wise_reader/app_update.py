"""In-app web overlay updates for the embedded Android runtime.

The Android shell copies assets/web into a writable runtime directory, so the
whole web UI can be swapped without touching the APK signature. An overlay is
a small zip (js/css/html/vendor, no binary picturebook art) published as a
GitHub Release asset; installing it only rewrites that runtime web tree. A new
APK re-extracts its bundled assets and automatically supersedes older overlays
because overlay build numbers share the versionCode integer line.
"""
from __future__ import annotations

import io
import json
import os
import shutil
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from wise_reader.platforms import embedded_runtime

_OVERLAY_META = "overlay.json"
_BUILD_NUMBER_FILE = "build-number.txt"
_MAX_ZIP_BYTES = 40 * 1024 * 1024
_TIMEOUT = 30


def _apk_build(web_root: Path) -> int:
    try:
        return int((web_root / _BUILD_NUMBER_FILE).read_text().strip())
    except (OSError, ValueError):
        return 0


def _overlay_build(web_root: Path) -> int:
    try:
        meta = json.loads((web_root / _OVERLAY_META).read_text())
        return int(meta.get("overlay_build", 0))
    except (OSError, ValueError, TypeError):
        return 0


def _read_json_url(url: str, timeout: int = _TIMEOUT) -> dict:
    request = urllib.request.Request(url, headers={"User-Agent": "easysink-overlay-updater"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _validate_overlay_zip(data: bytes, apk_build: int) -> tuple[zipfile.ZipFile, dict]:
    if len(data) > _MAX_ZIP_BYTES:
        raise HTTPException(413, "更新包超出大小限制")
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, "更新包不是有效的 zip") from exc
    bad = archive.testzip()
    if bad:
        raise HTTPException(400, f"更新包损坏：{bad}")
    try:
        meta = json.loads(archive.read(f"web/{_OVERLAY_META}").decode("utf-8"))
    except (KeyError, ValueError) as exc:
        raise HTTPException(400, "更新包缺少版本信息") from exc
    overlay_build = int(meta.get("overlay_build", 0))
    if overlay_build <= apk_build:
        raise HTTPException(
            409,
            f"此更新（{overlay_build}）不新于当前应用（{apk_build}），请直接升级安装包",
        )
    for name in archive.namelist():
        if name.startswith("/") or ".." in name.split("/"):
            raise HTTPException(400, f"更新包含非法路径：{name}")
    return archive, meta


def _link_or_copy(src: str, dst: str) -> None:
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def _preserve_bundled_subtrees(web_root: Path, target_root: Path) -> None:
    """Keep APK-bundled asset/vendor entries that an overlay zip intentionally omits."""
    for subdir in ("assets", "vendor"):
        src_dir = web_root / subdir
        if not src_dir.is_dir():
            continue
        dst_dir = target_root / subdir
        dst_dir.mkdir(parents=True, exist_ok=True)
        for entry in src_dir.iterdir():
            dst_entry = dst_dir / entry.name
            if dst_entry.exists():
                continue
            if entry.is_dir():
                shutil.copytree(entry, dst_entry, copy_function=_link_or_copy)
            elif entry.is_file():
                _link_or_copy(str(entry), str(dst_entry))


def _extract_overlay(archive: zipfile.ZipFile, web_root: Path) -> None:
    staging = Path(tempfile.mkdtemp(prefix="wr-overlay-", dir=str(web_root.parent)))
    try:
        target_root = staging / "web"
        target_root.mkdir()
        for name in archive.namelist():
            if not name.startswith("web/") or name.endswith("/"):
                continue
            relative = name[len("web/"):]
            if not relative:
                continue
            destination = target_root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(name) as source, open(destination, "wb") as out:
                shutil.copyfileobj(source, out)
        # Preserve heavy APK-bundled picturebook art and vendor libraries that
        # overlays omit so hot updates never break picturebook routes.
        _preserve_bundled_subtrees(web_root, target_root)
        # The APK's build stamp is never part of an overlay zip, but the
        # version comparison line needs it to outlive every overlay swap.
        stamp = web_root / _BUILD_NUMBER_FILE
        if stamp.exists() and not (target_root / _BUILD_NUMBER_FILE).exists():
            shutil.copy2(stamp, target_root / _BUILD_NUMBER_FILE)
        backup = web_root.parent / (web_root.name + ".overlay-backup")
        if backup.exists():
            shutil.rmtree(backup)
        os.replace(web_root, backup)
        try:
            os.replace(target_root, web_root)
        except Exception:
            os.replace(backup, web_root)
            raise
        shutil.rmtree(backup, ignore_errors=True)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


class OverlayInstallIn(BaseModel):
    url: str = Field(min_length=8, max_length=1000)


def register_app_updates(app: FastAPI, web_root: Path) -> None:
    """Overlay update endpoints, only on the embedded Android runtime."""

    if not embedded_runtime():
        return

    @app.get("/api/app/build")
    def app_build():
        return {
            "embedded": True,
            "apk_build": _apk_build(web_root),
            "overlay_build": _overlay_build(web_root),
        }

    @app.post("/api/app/check-update")
    def app_check_update(body: OverlayInstallIn):
        try:
            manifest = _read_json_url(body.url)
        except Exception as exc:
            raise HTTPException(502, f"无法读取更新信息：{exc}") from exc
        overlay_build = int(manifest.get("overlay_build", 0) or 0)
        return {
            "overlay_build": overlay_build,
            "zip_url": manifest.get("zip_url", ""),
            "zip_fallback_url": manifest.get("zip_fallback_url", ""),
            "notes": manifest.get("notes", ""),
            "current_build": max(_apk_build(web_root), _overlay_build(web_root)),
            "update_available": overlay_build > max(_apk_build(web_root), _overlay_build(web_root)),
        }

    @app.post("/api/app/install-overlay")
    def app_install_overlay(body: OverlayInstallIn):
        apk_build = _apk_build(web_root)
        try:
            request = urllib.request.Request(body.url, headers={"User-Agent": "easysink-overlay-updater"})
            with urllib.request.urlopen(request, timeout=120) as response:
                data = response.read(_MAX_ZIP_BYTES + 1)
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(502, f"下载更新失败：{exc}") from exc
        archive, meta = _validate_overlay_zip(data, apk_build)
        _extract_overlay(archive, web_root)
        result = {
            "installed": True,
            "overlay_build": int(meta.get("overlay_build", 0)),
            "reload_required": True,
        }
        refresh = getattr(app.state, "refresh_assets", None)
        if callable(refresh):
            refresh()
            result["live_reload"] = True
        return result
