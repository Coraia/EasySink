import asyncio
from contextlib import asynccontextmanager, closing
import json
from pathlib import Path
import sqlite3
import sys
from time import monotonic

import httpx
import pytest

from wise_reader.l1 import PROMPT


ROOT = Path(__file__).resolve().parents[1]
TOKEN = "fixture-" + 32 * "a"


@asynccontextmanager
async def desktop_backend(root):
    ready_file = root / "ready.json"
    ready_file.unlink(missing_ok=True)
    log = root / "backend.log"
    with log.open("w") as stderr:
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-c", """
import asyncio
from pathlib import Path
import sys
from types import SimpleNamespace

from scripts.desktop.backend import bind, isolate, serve

root = Path(sys.argv[1])
isolate(root)
with bind(root) as sock:
    asyncio.run(serve(SimpleNamespace(data_dir=root, ready_file=root / "ready.json",
                                      token=sys.argv[2]), sock))
""", str(root), TOKEN, cwd=ROOT, stdin=asyncio.subprocess.PIPE, stderr=stderr,
        )
        try:
            deadline = monotonic() + 15
            while not ready_file.exists():
                assert process.returncode is None and monotonic() < deadline, log.read_text()
                await asyncio.sleep(.02)
            ready = json.loads(ready_file.read_text())
            async with httpx.AsyncClient(
                base_url=ready["url"], headers={"Cookie": f'{ready["cookie_name"]}={TOKEN}'},
                trust_env=False,
            ) as client:
                yield process, client
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()


@asynccontextmanager
async def stalled_provider(replies=()):
    received = asyncio.Queue()
    replies = iter(replies)

    async def hold(reader, writer):
        try:
            headers = (await reader.readuntil(b"\r\n\r\n")).splitlines()
            length = next(int(line.split(b":", 1)[1]) for line in headers
                          if line.lower().startswith(b"content-length:"))
            await received.put(json.loads(await reader.readexactly(length)))
            reply = next(replies, None)
            if reply is None:
                await reader.read()
            else:
                body = json.dumps({"choices": [{"message": {"content": json.dumps(reply)}}]}).encode()
                writer.write(f"HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
                await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    async with await asyncio.start_server(hold, "127.0.0.1", 0) as server:
        yield f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1", received


@pytest.mark.parametrize(("endpoint", "task", "signal"), [
    ("translate-selection", "selection-translation", False),
    ("context", "anchored-usage-then-gloss-and-source-rendering", True),
])
def test_desktop_shutdown_cancels_assistance(tmp_path, endpoint, task, signal):
    async def scenario():
        async with stalled_provider() as (url, received), desktop_backend(tmp_path) as (process, client):
            response = await client.put("/api/ai/config", json={"text": {
                "enabled": True, "base_url": url, "model": "fixture", "api_key": "fixture",
            }})
            response.raise_for_status()
            doc = (await client.post("/api/documents", json={
                "title": "Shutdown", "text": "A prominent contribution matters.",
            })).raise_for_status().json()
            path = f"/api/documents/{doc['id']}"
            anchor = {"version": doc["version"], "block_id": doc["blocks"][0]["id"],
                      "start": 2, "end": 11, "quote": "prominent"}
            pending = asyncio.create_task(client.post(f"{path}/{endpoint}", json={
                "anchor": anchor, "request_id": "shutdown-fixture", "regenerate": endpoint == "context",
            }))
            try:
                sent = await asyncio.wait_for(received.get(), 5)
                assert json.loads(sent["messages"][1]["content"])["task"] == task
                (await client.put(f"{path}/progress", json={
                    "anchor": anchor, "scroll_ratio": .75,
                })).raise_for_status()
                start = monotonic()
                if signal:
                    process.terminate()
                else:
                    process.stdin.close()
                assert await asyncio.wait_for(process.wait(), 5) == 0
                print(f"{endpoint} stopped in {monotonic() - start:.2f}s")
                assert (await pending).status_code == 499
            finally:
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
        with closing(sqlite3.connect(tmp_path / "user.db")) as database:
            assert database.execute(
                "SELECT scroll_ratio FROM wr_progress WHERE doc_id=?", (doc["id"],)
            ).fetchone() == (.75,)
            assert database.execute("SELECT COUNT(*) FROM wr_assist").fetchone() == (0,)
            if endpoint == "context":
                assert database.execute(
                    "SELECT state, regenerate FROM wr_context_attempt WHERE request_id='shutdown-fixture'"
                ).fetchone() == ("unknown", 1)

    asyncio.run(scenario())


def test_desktop_shutdown_without_assistance(tmp_path):
    async def scenario():
        async with desktop_backend(tmp_path) as (process, _):
            process.stdin.close()
            assert await asyncio.wait_for(process.wait(), 5) == 0

    asyncio.run(scenario())


async def create_job_document(client, url):
    (await client.put("/api/ai/config", json={"text": {
        "enabled": True, "base_url": url, "model": "fixture", "api_key": "fixture",
    }})).raise_for_status()
    return (await client.post("/api/documents", json={
        "title": "Shutdown", "text": "A prominent contribution matters.",
    })).raise_for_status().json()


def test_desktop_shutdown_preserves_interrupted_page_translation(tmp_path):
    async def scenario():
        async with stalled_provider() as (url, received):
            async with desktop_backend(tmp_path) as (process, client):
                doc = await create_job_document(client, url)
                path = f"/api/documents/{doc['id']}/page-translation"
                body = {"generate": True, "blocks": [{
                    "doc_id": doc["id"], "version": doc["version"], "block_id": doc["blocks"][0]["id"],
                }]}
                batch = (await client.post(path, json=body)).raise_for_status().json()["batch"]["id"]
                sent = await asyncio.wait_for(received.get(), 5)
                assert json.loads(sent["messages"][1]["content"])["task"] == "page-translation"
                start = monotonic()
                process.stdin.close()
                assert await asyncio.wait_for(process.wait(), 5) == 0
                print(f"page-translation stopped in {monotonic() - start:.2f}s")

            assert "Exception in ASGI application" not in (tmp_path / "backend.log").read_text()
            with closing(sqlite3.connect(tmp_path / "user.db")) as database:
                assert database.execute(
                    "SELECT state, error_code FROM wr_page_translation_attempt WHERE id=?", (batch,)
                ).fetchone() == ("unknown", "interrupted")

            async with desktop_backend(tmp_path) as (process, client):
                result = (await client.post(path, json=body)).raise_for_status().json()
                assert result["batch"] is None
                block, = result["blocks"]
                assert (block["batch_id"], block["status"], block["error_code"]) == (batch, "unknown", "interrupted")
                process.stdin.close()
                assert await asyncio.wait_for(process.wait(), 5) == 0
                assert received.empty()

    asyncio.run(scenario())


def test_desktop_shutdown_requeues_interrupted_legacy_job(tmp_path):
    async def scenario():
        async with stalled_provider(replies=(None, {"annotations": []})) as (url, received):
            async with desktop_backend(tmp_path) as (process, client):
                doc = await create_job_document(client, url)
                job = (await client.post(f"/api/documents/{doc['id']}/analyze")).raise_for_status().json()
                sent = await asyncio.wait_for(received.get(), 5)
                assert sent["messages"][0]["content"] == PROMPT
                start = monotonic()
                process.terminate()
                assert await asyncio.wait_for(process.wait(), 5) == 0
                print(f"legacy wr_job stopped in {monotonic() - start:.2f}s")

            with closing(sqlite3.connect(tmp_path / "user.db")) as database:
                assert database.execute(
                    "SELECT status, cursor FROM wr_job WHERE id=?", (job["id"],)
                ).fetchone() == ("running", 0)

            async with desktop_backend(tmp_path) as (process, client):
                assert await asyncio.wait_for(received.get(), 5) == sent
                async with asyncio.timeout(5):
                    while True:
                        resumed, = (await client.get("/api/jobs")).raise_for_status().json()
                        assert resumed["id"] == job["id"]
                        if resumed["status"] == "complete":
                            assert resumed["cursor"] == 1
                            break
                        assert resumed["status"] in {"queued", "running"}
                        await asyncio.sleep(.02)
                process.stdin.close()
                assert await asyncio.wait_for(process.wait(), 5) == 0

    asyncio.run(scenario())
