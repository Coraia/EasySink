import asyncio
import hashlib
import os
import signal
import subprocess
import sys
import time
from threading import Event

import pytest
from fastapi.testclient import TestClient

from pdf_prose_fixture import AFTER, BEFORE, pdf_fixture
from wise_reader.app import create_app
from wise_reader.page_translation import BlockRef, align_batch, source_units
from wise_reader.pdf.prose import PDFProse, Paragraph, SourceBlock
from wise_reader.pdf.representation import build_representation
from wise_reader.pdf.text_normalization import normalize_block, reading_position, verified_mapping, whitespace_anchor
from wise_reader.pdf_lab.adapters.digital_layout import glyph_lines
from wise_reader.pdf_lab.worker import LocalWorkers, stop_process_group, worker_python
from wise_reader.reading_assist import projected_anchor, source_ranges


def digital_block(*lines, gap=3):
    glyphs = []
    for row, line in enumerate(lines):
        x, y = 72, 100 + row * 15
        for letter in line:
            if letter == " ":
                x += gap
                continue
            glyphs.append({"text": letter, "bbox": [x, y, x + 4, y + 10]})
            x += 4
    return {
        "id": "source",
        "type": "paragraph",
        "text": " ".join(lines),
        "raw_text": "\n".join(lines),
        "source": {"coordinate_space": "rotated_crop_top_left", "glyphs": glyphs},
    }


def test_native_line_wrap_preserves_utf16_mapping():
    for left, right, whole in (
        ("p", "repared", "prepared"),
        ("locatio", "n", "location"),
        ("diffe", "rent", "different"),
        ("record", "s", "records"),
    ):
        source = digital_block(f"😀 Before the next trial they noted the {left}", f"{right} was relevant.")
        text, mapping = normalize_block(source)
        assert text == f"😀 Before the next trial they noted the {whole} was relevant."
        edit = mapping["edits"][0]
        assert edit["old_utf16"] == [offset + 1 for offset in edit["old_cp"]]
        assert verified_mapping(source, {"text": text, "normalization": mapping})


def test_native_spacing_needs_both_lexical_and_geometry_evidence():
    assert normalize_block(digital_block("p repared.", gap=2))[0] == "prepared."
    assert normalize_block(digital_block("p repared.", gap=5)) == ("p repared.", None)
    assert normalize_block(digital_block("The team kept the tools in", "side pockets."))[1] is None
    source = digital_block("The team kept the tools p", "repared.")
    source["source"].pop("glyphs")
    assert normalize_block(source) == (source["text"], None)


def test_digital_italic_ranges_and_scripts_keep_source_offsets():
    chars = []
    x = 72
    for part, font in (
        ("😀 In ", "Palatino-Roman"),
        ("Christian Dogmatics.", "ABCDXY+Palatino-Italic"),
        (" The ", "Palatino-Roman"),
        ("change eﬀected", "Times-Oblique"),
        (" is here. X", "Palatino-Roman"),
    ):
        for char in part:
            if not char.isspace():
                chars.append(dict(text=char, fontname=font, x0=x, x1=x + 4, top=100, bottom=110, size=10))
            x += 4
    for char, top in (("1", 97), ("2", 107)):
        chars.append(dict(text=char, fontname="Palatino-Roman", x0=x, x1=x + 3, top=top, bottom=top + 6, size=6))

    line, = glyph_lines([{"chars": chars}], 10)
    page = source_page(1, "Header", "Footer", ((line["text"],), 100))
    page["blocks"][1]["inline_styles"] = line["inline_styles"]
    _, blocks, _ = build_representation([page], 1, "fixture")
    block = next(b for b in blocks if b["text"] == line["text"])
    assert [(s["kind"], block["text"][s["start"]:s["end"]]) for s in block["inline_styles"]] == [
        ("italic", "Christian Dogmatics."), ("italic", "change effected"), ("sup", "1"), ("sub", "2")
    ]


def test_normalized_italic_range_moves_with_source_text():
    page = source_page(1, "Header", "Footer", (("They p repared samples.",), 100))
    page["coordinate_space"] = "rotated_crop_top_left"
    block = page["blocks"][1]
    block["source"]["glyphs"] = digital_block("They p repared samples.", gap=2)["source"]["glyphs"]
    block["inline_styles"] = [{"start": 16, "end": 23, "kind": "italic"}]
    _, blocks, _ = build_representation([page], 1, "fixture")
    normalized = next(b for b in blocks if b["text"] == "They prepared samples.")
    assert normalized["inline_styles"] == [{"start": 15, "end": 22, "kind": "italic"}]


@pytest.mark.parametrize("before,after,old_quote,new_quote,old_offset,new_offset", [
    ("😀 realexistence.", "😀 real existence.", "realexistence", "real existence", 7, 8),
    ("😀 real existence.", "😀 realexistence.", "real existence", "realexistence", 8, 7),
])
def test_retained_whitespace_proof_maps_utf16_ranges(before, after, old_quote, new_quote, old_offset, new_offset):
    source = {"source_sha256": "original", "book_id": 1, "page_number": 1, "bbox": [0, 0, 20, 20]}
    block = {"id": "body", "type": "paragraph", "source": source}
    old, new = [{**block, "text": before}], [{**block, "text": after}]
    anchor = {"version": "old", "block_id": "body", "pdf_source": source,
              "quote": old_quote, "start": 3, "end": 3 + len(old_quote)}
    mapped = whitespace_anchor(anchor, old, new, "new")
    assert (mapped["version"], mapped["start"], mapped["end"], mapped["quote"]) == (
        "new", 3, 3 + len(new_quote), new_quote)
    position = reading_position({**anchor, "start": old_offset}, old, new, "new", 1, "original")
    assert position["start"] == position["end"] == new_offset
    new[0]["text"] = after.replace(".", "!")
    assert whitespace_anchor(anchor, old, new, "new") is None
    assert reading_position(anchor, old, new, "new", 1, "original") is None
    assert whitespace_anchor({**anchor, "start": 1}, old, [{**block, "text": after}], "new") is None


