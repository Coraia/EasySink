"""Generate synthetic EPUB wrappers for browser E2E, never import user content."""

import io
import sqlite3
import sys
import zipfile
from contextlib import closing
from html import escape
from pathlib import Path


def wrapped(prefixes):
    out = io.BytesIO()
    sample = Path(__file__).resolve().parents[2] / "web/sample.epub"
    with zipfile.ZipFile(sample) as source, zipfile.ZipFile(
        out, "w", zipfile.ZIP_DEFLATED
    ) as target:
        for prefix in prefixes:
            for item in source.infolist():
                target.writestr(prefix + item.filename, source.read(item.filename))
        target.writestr("__MACOSX/._sample.epub", "Mac metadata, not a chapter")
    return out.getvalue()


def nested_semantic():
    html = '''<html><head><script>hidden script</script></head><body><h1>Semantic fixture</h1>
<blockquote><p>Quoted author statement.</p><p>Second quoted paragraph.</p></blockquote>
<ul><li><p>Nested list entry.</p><ul><li>Child entry.</li></ul><p>Parent continuation.</p></li></ul>
<table><tr><td><p>Column A value.</p></td><td><p>Column B value.</p></td></tr>
<tr><td>Empty neighbour</td><td></td></tr></table>
<pre><code>if ready:\n    proceed()</code></pre></body></html>'''
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("mimetype", "application/epub+zip")
        z.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
        z.writestr("book.opf", '<package><metadata><title>Semantic fixture</title></metadata><manifest><item id="c" href="c.xhtml"/></manifest><spine><itemref idref="c"/></spine></package>')
        z.writestr("c.xhtml", html)
    return out.getvalue()


def timeline_book(mode):
    if mode == "timeline-bible":
        title = "1919 和合本：创世记与路加福音"
        path = Path(__file__).resolve().parents[2] / "src/wise_reader/bible_data/cuvs.sqlite3"
        chapters = []
        with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
            for book, chapter in [("Gen", n) for n in (12, 16, 17, 18, 19, 21, 24, 25)] + [("Luke", 17), ("Gen", 26)]:
                label = db.execute("SELECT label FROM book WHERE id=?", (book,)).fetchone()[0]
                verses = db.execute(
                    "SELECT text FROM verse WHERE book=? AND chapter=? ORDER BY start_verse", (book, chapter),
                )
                chapters.append((f"{label} {chapter}", [row[0] for row in verses]))
    else:
        title = "Pride and Prejudice"
        chapters = [
            ("Chapter I", ["My dear Mr. Bennet,” said his lady to him one day, “have you heard that Netherfield Park is let at last?”"]),
            ("Chapter III", ["Mr. Bingley was good-looking and gentlemanlike; he had a pleasant countenance, and easy, unaffected manners. His sisters were fine women, with an air of decided fashion. His brother-in-law, Mr. Hurst, merely looked the gentleman; but his friend Mr. Darcy soon drew the attention of the room by his fine, tall person, handsome features, noble mien, and the report which was in general circulation within five minutes after his entrance, of his having ten thousand a year.",
                             "Elizabeth Bennet had been obliged, by the scarcity of gentlemen, to sit down for two dances; and during part of that time, Mr. Darcy had been standing near enough for her to overhear a conversation between him and Mr. Bingley, who came from the dance for a few minutes, to press his friend to join it.",
                             "Mr. Bingley had danced with her twice, and she had been distinguished by his sisters."]),
            ("Chapter IV", ["When Jane and Elizabeth were alone, the former, who had been cautious in her praise of Mr. Bingley before, expressed to her sister how very much she admired him."]),
        ]
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("mimetype", "application/epub+zip")
        z.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
        manifest = "".join(f'<item id="c{i}" href="c{i}.xhtml"/>' for i in range(len(chapters)))
        spine = "".join(f'<itemref idref="c{i}"/>' for i in range(len(chapters)))
        z.writestr("book.opf", f"<package><metadata><title>{escape(title)}</title></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>")
        for i, (heading, paragraphs) in enumerate(chapters):
            body = "".join(f"<p>{escape(paragraph)}</p>" for paragraph in paragraphs)
            z.writestr(f"c{i}.xhtml", f"<html><body><h1>{escape(heading)}</h1>{body}</body></html>")
    return out.getvalue()


if __name__ == "__main__":
    if sys.argv[1].startswith("timeline-"):
        sys.stdout.buffer.write(timeline_book(sys.argv[1]))
        sys.exit(0)
    if sys.argv[1] == "nested-semantic":
        sys.stdout.buffer.write(nested_semantic())
        sys.exit(0)
    modes = {
        "single": ["sample.epub/"],
        "nested": ["Export/Reading/sample.epub/"],
        "ambiguous": ["first.epub/", "second.epub/"],
        "unsafe": ["../sample.epub/"],
    }
    sys.stdout.buffer.write(wrapped(modes[sys.argv[1]]))
