#!/usr/bin/env python3
"""Publish EasySink Android artifacts to GitHub Releases.

Two channels share one monotonic build-number line (the APK versionCode space):

- ``--overlay``: zip the shared web UI (scripts, styles, vendor; binary
  picturebook art stays APK-only) plus ``overlay.json`` metadata, then upload
  to the rolling ``web-overlay`` release. The embedded app compares the
  overlay build against its stamped APK build and hot-swaps the runtime web
  tree — a few MB instead of a full APK.
- ``--apk``: build the APK via ``build.py`` and upload it to a versioned
  release tag.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WEB = ROOT / "web"
DIST = ROOT / "dist"
REPO = "Coraia/EasySink"
OVERLAY_TAG = "web-overlay"
GRADLE_KTS = ROOT / "android" / "app" / "build.gradle.kts"

# The runtime web tree keeps its bundled assets after an overlay swap, and
# brand icons / picturebook art are referenced from the UI, so brand assets
# ride along. Only dependency caches stay excluded; heavy binary picturebook
# sets (26MB) remain APK-only and ship in the next full package.
EXCLUDE_DIRS = {"node_modules", "__pycache__"}
ASSET_INCLUDE_DIRS = {"brand", "picturebook-lookdev-v2", "picturebook-fox-reading", "picturebook-rose-actors"}
# Loose files directly under assets/ that must ride the overlay (they are new
# since the base APK was packaged, so the runtime fallback copy does not
# have them): the cotton paper grain/fiber tiles the turning leaf shares
# with the SVG shell.
ASSET_INCLUDE_FILES = {"paper-grain.png", "paper-fiber.png"}

# Optional local/LAN/Tailscale mirror URL base for faster owner-device overlay
# downloads; set EASYSINK_OVERLAY_MIRROR_BASE in the environment when needed.
# GitHub Releases remains the default public channel.
TAILSCALE_ZIP_BASE = os.environ.get("EASYSINK_OVERLAY_MIRROR_BASE", "").rstrip("/")
TAILSCALE_SERVE_ROOT = Path("/tmp/easysink-protos")


def apk_version_code() -> int:
    text = GRADLE_KTS.read_text()
    match = re.search(r"appVersionCode\s*=\s*(\d+)", text)
    if not match:
        raise RuntimeError("appVersionCode not found in build.gradle.kts")
    return int(match.group(1))


def gh(*args: str) -> str:
    return subprocess.check_output(["gh", *args], text=True).strip()


def latest_overlay_build() -> int:
    try:
        out = gh("release", "view", OVERLAY_TAG, "--repo", REPO, "--json", "tagName,body")
        body = json.loads(out).get("body") or ""
        match = re.search(r"overlay_build[:：]\s*(\d+)", body)
        return int(match.group(1)) if match else 0
    except (subprocess.CalledProcessError, json.JSONDecodeError):
        return 0


def build_overlay_zip(overlay_build: int, notes: str, out_dir: Path) -> tuple[Path, Path]:
    zip_path = out_dir / f"web-overlay-{overlay_build}.zip"
    manifest_path = out_dir / "web-overlay-manifest.json"
    zip_fallback_url = f"https://github.com/{REPO}/releases/download/{OVERLAY_TAG}/{zip_path.name}"
    zip_url = f"{TAILSCALE_ZIP_BASE}/{zip_path.name}" if TAILSCALE_ZIP_BASE else zip_fallback_url
    meta = {
        "overlay_build": overlay_build,
        "zip_url": zip_url,
        "zip_fallback_url": zip_fallback_url,
        "notes": notes,
    }
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        archive.writestr("web/overlay.json", json.dumps(meta, ensure_ascii=False, indent=2))
        asset_roots = [
            path
            for name in sorted(ASSET_INCLUDE_DIRS)
            for path in [WEB / "assets" / name]
            if path.is_dir()
        ]
        for path in sorted(WEB.rglob("*")):
            if not path.is_file():
                continue
            relative = path.relative_to(WEB)
            if relative.parts[0] == "assets" and not any(
                relative == root_rel or root_rel in relative.parents
                for root_rel in [r.relative_to(WEB) for r in asset_roots]
            ) and not (len(relative.parts) == 2 and relative.name in ASSET_INCLUDE_FILES):
                continue
            if any(part in EXCLUDE_DIRS for part in relative.parts):
                continue
            if path.name == ".DS_Store" or path.name in {"overlay.json", "build-number.txt"}:
                continue
            archive.write(path, f"web/{relative.as_posix()}")
    manifest = {
        "overlay_build": overlay_build,
        "zip_url": zip_url,
        "zip_fallback_url": zip_fallback_url,
        "notes": notes,
        "size_bytes": zip_path.stat().st_size,
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    return zip_path, manifest_path


def upload_assets(tag: str, title: str, notes: str, files: list[Path], create: bool) -> None:
    exists = subprocess.run(
        ["gh", "release", "view", tag, "--repo", REPO],
        capture_output=True,
    ).returncode == 0
    if not exists:
        subprocess.check_call(
            ["gh", "release", "create", tag, "--repo", REPO, "--title", title, "--notes", notes,
             *(str(f) for f in files)],
        )
    else:
        subprocess.check_call(
            ["gh", "release", "upload", tag, "--repo", REPO, "--clobber", *(str(f) for f in files)],
        )
        subprocess.check_call(
            ["gh", "release", "edit", tag, "--repo", REPO, "--notes", notes],
        )


def release_overlay(notes: str, build_override: int = 0) -> None:
    if build_override:
        overlay_build = build_override
    else:
        base = max(apk_version_code(), latest_overlay_build())
        overlay_build = base + 1
    with tempfile.TemporaryDirectory(prefix="wr-overlay-release-") as tmp:
        zip_path, manifest_path = build_overlay_zip(overlay_build, notes, Path(tmp))
        # Keep copies where the workstation's Tailscale server can serve the
        # fast primary channel: dist/ for archiving, the server's static root
        # for actual delivery (symlinks are rejected by its path guard).
        dist_copy = DIST / zip_path.name
        dist_copy.write_bytes(zip_path.read_bytes())
        (DIST / manifest_path.name).write_bytes(manifest_path.read_bytes())
        if TAILSCALE_SERVE_ROOT.is_dir():
            (TAILSCALE_SERVE_ROOT / zip_path.name).write_bytes(zip_path.read_bytes())
            # The manifest is the primary-channel update entry point the app
            # checks first; it must be served next to the zip.
            (TAILSCALE_SERVE_ROOT / manifest_path.name).write_bytes(manifest_path.read_bytes())
        size_mb = zip_path.stat().st_size / 1048576
        body = f"overlay_build: {overlay_build}\n\n{notes}"
        upload_assets(OVERLAY_TAG, "EasySink Web Overlay", body, [zip_path, manifest_path], create=True)
        # The rolling overlay channel must never win GitHub's "Latest" badge;
        # that belongs to the APK release users actually install.
        subprocess.run(
            ["gh", "release", "edit", OVERLAY_TAG, "--repo", REPO, "--latest=false"],
            check=False, capture_output=True,
        )
        print(f"OVERLAY RELEASED: build={overlay_build} size={size_mb:.1f}MB url=https://github.com/{REPO}/releases/tag/{OVERLAY_TAG}")


def release_apk(flavor: str, notes: str) -> None:
    subprocess.check_call([sys.executable, str(ROOT / "scripts" / "android" / "build.py"), "--flavor", flavor])
    apk = DIST / f"EasySink-{flavor}-debug-arm64-v8a.apk"
    if not apk.exists():
        candidates = sorted(DIST.glob("EasySink-*.apk"), key=lambda p: p.stat().st_mtime)
        if not candidates:
            raise RuntimeError("APK not found in dist/")
        apk = candidates[-1]
    version = re.search(r'versionName\s*=\s*"([^"]+)"', GRADLE_KTS.read_text())
    build_number = apk_version_code()
    version_name = version.group(1) if version else "preview"
    tag = f"v{version_name}-b{build_number}"
    # Unique filename per build: CDN/proxy caches key on the asset URL, so a
    # re-uploaded same-named file can serve a stale APK on slow networks.
    with tempfile.TemporaryDirectory(prefix="wr-apk-release-") as tmp:
        named = Path(tmp) / f"EasySink-{flavor}-v{version_name}-b{build_number}-arm64-v8a.apk"
        named.write_bytes(apk.read_bytes())
        upload_assets(tag, f"EasySink Android v{version_name} (build {build_number})", notes or tag, [named], create=False)
    subprocess.run(
        ["gh", "release", "edit", tag, "--repo", REPO, "--latest"],
        check=True, capture_output=True,
    )
    print(f"APK RELEASED: {named.name} url=https://github.com/{REPO}/releases/tag/{tag}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--overlay", action="store_true", help="publish a web overlay update")
    parser.add_argument("--apk", action="store_true", help="build and publish the APK")
    parser.add_argument("--flavor", default="preview")
    parser.add_argument("--notes", default="")
    parser.add_argument("--build", type=int, default=0,
                        help="re-publish this exact overlay build number instead of incrementing")
    args = parser.parse_args()
    if not args.overlay and not args.apk:
        parser.error("choose --overlay and/or --apk")
    if args.apk:
        release_apk(args.flavor, args.notes)
    if args.overlay:
        release_overlay(args.notes, args.build)


if __name__ == "__main__":
    main()
