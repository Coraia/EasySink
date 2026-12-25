import io
import zipfile

from wise_reader.plugins.importer import parse_epub_structured


def make_epub(files):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("mimetype", "application/epub+zip")
        archive.writestr(
            "META-INF/container.xml",
            '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        )
        manifest = []
        spine = []
        for idx, (name, body) in enumerate(files, start=1):
            manifest.append(f'<item id="c{idx}" href="{name}" media-type="application/xhtml+xml"/>')
            spine.append(f'<itemref idref="c{idx}"/>')
            archive.writestr(name, body)
        archive.writestr(
            "book.opf",
            "<package><metadata><title>Notes</title></metadata>"
            f"<manifest>{''.join(manifest)}</manifest><spine>{''.join(spine)}</spine></package>",
        )
    return out.getvalue()


def test_epub2_same_file_footnote_links():
    data = make_epub([
        ("ch1.xhtml", "<html><body><p>The doctrine of God<a href=\"#fn1\">1</a> remains.</p>"
         "<p id=\"fn1\">1 See the opening chapter.</p></body></html>"),
    ])
    _title, _author, chapters = parse_epub_structured(data)
    blocks = chapters[0][2]
    body = next(block for block in blocks if "doctrine" in block["text"])
    note = next(block for block in blocks if block["type"] == "footnote")
    assert body["footnote_links"][0]["id"] == note["id"]
    assert body["footnote_links"][0]["marker"] == "1"
    assert note["footnote_references"][0]["id"] == body["id"]


def test_epub3_cross_file_noteref_links():
    data = make_epub([
        ("ch1.xhtml", '<html><body><p>Later writers returned<span><a epub:type="noteref" href="notes.xhtml#fn2">2</a></span>.</p></body></html>'),
        ("notes.xhtml", '<html><body><aside epub:type="footnote" id="fn2"><p>2 The later dispute.</p></aside></body></html>'),
    ])
    _title, _author, chapters = parse_epub_structured(data)
    body = chapters[0][2][0]
    note = chapters[1][2][0]
    assert body["footnote_links"][0]["id"] == note["id"]
    assert body["footnote_links"][0]["path"] == "notes.xhtml"
    assert note["type"] == "footnote"


def test_epub_footnote_links_use_utf16_offsets_with_astral_chars():
    data = make_epub([
        ("ch1.xhtml", '<html><body><p>Read 📖 doctrine<a href="#fn1">1</a> now.</p>'
         '<p id="fn1">📖 1 Astral note body.</p></body></html>'),
    ])
    _title, _author, chapters = parse_epub_structured(data)
    body = chapters[0][2][0]
    note = chapters[0][2][1]
    # Code-point index of "1" in "Read 📖 doctrine1 now." is 15; UTF-16 code unit offset is 16.
    assert body["inline_styles"][0] == {"kind": "sup", "start": 15, "end": 16}
    assert body["footnote_links"][0]["start"] == 16
    assert body["footnote_links"][0]["end"] == 17
    # Code-point index of "1" in "📖 1 Astral note body." is 2; UTF-16 offset is 3.
    assert body["footnote_links"][0]["note_start"] == 3
    assert note["footnote_references"][0]["start"] == 16
    assert note["footnote_references"][0]["note_start"] == 3
    assert note["footnote_references"][0]["note_end"] == 4