def source_page(number, header, footer, *rows):
    def block(key, lines, top, height=11, kind="paragraph"):
        value = digital_block(*lines)
        value["id"] = f"{number}-{key}"
        value["type"] = kind
        for glyph in value["source"]["glyphs"]:
            x, y, end, _ = glyph["bbox"]
            glyph["bbox"] = [x, y + top - 100, end, y + top - 100 + height]
        boxes = [g["bbox"] for g in value["source"]["glyphs"]]
        value["source"].update(page_number=number,
            bbox=[72, min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)])
        return value
    blocks = [block("header", (header,), 24, 9)]
    blocks += [block(f"body-{i}", lines, y) for i, (lines, y) in enumerate(rows)]
    blocks += [block("footer", (footer,), 740, 9)]
    label = block("number", (str(number),), 767, 9, "page_footer")
    label["role"] = "printed_page_label"
    return {"page_number": number, "width": 612, "height": 792, "blocks": blocks,
            "source_sha256": "fixture", "conversion_task_id": "task",
            "non_content_objects": [label]}


def test_publication_classifies_odd_even_furniture_and_preserves_separate_footnote():
    first = ("The patient researchers examined the entire collection of samples",
             "and wrote careful notes before sending the remaining material")
    second = ("to the laboratory for a second round of testing. The report arrived the following week.",)
    pages = [
        source_page(1, "Odd header", "1. The original records are kept on site.", (first, 646)),
        source_page(2, "Even header", "Running footer", (second, 64)),
        source_page(3, "Odd header", "Running footer", (second, 64)),
        source_page(4, "Even header", "Running footer", (second, 64)),
    ]
    text, blocks, revision = build_representation(pages, 1, "fixture")
    assert "Odd header" not in text and "Running footer" not in text
    before, note, after = blocks[:3]
    assert before["paragraph_group"] == after["paragraph_group"]
    assert before["paragraph_group"]["blocks"] == [before["id"], after["id"]]
    assert note["type"] == note["pdf_role"] == "footnote"
    header, number = before["page_furniture"]
    assert header["role"] == "header" and "alternating-pages" in header["evidence"]
    assert number["role"] == "printed-page-label" and number["text"] == "1"
    assert number["source"]["page_number"] == 1 and number["source"]["revision"] == revision


@pytest.mark.parametrize("citation,top", [
    ("11 Cf. Kuyper, Dict. Dogm., De Christo II, pp. 59 ff", 706.2),
    ("1 Dict. Dogm., De Deo I, p. 77 (translation mine — L. B.).", 708),
    ("6 Ibid, p. 84.", 687.5),
    ("11 The Doctrine of God, p. 173.", 705.7),
])
def test_publication_links_detached_bare_number_citation(citation, top):
    marker = citation.split()[0]
    body = "😀 Earlier accounts discuss this." + marker
    page = source_page(364, "Systematic Theology", citation, ((body,), 660))
    body_source, note_source = page["blocks"][1:]
    body_source["inline_styles"] = [{"start": len(body) - len(marker), "end": len(body), "kind": "sup"}]
    note_source["source"]["bbox"][1::2] = [top, top + 9]

    _, blocks, _ = build_representation([page], 1, "fixture")
    body_block, note = blocks[-2:]
    assert note["type"] == note["pdf_role"] == "footnote"
    assert note["text"] == citation
    expected_start = len(body) - len(marker) + 1
    assert body_block["footnote_links"] == [{
        "id": note["id"], "marker": marker,
        "start": expected_start, "end": expected_start + len(marker), "note_start": 0,
    }]
    assert note["footnote_reference"] == {"id": body_block["id"], "start": expected_start}
    assert note["footnote_references"] == [{
        "id": body_block["id"], "marker": marker, "start": expected_start,
        "note_start": 0, "note_end": len(marker),
    }]
    assert [(item["role"], item["text"]) for item in blocks[0]["page_furniture"]] == [
        ("printed-page-label", "364")
    ]


def test_page_filling_separator_does_not_hide_margin_objects():
    # The vector fallback unions more than 256 drawing objects into one
    # page-sized separator. Treating it as a neighbour made every page of a
    # dense book report "no margin objects", losing page labels and notes.
    page = source_page(1, "Header", "1 Cf. the previous chapter.",
                       (("Body text at its usual size.",), 600))
    page["non_content_objects"].append({
        "type": "separator", "text": "",
        "source": {"page_number": 1, "bbox": [0, 0, 612, 792]},
    })
    _, blocks, _ = build_representation([page], 1, "fixture")
    label = next(b for b in blocks if b.get("page_furniture"))
    assert [item["role"] for item in label["page_furniture"]] == ["printed-page-label"]
    assert blocks[-1]["type"] == "footnote"


@pytest.mark.parametrize("lines,bbox,kind,expected", [
    (["The account continues on p. 42 of the report."], [72, 705, 380, 714], "paragraph", "paragraph"),
    (["11 people answered the question."], [72, 705, 380, 714], "paragraph", "paragraph"),
    # A footnote set at body size, exactly like the real page this was reported
    # on: only the marker plus the citation abbreviation separates it from prose.
    (["11 Cf. the previous chapter."], [72, 705, 380, 716], "paragraph", "footnote"),
    (["11 Cf. the previous chapter."], [72, 675, 380, 684], "paragraph", "paragraph"),
    # Two notes merged into one block are still notes; a reference list with
    # three or more numbered entries stays body text.
    (["1 First note, p. 4.", "2 Second note, p. 12."],
     [72, 704, 380, 729], "paragraph", "footnote"),
    (["1 First bibliography entry, p. 4.", "2 Second bibliography entry, p. 12.",
      "3 Third bibliography entry, p. 30."],
     [72, 704, 380, 748], "paragraph", "paragraph"),
    (["1 First bibliography entry, p. 4."], [72, 705, 380, 714], "list", "list-item"),
])
def test_publication_keeps_body_lines_and_bibliographies_out_of_footnotes(lines, bbox, kind, expected):
    page = source_page(1, "Header", " ".join(lines), (("Body text at its usual size.",), 600))
    entry = page["blocks"][-1]
    entry.update(type=kind, raw_text="\n".join(lines))
    entry["source"]["bbox"] = bbox
    _, blocks, _ = build_representation([page], 1, "fixture")
    assert blocks[-1]["text"] == " ".join(lines)
    assert blocks[-1]["type"] == expected
    assert ("pdf_role" in blocks[-1]) == (expected == "footnote")


