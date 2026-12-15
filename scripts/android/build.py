#!/usr/bin/env python3
"""Build EasySink Android arm64-v8a APKs (preview or production) from shared repo sources."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ANDROID_DIR = ROOT / "android"
DIST_DIR = ROOT / "dist"
LEXICON_ASSET = ANDROID_DIR / "app" / "src" / "main" / "assets" / "data" / "stardict.db.bin"
DEFAULT_KEYSTORE_DIR = Path.home() / ".easysink-android"
DEFAULT_KEYSTORE = DEFAULT_KEYSTORE_DIR / "easysink-release.jks"
DEFAULT_KEYSTORE_PASS = "easysink-local-release"
DEFAULT_KEY_ALIAS = "easysink"


def _git_revision() -> str:
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip()
    return f"{sha}-dirty" if dirty else sha


def _find_java_home() -> Path:
    candidates = [
        Path(os.environ["JAVA_HOME"]) if os.environ.get("JAVA_HOME") else None,
        Path("/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home"),
        Path("/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home"),
    ]
    for candidate in candidates:
        if candidate and (candidate / "bin" / "java").exists():
            out = subprocess.check_output(
                [str(candidate / "bin" / "java"), "-version"],
                stderr=subprocess.STDOUT,
                text=True,
            )
            if '"21.' in out or '"17.' in out:
                return candidate
    raise RuntimeError("JDK 17 or 21 not found; install openjdk@21 via Homebrew.")


def _find_android_sdk() -> Path:
    candidates = [
        Path(os.environ["ANDROID_HOME"]) if os.environ.get("ANDROID_HOME") else None,
        Path.home() / "Library" / "Android" / "sdk",
    ]
    for candidate in candidates:
        if candidate and candidate.exists():
            return candidate
    raise RuntimeError("Android SDK not found; set ANDROID_HOME.")


def _find_gradle() -> Path:
    which = shutil.which("gradle")
    if which:
        return Path(which)
    dists = Path.home() / ".gradle" / "wrapper" / "dists"
    if dists.exists():
        for found in sorted(dists.glob("gradle-8.*/**/bin/gradle"), reverse=True):
            if found.is_file():
                return found
    raise RuntimeError("Gradle 8.x not found in PATH or ~/.gradle/wrapper/dists.")


def _ensure_release_keystore(java_home: Path) -> Path:
    if DEFAULT_KEYSTORE.exists():
        return DEFAULT_KEYSTORE
    DEFAULT_KEYSTORE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    keytool = java_home / "bin" / "keytool"
    subprocess.check_call(
        [
            str(keytool),
            "-genkeypair",
            "-v",
            "-keystore",
            str(DEFAULT_KEYSTORE),
            "-storepass",
            DEFAULT_KEYSTORE_PASS,
            "-keypass",
            DEFAULT_KEYSTORE_PASS,
            "-alias",
            DEFAULT_KEY_ALIAS,
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-validity",
            "10000",
            "-dname",
            "CN=EasySink Local, OU=EasySink, O=Coraia, L=Local, ST=CA, C=US",
        ]
    )
    os.chmod(DEFAULT_KEYSTORE, 0o600)
    return DEFAULT_KEYSTORE


def main() -> None:
    parser = argparse.ArgumentParser(description="Build EasySink Android APK.")
    parser.add_argument("--flavor", choices=("preview", "production"), default="preview")
    parser.add_argument("--build-type", choices=("debug", "release"), default=None)
    parser.add_argument("--rebuild-lexicon", action="store_true")
    args = parser.parse_args()

    build_type = args.build_type or ("release" if args.flavor == "production" else "debug")
    started = time.monotonic()

    java_home = _find_java_home()
    sdk_dir = _find_android_sdk()
    gradle_bin = _find_gradle()

    (ANDROID_DIR / "local.properties").write_text(f"sdk.dir={sdk_dir}\n", encoding="utf-8")

    if args.rebuild_lexicon or not LEXICON_ASSET.exists():
        subprocess.check_call([sys.executable, str(ROOT / "scripts" / "android" / "build_mobile_lexicon.py")])

    task = f":app:assemble{args.flavor.capitalize()}{build_type.capitalize()}"
    env = os.environ.copy()
    env["JAVA_HOME"] = str(java_home)
    env["ANDROID_HOME"] = str(sdk_dir)

    cmd = [
        str(gradle_bin),
        "-p",
        str(ANDROID_DIR),
        task,
        "--no-daemon",
        "--max-workers=2",
        "-Djdk.tls.client.protocols=TLSv1.2",
    ]
    if build_type == "release":
        keystore = _ensure_release_keystore(java_home)
        env["EASYSINK_KEYSTORE_PATH"] = str(keystore)
        env["EASYSINK_KEYSTORE_PASS"] = DEFAULT_KEYSTORE_PASS
        env["EASYSINK_KEY_ALIAS"] = DEFAULT_KEY_ALIAS
        env["EASYSINK_KEY_PASS"] = DEFAULT_KEYSTORE_PASS

    subprocess.check_call(cmd, env=env)

    apk_dir = ANDROID_DIR / "app" / "build" / "outputs" / "apk" / args.flavor / build_type
    apks = sorted(apk_dir.glob("*.apk"))
    if not apks:
        raise FileNotFoundError(f"No APK produced in {apk_dir}")
    built_apk = apks[0]

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    out_name = (
        "EasySink-arm64-v8a.apk"
        if args.flavor == "production" and build_type == "release"
        else f"EasySink-{args.flavor}-{build_type}-arm64-v8a.apk"
    )
    out_apk = DIST_DIR / out_name
    shutil.copy2(built_apk, out_apk)

    summary = {
        "flavor": args.flavor,
        "build_type": build_type,
        "revision": _git_revision(),
        "apk": str(out_apk),
        "size_mb": round(out_apk.stat().st_size / (1024 * 1024), 1),
        "elapsed_seconds": round(time.monotonic() - started, 2),
    }
    print(f"APK READY: {out_apk}")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
