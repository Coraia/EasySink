import asyncio

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from wise_reader import reading_assist
from wise_reader.app import create_app


@pytest.mark.parametrize("endpoint", ["translate-selection", "grammar"])
def test_reopen_joins_a_dispatched_selection_request_after_cancel(monkeypatch, endpoint):
    text = "A bird sings."
    calls = []
    with TestClient(create_app()) as c:
        c.put("/api/ai/config", json={"text": {"enabled": True, "api_key": "fixture",
              "model": "fixture", "base_url": "http://provider.invalid/v1"}}).raise_for_status()
        doc = c.post("/api/documents", json={"title": "Reading", "text": text}).raise_for_status().json()
        anchor = {"version": doc["version"], "block_id": doc["blocks"][0]["id"],
                  "start": 0, "end": len(text), "quote": text}
        path = f"/api/documents/{doc['id']}"

        async def scenario():
            sent, release = asyncio.Event(), asyncio.Event()

            async def model(app, request, prompt, user, provider, diagnostic):
                calls.append(user["task"])
                sent.set()
                await release.wait()
                if user["task"] == "selection-translation":
                    return {"segments": [{"quote": text, "zh": "鸟儿歌唱。"}]}
                return {"summary": "主干", "nodes": [{"id": "root", "parent": None,
                        "label": "主干", "explanation": "鸟儿歌唱", "ranges": [{"first": 0, "last": 2}]}]}

            monkeypatch.setattr(reading_assist, "model_json", model)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=c.app), base_url="http://test") as http:
                async def run(id):
                    return await http.post(f"{path}/{endpoint}", json={"anchor": anchor, "request_id": id})

                first = asyncio.create_task(run("first"))
                await asyncio.wait_for(sent.wait(), 2)
                (await http.delete(f"{path}/assist-requests/first")).raise_for_status()
                assert (await asyncio.wait_for(first, 2)).status_code == 499
                retry = asyncio.create_task(run("retry"))
                flight = next(iter(c.app.state.assist_flights.values()))
                async with asyncio.timeout(2):
                    while not flight["owners"]:
                        await asyncio.sleep(.005)
                release.set()
                result = (await retry).raise_for_status().json()
                assert (await run("reopen")).json() == {**result, "cached": True}

        c.portal.call(scenario)
    assert calls == ["selection-translation" if endpoint == "translate-selection" else "grammar-map"]


@pytest.mark.parametrize("endpoint", ["translate-selection", "grammar"])
def test_sent_failure_requires_explicit_regeneration_even_after_restart(monkeypatch, endpoint):
    calls = []

    async def model(app, request, prompt, user, provider, diagnostic):
        calls.append(user["task"])
        raise HTTPException(502, "fixture provider failure")

    monkeypatch.setattr(reading_assist, "model_json", model)
    with TestClient(create_app()) as c:
        c.put("/api/ai/config", json={"text": {"enabled": True, "api_key": "fixture",
              "model": "fixture", "base_url": "http://provider.invalid/v1"}}).raise_for_status()
        doc = c.post("/api/documents", json={"title": "Reading", "text": "A bird sings."}).raise_for_status().json()
        body = {"anchor": {"version": doc["version"], "block_id": doc["blocks"][0]["id"],
                           "start": 0, "end": 13, "quote": "A bird sings."}, "request_id": "first"}
        path = f"/api/documents/{doc['id']}/{endpoint}"
        assert c.post(path, json=body).status_code == 502
    with TestClient(create_app()) as c:
        retry = c.post(path, json={**body, "request_id": "retry"})
        assert retry.status_code == 409
        assert retry.json()["detail"]["code"] == "assist_regenerate_required"
        assert len(calls) == 1
        regenerate = {**body, "request_id": "explicit", "regenerate": True}
        assert c.post(path, json=regenerate).status_code == 502
        assert c.post(path, json=regenerate).status_code == 409
        assert len(calls) == 2


def test_provider_error_classifies_upstream_body_and_connection_billing(monkeypatch):
    from wise_reader.ai import is_connection_layer_error, provider_error

    req = httpx.Request("POST", "http://127.0.0.1:3425/v1/chat/completions")
    no_route = httpx.HTTPStatusError(
        "502",
        request=req,
        response=httpx.Response(
            502,
            request=req,
            json={"error": {"message": 'Remote magpie: Post "http://192.168.31.123:3425/v1/chat/completions": dial tcp 192.168.31.123:3425: connect: no route to host'}},
        ),
    )
    assert is_connection_layer_error(no_route) is True
    assert "上游服务不可达（HTTP 502）" in provider_error(no_route)
    assert "请检查地址和模型名称" not in provider_error(no_route)

    upstream_timeout = httpx.HTTPStatusError(
        "502",
        request=req,
        response=httpx.Response(502, request=req, json={"error": {"message": "upstream context deadline exceeded"}}),
    )
    assert is_connection_layer_error(upstream_timeout) is False
    assert provider_error(upstream_timeout) == "上游服务响应超时，请稍后重试"

    empty_502 = httpx.HTTPStatusError("502", request=req, response=httpx.Response(502, request=req, text="<html>Bad Gateway</html>"))
    assert is_connection_layer_error(empty_502) is False
    assert provider_error(empty_502) == "上游服务请求失败（HTTP 502），请稍后重试"

    bad_model = httpx.HTTPStatusError("404", request=req, response=httpx.Response(404, request=req, json={"error": {"message": "model not found"}}))
    assert provider_error(bad_model) == "服务请求失败（HTTP 404）：model not found，请检查地址和模型名称"

    async def fail_unreachable(_, request):
        return httpx.Response(502, request=request, json={"error": {"message": "dial tcp 192.168.31.123:3425: connect: no route to host"}})

    async def fail_overload(_, request):
        return httpx.Response(503, request=request, json={"error": {"message": "engine overloaded"}})

    with TestClient(create_app()) as c:
        c.put("/api/ai/config", json={"text": {"enabled": True, "api_key": "fixture",
              "model": "fixture", "base_url": "http://127.0.0.1:3425/v1"}}).raise_for_status()
        doc = c.post("/api/documents", json={"title": "Reading", "text": "A bird sings."}).raise_for_status().json()
        anchor = {"version": doc["version"], "block_id": doc["blocks"][0]["id"],
                  "start": 0, "end": 13, "quote": "A bird sings."}
        path = f"/api/documents/{doc['id']}/grammar"

        monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", fail_unreachable)
        r1 = c.post(path, json={"anchor": anchor, "request_id": "req-unreachable"})
        assert r1.status_code == 502
        detail1 = r1.json()["detail"]
        assert "上游服务不可达（HTTP 502）" in detail1
        assert "请求未到达模型服务" in detail1
        assert "可能再次计费" not in detail1
        assert "（诊断：failure-" in detail1

        monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", fail_overload)
        r2 = c.post(path, json={"anchor": anchor, "request_id": "req-overload", "regenerate": True})
        assert r2.status_code == 502
        detail2 = r2.json()["detail"]
        assert "上游服务返回错误（HTTP 503）：engine overloaded" in detail2
        assert "重新生成可能再次计费" in detail2
        assert "（诊断：failure-" in detail2