def test_superscript_footnotes_link_without_self_collision_and_detect_merged_notes():
    # Real digital PDFs mark the footnote's own leading number as a superscript
    # too. link_footnotes() must not count that marker as a second body
    # reference, and a taller merged bottom-margin block whose leading
    # superscript matches the body above it must still be recognized and linked.
    body1 = "First argument on the creed.20"
    body2 = "Second argument21 and catechism reference.22"
    note_text = "20 Expos. of the Creed, in loco. 21 Inst. Bk. II, XVI, 8 ff. 22 Q. 44."
    page = source_page(376, "Systematic Theology", note_text, ((body1,), 400), ((body2,), 560))
    b1, b2, note_src = page["blocks"][1:]
    b1["inline_styles"] = [{"start": body1.index("20"), "end": len(body1), "kind": "sup"}]
    b2["inline_styles"] = [
        {"start": body2.index("21"), "end": body2.index("21") + 2, "kind": "sup"},
        {"start": body2.index("22"), "end": len(body2), "kind": "sup"},
    ]
    note_src["source"]["bbox"] = [72, 669.4, 540, 720.0]
    note_src["inline_styles"] = [
        {"start": 0, "end": 2, "kind": "sup"},
        {"start": note_text.index("21"), "end": note_text.index("21") + 2, "kind": "sup"},
        {"start": note_text.index("22"), "end": note_text.index("22") + 2, "kind": "sup"},
    ]
    # Add a 2pt horizontal footnote separator rule right above the footnote and a
    # real taller figure higher up: only the thin footnote rule is dropped.
    page["blocks"].insert(-1, {
        "id": "p000376-sep", "type": "image_fallback", "text": "",
        "asset_url": "/api/pdf/books/1/assets/sep.png",
        "source": {"page_number": 376, "bbox": [72, 659.0, 220, 661.0]},
    })
    page["blocks"].insert(1, {
        "id": "p000376-fig", "type": "image_fallback", "text": "",
        "asset_url": "/api/pdf/books/1/assets/fig.png",
        "source": {"page_number": 376, "bbox": [72, 180.0, 320, 280.0]},
    })
    _, blocks, _ = build_representation([page], 1, "fixture")
    assert not any(b["id"] == "pdf-p000376-sep" for b in blocks)
    assert not any(f["id"] == "pdf-p000376-sep" for b in blocks for f in b.get("page_furniture", []))
    assert any(b["id"] == "pdf-p000376-fig" and b["type"] == "image_fallback" for b in blocks)
    p1, p2, note = blocks[-3:]
    assert note["type"] == note["pdf_role"] == "footnote"
    assert p1["footnote_links"] == [{
        "id": note["id"], "marker": "20",
        "start": body1.index("20"), "end": body1.index("20") + 2, "note_start": 0,
    }]
    assert p2["footnote_links"] == [
        {"id": note["id"], "marker": "21", "start": body2.index("21"), "end": body2.index("21") + 2, "note_start": note_text.index("21")},
        {"id": note["id"], "marker": "22", "start": body2.index("22"), "end": body2.index("22") + 2, "note_start": note_text.index("22")},
    ]
    assert note["footnote_reference"] == {"id": p1["id"], "start": body1.index("20")}
    assert [ref["marker"] for ref in note["footnote_references"]] == ["20", "21", "22"]

    # Short non-standard citations like "17 Q. 37." also match via body superscript.
    short_body = "Heidelberg Catechism cites this.17"
    short_page = source_page(373, "Systematic Theology", "17 Q. 37.", ((short_body,), 500))
    sb, sn = short_page["blocks"][1:]
    sb["inline_styles"] = [{"start": short_body.index("17"), "end": len(short_body), "kind": "sup"}]
    sn["source"]["bbox"] = [72, 707.4, 140, 720.0]
    sn["inline_styles"] = [{"start": 0, "end": 2, "kind": "sup"}]
    _, short_blocks, _ = build_representation([short_page], 1, "fixture")
    assert short_blocks[-1]["type"] == "footnote"
    assert short_blocks[-2]["footnote_links"] == [{
        "id": short_blocks[-1]["id"], "marker": "17",
        "start": short_body.index("17"), "end": short_body.index("17") + 2, "note_start": 0,
    }]


def test_translation_uses_the_complete_body_group_without_the_separate_note(monkeypatch):
    before = {"id": "p1", "type": "paragraph", "text": "The reader brought 😀 the samples"}
    note = {"id": "note", "type": "footnote", "pdf_role": "footnote", "text": "1. A note"}
    after = {"id": "p2", "type": "paragraph", "text": "to the laboratory."}
    group = {"id": "paragraph-p1", "blocks": ["p1", "p2"]}
    before["paragraph_group"] = after["paragraph_group"] = group
    monkeypatch.setattr("wise_reader.page_translation.source_content",
                        lambda *_: ("revision", [before, note, after]))
    units = source_units(None, [BlockRef(doc_id=1, block_id="p1", version="revision")])
    assert [unit.quote for unit in units] == [before["text"] + "\n\n" + after["text"]]
    raw = {"paragraphs": [{"id": 0, "segments": [{"quote": units[0].quote, "zh": "译文"}]}]}
    assert align_batch(units, raw, "fixture")[0][0]["ranges"] == [
        {"block_id": "p1", "start": 0, "end": len(before["text"]) + 1},
        {"block_id": "p2", "start": 0, "end": len(after["text"])},
    ]


def test_pending_neighbor_is_not_a_complete_paragraph():
    block = {"id": "p8", "source_page": 8, "text": "The unfinished text",
             "pdf_prose_neighbors": [9], "source": {"conversion_task_id": "digital"}}
    class Store:
        def query_one(self, statement, parameters):
            assert parameters == (1, 9)
            return None
    scope = {"doc_id": 1, "book_id": 1, "start_page": 1, "end_page": 8, "ready_pages": "[8]"}
    unit = PDFProse(Store(), scope, "revision1", [block]).metadata()["p8"]
    assert unit["pending"] and unit["ref"]["version"] == "revision1"


