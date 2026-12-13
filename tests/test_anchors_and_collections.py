"""Behavioral pins for UTF-16 <-> Python source anchors and /api/collections contracts."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from wise_reader import curated_terms
from wise_reader.app import create_app
from wise_reader.assist_context_generation import plan
from wise_reader.content import Anchor, get_content
from wise_reader.reading_assist import ContextIn, context_plan, offset_index, selected, source_ranges, utf16


def _anchor(doc: dict, block_idx: int, start_char: int, end_char: int, **extra) -> dict:
    block = doc["blocks"][block_idx]
    text = block["text"]
    return {
        "version": doc["version"],
        "block_id": block["id"],
        "start": utf16(text[:start_char]),
        "end": utf16(text[:end_char]),
        "quote": text[start_char:end_char],
        **extra,
    }


def test_utf16_anchor_offsets_and_surrogate_pair_guards():
    with TestClient(create_app()) as c:
        created = c.post(
            "/api/documents",
            json={
                "title": "Emoji Anchors",
                "text": "Alpha 😀 beta gamma.\n\nSecond paragraph.\n\nThird paragraph.",
            },
        ).json()
        doc_id = created["id"]
        blocks = created["blocks"]
        version = created["version"]

        assert utf16("Alpha 😀 ") == 9
        assert offset_index("Alpha 😀 beta", 9) == 8

        ctx = SimpleNamespace(store=c.app.state.store)
        _, stored_blocks = get_content(ctx.store, ctx.store.get_document(doc_id))
        assert [b["id"] for b in stored_blocks] == [b["id"] for b in blocks]

        _, single, single_src = selected(
            ctx, doc_id, Anchor.model_validate(_anchor(created, 0, 8, 12))
        )
        assert single_src == "beta"
        assert (single.start, single.end) == (9, 13)

        # Surrogate pair spans UTF-16 units 6..8; offset 7 splits the emoji.
        with pytest.raises(HTTPException) as split_err:
            selected(ctx, doc_id, Anchor.model_validate({"version": version, "block_id": blocks[0]["id"], "start": 7, "end": 9}))
        assert split_err.value.status_code == 400

        p0 = _anchor(created, 0, 8, len(blocks[0]["text"]))
        p1 = _anchor(created, 1, 0, 6)
        cross = Anchor.model_validate({**p0, "quote": p0["quote"] + "\n\n" + p1["quote"], "segments": [p0, p1]})
        _, resolved_cross, cross_src = selected(ctx, doc_id, cross)
        assert cross_src == "beta gamma.\n\nSecond"
        mapped = source_ranges(resolved_cross, 5, len(cross_src))
        assert [m["quote"] for m in mapped] == ["gamma.", "Second"]
        assert mapped[1]["start"] == 0 and mapped[1]["end"] == 6

        # Skipping middle block or forging quote/version must fail explicitly.
        discontinuous = {**p0, "quote": p0["quote"] + "\n\nThird", "segments": [p0, _anchor(created, 2, 0, 5)]}
        with pytest.raises(HTTPException) as gap_err:
            selected(ctx, doc_id, Anchor.model_validate(discontinuous))
        assert gap_err.value.status_code == 400

        forged = _anchor(created, 0, 8, 12, quote="forged")
        with pytest.raises(HTTPException) as quote_err:
            selected(ctx, doc_id, Anchor.model_validate(forged))
        assert quote_err.value.status_code == 409

        stale = _anchor(created, 0, 8, 12, version="stale-version")
        with pytest.raises(HTTPException) as ver_err:
            selected(ctx, doc_id, Anchor.model_validate(stale))
        assert ver_err.value.status_code == 409


@pytest.mark.parametrize("block_idx, word", [(0, "Anthropology"), (1, "gracious"), (2, "effective")])
def test_grammar_and_context_share_cross_block_sentence(block_idx, word):
    blocks = [
        "An earlier sentence. Anthropology",
        "already directs attention to the gracious provision of God for a covenant of friendship with man,",
        "which provides for a life of blessed communion with God; but it is a covenant which is effective only in and through Christ. 🐕 A new sentence.",
    ]
    expected = ["Anthropology", blocks[1], blocks[2].split(" 🐕 ")[0]]
    with TestClient(create_app()) as c:
        doc = c.post("/api/documents", json={"title": "Cross-block sentence", "text": "\n\n".join(blocks)}).json()
        ctx = SimpleNamespace(store=c.app.state.store)
        start = blocks[block_idx].index(word)
        anchor = Anchor.model_validate(_anchor(doc, block_idx, start, start + len(word)))
        _, expanded, grammar_source = selected(ctx, doc["id"], anchor, sentence=True)
        target, source, context, _ = context_plan(ctx, doc["id"], ContextIn(anchor=anchor))
        assert grammar_source == "\n\n".join(expected)
        assert [entry["quote"] for entry in source_ranges(expanded, 0, len(grammar_source))] == expected
        assert target.quote == source == word
        prompt = plan(source, context, target)
        unit, = prompt["focus_sources"]
        marker, = unit["markers"]
        assert marker["selected_source"] == word
        assert unit["marked_text"].replace(marker["open"], "").replace(marker["close"], "").strip() == grammar_source
        assert all(entry["text"].strip() in {"An earlier sentence.", "🐕 A new sentence."}
                   for entry in prompt["context_sources"])


def test_cross_block_grammar_preserves_utf16_and_stops_at_sentence_end():
    blocks = ["Last one. 🐕 Her reference, Gen.", "3:15, was clear.", "Do not include this."]
    with TestClient(create_app()) as c:
        doc = c.post("/api/documents", json={"title": "Bible reference", "text": "\n\n".join(blocks)}).json()
        ctx = SimpleNamespace(store=c.app.state.store)
        start = blocks[0].index("reference")
        anchor = Anchor.model_validate(_anchor(doc, 0, start, start + len("reference")))
        _, expanded, source = selected(ctx, doc["id"], anchor, sentence=True)
        assert source == "🐕 Her reference, Gen.\n\n3:15, was clear."
        first, second = source_ranges(expanded, source.index("reference"), len(source))
        assert (first["start"], first["end"], first["quote"]) == (utf16(blocks[0][:start]), utf16(blocks[0]), "reference, Gen.")
        assert (second["start"], second["end"], second["quote"]) == (0, len(blocks[1]), blocks[1])
        target, word, context, _ = context_plan(ctx, doc["id"], ContextIn(anchor=anchor))
        assert [r["text"] for r in context["ranges"]] == blocks[:2]
        assert plan(word, context, target)["focus_sources"][0]["markers"][0]["selected_source"] == "reference"


def test_cross_block_sentence_respects_existing_source_limits():
    text = "Start here\n\n" + "then continue " * 700 + "to the end."
    with TestClient(create_app()) as c:
        doc = c.post("/api/documents", json={"title": "Long sentence", "text": text}).json()
        ctx = SimpleNamespace(store=c.app.state.store)
        anchor = Anchor.model_validate(_anchor(doc, 0, 0, 5))
        with pytest.raises(HTTPException) as too_long:
            selected(ctx, doc["id"], anchor, sentence=True)
        assert too_long.value.status_code == 400
        target, word, context, _ = context_plan(ctx, doc["id"], ContextIn(anchor=anchor))
        assert context["utf16_length"] <= context["limit_utf16"]
        assert context["truncated"] is True
        assert plan(word, context, target)["focus_sources"][0]["markers"][0]["selected_source"] == "Start"


def test_collections_save_idempotency_merge_and_undo():
    with TestClient(create_app()) as c:
        doc = c.post(
            "/api/documents",
            json={"title": "Collections", "text": "Alpha 😀 beta gamma delta epsilon.\n\nSecond paragraph."},
        ).json()
        doc_id = doc["id"]

        first = c.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt", "anchor": _anchor(doc, 0, 0, 5)})
        assert first.status_code == 200
        first_body = first.json()

        dup = c.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt", "anchor": _anchor(doc, 0, 0, 5)}).json()
        assert dup["item"]["id"] == first_body["item"]["id"]
        assert dup["undo_token"] is None

        assert c.post("/api/collections", json={"doc_id": doc_id, "kind": "word", "anchor": _anchor(doc, 0, 0, 5, quote="bad")}).status_code == 409
        bad_surrogate = _anchor(doc, 0, 0, 5)
        bad_surrogate.pop("quote")
        bad_surrogate["start"], bad_surrogate["end"] = 6, 7
        assert c.post("/api/collections", json={"doc_id": doc_id, "kind": "word", "anchor": bad_surrogate}).status_code == 400
        assert c.post("/api/collections", json={"doc_id": doc_id, "kind": "word", "anchor": _anchor(doc, 0, 0, 5, version="old")}).status_code == 409

        second = c.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt", "anchor": _anchor(doc, 0, 8, 12)}).json()
        union = c.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt", "anchor": _anchor(doc, 0, 3, 10)}).json()
        assert union["item"]["quote"] == doc["blocks"][0]["text"][:12]
        assert second["item"]["id"] in union["merged_ids"]

        restored = c.post("/api/collections/undo", json={"token": union["undo_token"]})
        assert restored.status_code == 200
        assert len(restored.json()["items"]) == 2
        assert c.post("/api/collections/undo", json={"token": union["undo_token"]}).status_code == 409


def test_collections_cross_paragraph_and_discontinuous_rejection():
    with TestClient(create_app()) as c:
        doc = c.post(
            "/api/documents",
            json={"title": "Multi", "text": "First paragraph end.\n\nSecond paragraph.\n\nThird paragraph."},
        ).json()
        doc_id = doc["id"]

        p0 = _anchor(doc, 0, 16, len(doc["blocks"][0]["text"]))
        p1 = _anchor(doc, 1, 0, 6)
        cross = {**p0, "quote": p0["quote"] + "\n\n" + p1["quote"], "segments": [p0, p1]}
        ok = c.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt", "anchor": cross})
        assert ok.status_code == 200
        assert ok.json()["item"]["quote"] == "end.\n\nSecond"

        invalid = {**cross, "segments": [p0, _anchor(doc, 2, 0, 5)]}
        assert c.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt", "anchor": invalid}).status_code == 400


def test_collections_word_feedback_and_document_delete_preserves_records():
    with TestClient(create_app()) as c:
        doc = c.post(
            "/api/documents",
            json={"title": "Retained", "text": "Alpha beta gamma."},
        ).json()
        doc_id = doc["id"]

        saved = c.post("/api/collections", json={"doc_id": doc_id, "kind": "word", "anchor": _anchor(doc, 0, 0, 5)}).json()
        fb1 = c.post(
            "/api/collections/feedback",
            json={"doc_id": doc_id, "anchor": _anchor(doc, 0, 0, 5), "retained": True, "note": "first letter"},
        ).json()
        fb2 = c.post(
            "/api/collections/feedback",
            json={"doc_id": doc_id, "anchor": _anchor(doc, 0, 0, 5), "understood": True},
        ).json()
        assert fb2["state"]["retained"] is True
        assert fb2["state"]["understood"] is True

        c.post("/api/collections/undo", json={"token": fb2["undo_token"]})
        fb_state = c.get(f"/api/collections/state/{doc_id}").json()["feedback"]
        assert len(fb_state) == 1 and fb_state[0]["understood"] is None and fb_state[0]["retained"] is True
        assert fb1["state"]["id"] == fb_state[0]["id"]

        assert c.delete(f"/api/documents/{doc_id}").status_code == 200
        collections = c.get("/api/collections").json()["items"]
        assert len(collections) == 1 and collections[0]["id"] == saved["item"]["id"]
        src = c.get(f"/api/collections/{saved['item']['id']}/source").json()
        assert src["available"] is False
        assert src["quote"] == "Alpha"


def test_latin_terms_override_preferences_without_using_english_gloss_budget(monkeypatch):
    with TestClient(create_app()) as c:
        assert c.patch("/api/profile", json={"density": 15, "vocab_size": 1000,
                                             "repeat": False, "l1_enabled": False}).is_success
        text = ("😀 Communicatio idiomatum and communicationis (idiomatum) meet ubiquitous serendipity. "
                "The communicatio idiomatum stands alone.\n\n"
                "This is communicatio. Idiomatum starts another sentence.\n\n"
                "The word communicatio\n\nidiomatum starts another block. "
                "Here is communicatio 2 idiomatum. Here is energeia, also energeia.")
        doc = c.post("/api/documents", json={"title": "Latin glosses", "text": text}).json()
        doc_url = f"/api/documents/{doc['id']}"
        first = doc["blocks"][0]["text"]
        retained = _anchor(doc, 0, first.index("Communicatio"), first.index("meet") - 1)
        assert c.post("/api/collections/usage-feedback", json={
            "doc_id": doc["id"], "anchor": retained, "action": "need",
            "scope_id": "pending", "note": "retained overlap",
        }).is_success
        assert c.post("/api/feedback", json={"target": "phrase:communicatio idiomatum",
                                             "verdict": "known"}).is_success

        def fragments(density):
            response = c.get(doc_url, params={"compact": True, "density": density})
            assert response.is_success
            return [f for block in response.json()["blocks"] for f in block["fragments"]
                    if f["type"] == "anno"]

        assert [(f["text"], f["note"], f["source"], f["forced"]) for f in fragments(0)] == [
            ("Communicatio idiomatum", "属性相通", "curated-term", True),
            ("communicationis (idiomatum", "属性相通", "curated-term", True),
            ("communicatio idiomatum", "属性相通", "curated-term", True),
            ("energeia", "作用、运作", "curated-term", True),
            ("energeia", "作用、运作", "curated-term", True),
        ]
        assert any(f["text"] == "ubiquitous" and f["source"] == "dictionary" for f in fragments(15))
        monkeypatch.setattr(curated_terms, "GLOSSES", {})
        assert not any(f["source"] == "curated-term" for f in fragments(15))


def test_passio_magna_and_curated_greek_latin_terms_prevent_dictionary_misglosses():
    from wise_reader.tokenize import parse

    with TestClient(create_app()) as c:
        assert c.patch("/api/profile", json={"density": 15, "vocab_size": 1000,
                                             "repeat": True, "l1_enabled": False}).is_success
        text = (
            "The suffering that began in the incarnation finally reached its climax in the passio magna at the end of His life. "
            "In Christology we study incarnatio, exinanitio, and kenosis alongside charis and hamartia. "
            "Other terms include ekklesia, metanoia, pneuma, baptizo, diatheke, psuche, pistis, soma, morphe, "
            "ousia, diakonia, dikaiosune, sarx, aletheia, and palingenesia. "
            "Latin expressions include praepositiones distinctionales, communio sanctorum, ex opere operato, "
            "opera ad extra, opera ad intra, "
            "limbus patrum, pactum salutis, pactum, vocatio, regeneratio, poenitentia, justificatio, "
            "foedus, testamentum, and consummatione saeculi. "
            "Inflections: pisteos, pistei, pistin, sarkos, hamartias, logou, pneumatos."
        )
        doc = c.post("/api/documents", json={"title": "Christology", "text": text}).json()
        annos = [f for b in doc["blocks"] for f in b["fragments"] if f["type"] == "anno"]
        by_text = {(f["text"], f["kind"]): f for f in annos}

        # Single-point acceptance: passio magna as one phrase, no inline_styles required, no inner magna mis-gloss.
        assert by_text[("passio magna", "phrase")]["note"] == "大受苦 / 受难的极致"
        assert by_text[("passio magna", "phrase")]["source"] == "curated-term"
        assert not any(f["text"].lower() == "magna" for f in annos)
        assert not any("麦格纳" in f["note"] for f in annos)
        assert not any(f["text"].lower() == "incarnation" and f["source"] == "curated-term" for f in annos)

        # Mis-glossed terms get curated theological glosses instead of misleading ECDICT entries.
        assert by_text[("kenosis", "word")]["note"] == "虚己 / 倒空"
        assert not any("排泄" in f["note"] for f in annos)
        assert by_text[("charis", "word")]["note"] == "恩典"
        assert not any("沙里河" in f["note"] for f in annos)
        assert by_text[("hamartia", "word")]["note"] == "罪"
        assert not any("悲剧性的弱点" in f["note"] for f in annos)

        # Key Latin & Greek terms and inflections.
        for term, kind in [
            ("incarnatio", "word"),
            ("exinanitio", "word"),
            ("ekklesia", "word"),
            ("metanoia", "word"),
            ("pneuma", "word"),
            ("baptizo", "word"),
            ("diatheke", "word"),
            ("psuche", "word"),
            ("pistis", "word"),
            ("soma", "word"),
            ("morphe", "word"),
            ("ousia", "word"),
            ("diakonia", "word"),
            ("dikaiosune", "word"),
            ("sarx", "word"),
            ("aletheia", "word"),
            ("palingenesia", "word"),
            ("praepositiones distinctionales", "phrase"),
            ("communio sanctorum", "phrase"),
            ("ex opere operato", "phrase"),
            ("opera ad extra", "phrase"),
            ("opera ad intra", "phrase"),
            ("limbus patrum", "phrase"),
            ("pactum salutis", "phrase"),
            ("pactum", "word"),
            ("vocatio", "word"),
            ("regeneratio", "word"),
            ("poenitentia", "word"),
            ("justificatio", "word"),
            ("foedus", "word"),
            ("testamentum", "word"),
            ("consummatione saeculi", "phrase"),
            ("pisteos", "word"),
            ("pistei", "word"),
            ("pistin", "word"),
            ("sarkos", "word"),
            ("hamartias", "word"),
            ("logou", "word"),
            ("pneumatos", "word"),
        ]:
            assert (term, kind) in by_text, f"missing curated term: {term}"
            assert by_text[(term, kind)]["source"] == "curated-term"

    # Blocks with inline_styles=None: roman passio magna, capitalized Logos, and
    # sheol/hades/parousia match, while lowercase non-italic "company logos" does not.
    plain = "The climax in the passio magna, the Logos, and company logos, sheol, hades, parousia."
    parsed = parse(plain)
    no_styles = curated_terms.annotations(
        parsed, [{"start": 0, "end": len(plain), "inline_styles": None}], []
    )
    assert [(a.surface, a.note) for a in no_styles] == [
        ("passio magna", "大受苦 / 受难的极致"),
        ("Logos", "道 / 圣言"),
        ("sheol", "阴间 / 冥府"),
        ("hades", "阴间 / 冥府"),
        ("parousia", "再临 / 降临"),
    ]

    # Lowercase logos matches once italicized.
    lower_logos = plain.index("company logos") + len("company ")
    with_styles = curated_terms.annotations(
        parsed,
        [{"start": 0, "end": len(plain), "inline_styles": [{"kind": "italic", "start": lower_logos, "end": lower_logos + 5}]}],
        [],
    )
    assert {(a.surface, a.note) for a in with_styles} == {
        ("passio magna", "大受苦 / 受难的极致"),
        ("Logos", "道 / 圣言"),
        ("logos", "道 / 圣言"),
        ("sheol", "阴间 / 冥府"),
        ("hades", "阴间 / 冥府"),
        ("parousia", "再临 / 降临"),
    }
    assert len(with_styles) == 6

    # Hyphenated theological compounds match without splitting global tokenizer offsets.
    compounds = "Compare Sheol-Hades, Ruach-pneuma, and nephesh-psuche against well-known non-logos."
    comp_parsed = parse(compounds)
    comp_annos = curated_terms.annotations(
        comp_parsed, [{"start": 0, "end": len(compounds), "inline_styles": None}], []
    )
    assert [(a.surface, a.note, a.lemma) for a in comp_annos] == [
        ("Sheol-Hades", "阴间 / 冥府", "sheol-hades"),
        ("Ruach-pneuma", "灵 / 气息；灵 / 圣灵", "ruach-pneuma"),
        ("nephesh-psuche", "魂 / 生命", "nephesh-psuche"),
    ]

    # Doc 85 status generis/modi and high-frequency terms prevent L0 mis-glosses.
    with TestClient(create_app()) as c:
        assert c.patch("/api/profile", json={"density": 15, "vocab_size": 1000,
                                             "repeat": True, "l1_enabled": False}).is_success
        theology = (
            "Kuyper distinguishes between the status generis and the status modi. "
            "We also study fides formata, fides informis, fides caritate formata, "
            "communio fidelium, mater fidelium, pisteuein, "
            "bona fide, regnum gratiae, fiducia, credo, providentia, "
            "theos, metanoeo, bapto, hagios, mesites, presbuteroi, nous, eudokia, "
            "Yahweh, Elohim, Adonai, qahal, berith, and edhah."
        )
        doc = c.post("/api/documents", json={"title": "Theology Terms", "text": theology}).json()
        annos = [f for b in doc["blocks"] for f in b["fragments"] if f["type"] == "anno"]
        by_text = {(f["text"], f["kind"]): f for f in annos}
        assert not any("模块化光学数字接口" in f["note"] for f in annos)
        assert not any("国际棋联" in f["note"] for f in annos)
        assert not any("理论上的" in f["note"] for f in annos)
        for term, kind in [
            ("status generis", "phrase"),
            ("status modi", "phrase"),
            ("fides formata", "phrase"),
            ("fides informis", "phrase"),
            ("fides caritate formata", "phrase"),
            ("communio fidelium", "phrase"),
            ("mater fidelium", "phrase"),
            ("pisteuein", "word"),
            ("bona fide", "phrase"),
            ("regnum gratiae", "phrase"),
            ("fiducia", "word"),
            ("credo", "word"),
            ("providentia", "word"),
            ("theos", "word"),
            ("metanoeo", "word"),
            ("bapto", "word"),
            ("hagios", "word"),
            ("mesites", "word"),
            ("presbuteroi", "word"),
            ("nous", "word"),
            ("eudokia", "word"),
            ("Yahweh", "word"),
            ("Elohim", "word"),
            ("Adonai", "word"),
            ("qahal", "word"),
            ("berith", "word"),
            ("edhah", "word"),
        ]:
            assert (term, kind) in by_text, f"missing curated term: {term}"
            assert by_text[(term, kind)]["source"] == "curated-term"

    # Bibliography / citation lines (e.g. "Barth, Credo, pp. 62-94") must not be glossed.
    bib = "LITERATURE: Bavinck, Geref Dogm. III, pp. 455-469; Barth, Credo, pp. 62-94; Brunner, pp. 303-376."
    bib_parsed = parse(bib)
    assert curated_terms.annotations(
        bib_parsed, [{"start": 0, "end": len(bib), "inline_styles": [{"start": bib.index("Credo"), "end": bib.index("Credo") + 5, "kind": "italic"}]}], []
    ) == []
    single_cite = "See Barth, Credo, p. 62 for this discussion of Christ."
    assert curated_terms.annotations(
        parse(single_cite), [{"start": 0, "end": len(single_cite), "inline_styles": None}], []
    ) == []

    # Non-theological prose (mythology / business) does not trigger context-gated loanwords.
    secular = "Orpheus descended into Hades with common nous, while company logos and a corporate credo define the brand."
    assert curated_terms.annotations(
        parse(secular), [{"start": 0, "end": len(secular), "inline_styles": None}], []
    ) == []

    # Etymological Greek roots (#169): short forms require both italic evidence
    # and theological document context, so ordinary prose is never mis-glossed.
    roots = "In ecclesiology, ekklesia is explained through ek and kaleo as the called-out assembly."
    root_styles = [
        {"kind": "italic", "start": roots.index("ek and"), "end": roots.index("ek and") + 2},
        {"kind": "italic", "start": roots.index("kaleo"), "end": roots.index("kaleo") + 5},
    ]
    root_annos = curated_terms.annotations(
        parse(roots), [{"start": 0, "end": len(roots), "inline_styles": root_styles}], []
    )
    assert {(a.surface, a.note) for a in root_annos if a.surface in {"ek", "kaleo"}} == {
        ("ek", "出 / 从……而出"),
        ("kaleo", "呼召"),
    }
    roman_root_annos = curated_terms.annotations(
        parse(roots), [{"start": 0, "end": len(roots), "inline_styles": None}], []
    )
    assert not any(a.surface in {"ek", "kaleo"} for a in roman_root_annos)
    secular_roots = "The romanized tokens ek and kaleo appear in this otherwise ordinary note."
    secular_root_styles = [
        {"kind": "italic", "start": secular_roots.index("ek and"), "end": secular_roots.index("ek and") + 2},
        {"kind": "italic", "start": secular_roots.index("kaleo"), "end": secular_roots.index("kaleo") + 5},
    ]
    assert curated_terms.annotations(
        parse(secular_roots), [{"start": 0, "end": len(secular_roots), "inline_styles": secular_root_styles}], []
    ) == []

    # Exact Berkhof p381 sentence (#163): opera ad extra covered by italic span; standalone opera untouched.
    berkhof = (
        "And if the resurrection of Christ can be called a work of God, then it follows that the Holy Spirit "
        "was also operative in it, for all the opera ad extra are works of the triune God, distinct from opera ad intra and opera."
    )
    start = berkhof.index("opera ad extra")
    end = start + len("opera ad extra")
    berkhof_parsed = parse(berkhof)
    berkhof_annos = curated_terms.annotations(
        berkhof_parsed,
        [{"start": 0, "end": len(berkhof), "inline_styles": [{"start": start, "end": end, "kind": "italic"}]}],
        [],
    )
    assert [(a.surface, a.note, berkhof_parsed.tokens[a.first_token].start, berkhof_parsed.tokens[a.last_token].end)
            for a in berkhof_annos] == [
        ("opera ad extra", "向外的作为 / 对受造界的工作", start, end),
        ("opera ad intra", "向内的作为 / 三一神内在的工作", berkhof.index("opera ad intra"),
         berkhof.index("opera ad intra") + len("opera ad intra")),
    ]

    # Comparative abbreviations (comp., cp.) get citation gloss only when introducing a reference (#166).
    cite_text = "Deut. 4:10; 18:16, comp. 5:22,23; cp. Rom. 8:28, not a comp ticket or bare comp."
    cite_parsed = parse(cite_text)
    cite_annos = curated_terms.annotations(
        cite_parsed, [{"start": 0, "end": len(cite_text), "inline_styles": None}], []
    )
    assert [(a.surface, a.note, cite_parsed.tokens[a.first_token].start) for a in cite_annos] == [
        ("comp", "参见 / 比较（compare 缩写）", cite_text.index("comp.")),
        ("cp", "参见 / 比较（compare 缩写）", cite_text.index("cp.")),
    ]

    # Exact Berkhof p642 sentence (#176): multi-word Latin term coetus fidelium with italic span.
    p642 = (
        "In this system the coetus fidelium or community of believers "
        "has absolutely no share in the government of the Church."
    )
    p642_start = p642.index("coetus fidelium")
    p642_end = p642_start + len("coetus fidelium")
    p642_parsed = parse(p642)
    p642_annos = curated_terms.annotations(
        p642_parsed,
        [{"start": 0, "end": len(p642), "inline_styles": [{"start": p642_start, "end": p642_end, "kind": "italic"}]}],
        [],
    )
    assert [(a.surface, a.note, a.kind.value, a.lemma,
             p642_parsed.tokens[a.first_token].start, p642_parsed.tokens[a.last_token].end)
            for a in p642_annos] == [
        ("coetus fidelium", "信徒的聚会 / 群体", "phrase", "coetus fidelium", p642_start, p642_end),
    ]
    # Exact Berkhof p644 sentence (#177): multi-word Latin term jus divinum with italic span.
    p644 = (
        "They do not claim a jus divinum for the details, "
        "but only for the general fundamental principles of church government."
    )
    p644_start = p644.index("jus divinum")
    p644_end = p644_start + len("jus divinum")
    p644_parsed = parse(p644)
    p644_annos = curated_terms.annotations(
        p644_parsed,
        [{"start": 0, "end": len(p644), "inline_styles": [{"start": p644_start, "end": p644_end, "kind": "italic"}]}],
        [],
    )
    assert [(a.surface, a.note, a.kind.value, a.lemma,
             p644_parsed.tokens[a.first_token].start, p644_parsed.tokens[a.last_token].end)
            for a in p644_annos] == [
        ("jus divinum", "神圣权柄 / 神授之权", "phrase", "jus divinum", p644_start, p644_end),
    ]
    assert curated_terms.annotations(
        parse("The roast beef was served au jus on the side."),
        [{"start": 0, "end": 44, "inline_styles": None}],
        [],
    ) == []

    # Ecclesiology chapter 12 terms (#191): acceptance block (p649) + remaining 6 terms (p647/650/651).
    p649 = (
        "The officers of the church are called episkopoi, while hoi neoteroi served alongside "
        "proistamenoi, kuberneseis, hegoumenoi, and poimenes in the congregation."
    )
    p649_terms = ["episkopoi", "hoi neoteroi", "proistamenoi", "kuberneseis", "hegoumenoi", "poimenes"]
    p649_styles = [
        {"start": p649.index(t), "end": p649.index(t) + len(t), "kind": "italic"}
        for t in p649_terms
    ]
    p649_parsed = parse(p649)
    p649_annos = curated_terms.annotations(
        p649_parsed, [{"start": 0, "end": len(p649), "inline_styles": p649_styles}], []
    )
    assert [a.surface for a in sorted(p649_annos, key=lambda a: a.first_token)] == p649_terms
    assert all(a.source == curated_terms.SOURCE and a.note for a in p649_annos)
    hoi_anno = next(a for a in p649_annos if a.surface == "hoi neoteroi")
    assert hoi_anno.kind.value == "phrase"

    p647_651 = (
        "This power exists actu primo before it is exercised actu secundo, and involves "
        "didaskalia, aggeloi, diakonoi, and the early agapae."
    )
    p647_terms = ["actu primo", "actu secundo", "didaskalia", "aggeloi", "diakonoi", "agapae"]
    p647_styles = [
        {"start": p647_651.index(t), "end": p647_651.index(t) + len(t), "kind": "italic"}
        for t in p647_terms
    ]
    p647_parsed = parse(p647_651)
    p647_annos = curated_terms.annotations(
        p647_parsed, [{"start": 0, "end": len(p647_651), "inline_styles": p647_styles}], []
    )
    assert [(a.surface, a.kind.value) for a in sorted(p647_annos, key=lambda a: a.first_token)] == [
        ("actu primo", "phrase"),
        ("actu secundo", "phrase"),
        ("didaskalia", "word"),
        ("aggeloi", "word"),
        ("diakonoi", "word"),
        ("agapae", "word"),
    ]
    assert all(a.source == curated_terms.SOURCE and a.note for a in p647_annos)
