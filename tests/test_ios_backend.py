from __future__ import annotations

import importlib.util
import json
import plistlib
from pathlib import Path

import httpx
import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
IOS_BACKEND_PATH = REPO_ROOT / "ios" / "EasySink" / "Python" / "ios_backend.py"


def _load_ios_backend():
    spec = importlib.util.spec_from_file_location("easysink_ios_backend_test", IOS_BACKEND_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_ios_backend_session_guard_and_recovery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Prove ios_backend boots wise_reader on loopback, enforces session cookies, and recovers cleanly."""
    # Ensure isolated env so host env vars aren't leaked across tests.
    for key in ("WR_APP_ROOT", "WR_DATA_DIR", "WR_USER_DB", "WR_NATIVE_TRACKPAD", "HOME", "TMPDIR", "XDG_CACHE_HOME"):
        monkeypatch.delenv(key, raising=False)

    ios_backend = _load_ios_backend()
    token = "ios-test-token-1234567890"
    dict_dir = REPO_ROOT / "ios" / "Vendor"
    if not (dict_dir / "stardict.db").is_file():
        dict_dir = tmp_path / "empty_dict"
        dict_dir.mkdir(parents=True, exist_ok=True)

    user_data = tmp_path / "ios_user_data"
    raw = ios_backend.start_backend(str(REPO_ROOT), str(user_data), str(dict_dir), token)
    info = json.loads(raw)
    url = info["url"]
    cookie_name = info["cookie_name"]
    assert url.startswith("http://127.0.0.1:")
    assert cookie_name.startswith("wr_ios_")

    try:
        # 1) Unauthenticated request MUST be rejected with 403.
        r_unauth = httpx.get(f"{url}/api/profile", timeout=5.0)
        assert r_unauth.status_code == 403

        # 2) Authenticated request with per-launch session cookie MUST succeed.
        cookies = {cookie_name: token}
        r_prof = httpx.get(f"{url}/api/profile", cookies=cookies, timeout=5.0)
        assert r_prof.status_code == 200
        assert "vocab_size" in r_prof.json()

        r_home = httpx.get(f"{url}/", cookies=cookies, timeout=5.0)
        assert r_home.status_code == 200
        assert "EasySink" in r_home.text
        assert "viewport-fit=cover" in r_home.text

        # If compact mobile lexicon is staged, verify offline dictionary lookup works too.
        if (dict_dir / "stardict.db").is_file():
            r_lookup = httpx.post(
                f"{url}/api/lookup",
                cookies=cookies,
                json={"word": "serendipity", "mark_unknown": False},
                timeout=5.0,
            )
            assert r_lookup.status_code == 200
            assert r_lookup.json().get("found") is True

        # 3) Foreground health check reports healthy without restarting while alive.
        alive = json.loads(ios_backend.ensure_backend_alive())
        assert alive["restarted"] is False
        assert alive["port"] == info["port"]

        # 4) Simulate iOS socket reclamation -> ensure_backend_alive recovers automatically.
        old_server = ios_backend._STATE.get("server")
        old_server.should_exit = True
        old_thread = ios_backend._STATE.get("thread")
        old_thread.join(timeout=5.0)

        recovered = json.loads(ios_backend.ensure_backend_alive())
        assert recovered["restarted"] is True
        r_after = httpx.get(
            f"{recovered['url']}/api/profile",
            cookies={recovered["cookie_name"]: token},
            timeout=5.0,
        )
        assert r_after.status_code == 200
    finally:
        srv = ios_backend._STATE.get("server")
        if srv is not None:
            srv.should_exit = True
        th = ios_backend._STATE.get("thread")
        if th is not None:
            th.join(timeout=5.0)


def test_ios_info_plist_adopts_uiscene_lifecycle():
    """iOS 27+ (SDK 27.2) traps apps at launch unless UIApplicationSceneManifest + SceneDelegate are configured."""
    plist_path = REPO_ROOT / "ios" / "EasySink" / "Info.plist"
    with plist_path.open("rb") as fh:
        info = plistlib.load(fh)
    manifest = info.get("UIApplicationSceneManifest")
    assert isinstance(manifest, dict), "Info.plist must declare UIApplicationSceneManifest"
    configs = manifest.get("UISceneConfigurations", {}).get("UIWindowSceneSessionRoleApplication", [])
    assert configs and configs[0].get("UISceneDelegateClassName") == "$(PRODUCT_MODULE_NAME).SceneDelegate"
    app_delegate = (REPO_ROOT / "ios" / "EasySink" / "AppDelegate.swift").read_text(encoding="utf-8")
    assert "UIWindowSceneDelegate" in app_delegate
    assert "UIWindow(windowScene:" in app_delegate