def test_discretionary_cross_page_hyphen_maps_only_to_surviving_source():
    head = SourceBlock(1, "older-first", {"id": "p8", "text": "😀 locatio-"})
    tail = SourceBlock(2, "older-next", {"id": "p9", "text": "n."})
    paragraph = Paragraph((head, tail))
    assert paragraph.text == "😀 location."
    target = projected_anchor(paragraph, "older-first", 0, len(paragraph.text))
    ranges = source_ranges(target, 2, 10)
    assert [(p["doc_id"], p["revision"], p["start"], p["end"], p["quote"]) for p in ranges] == [
        (1, "older-first", 3, 10, "locatio"), (2, "older-next", 0, 1, "n"),
    ]
    real = Paragraph((SourceBlock(1, "r1", {"id": "p8", "text": "well-"}),
                      SourceBlock(2, "r2", {"id": "p9", "text": "known"})))
    assert real.text == "well- known"


def test_pdf_worker_cleanup_stops_signalling_on_permission_error(monkeypatch):
    signals = []

    def killpg(pid, signum):
        signals.append((pid, signum))
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(os, "killpg", killpg)

    async def cleanup():
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-c", "pass", start_new_session=True)
        assert await process.wait() == 0
        await stop_process_group(process.pid)
        await LocalWorkers.terminate(process)
        assert signals == [(process.pid, signal.SIGCONT)] * 2

    asyncio.run(cleanup())


@pytest.fixture(scope="module")
def digital_worker():
    if subprocess.run([worker_python(), "-c", "import pdfplumber, pypdfium2"], capture_output=True).returncode:
        pytest.skip("local PDF lab dependencies are not installed")


def import_pdf(client, case, count):
    reply = client.post("/api/pdf/imports", data={"engine": "digital"},
                        files={"file": (f"{case}.pdf", pdf_fixture(case), "application/pdf")})
    assert reply.is_success, reply.text
    book_id = reply.json()["book_id"]
    for _ in range(240):
        book = client.get(f"/api/pdf/books/{book_id}").json()
        if book["pdf"]["ready_pages"] == count and book["task"]["state"] == "completed":
            return book
        assert book["task"]["state"] != "failed", book
        time.sleep(.05)
    pytest.fail(f"PDF publication did not finish: {book}")


def test_real_import_completes_when_exited_pdf_worker_group_denies_signals(digital_worker, monkeypatch):
    app = create_app()
    original_killpg = os.killpg
    denied = []

    def killpg(pid, signum):
        if any(process.pid == pid and process.returncode == 0 for process in app.state.pdf.workers.processes.values()):
            denied.append(signum)
            raise PermissionError(1, "Operation not permitted")
        return original_killpg(pid, signum)

    monkeypatch.setattr(os, "killpg", killpg)
    with TestClient(app) as client:
        book = import_pdf(client, "literal-spaces", 1)
        assert book["task"]["error"] is None
    assert denied == [signal.SIGCONT]


def test_retained_pdf_replay_does_not_block_startup(tmp_path, monkeypatch):
    app = create_app()
    pdf = app.state.pdf
    raw = pdf_fixture("line-break")
    original = tmp_path / "retained.pdf"
    original.write_bytes(raw)
    digest = hashlib.sha256(raw).hexdigest()
    source, task, _ = pdf.originals.register(original, "Fixture", digest, len(raw), 1, 0)
    pdf.originals.update(task["id"], state="paused")
    mapping = pdf._ensure_book(source)
    book_id = mapping["book_id"]
    old = source_page(1, "Archive", "Reference", (("Previously saved text.",), 180))
    new = source_page(1, "Archive", "Reference", (("Recovered reading text.",), 180))
    monkeypatch.setattr(pdf.workers, "published_pages", lambda task: [1])
    monkeypatch.setattr(pdf.workers, "result", lambda *args, **kwargs: {"pages": [new]})
    for page in (old, new):
        page.update(source_sha256=digest, conversion_task_id=task["id"])
    text, blocks, previous = build_representation([old], book_id, digest)
    prepared = pdf.engine.prepare_import("Fixture", text, blocks)
    prepared["version"] = previous
    with pdf.store.transaction():
        doc_id = pdf.engine.persist_import(prepared)["id"]
        pdf.store.execute("INSERT INTO wr_pdf_range VALUES(?,?,?,?,?,?,?,?)",
                          (book_id, 1, 1, doc_id, "[1]", 1, previous, time.time()))

    entered, release = Event(), Event()
    read_representation = pdf._read_representation

    def blocked_replay(*args):
        entered.set()
        assert release.wait(5), "Retained pages must not block app startup"
        return read_representation(*args)

    monkeypatch.setattr(pdf, "_read_representation", blocked_replay)
    with TestClient(app) as client:
        path = f"/api/documents/{doc_id}"
        try:
            assert entered.wait(5)
            assert client.get("/health").raise_for_status().json()["ok"]
            assert client.get(path).raise_for_status().json()["version"] == previous
        finally:
            release.set()

        async def wait_for_replay():
            await pdf.retained_replay

        client.portal.call(wait_for_replay)
        document = client.get(path).raise_for_status().json()
        assert document["version"] != previous
        assert any(block["text"] == "Recovered reading text." for block in document["blocks"])


