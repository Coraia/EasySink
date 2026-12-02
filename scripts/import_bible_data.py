"""Import the pinned simplified 1919 CUV release into an offline Bible database."""

import argparse
import hashlib
import json
import sqlite3
import tarfile
from pathlib import Path

SHA256 = "27317850bdece19f58c1eb3113db74c90dea7241827453eed6a65148c0476c73"
SOURCE_CODES = """
GEN EXO LEV NUM DEU JOS JDG RUT 1SA 2SA 1KI 2KI 1CH 2CH EZR NEH EST JOB PSA PRO ECC SNG
ISA JER LAM EZK DAN HOS JOL AMO OBA JON MIC NAM HAB ZEP HAG ZEC MAL MAT MAR LUK JHN ACT
ROM 1CO 2CO GAL EPH PHP COL 1TH 2TH 1TI 2TI TIT PHM HEB JAS 1PE 2PE 1JN 2JN 3JN JUD REV
""".split()
OSIS = """
Gen Exod Lev Num Deut Josh Judg Ruth 1Sam 2Sam 1Kgs 2Kgs 1Chr 2Chr Ezra Neh Esth Job Ps Prov Eccl Song
Isa Jer Lam Ezek Dan Hos Joel Amos Obad Jonah Mic Nah Hab Zeph Hag Zech Mal Matt Mark Luke John Acts
Rom 1Cor 2Cor Gal Eph Phil Col 1Thess 2Thess 1Tim 2Tim Titus Phlm Heb Jas 1Pet 2Pet 1John 2John 3John Jude Rev
""".split()
DATA = Path(__file__).resolve().parents[1] / "src/wise_reader/bible_data"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--output", type=Path, default=DATA)
    args = parser.parse_args()
    if hashlib.sha256(args.archive.read_bytes()).hexdigest() != SHA256:
        parser.error("Archive SHA-256 does not match the pinned CUV v1.0.0 release")
    codes = dict(zip(SOURCE_CODES, OSIS, strict=True))
    with tarfile.open(args.archive) as bundle:
        rows = [json.loads(line) for line in bundle.extractfile("./data/cuv-all.jsonl")]
        license_text = bundle.extractfile("./LICENSE").read()
    if len(rows) != 31103 or {r["book_code"] for r in rows} != codes.keys():
        parser.error("Unexpected verse count or canon")
    labels = {codes[r["book_code"]]: r["book"] for r in rows}
    verses = [(codes[r["book_code"]], r["chapter"], r["verse"], r["verse"], r["text"]) for r in rows]
    args.output.mkdir(parents=True, exist_ok=True)
    path = args.output / "cuvs.sqlite3"
    staging = path.with_suffix(".new")
    try:
        with sqlite3.connect(staging) as db:
            db.executescript("""
                CREATE TABLE book(id TEXT PRIMARY KEY, label TEXT NOT NULL) WITHOUT ROWID;
                CREATE TABLE verse(
                    book TEXT NOT NULL, chapter INTEGER NOT NULL CHECK(chapter BETWEEN 1 AND 150),
                    start_verse INTEGER NOT NULL CHECK(start_verse BETWEEN 1 AND 176),
                    end_verse INTEGER NOT NULL CHECK(end_verse BETWEEN start_verse AND 176),
                    text TEXT NOT NULL CHECK(length(text) > 0),
                    PRIMARY KEY(book, chapter, start_verse)
                ) WITHOUT ROWID;
            """)
            db.executemany("INSERT INTO book VALUES (?, ?)", sorted(labels.items()))
            db.executemany("INSERT INTO verse VALUES (?, ?, ?, ?, ?)", sorted(verses))
        staging.replace(path)
    finally:
        staging.unlink(missing_ok=True)
    (args.output / "cuvs-LICENSE.txt").write_bytes(license_text)
    print(f"{len(verses):,} verses in {len(labels)} books; {path.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
