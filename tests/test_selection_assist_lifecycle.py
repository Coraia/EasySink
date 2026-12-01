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
