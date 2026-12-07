"""Backend tests for grammar analysis mode planning and reference/modifier guardrails."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from wise_reader.app import create_app


def _client(tmp_path: Path, monkeypatch) -> TestClient:
    monkeypatch.setenv("WR_USER_DB", str(tmp_path / "user.db"))
    monkeypatch.setenv("WR_LLM_ENABLED", "false")
    return TestClient(create_app())


def _enable_ai(c: TestClient, base_url: str = "http://127.0.0.1:19999/v1") -> None:
    resp = c.put(
        "/api/ai/config",
        json={
            "text": {
                "enabled": True,
                "base_url": base_url,
                "model": "test-grammar-model",
                "api_key": "test-key",
            }
        },
    )
    assert resp.status_code == 200


def test_batch_is_partial_and_shares_single_sentence_cache(tmp_path, monkeypatch):
    from wise_reader import reading_assist

    c = _client(tmp_path, monkeypatch)
    _enable_ai(c)
    doc = c.post("/api/documents", json={
        "title": "Batch grammar", "text": "A bird sings. 🐦 It waits. The notes fade. The air is still. This is omitted.",
    }).json()
    url = f"/api/documents/{doc['id']}"
    block = c.get(url).json()["blocks"][0]
    plan = c.post(url + "/grammar/plan", json={"block_ids": [block["id"]]}).json()
    anchors = [item["anchor"] for item in plan["sentences"]]
    assert len(anchors) == 5
    calls = []

    def analysis(item):
        return {"summary": "结构", "nodes": [{
            "id": "root", "parent": None, "label": "整句", "explanation": "主干",
            "ranges": [{"first": 0, "last": len(item["tokens"]) - 1}],
        }]}

    async def fake_model(app, request, system, user, provider, diagnostic, **kwargs):
        calls.append(user)
        if user["task"] == "grammar-map":
            return analysis(user)
        by_id = {item["id"]: item for item in user["sentences"]}
        if 1 in by_id:
            assert by_id[1]["preceding_context"] == "A bird sings."
        # Sentence 2 cites a token past the end; sentence 4 is omitted even when
        # asked alone, which is the only case allowed to stay failed.
        out = []
        for i in (3, 2, 1):
            if i not in by_id:
                continue
            item = analysis(by_id[i])
            if i == 2:
                item["nodes"][0]["ranges"][0]["last"] = 200
            out.append({"id": i, "analysis": item})
        return {"results": out}

    monkeypatch.setattr(reading_assist, "model_json", fake_model)
    solo = c.post(url + "/grammar", json={"anchor": anchors[0]}).raise_for_status().json()
    body = {"anchors": anchors, "request_id": "batch-grammar"}
    results = c.post(url + "/grammar/batch", json=body).raise_for_status().json()["results"]
    assert results["0"]["assist"] == {**solo, "cached": True}
    assert results["1"]["assist"]["payload"]["nodes"][0]["ranges"][0]["quote"] == anchors[1]["quote"]
    assert results["1"]["assist"]["anchor"]["start"] == anchors[1]["start"]
    assert "error" in results["2"]
    assert results["3"]["assist"]["anchor"]["quote"] == anchors[3]["quote"]
    assert "error" in results["4"]
    # The omitted sentence is retried on its own before it is reported failed.
    assert [sorted(item["sentences"] and [s["id"] for s in item["sentences"]]) for item in calls[1:]] == [[1, 2, 3, 4], [4]]
    assert c.post(url + "/grammar/batch", json={**body, "anchors": anchors * 2}).status_code == 422

    # Closing a batch cannot discard results already returned by the provider.
    reused = c.post(url + "/grammar", json={"anchor": anchors[1]}).raise_for_status().json()
    assert reused == {**results["1"]["assist"], "cached": True}
    assert len(calls) == 3  # solo, batch, missing-id retry
    c.delete(url + "/assist-requests/batch-grammar").raise_for_status()
    assert {row["id"] for row in c.get(url + "/assists").json()} == {
        solo["id"], reused["id"], results["3"]["assist"]["id"],
    }


def test_grammar_plan_splits_sentences_and_matches_assist_cache(tmp_path: Path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    _enable_ai(c)
    text = (
        "The doctrine, which reveals its origin, shapes the argument. "
        "It remains central to the debate.\n\n"
        "It is clear that the claim holds."
    )
    doc = c.post("/api/documents", json={"title": "Grammar plan", "text": text}).json()
    blocks = c.get(f"/api/documents/{doc['id']}").json()["blocks"]
    block_ids = [b["id"] for b in blocks]

    plan_before = c.post(
        f"/api/documents/{doc['id']}/grammar/plan",
        json={"block_ids": [block_ids[0], "missing-block", block_ids[1], block_ids[0]]},
    )
    assert plan_before.status_code == 200
    body = plan_before.json()
    assert body["provider_available"] is True
    assert body["total_count"] == 3
    assert body["cached_count"] == 0
    assert body["uncached_count"] == 3
    assert [s["anchor"]["quote"] for s in body["sentences"]] == [
        "The doctrine, which reveals its origin, shapes the argument.",
        "It remains central to the debate.",
        "It is clear that the claim holds.",
    ]
    assert all(s["has_trigger"] for s in body["sentences"])

    # Mock model_json and run grammar analysis on sentence 0.
    from wise_reader import reading_assist

    async def fake_model_json(app, client_arg, system, user, p, diagnostic=None):
        return {
            "summary": "包含非限制性定语从句 which。",
            "nodes": [
                {
                    "id": "root",
                    "parent": None,
                    "label": "整句",
                    "explanation": "主干与定语从句。",
                    "kind": "clause",
                    "ranges": [{"first": 0, "last": 8}],
                },
                {
                    "id": "which-mod",
                    "parent": "root",
                    "label": "定语从句：which",
                    "explanation": "which 修饰 the doctrine。",
                    "kind": "clause",
                    "role": "clause_modifier",
                    "ranges": [{"first": 2, "last": 5}],
                    "target_ranges": [{"first": 0, "last": 1}],
                },
            ],
        }

    monkeypatch.setattr(reading_assist, "model_json", fake_model_json)
    first_anchor = body["sentences"][0]["anchor"]
    created = c.post(
        f"/api/documents/{doc['id']}/grammar",
        json={"anchor": first_anchor, "request_id": "plan-cache-1"},
    )
    assert created.status_code == 200
    assist_row = created.json()
    mod_node = next(n for n in assist_row["payload"]["nodes"] if n["id"] == "which-mod")
    assert mod_node["role"] == "clause_modifier"
    assert mod_node["target_ranges"][0]["quote"] == "The doctrine,"

    # Planning again must detect sentence 0 as cached with the exact assist_id.
    plan_after = c.post(
        f"/api/documents/{doc['id']}/grammar/plan",
        json={"block_ids": block_ids},
    ).json()
    assert plan_after["cached_count"] == 1
    assert plan_after["uncached_count"] == 2
    assert plan_after["sentences"][0]["cached"] is True
    assert plan_after["sentences"][0]["assist_id"] == assist_row["id"]
    assert plan_after["sentences"][1]["cached"] is False


def test_formal_it_strips_hallucinated_target_ranges(tmp_path: Path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    _enable_ai(c)
    doc = c.post(
        "/api/documents",
        json={"title": "Formal it guardrail", "text": "It is clear that the claim holds."},
    ).json()
    blocks = c.get(f"/api/documents/{doc['id']}").json()["blocks"]
    plan = c.post(
        f"/api/documents/{doc['id']}/grammar/plan",
        json={"block_ids": [blocks[0]["id"]]},
    ).json()

    from wise_reader import reading_assist

    async def fake_model_json(app, client_arg, system, user, p, diagnostic=None):
        # Even if a model mistakenly returns target_ranges for formal_it, backend strips it.
        return {
            "summary": "形式主语句。",
            "nodes": [
                {
                    "id": "root",
                    "parent": None,
                    "label": "整句",
                    "explanation": "形式主语结构。",
                    "kind": "clause",
                    "ranges": [{"first": 0, "last": 6}],
                },
                {
                    "id": "formal-it",
                    "parent": "root",
                    "label": "形式主语：It",
                    "explanation": "形式主语，无先行词。",
                    "kind": "reference",
                    "role": "formal_it",
                    "ranges": [{"first": 0, "last": 0}],
                    "target_ranges": [{"first": 4, "last": 5}],
                },
            ],
        }

    monkeypatch.setattr(reading_assist, "model_json", fake_model_json)
    res = c.post(
        f"/api/documents/{doc['id']}/grammar",
        json={"anchor": plan["sentences"][0]["anchor"], "request_id": "formal-it-1"},
    )
    assert res.status_code == 200
    node = next(n for n in res.json()["payload"]["nodes"] if n["id"] == "formal-it")
    assert node["role"] == "formal_it"
    assert "target_ranges" not in node


def test_out_of_bounds_target_ranges_rejected(tmp_path: Path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    _enable_ai(c)
    doc = c.post(
        "/api/documents",
        json={"title": "Bad target range", "text": "It remains central."},
    ).json()
    blocks = c.get(f"/api/documents/{doc['id']}").json()["blocks"]
    plan = c.post(
        f"/api/documents/{doc['id']}/grammar/plan",
        json={"block_ids": [blocks[0]["id"]]},
    ).json()

    from wise_reader import reading_assist

    async def fake_model_json(app, client_arg, system, user, p, diagnostic=None):
        return {
            "summary": "坏范围。",
            "nodes": [
                {
                    "id": "root",
                    "parent": None,
                    "label": "整句",
                    "explanation": "整句。",
                    "kind": "clause",
                    "ranges": [{"first": 0, "last": 2}],
                },
                {
                    "id": "ref",
                    "parent": "root",
                    "label": "回指",
                    "explanation": "越界范围。",
                    "kind": "reference",
                    "role": "referential",
                    "ranges": [{"first": 0, "last": 0}],
                    "target_ranges": [{"first": 0, "last": 99}],
                },
            ],
        }

    monkeypatch.setattr(reading_assist, "model_json", fake_model_json)
    res = c.post(
        f"/api/documents/{doc['id']}/grammar",
        json={"anchor": plan["sentences"][0]["anchor"], "request_id": "bad-target-1"},
    )
    assert res.status_code == 502


def test_cross_sentence_and_cross_block_antecedent_resolution(tmp_path: Path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    _enable_ai(c)
    text = (
        "The doctrine shapes the entire argument. It remains central to modern theology.\n\n"
        "It also defines the opening chapter."
    )
    doc = c.post("/api/documents", json={"title": "Cross sentence it", "text": text}).json()
    blocks = c.get(f"/api/documents/{doc['id']}").json()["blocks"]
    plan = c.post(
        f"/api/documents/{doc['id']}/grammar/plan",
        json={"block_ids": [b["id"] for b in blocks]},
    ).json()

    from wise_reader import reading_assist

    observed_contexts = []

    async def fake_model_json(app, client_arg, system, user, p, diagnostic=None):
        observed_contexts.append(user.get("preceding_context", ""))
        source = user["source"]
        if "remains central" in source:
            return {
                "summary": "跨句回指。",
                "nodes": [
                    {"id": "root", "parent": None, "label": "整句", "explanation": "整句。", "kind": "clause", "ranges": [{"first": 0, "last": 5}]},
                    {"id": "ref-it", "parent": "root", "label": "代词回指：It", "explanation": "回指前句 The doctrine。", "kind": "reference", "role": "referential", "ranges": [{"first": 0, "last": 0}], "antecedent_quote": "The doctrine"},
                    {"id": "bad-ref", "parent": "root", "label": "虚构回指", "explanation": "不应保留。", "kind": "reference", "role": "referential", "ranges": [{"first": 1, "last": 1}], "antecedent_quote": "hallucinated noun phrase"},
                ],
            }
        return {
            "summary": "跨段回指。",
            "nodes": [
                {"id": "root", "parent": None, "label": "整句", "explanation": "整句。", "kind": "clause", "ranges": [{"first": 0, "last": 5}]},
                {"id": "ref-it-2", "parent": "root", "label": "代词回指：It", "explanation": "回指上段 The doctrine。", "kind": "reference", "role": "referential", "ranges": [{"first": 0, "last": 0}], "antecedent_quote": "The doctrine"},
            ],
        }

    monkeypatch.setattr(reading_assist, "model_json", fake_model_json)

    # Sentence 1 (same block): resolves "The doctrine" at UTF-16 [0, 12] in blocks[0].
    res1 = c.post(
        f"/api/documents/{doc['id']}/grammar",
        json={"anchor": plan["sentences"][1]["anchor"], "request_id": "cross-sent-1"},
    )
    assert res1.status_code == 200
    assert "The doctrine shapes the entire argument." in observed_contexts[0]
    nodes1 = {n["id"]: n for n in res1.json()["payload"]["nodes"]}
    assert nodes1["ref-it"]["target_ranges"] == [
        {"block_id": blocks[0]["id"], "start": 0, "end": 12, "quote": "The doctrine"}
    ]
    # Hallucinated quote not in preceding_context is dropped rather than invented.
    assert "target_ranges" not in nodes1["bad-ref"]

    # Sentence 2 (next paragraph): resolves "The doctrine" back in blocks[0].
    res2 = c.post(
        f"/api/documents/{doc['id']}/grammar",
        json={"anchor": plan["sentences"][2]["anchor"], "request_id": "cross-block-1"},
    )
    assert res2.status_code == 200
    assert "The doctrine shapes the entire argument." in observed_contexts[1]
    nodes2 = {n["id"]: n for n in res2.json()["payload"]["nodes"]}
    assert nodes2["ref-it-2"]["target_ranges"] == [
        {"block_id": blocks[0]["id"], "start": 0, "end": 12, "quote": "The doctrine"}
    ]


def _batch_input(tmp_path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    _enable_ai(c)
    doc = c.post("/api/documents", json={
        "title": "Batch grammar", "text": "A bird sings. It waits. The notes fade. The air is still. This is omitted.",
    }).json()
    url = f"/api/documents/{doc['id']}"
    block = c.get(url).json()["blocks"][0]
    plan = c.post(url + "/grammar/plan", json={"block_ids": [block["id"]]}).json()
    anchors = [item["anchor"] for item in plan["sentences"]]
    assert len(anchors) == 5
    return c, url, anchors


def _batch_analysis(item):
    return {"summary": "结构", "nodes": [{
        "id": "root", "parent": None, "label": "整句", "explanation": "主干",
        "ranges": [{"first": 0, "last": len(item["tokens"]) - 1}],
    }]}


def test_stopping_a_sent_batch_caches_valid_results_without_retrying_omissions(tmp_path, monkeypatch):
    from wise_reader import reading_assist

    c, url, anchors = _batch_input(tmp_path, monkeypatch)
    calls = []

    async def scenario():
        sent, release = asyncio.Event(), asyncio.Event()

        async def model(app, request, system, user, provider, diagnostic, **kwargs):
            items = user["sentences"]
            calls.append([item["source"] for item in items])
            sent.set()
            await release.wait()
            return {"results": [{"id": item["id"], "analysis": _batch_analysis(item)}
                                for item in items if item["source"] == anchors[0]["quote"]]}

        monkeypatch.setattr(reading_assist, "model_json", model)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=c.app), base_url="http://test") as http:
            await http.delete(url + "/assist-requests/unsent")
            unsent = await http.post(url + "/grammar/batch",
                                     json={"anchors": anchors[:2], "request_id": "unsent"})
            assert unsent.status_code == 499
            assert calls == []
            first = asyncio.create_task(http.post(url + "/grammar/batch",
                                                   json={"anchors": anchors[:2], "request_id": "first"}))
            await asyncio.wait_for(sent.wait(), 2)
            flights = list(c.app.state.assist_flights.values())
            (await http.delete(url + "/assist-requests/first")).raise_for_status()
            assert (await asyncio.wait_for(first, 2)).status_code == 499
            release.set()
            await asyncio.wait_for(asyncio.shield(flights[0]["task"]), 2)
            plan = (await http.post(url + "/grammar/plan",
                                   json={"block_ids": [anchors[0]["block_id"]]})).raise_for_status().json()
            assert [row["anchor"]["quote"] for row in plan["sentences"] if row["cached"]] == [
                anchors[0]["quote"],
            ]

    with c:
        c.portal.call(scenario)
    assert calls == [[anchor["quote"] for anchor in anchors[:2]]]


def test_reopened_batch_joins_sent_sentences_even_when_order_and_membership_change(tmp_path, monkeypatch):
    from wise_reader import reading_assist

    c, url, anchors = _batch_input(tmp_path, monkeypatch)
    calls = []

    async def scenario():
        sent, release, new_sentence = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def model(app, request, system, user, provider, diagnostic, **kwargs):
            items = user["sentences"]
            calls.append([item["source"] for item in items])
            if not sent.is_set():
                sent.set()
                await release.wait()
            else:
                new_sentence.set()
            return {"results": [{"id": item["id"], "analysis": _batch_analysis(item)} for item in items]}

        monkeypatch.setattr(reading_assist, "model_json", model)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=c.app), base_url="http://test") as http:
            async def run(request_id, batch):
                return await http.post(url + "/grammar/batch", json={"anchors": batch, "request_id": request_id})

            first = asyncio.create_task(run("first", anchors[:2]))
            await asyncio.wait_for(sent.wait(), 2)
            (await http.delete(url + "/assist-requests/first")).raise_for_status()
            assert (await asyncio.wait_for(first, 2)).status_code == 499
            batch = [anchors[1], anchors[2], anchors[0]]
            reopened = asyncio.create_task(run("reopened", batch))
            try:
                await asyncio.wait_for(new_sentence.wait(), 2)
            finally:
                release.set()
            results = (await asyncio.wait_for(reopened, 2)).raise_for_status().json()["results"]
            assert [results[str(i)]["assist"]["anchor"]["quote"] for i in range(3)] == [
                anchor["quote"] for anchor in batch
            ]

    with c:
        c.portal.call(scenario)
    assert calls == [[anchor["quote"] for anchor in anchors[:2]], [anchors[2]["quote"]]]


def _batch_fixture(tmp_path, monkeypatch, model):
    from wise_reader import reading_assist

    c, url, anchors = _batch_input(tmp_path, monkeypatch)
    calls = []

    async def fake(app, request, system, user, provider, diagnostic, **kwargs):
        calls.append(user)
        if user["task"] == "grammar-map":
            return _batch_analysis(user)
        return model({item["id"]: item for item in user["sentences"]}, _batch_analysis, **kwargs)

    monkeypatch.setattr(reading_assist, "model_json", fake)
    return c, url, anchors, calls


def test_batch_accepts_flat_range_pairs(tmp_path, monkeypatch):
    """A flat [first,last] pair used to abort every sentence in the batch."""

    def model(by_id, node, **kwargs):
        out = []
        for i in sorted(by_id):
            item = node(by_id[i])
            item["nodes"][0]["ranges"] = [0, len(by_id[i]["tokens"]) - 1]
            out.append({"id": i, "analysis": item})
        return {"results": out}

    c, url, anchors, calls = _batch_fixture(tmp_path, monkeypatch, model)
    results = c.post(url + "/grammar/batch", json={"anchors": anchors, "request_id": "flat"}).raise_for_status().json()["results"]
    for i in range(5):
        assert "assist" in results[str(i)], results[str(i)]


def test_batch_accepts_flat_target_ranges(tmp_path, monkeypatch):
    def model(by_id, node, **kwargs):
        out = []
        for i in sorted(by_id):
            item = node(by_id[i])
            item["nodes"][0]["target_ranges"] = [0, 0]
            out.append({"id": i, "analysis": item})
        return {"results": out}

    c, url, anchors, calls = _batch_fixture(tmp_path, monkeypatch, model)
    results = c.post(url + "/grammar/batch", json={"anchors": anchors, "request_id": "flat-target"}).raise_for_status().json()["results"]
    for i in range(5):
        assert "assist" in results[str(i)], results[str(i)]
        assert results[str(i)]["assist"]["payload"]["nodes"][0]["target_ranges"]


@pytest.mark.parametrize(("status", "message"), [
    (429, "服务额度或请求频率已达上限，请稍后重试"),
    (503, "上游服务返回错误（HTTP 503）：test provider failure"),
    (None, "服务响应超时，请稍后重试"),
])
def test_batch_provider_failure_is_not_retried(tmp_path, monkeypatch, status, message):
    c, url, anchors = _batch_input(tmp_path, monkeypatch)
    calls = []

    async def respond(_, request):
        calls.append(request.url.path)
        if status is None:
            raise httpx.ReadTimeout("test timeout", request=request)
        return httpx.Response(status, json={"error": {"message": "test provider failure"}})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    response = c.post(url + "/grammar/batch", json={"anchors": anchors, "request_id": "provider-failure"})
    assert calls == ["/v1/chat/completions"]
    assert response.status_code == 502
    assert response.json() == {"detail": message}


@pytest.mark.parametrize("terminal", [False, True])
def test_truncated_batch_is_bisected_and_partial_success_kept(tmp_path, monkeypatch, terminal):
    c, url, anchors = _batch_input(tmp_path, monkeypatch)
    calls = []

    async def respond(_, request):
        message = json.loads(request.content)["messages"][-1]["content"]
        sentences = json.loads(message)["sentences"]
        ids = [item["id"] for item in sentences]
        calls.append(ids)
        if len(ids) > 1 or (terminal and ids == [4]):
            content, finish_reason = '{"results": [{"id":', "length"
        else:
            content = json.dumps({"results": [{"id": ids[0], "analysis": _batch_analysis(sentences[0])}]})
            finish_reason = "stop"
        return httpx.Response(200, json={"choices": [{"message": {"content": content}, "finish_reason": finish_reason}]})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    results = c.post(url + "/grammar/batch", json={"anchors": anchors, "request_id": "bisect"}).raise_for_status().json()["results"]
    assert calls == [[0, 1, 2, 3, 4], [0, 1], [0], [1], [2, 3, 4], [2], [3, 4], [3], [4]]
    for i in range(4 if terminal else 5):
        assert "assist" in results[str(i)], results[str(i)]
    if terminal:
        assert results["4"] == {"error": "无法读取服务返回的数据，请检查接口格式和模型名称"}


def test_batch_requests_an_explicit_token_budget(tmp_path, monkeypatch):
    seen = {}

    def model(by_id, node, **kwargs):
        seen.update(kwargs)
        return {"results": [{"id": i, "analysis": node(by_id[i])} for i in sorted(by_id)]}

    c, url, anchors, calls = _batch_fixture(tmp_path, monkeypatch, model)
    c.post(url + "/grammar/batch", json={"anchors": anchors, "request_id": "budget"}).raise_for_status()
    assert seen.get("max_tokens"), "batch requests must set max_tokens"


def test_plan_skips_enumerators_and_bare_punctuation(tmp_path, monkeypatch):
    """A heading enumerator is not a sentence a model can analyse.

    "1." used to be planned as its own sentence. The batch prompt omits it, so it
    was retried alone, omitted again, and reported as a permanent failure - which
    is where the 5 failures in "35/40" came from.
    """
    c = _client(tmp_path, monkeypatch)
    _enable_ai(c)
    text = ("1. NO EVIDENCE OF A DUAL PERSONALITY IN SCRIPTURE. In the first place there is a "
            "negative consideration of considerable importance.\n\n2. A SECOND HEADING FOLLOWS. "
            "It states that the doctrine holds.")
    doc = c.post("/api/documents", json={"title": "Enumerators", "text": text}).json()
    url = f"/api/documents/{doc['id']}"
    blocks = c.get(url).json()["blocks"]
    plan = c.post(url + "/grammar/plan", json={"block_ids": [b["id"] for b in blocks]}).raise_for_status().json()
    quotes = [s["anchor"]["quote"] for s in plan["sentences"]]
    assert not [q for q in quotes if not any(ch.isalpha() for ch in q)], quotes
    # The enumerator is dropped; the heading it introduces stays analysable on
    # its own, so the reader still gets one usable entry per heading.
    assert any(q.startswith("NO EVIDENCE") for q in quotes), quotes
    assert any(q.startswith("A SECOND HEADING") for q in quotes), quotes


@pytest.mark.parametrize("projected", [False, True], ids=["grouped", "projected"])
def test_pdf_grammar_plan_skips_degenerate_spans_without_moving_anchors(projected):
    app = create_app()
    pdf = app.state.pdf
    heading = "A HEADING FOLLOWS."
    first = f"1. {heading} . The body makes"
    second = "its case."
    group = {"id": "paragraph-head", "blocks": ["head", "tail"]}
    blocks = [
        {"id": "head", "type": "paragraph", "source_page": 1, "text": first,
         "paragraph_group": group, "pdf_prose_neighbors": [2] if projected else []},
        {"id": "tail", "type": "paragraph", "source_page": 2, "text": second,
         "paragraph_group": group, "pdf_prose_neighbors": [1] if projected else []},
    ]
    # Start from retained PDF reading blocks, without requiring the PDF worker.
    prepared = pdf.engine.prepare_import("Numbered PDF heading", first + "\n\n" + second, blocks)
    version = prepared["version"]
    with pdf.store.transaction():
        doc_id = pdf.engine.persist_import(prepared)["id"]
        pdf.store.execute(
            "INSERT INTO wr_pdf_range VALUES(?,?,?,?,?,?,?,?)",
            (1, 1, 2, doc_id, "[1,2]", 2, version, 0),
        )

    plan = TestClient(app).post(f"/api/documents/{doc_id}/grammar/plan",
                                json={"block_ids": ["head", "tail"]}).raise_for_status().json()
    assert plan["total_count"] == plan["uncached_count"] == 2
    title, body = (item["anchor"] for item in plan["sentences"])
    assert (title["quote"], title["block_id"], title["start"], title["end"]) == (
        heading, "head", 3, 3 + len(heading),
    )
    assert title["version"] == body["version"] == version
    assert title["projection"] == body["projection"] == (version if projected else None)
    separator = " " if projected else "\n\n"
    assert body["quote"] == "The body makes" + separator + second
    assert [(part["block_id"], part["start"], part["end"]) for part in body["segments"]] == [
        ("head", first.index("The body"), len(first)), ("tail", 0, len(second)),
    ]
