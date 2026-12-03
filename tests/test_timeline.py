from fastapi.testclient import TestClient

from wise_reader.app import create_app
from wise_reader.content import add_book, add_chapter, put_content
from wise_reader.plugins.timeline_facts import EvidenceIn, facts, verify
from wise_reader.reading_assist import utf16


def source(block, quote):
    return {"block": block, "quote": quote}


def test_verification_is_unique_and_confined_to_sent_utf16_range():
    blocks = {"b": {"offset": 12, "text": "😀 Ada met Ada today."}}
    lookup = lambda block, quote: verify([EvidenceIn(**source(block, quote))], blocks, 42, "v")
    assert lookup("b", "Ada") == []
    assert lookup("b", "future") == []
    assert lookup("future-block", "today") == []
    assert lookup("b", "met Ada") == [
        {"doc_id": 42, "version": "v", "block_id": "b", "start": 19, "end": 26, "quote": "met Ada"},
    ]


def test_aliases_require_verified_evidence_of_both_names_and_keep_namesakes_distinct():
    text = "Abram is now called Abraham. Jacob, son of Isaac, travels. Jacob, father of Joseph, waits."
    block = {"id": "b", "offset": 0, "text": text}
    rename = [source("b", "Abram is now called Abraham.")]
    raw = dict(events=[], relationships=[], people=[
        dict(id="old", name="Abram", evidence=rename),
        dict(id="new", name="Abraham", evidence=rename),
        dict(id="son", name="Jacob", qualifier="son of Isaac", evidence=[source("b", "Jacob, son of Isaac")]),
        dict(id="dad", name="Jacob", qualifier="father of Joseph", evidence=[source("b", "Jacob, father of Joseph")]),
    ], aliases=[
        dict(people=["old", "new"], evidence=rename),
        dict(people=["son", "dad"], evidence=[source("b", "Jacob, father of Joseph")]),
        dict(people=["new", "son"], evidence=rename),
    ])
    result = facts(raw, [block], 1, "v")
    assert len(result["aliases"]) == 1
    assert len({p["id"] for p in result["people"] if p["name"] == "Jacob"}) == 2


def test_cache_reuse_disclosure_invalidation_and_latest_evidence_cutoff(monkeypatch):
    calls = []

    async def fake_model(app, request, system, user, p, **kwargs):
        calls.append(user)
        blocks = {b["text"]: b["id"] for b in user["blocks"]}
        first, second = "Alice arrived safely.", "The ending surprised Bob."
        events = []
        if first in blocks:
            events.append(dict(title="Arrived", summary="First", people=[], evidence=[source(blocks[first], first)]))
        if first in blocks and second in blocks:
            events.append(dict(title="Future outcome", summary="Secret", people=[],
                               evidence=[source(blocks[first], first), source(blocks[second], second)]))
        return dict(people=[], events=events, relationships=[], aliases=[])

    monkeypatch.setattr("wise_reader.plugins.timeline.model_json", fake_model)
    with TestClient(create_app()) as client:
        store = client.app.state.store
        store.set_plugin_enabled("timeline", True)
        monkeypatch.setattr(client.app.state.ai, "snapshot",
                            lambda _: {"enabled": True, "api_key": "fixture", "model": "test", "base_url": "http://fixture"})
        doc = client.post("/api/documents", json={
            "title": "One", "text": "Alice arrived safely.\n\nThe ending surprised Bob.\n\nUnsent ending.",
        }).json()
        book = add_book(store, "Test Story", source="epub")
        add_chapter(store, book, 0, "One", doc["id"])
        path = f"/api/documents/{doc['id']}/timeline"
        position = dict(version=doc["version"], block_id=doc["blocks"][1]["id"],
                        start=utf16("The ending surprised Bob."))
        preview = client.post(path + "/preview", json=position).json()
        assert preview["chapters"] == ["One"]
        assert not calls
        body = dict(position=position, request_id="explicit", authorization=preview["authorization"])
        response = client.post(path + "/generate", json=body)
        assert response.json() == {"ok": True, "cached": False}
        assert "Unsent" not in str(calls)
        assert client.post(path + "/generate", json=body).json() == {"ok": True, "cached": True}
        assert len(calls) == 1
        earlier = dict(position, block_id=doc["blocks"][0]["id"], start=utf16("Alice arrived safely."))
        result = client.post(path + "/view", json=earlier).json()
        assert [event["title"] for event in result["events"]] == ["Arrived"]
        assert "Secret" not in str(result)
        assert len(client.post(path + "/view", json=position).json()["events"]) == 2
        version, blocks = put_content(store, doc["id"], "Updated version entirely.")
        assert client.post(path + "/view", json=position).status_code == 409
        updated = dict(version=version, block_id=blocks[0]["id"], start=5)
        assert client.post(path + "/view", json=updated).json()["events"] == []
        assert client.post(path + "/generate", json=dict(body, position=updated)).status_code == 409