def test_real_import_and_projection_across_reader_ranges(digital_worker, monkeypatch):
    requests = []

    async def fake_provider(app, request, prompt, payload, provider, *, on_response):
        requests.append(payload["paragraphs"])
        if len(requests) == 1:
            return {"paragraphs": []}
        return {"paragraphs": [{"id": item["id"], "segments": [{"quote": item["source"], "zh": "译文"}]}
                               for item in payload["paragraphs"]]}

    monkeypatch.setattr("wise_reader.page_translation.model_json", fake_provider)
    with TestClient(create_app()) as client:
        book = import_pdf(client, "range-edge", 9)
        left, right = [client.get(f"/api/documents/{r['doc_id']}").json() for r in book["pdf"]["ranges"]]
        head = next(b for b in left["blocks"] if b["source_page"] == 8 and b["text"].startswith(BEFORE[0]))
        tail = next(b for b in right["blocks"] if b["text"] == AFTER)
        assert left["pdf"]["prose"][head["id"]] == right["pdf"]["prose"][tail["id"]]
        ref = right["pdf"]["prose"][tail["id"]]["ref"]
        assert ref["doc_id"] == left["id"] and ref["version"] != left["version"]
        client.put("/api/ai/config", json={"text": {"enabled": True,
            "base_url": "http://127.0.0.1:1/v1", "api_key": "fixture", "model": "fixture"}}).raise_for_status()
        path = f"/api/documents/{right['id']}/page-translation"
        generate = {"generate": True, "blocks": [ref]}
        poll = {"blocks": [ref]}
        started = client.post(path, json=generate).raise_for_status().json()
        assert started["batch"]["total"] == 1
        assert started["blocks"][0]["status"] == "pending"
        failed = client.post(path, json=generate).raise_for_status().json()
        assert failed["blocks"][0]["status"] == "failed"
        expected = [{"id": 0, "source": " ".join([*BEFORE, AFTER])}]
        assert requests == [expected]
        client.post(path, json={**poll, "retry": started["batch"]["id"]}).raise_for_status()
        result = client.post(path, json=poll).raise_for_status().json()
        assert requests == [expected, expected]
        assert [(p["doc_id"], p["block_id"], p["revision"]) for p in result["blocks"][0]["segments"][0]["ranges"]] == [
            (left["id"], head["id"], left["version"]), (right["id"], tail["id"], right["version"])]
        plan = client.post(f"/api/documents/{right['id']}/grammar/plan", json={"block_ids": [tail["id"]]}).raise_for_status().json()
        assert plan["sentences"][0]["anchor"]["quote"] == " ".join([*BEFORE, AFTER.split(". ")[0] + "."])
        assert plan["sentences"][0]["selection"]["block_id"] == tail["id"]


def test_real_import_preserves_literal_spaces_in_tightly_spaced_text(digital_worker):
    with TestClient(create_app()) as client:
        book = import_pdf(client, "literal-spaces", 1)
        doc_id = book["pdf"]["reading_doc_id"]
        doc = client.get(f"/api/documents/{doc_id}").raise_for_status().json()
        assert [block["text"] for block in doc["blocks"]] == ["Some words  have two spaces."]


@pytest.mark.parametrize("method,legacy,automatic", [
    ("digital_text", "Somewords havetwospaces.", True),
    ("digital_text", "Different words have two spaces.", False),
    ("docling_ocr", "Somewords havetwospaces.", False),
])
def test_startup_only_upgrades_legacy_whitespace_and_reattaches_marks(
        digital_worker, monkeypatch, method, legacy, automatic):
    app = create_app()
    pdf = app.state.pdf
    source_id = None

    def legacy_result(workers):
        result = workers.result

        def read(source, *args, **kwargs):
            value = result(source, *args, **kwargs)
            for page in value["pages"]:
                if source_id is not None and page["conversion_task_id"] != source_id:
                    continue
                page.pop("literal_spaces_preserved", None)
                page.update(extraction_method=method, text=legacy)
                page["blocks"][0]["text"] = legacy
            return value
        monkeypatch.setattr(workers, "result", read)

    legacy_result(pdf.workers)
    with TestClient(app) as client:
        book = import_pdf(client, "literal-spaces", 1)
        source_id = book["task"]["id"]
        book_id, doc_id = book["book_id"], book["pdf"]["reading_doc_id"]
        path = f"/api/documents/{doc_id}"
        old = client.get(path).raise_for_status().json()
        block = old["blocks"][0]
        assert block["text"] == legacy
        quote = legacy.removesuffix(".")
        anchor = {"version": old["version"], "block_id": block["id"], "pdf_source": block["source"],
                  "start": 0, "end": len(quote), "quote": quote}
        client.post("/api/notes", json={"doc_id": doc_id, "anchor": anchor, "quote": quote,
                                      "body": "Retain me"}).raise_for_status()
        client.post("/api/collections", json={"doc_id": doc_id, "kind": "excerpt",
                                             "anchor": anchor}).raise_for_status()
        word = {**anchor, "quote": "spaces", "start": legacy.index("spaces"),
                "end": legacy.index("spaces") + len("spaces")}
        client.post("/api/collections", json={"doc_id": doc_id, "kind": "word",
                                             "anchor": word}).raise_for_status()
    app = create_app()
    pdf = app.state.pdf
    legacy_result(pdf.workers)
    with TestClient(app) as client:
        async def upgraded():
            await pdf.space_upgrade

        client.portal.call(upgraded)
        current = client.get(path).raise_for_status().json()
        if not automatic:
            assert [(b["id"], b["text"]) for b in current["blocks"]] == [(block["id"], legacy)]
            assert current["version"] == old["version"]
            tasks = pdf.originals.tasks(pdf.mapping(book_id)["source_id"])
            automatic_tasks = [t for t in tasks if t["metrics"].get("space_upgrade")]
            assert [t["engine"] for t in automatic_tasks] == ([] if method == "docling_ocr" else ["digital"])
            return
        assert current["blocks"][0]["text"] == "Some words  have two spaces."
        assert current["version"] != old["version"]
        retained = pdf.store.query_one("SELECT text FROM wr_pdf_revision WHERE doc_id=? AND revision=?",
                                       (doc_id, old["version"]))
        assert retained["text"] == legacy
        note, = client.get(f"/api/notes?doc_id={doc_id}").raise_for_status().json()
        assert note["quote"] == "Some words  have two spaces"
        assert note["anchor"]["version"] == current["version"]
        state = client.get(f"/api/collections/state/{doc_id}").raise_for_status().json()
        assert {i["kind"] for i in state["items"]} == {"excerpt", "word"}
        for item in state["items"]:
            assert item["anchor"]["version"] == old["version"]
            assert item["display_anchor"]["version"] == current["version"]
            assert item["display_anchor"]["quote"] == (note["quote"] if item["kind"] == "excerpt" else "spaces")
            resolved = client.get(f"/api/collections/{item['id']}/source").raise_for_status().json()
            assert resolved["anchor"]["version"] == current["version"]
        position = client.post(f"/api/pdf/documents/{doc_id}/resume-position",
            json={"anchor": {**anchor, "start": legacy.index("spaces")}, "version": current["version"]})
        assert position.raise_for_status().json()["anchor"]["start"] == current["blocks"][0]["text"].index("spaces")
        override = f"/api/pdf/documents/{doc_id}/prose-override"
        client.post(override, json={"revision": current["version"], "block_id": current["blocks"][0]["id"],
                                   "action": "body"}).raise_for_status()


