"""Backend tests for cross-page selection skipping intermediate footnotes."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from wise_reader import reading_assist
from wise_reader.app import create_app
from wise_reader.content import Anchor, put_content
from wise_reader.reading_assist import offset_index, selected, utf16


def _footnote_doc(client: TestClient):
    p1 = "Opening page prose leads to a covenantal promise that"
    fn = "18 Inst. Bk. II, XVI, 8."
    p2 = "continues across the boundary into the next page. Another sentence ends here."
    p3 = "Unrelated following paragraph."
    raw_blocks = [
        {"id": "b1", "type": "paragraph", "text": p1, "source_page": 1, "start": 0, "end": len(p1)},
        {"id": "fn1", "type": "footnote", "pdf_role": "footnote", "text": fn, "source_page": 1, "start": 0, "end": len(fn)},
        {"id": "b2", "type": "paragraph", "text": p2, "source_page": 2, "start": 0, "end": len(p2)},
        {"id": "b3", "type": "paragraph", "text": p3, "source_page": 2, "start": 0, "end": len(p3)},
    ]
    joined = "\n\n".join(b["text"] for b in raw_blocks)
    created = client.post("/api/documents", json={"title": "Cross page footnote", "text": joined}).raise_for_status().json()
    doc_id = created["id"]
    version, blocks = put_content(client.app.state.store, doc_id, joined, raw_blocks)
    return doc_id, version, blocks


def _seg(block: dict, start_char: int, end_char: int) -> dict:
    text = block["text"]
    return {
        "block_id": block["id"],
        "start": utf16(text[:start_char]),
        "end": utf16(text[:end_char]),
        "quote": text[start_char:end_char],
    }


def _cross_anchor(version: str, first: dict, last: dict) -> dict:
    return {
        "version": version,
        **first,
        "quote": f"{first['quote']}\n\n{last['quote']}",
        "segments": [first, last],
    }


def test_translate_and_grammar_skip_intermediate_footnote(tmp_path, monkeypatch):
    monkeypatch.setenv("WR_USER_DB", str(tmp_path / "user.db"))
    monkeypatch.setenv("WR_LLM_ENABLED", "false")
    seen_prompts = []

    async def fake_model(app, request, system, user, provider, diagnostic, **kwargs):
        seen_prompts.append(user)
        if user["task"] == "selection-translation":
            return {"segments": [{"quote": user["source"], "zh": "译文跨越脚注。"}]}
        return {
            "summary": "跨页主干",
            "nodes": [{
                "id": "root",
                "parent": None,
                "label": "整句",
                "explanation": "完整跨页句子",
                "ranges": [{"first": 0, "last": len(user["tokens"]) - 1}],
            }],
        }

    monkeypatch.setattr(reading_assist, "model_json", fake_model)
    with TestClient(create_app()) as c:
        c.put(
            "/api/ai/config",
            json={"text": {"enabled": True, "base_url": "http://127.0.0.1:19999/v1", "model": "fixture", "api_key": "k"}},
        ).raise_for_status()
        doc_id, version, blocks = _footnote_doc(c)
        b1, fn1, b2, b3 = blocks
        s1 = _seg(b1, b1["text"].index("a covenantal"), len(b1["text"]))
        s2 = _seg(b2, 0, b2["text"].index("next page.") + len("next page."))
        anchor = _cross_anchor(version, s1, s2)

        tr = c.post(f"/api/documents/{doc_id}/translate-selection", json={"anchor": anchor, "request_id": "tr-1"})
        assert tr.status_code == 200, tr.text
        tr_data = tr.json()
        assert tr_data["anchor"]["quote"] == f"{s1['quote']}\n\n{s2['quote']}"
        assert fn1["text"] not in tr_data["anchor"]["quote"]
        assert [seg["block_id"] for seg in tr_data["payload"]["segments"][0]["ranges"]] == ["b1", "b2"]

        gr = c.post(f"/api/documents/{doc_id}/grammar", json={"anchor": anchor, "request_id": "gr-1"})
        assert gr.status_code == 200, gr.text
        gr_data = gr.json()
        assert fn1["text"] not in gr_data["anchor"]["quote"]
        assert "Another sentence" not in gr_data["anchor"]["quote"]
        assert gr_data["anchor"]["quote"] == (
            "Opening page prose leads to a covenantal promise that\n\n"
            "continues across the boundary into the next page."
        )

        # Skipping a real body block (b2) must still be rejected.
        bad_gap = _cross_anchor(version, _seg(b1, 0, len(b1["text"])), _seg(b3, 0, 9))
        bad_resp = c.post(f"/api/documents/{doc_id}/translate-selection", json={"anchor": bad_gap, "request_id": "tr-bad"})
        assert bad_resp.status_code == 400
        assert "连续" in bad_resp.json()["detail"]

        # Standalone footnote selection remains valid when user selects inside footnote.
        fn_seg = _seg(fn1, 0, len(fn1["text"]))
        fn_resp = c.post(
            f"/api/documents/{doc_id}/translate-selection",
            json={"anchor": {"version": version, **fn_seg}, "request_id": "tr-fn"},
        )
        assert fn_resp.status_code == 200


def test_collections_excerpt_skips_footnote_and_merges_without_swallowing_footnote(tmp_path, monkeypatch):
    monkeypatch.setenv("WR_USER_DB", str(tmp_path / "user.db"))
    with TestClient(create_app()) as c:
        doc_id, version, blocks = _footnote_doc(c)
        b1, fn1, b2, b3 = blocks

        # Save an independent footnote excerpt first.
        fn_saved = c.post(
            "/api/collections",
            json={"doc_id": doc_id, "kind": "excerpt", "anchor": {"version": version, **_seg(fn1, 0, len(fn1["text"]))}},
        ).raise_for_status().json()

        # Save a body excerpt spanning across the footnote.
        first_body = _cross_anchor(
            version,
            _seg(b1, b1["text"].index("promise"), len(b1["text"])),
            _seg(b2, 0, b2["text"].index("boundary") + len("boundary")),
        )
        saved_body = c.post(
            "/api/collections",
            json={"doc_id": doc_id, "kind": "excerpt", "anchor": first_body},
        ).raise_for_status().json()
        assert saved_body["merged_ids"] == []
        assert fn1["text"] not in saved_body["item"]["quote"]

        # Merge a second overlapping body excerpt on b2 -> union must skip fn1 and NOT delete fn_saved.
        overlap_b2 = {"version": version, **_seg(b2, b2["text"].index("across"), len(b2["text"]))}
        merged = c.post(
            "/api/collections",
            json={"doc_id": doc_id, "kind": "excerpt", "anchor": overlap_b2},
        ).raise_for_status().json()
        assert fn_saved["item"]["id"] not in merged["merged_ids"]
        assert fn1["text"] not in merged["item"]["quote"]
        assert [seg["block_id"] for seg in merged["item"]["anchor"]["segments"]] == ["b1", "b2"]

        items = c.get("/api/collections").raise_for_status().json()["items"]
        active_ids = {item["id"] for item in items}
        assert fn_saved["item"]["id"] in active_ids

        # Skipping a real body block (b2) in collections still fails with 400.
        bad_gap = _cross_anchor(version, _seg(b1, 0, len(b1["text"])), _seg(b3, 0, 9))
        bad_resp = c.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt", "anchor": bad_gap})
        assert bad_resp.status_code == 400
        assert "连续" in bad_resp.json()["detail"]
