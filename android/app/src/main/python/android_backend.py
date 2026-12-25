"""Private embedded Android backend launcher for EasySink."""
from __future__ import annotations

import asyncio
import hmac
import json
import os
import socket
import sys
import tempfile
import threading
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from time import monotonic

_LOCK = threading.Lock()
_STATE: dict[str, object] = {}


class _SessionGuard:
    def __init__(self, app, authority: str, token: str, cookie_name: str):
        self.app = app
        self.authority = authority
        self.token = token
        self.cookie_name = cookie_name

    async def __call__(self, scope, receive, send):
        if scope["type"] not in {"http", "websocket"}:
            return await self.app(scope, receive, send)
        headers = scope["headers"]
        hosts = [val.decode("latin-1") for key, val in headers if key == b"host"]
        origins = [val.decode("latin-1") for key, val in headers if key == b"origin"]
        sites = [val.decode("latin-1") for key, val in headers if key == b"sec-fetch-site"]
        cookies = SimpleCookie()
        try:
            for key, val in headers:
                if key == b"cookie":
                    cookies.load(val.decode("latin-1"))
            credential = cookies.get(self.cookie_name)
            authenticated = credential is not None and hmac.compare_digest(credential.value, self.token)
        except (CookieError, ValueError, TypeError):
            authenticated = False
        allowed = (
            hosts == [self.authority]
            and (not origins or origins == ["http://" + self.authority])
            and all(site in {"same-origin", "none"} for site in sites)
            and authenticated
        )
        if not allowed:
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 1008})
            from starlette.responses import JSONResponse

            return await JSONResponse(
                {"detail": "Android session required."},
                status_code=403,
                headers={"Cache-Control": "no-store"},
            )(scope, receive, send)

        async def protected_send(message):
            if message["type"] == "http.response.start":
                message["headers"] = list(message.get("headers", [])) + [
                    (b"x-frame-options", b"DENY"),
                    (b"referrer-policy", b"no-referrer"),
                    (b"cross-origin-resource-policy", b"same-origin"),
                    (b"content-security-policy", b"frame-ancestors 'none'"),
                ]
            await send(message)

        await self.app(scope, receive, protected_send)


def _bind_loopback_socket() -> tuple[socket.socket, int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(64)
    sock.setblocking(False)
    return sock, int(sock.getsockname()[1])


def sync_system_proxy(proxy_url: str = "") -> None:
    """Sync Android active network HTTP proxy into Python env (without overriding loopback)."""
    clean = (proxy_url or "").strip()
    if clean:
        os.environ["HTTP_PROXY"] = clean
        os.environ["HTTPS_PROXY"] = clean
        os.environ["http_proxy"] = clean
        os.environ["https_proxy"] = clean
        os.environ["NO_PROXY"] = "127.0.0.1,localhost"
        os.environ["no_proxy"] = "127.0.0.1,localhost"
    else:
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
            os.environ.pop(key, None)


def start_backend(app_root: str, user_data_dir: str, dict_dir: str, token: str, proxy_url: str = "") -> str:
    with _LOCK:
        sync_system_proxy(proxy_url)
        existing = _STATE.get("info")
        if existing is not None:
            return json.dumps(existing)

        root_path = Path(app_root).resolve()
        data_path = Path(user_data_dir).resolve()
        lexicon_path = Path(dict_dir).resolve()
        for sub in ("home", "tmp", "cache"):
            (data_path / sub).mkdir(parents=True, exist_ok=True)

        print(f"[easysink] platform={sys.platform} android_api={hasattr(sys, 'getandroidapilevel')}", flush=True)
        os.environ["WR_APP_ROOT"] = str(root_path)
        os.environ["WR_DATA_DIR"] = str(lexicon_path)
        os.environ["WR_USER_DB"] = str(data_path / "user.db")
        os.environ["WR_NATIVE_TRACKPAD"] = "0"
        os.environ["HOME"] = str(data_path / "home")
        os.environ["TMPDIR"] = str(data_path / "tmp")
        os.environ["XDG_CACHE_HOME"] = str(data_path / "cache")
        os.environ["DO_NOT_TRACK"] = "1"
        try:
            import certifi
            ca_bundle = certifi.where()
            os.environ.setdefault("SSL_CERT_FILE", ca_bundle)
            os.environ.setdefault("REQUESTS_CA_BUNDLE", ca_bundle)
        except Exception:
            pass
        tempfile.tempdir = str(data_path / "tmp")

        import uvicorn
        from wise_reader.app import create_app
        from wise_reader.settings import Settings

        sock, port = _bind_loopback_socket()
        authority = f"127.0.0.1:{port}"
        cookie_name = f"wr_android_{port}"
        asgi_app = _SessionGuard(create_app(Settings.desktop(data_path)), authority, token, cookie_name)

        config = uvicorn.Config(
            asgi_app,
            host="127.0.0.1",
            port=port,
            log_level="warning",
            access_log=False,
            lifespan="on",
        )
        server = uvicorn.Server(config)
        server.install_signal_handlers = lambda: None

        error_box: list[BaseException] = []

        def _serve() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            try:
                loop.run_until_complete(server.serve(sockets=[sock]))
            except BaseException as exc:
                error_box.append(exc)
            finally:
                loop.close()

        thread = threading.Thread(target=_serve, name="easysink-uvicorn", daemon=True)
        thread.start()

        deadline = monotonic() + 15.0
        while not server.started and not error_box and monotonic() < deadline:
            threading.Event().wait(0.03)

        if error_box:
            raise error_box[0]
        if not server.started:
            raise RuntimeError("Embedded backend failed to start within 15s")

        info = {
            "url": f"http://{authority}",
            "port": port,
            "cookie_name": cookie_name,
            "python": sys.version.split()[0],
        }
        _STATE["server"] = server
        _STATE["thread"] = thread
        _STATE["info"] = info
        return json.dumps(info)