def test_real_import_repairs_line_breaks_and_accepts_local_override(digital_worker):
    with TestClient(create_app()) as client:
        book = import_pdf(client, "line-break", 1)
        doc_id = book["pdf"]["reading_doc_id"]
        doc = client.get(f"/api/documents/{doc_id}").raise_for_status().json()
        blocks = doc["blocks"]
        text = " ".join(b["text"] for b in blocks)
        for word in ("prepared", "location", "different", "records", "in side pockets"):
            assert word in text
        path = f"/api/pdf/documents/{doc_id}/prose-override"
        result = client.post(path, json={"revision": doc["version"], "block_id": blocks[1]["id"], "action": "outside"})
        assert result.is_success, result.text
        after = client.get(f"/api/documents/{doc_id}").raise_for_status().json()
        assert "location" not in " ".join(b["text"] for b in after["blocks"])
        margin = [item for b in after["blocks"] for item in b.get("page_furniture", [])]
        assert next(item for item in margin if item["id"] == blocks[1]["id"])["role"] == "excluded"
        result = client.post(path, json={"revision": after["version"], "block_id": blocks[1]["id"], "action": "reset"})
        assert result.is_success, result.text
        restored = client.get(f"/api/documents/{doc_id}").raise_for_status().json()
        assert restored["version"] == doc["version"]


def test_numbered_caps_runin_heading_splits_and_merges_with_following_paragraph():
    from wise_reader.pdf.representation import split_numbered_caps_heading

    # Positive cases: run-in and standalone numbered ALL-CAPS headings.
    assert split_numbered_caps_heading(
        "2. THE EXALTATION OF CHRIST BOTH SCRIPTURAL AND REASONABLE. There is abundant"
    ) == (
        "2. THE EXALTATION OF CHRIST BOTH SCRIPTURAL AND REASONABLE.",
        "There is abundant",
    )
    assert split_numbered_caps_heading("2. THE EXALTATION OF CHRIST.") == (
        "2. THE EXALTATION OF CHRIST.",
        "",
    )
    assert split_numbered_caps_heading("2.1. ST. PAUL'S DOCTRINE. In this epistle") == (
        "2.1. ST. PAUL'S DOCTRINE.",
        "In this epistle",
    )

    # Negative cases: true list items, bibliography entries, footnotes, and initials stay untouched.
    for non_heading in (
        "1. First bibliography entry, p. 4.",
        "1. Cf. Kuyper, Dict. Dogm., p. 59.",
        "1. The original records are kept on site.",
        "1. A. B. Smith wrote a book.",
        "11 Cf. the previous chapter.",
    ):
        assert split_numbered_caps_heading(non_heading) is None, non_heading

    # Full projection: Berkhof p378 layout where b00005 was stored as list and b00006 starts mid-sentence.
    runin_line = "2. THE EXALTATION OF CHRIST BOTH SCRIPTURAL AND REASONABLE. There is abundant"
    cont_line = "Scriptural proof for the exaltation of Christ."
    page = source_page(
        378,
        "Systematic Theology",
        "1. Cf. Kuyper, p. 59.",
        ((runin_line,), 589),
        ((cont_line,), 603),
    )
    page["blocks"][1]["type"] = "list"
    page["blocks"][2]["inline_styles"] = [
        {"start": cont_line.index("exaltation"), "end": cont_line.index("exaltation") + len("exaltation"), "kind": "italic"}
    ]
    _, blocks, _ = build_representation([page], 1, "fixture")
    heading, body, note = blocks[-3:]
    assert heading["type"] == "heading"
    assert heading["text"] == "2. THE EXALTATION OF CHRIST BOTH SCRIPTURAL AND REASONABLE."
    assert "There is abundant" not in heading["text"]
    assert body["type"] == "paragraph"
    assert body["text"] == "There is abundant Scriptural proof for the exaltation of Christ."
    assert [(s["kind"], body["text"][s["start"]:s["end"]]) for s in body["inline_styles"]] == [
        ("italic", "exaltation")
    ]
    # True numbered footnote on the same page is completely unaffected.
    assert note["type"] == "footnote"
    assert note["text"] == "1. Cf. Kuyper, p. 59."

    # Run-in heading with no continuable paragraph below emits a separate body paragraph block.
    solo_page = source_page(379, "Systematic Theology", "Footer", ((runin_line,), 589))
    solo_page["blocks"][1]["type"] = "list"
    _, solo_blocks, _ = build_representation([solo_page], 1, "fixture")
    assert [(b["type"], b["text"]) for b in solo_blocks[1:3]] == [
        ("heading", "2. THE EXALTATION OF CHRIST BOTH SCRIPTURAL AND REASONABLE."),
        ("paragraph", "There is abundant"),
    ]


def test_indented_first_line_merges_into_paragraph_and_roman_runin_splits():
    # Note #24: a 20pt first-line indent (x0=92 vs body x0=72, 12pt height) used
    # to split off the opening line into its own 1-line block.
    line1 = "The doctrine of the application of the merits of Christ naturally leads on to the"
    line2 = "doctrine of the Church, for the Church consists of those who are partakers of Christ."
    page = source_page(612, "Header", "Footer", ((line1,), 372), ((line2,), 389))
    b1, b2 = page["blocks"][1], page["blocks"][2]
    b1["source"]["bbox"] = [92.0, 372.0, 506.0, 384.0]
    b2["source"]["bbox"] = [72.0, 389.0, 536.0, 420.0]
    b2["inline_styles"] = [{"start": 0, "end": 8, "kind": "italic"}]

    _, blocks, _ = build_representation([page], 1, "fixture")
    merged = blocks[1]
    assert merged["type"] == "paragraph"
    assert merged["text"] == f"{line1} {line2}"
    assert [(s["kind"], merged["text"][s["start"]:s["end"]]) for s in merged["inline_styles"]] == [
        ("italic", "doctrine")
    ]

    # Roman-numeral indented run-in heading splits and joins onto the unindented body line.
    r_head = "I. IN THE OLD TESTAMENT. The Old Testament employs two words to designate the"
    r_body = "Church, namely qahal and edhah."
    p2 = source_page(614, "Header", "Footer", ((r_head,), 204), ((r_body,), 221))
    p2["blocks"][1]["source"]["bbox"] = [92.0, 204.0, 525.0, 216.0]
    p2["blocks"][2]["source"]["bbox"] = [72.0, 221.0, 538.0, 260.0]
    _, p2_blocks, _ = build_representation([p2], 1, "fixture")
    assert (p2_blocks[1]["type"], p2_blocks[1]["text"]) == ("heading", "I. IN THE OLD TESTAMENT.")
    assert (p2_blocks[2]["type"], p2_blocks[2]["text"]) == (
        "paragraph",
        "The Old Testament employs two words to designate the Church, namely qahal and edhah.",
    )


def test_footnote_separator_rule_does_not_block_superscript_footnote_detection():
    # Note #28: a 2pt footnote separator image_fallback ~8pt above a merged
    # superscript footnote block must not fail the footnote's clearance check.
    body = "First claim1 and second claim2 appear in the body paragraph."
    note_text = "1 First source, p. 95. 2 Second source, p. 10."
    page = source_page(613, "Header", note_text, ((body,), 76))
    body_block, note_block = page["blocks"][1], page["blocks"][2]
    body_block["source"]["bbox"] = [72.0, 76.0, 538.0, 387.0]
    body_block["inline_styles"] = [
        {"start": body.index("1"), "end": body.index("1") + 1, "kind": "sup"},
        {"start": body.index("2"), "end": body.index("2") + 1, "kind": "sup"},
    ]
    note_block["source"]["bbox"] = [72.0, 618.37, 535.38, 719.95]
    note_block["inline_styles"] = [
        {"start": 0, "end": 1, "kind": "sup"},
        {"start": note_text.index("2"), "end": note_text.index("2") + 1, "kind": "sup"},
    ]
    rule = {
        "id": "613-sep",
        "type": "image_fallback",
        "text": "",
        "asset_url": "/api/pdf/assets/sep.png",
        "source": {"page_number": 613, "bbox": [71.0, 608.0, 173.0, 610.0]},
    }
    page["blocks"].insert(2, rule)
    _, blocks, _ = build_representation([page], 1, "fixture")
    assert all(b["id"] != "pdf-613-sep" for b in blocks)
    fn = blocks[-1]
    assert fn["type"] == fn["pdf_role"] == "footnote"
    assert len(fn.get("footnote_references") or []) == 2


def test_wrapped_numbered_citation_merges_into_paragraph_while_real_lists_stay_lists():
    # Notes #38/#39 (#170): doc 115 p.617 wrapped "10." onto a new line mid-citation
    # after "cf. the verses 9 and", causing a split into a list-item block.
    line1 = "c. The Jerusalem that is above, cf. the verses 9 and"
    line2 = "10. In the Old Testament Jerusalem represents the heavenly sphere."
    page = source_page(617, "Header", "Footer", ((line1,), 222.3), ((line2,), 258.3))
    b1, b2 = page["blocks"][1], page["blocks"][2]
    b1["source"]["bbox"] = [72.0, 222.3, 536.9, 252.3]
    b1["raw_text"] = "c. The Jerusalem that is above,\ncf. the verses 9 and"
    b2["type"] = "list"
    b2["source"]["bbox"] = [72.0, 258.3, 539.5, 375.3]
    b2["raw_text"] = line2
    b2["inline_styles"] = [
        {"start": line2.index("Old"), "end": line2.index("Old") + 3, "kind": "italic"}
    ]

    _, blocks, _ = build_representation([page], 1, "fixture")
    merged = blocks[1]
    assert merged["type"] == "paragraph"
    assert merged["text"] == f"{line1} {line2}"
    assert [(s["kind"], merged["text"][s["start"]:s["end"]]) for s in merged["inline_styles"]] == [
        ("italic", "Old")
    ]

    # Genuine numbered lists stay list-item.
    intro_page = source_page(
        618,
        "Header",
        "Footer",
        (("The reasons are:",), 100.0),
        (("1. First item.",), 120.0),
        (("2. Second item.",), 140.0),
    )
    intro_page["blocks"][1]["source"]["bbox"] = [72.0, 100.0, 220.0, 112.0]
    intro_page["blocks"][2]["type"] = "list"
    intro_page["blocks"][2]["source"]["bbox"] = [72.0, 120.0, 220.0, 132.0]
    intro_page["blocks"][3]["type"] = "list"
    intro_page["blocks"][3]["source"]["bbox"] = [72.0, 140.0, 220.0, 152.0]
    _, list_blocks, _ = build_representation([intro_page], 1, "fixture")
    assert [b["type"] for b in list_blocks[1:4]] == ["paragraph", "list-item", "list-item"]


def test_unnumbered_caps_runin_heading_splits_and_controls_false_positives():
    from wise_reader.pdf_lab.adapters.digital import split_unnumbered_caps_heading

    # Positive cases from #192: single-word and multi-word unnumbered ALL-CAPS run-in headings.
    assert split_unnumbered_caps_heading(
        "ORGANS. While Christ committed power to the Church as a whole, He provided offices."
    ) == (
        "ORGANS.",
        "While Christ committed power to the Church as a whole, He provided offices.",
    )
    assert split_unnumbered_caps_heading(
        "LOCAL CHURCH. It is one of the fundamental principles of Reformed church government."
    ) == (
        "LOCAL CHURCH.",
        "It is one of the fundamental principles of Reformed church government.",
    )
    for line, expected_heading in (
        ("TRICHOTOMY. Some theologians hold that man consists of three parts.", "TRICHOTOMY."),
        ("NATURE. The nature of the Church is spiritual.", "NATURE."),
        ("SPIRIT. In Scripture the word has several senses.", "SPIRIT."),
        ("LITERATURE. Bavinck, Gereformeerde Dogmatiek IV, p. 300.", "LITERATURE."),
        ("THE COUNSEL OF REDEMPTION. This covenant is eternal.", "THE COUNSEL OF REDEMPTION."),
        ("THE RESURRECTION. The resurrection of Christ is foundational.", "THE RESURRECTION."),
        ("QUESTIONS FOR FURTHER STUDY. 1. What is the nature of the Church?", "QUESTIONS FOR FURTHER STUDY."),
        ("LOCAL CHURCH. A. B. Smith wrote about this principle.", "LOCAL CHURCH."),
    ):
        result = split_unnumbered_caps_heading(line)
        assert result is not None, line
        assert result[0] == expected_heading

    # Font / small-caps evidence allows shorter (3-letter) headings like 'GOD.' without opening plain text.
    short_text = "GOD. In Reformed theology the knowledge of God is central."
    assert split_unnumbered_caps_heading(short_text) is None
    sc_chars = [
        {"text": ch, "fontname": "ABCDEF+MinionPro-RegularSC" if i < 4 else "GHIJKL+MinionPro-Regular", "size": 10.0}
        for i, ch in enumerate(short_text)
    ]
    assert split_unnumbered_caps_heading(short_text, chars=sc_chars) == (
        "GOD.",
        "In Reformed theology the knowledge of God is central.",
    )
    faux_sc_chars = [
        {
            "text": ch,
            "fontname": "Times-Roman",
            "size": 7.5 if 0 < i < 3 else 10.0,
        }
        for i, ch in enumerate(short_text)
    ]
    assert split_unnumbered_caps_heading(short_text, chars=faux_sc_chars) == (
        "GOD.",
        "In Reformed theology the knowledge of God is central.",
    )

    # Negative cases: ISBN/copyright metadata, abbreviations, and ALL-CAPS emphasis stay body text.
    for non_heading in (
        "ISBN978-0-8024-1444-1",
        "ISBN 978-0-8024-1444-1. Published by Moody Press.",
        "ISBN-13: 978-0-8024-1444-1. Printed in the United States.",
        "ALL RIGHTS RESERVED. No part of this book may be reproduced.",
        "COPYRIGHT. This edition is published by permission.",
        "PRINTED IN THE UNITED STATES OF AMERICA. First printing.",
        "U.S.A. is a large country.",
        "U.S.A. The United States was founded in 1776.",
        "N.B. The author argues that this holds.",
        "DR. Smith argued that the text is clear.",
        "VOL. II contains the doctrine of the Church.",
        "IBID. The same author continues on the next page.",
        "HE IS RISEN INDEED. The disciples rejoiced.",
        "DO NOT TOUCH THIS. It is very hot.",
        "THIS IS VERY IMPORTANT. Please read carefully.",
        "EVERY SINGLE WORD OF THIS ENTIRE PARAGRAPH IS WRITTEN IN ALL CAPS.",
    ):
        assert split_unnumbered_caps_heading(non_heading) is None, non_heading


def test_digital_adapter_splits_unnumbered_caps_runin_headings(tmp_path):
    if subprocess.run([sys.executable, "-c", "import pdfplumber, pypdfium2"], capture_output=True).returncode:
        pytest.skip("direct adapter test requires local PDF lab dependencies")
    from wise_reader.pdf_lab.adapters.digital import DigitalAdapter

    # End-to-end digital PDF extraction + representation check on a synthetic page.
    rows = [
        (92, 740, 11, "ORGANS. While Christ committed power to the Church as a whole,"),
        (72, 726, 11, "yet He did not leave it without proper offices and gifts"),
        (72, 712, 11, "for the orderly administration of the congregation."),
        (92, 676, 11, "LOCAL CHURCH. It is one of the fundamental principles of Reformed"),
        (72, 662, 11, "church government that power belongs to the local body"),
        (72, 648, 11, "under the headship of Christ the King."),
        (72, 612, 11, "The apostle Paul wrote about the"),
        (72, 598, 11, "CHURCH. It is the body of Christ."),
        (72, 562, 11, "ISBN978-0-8024-1444-1"),
        (72, 526, 11, "ISBN 978-0-8024-1444-1. Published by Moody Press."),
        (72, 490, 11, "ALL RIGHTS RESERVED. No part of this publication may be reproduced."),
        (72, 454, 11, "DO NOT DO THIS. It is dangerous."),
    ]
    stream = "\n".join(
        f"BT /F1 {size} Tf 1 0 0 1 {x} {y} Tm ({text}) Tj ET" for x, y, size, text in rows
    ).encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [4 0 R] >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream",
    ]
    pdf_bytes, offsets = bytearray(b"%PDF-1.4\n"), []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(pdf_bytes))
        pdf_bytes.extend(f"{i} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref_pos = len(pdf_bytes)
    pdf_bytes.extend(f"xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n".encode())
    pdf_bytes.extend(b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets))
    pdf_bytes.extend(f"trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode())

    pdf_path = tmp_path / "unnumbered_runin.pdf"
    pdf_path.write_bytes(bytes(pdf_bytes))
    adapter = DigitalAdapter(pdf_path, tmp_path / "out")
    try:
        raw_page = adapter.convert_page(1)
    finally:
        adapter.close()

    _, blocks, _ = build_representation([raw_page], 1, "fixture")
    pairs = [(b["type"], b["text"]) for b in blocks]
    assert pairs == [
        ("heading", "ORGANS."),
        (
            "paragraph",
            "While Christ committed power to the Church as a whole, yet He did not leave it without proper offices and gifts for the orderly administration of the congregation.",
        ),
        ("heading", "LOCAL CHURCH."),
        (
            "paragraph",
            "It is one of the fundamental principles of Reformed church government that power belongs to the local body under the headship of Christ the King.",
        ),
        ("paragraph", "The apostle Paul wrote about the CHURCH. It is the body of Christ."),
        ("paragraph", "ISBN978-0-8024-1444-1"),
        ("paragraph", "ISBN 978-0-8024-1444-1. Published by Moody Press."),
        ("paragraph", "ALL RIGHTS RESERVED. No part of this publication may be reproduced."),
        ("paragraph", "DO NOT DO THIS. It is dangerous."),
    ]
