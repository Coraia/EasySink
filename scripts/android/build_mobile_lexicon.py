#!/usr/bin/env python3
"""Build a compact lossless mobile ECDICT SQLite database + gzip asset for Android."""
from __future__ import annotations

import argparse
import gzip
import shutil
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SRC = ROOT / "data" / "stardict.db"
DEFAULT_LEMMA = ROOT / "data" / "lemma.en.txt"
DEFAULT_OUT = ROOT / "android" / "app" / "src" / "main" / "assets" / "data" / "stardict.db.bin"

_CREATE_STARDICT = """
CREATE TABLE stardict (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL UNIQUE,
    word VARCHAR(64) COLLATE NOCASE NOT NULL UNIQUE,
    sw VARCHAR(64) COLLATE NOCASE NOT NULL,
    phonetic VARCHAR(64),
    definition TEXT,
    translation TEXT,
    pos VARCHAR(16),
    collins INTEGER DEFAULT 0,
    oxford INTEGER DEFAULT 0,
    tag VARCHAR(64),
    bnc INTEGER DEFAULT NULL,
    frq INTEGER DEFAULT NULL,
    exchange TEXT,
    detail TEXT,
    audio TEXT
)
"""

_CREATE_LEMMAS = """
CREATE TABLE lemmas (
    form TEXT PRIMARY KEY NOT NULL,
    base TEXT NOT NULL
)
"""


def _parse_lemmas(lemma_path: Path) -> list[tuple[str, str]]:
    pairs: dict[str, str] = {}
    if not lemma_path.exists():
        return []
    for raw in lemma_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith(";") or "->" not in line:
            continue
        left, right = line.split("->", 1)
        lemma = left.split("/", 1)[0].strip().lower()
        if not lemma:
            continue
        for raw_form in right.split(","):
            form = raw_form.split("/", 1)[0].strip().lower()
            if form and form != lemma and form not in pairs:
                pairs[form] = lemma
    return list(pairs.items())


def build_mobile_lexicon(src_db: Path, lemma_path: Path, out_gz: Path) -> dict[str, int]:
    if not src_db.exists():
        raise FileNotFoundError(f"Source lexicon not found: {src_db}")
    out_gz.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = out_gz.with_suffix("")
    if tmp_db.exists():
        tmp_db.unlink()

    lemma_pairs = _parse_lemmas(lemma_path)
    lemma_words = {lemma for _surf, lemma in lemma_pairs} | {surf for surf, _lemma in lemma_pairs}

    dst = sqlite3.connect(tmp_db)
    try:
        dst.execute("PRAGMA journal_mode=OFF")
        dst.execute("PRAGMA synchronous=OFF")
        dst.execute(_CREATE_STARDICT)
        dst.execute(_CREATE_LEMMAS)
        dst.executemany("INSERT OR IGNORE INTO lemmas(form, base) VALUES (?, ?)", lemma_pairs)

        dst.execute("ATTACH DATABASE ? AS src", (str(src_db),))
        dst.execute(
            """
            INSERT OR IGNORE INTO stardict
                (word, sw, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange, detail, audio)
            SELECT
                word, sw, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange, detail, ''
            FROM src.stardict
            WHERE frq > 0
               OR bnc > 0
               OR collins > 0
               OR oxford > 0
               OR (tag IS NOT NULL AND tag != '')
               OR (exchange IS NOT NULL AND exchange != '' AND translation IS NOT NULL AND translation != '')
            """
        )
        if lemma_words:
            dst.execute("CREATE TEMP TABLE wanted_words (word TEXT PRIMARY KEY COLLATE NOCASE)")
            dst.executemany("INSERT OR IGNORE INTO wanted_words(word) VALUES (?)", [(w,) for w in lemma_words])
            dst.execute(
                """
                INSERT OR IGNORE INTO stardict
                    (word, sw, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange, detail, audio)
                SELECT
                    s.word, s.sw, s.phonetic, s.definition, s.translation, s.pos, s.collins, s.oxford, s.tag, s.bnc, s.frq, s.exchange, s.detail, ''
                FROM src.stardict AS s
                JOIN wanted_words AS w ON s.word = w.word
                """
            )
        dst.commit()
        dst.execute("DETACH DATABASE src")
        dst.execute("CREATE INDEX idx_stardict_word_nocase ON stardict(word COLLATE NOCASE)")
        dst.execute("VACUUM")
        word_count = int(dst.execute("SELECT COUNT(*) FROM stardict").fetchone()[0])
        lemma_count = int(dst.execute("SELECT COUNT(*) FROM lemmas").fetchone()[0])
    finally:
        dst.close()

    tmp_gz = out_gz.with_suffix(out_gz.suffix + ".tmp")
    with tmp_db.open("rb") as src_f, gzip.open(tmp_gz, "wb", compresslevel=6) as gz_f:
        shutil.copyfileobj(src_f, gz_f, length=1024 * 1024)
    tmp_gz.replace(out_gz)
    raw_bytes = tmp_db.stat().st_size
    gz_bytes = out_gz.stat().st_size
    tmp_db.unlink(missing_ok=True)
    return {
        "words": word_count,
        "lemmas": lemma_count,
        "raw_bytes": raw_bytes,
        "gz_bytes": gz_bytes,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Build compact Android ECDICT lexicon asset.")
    parser.add_argument("--src", type=Path, default=DEFAULT_SRC)
    parser.add_argument("--lemma", type=Path, default=DEFAULT_LEMMA)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()
    stats = build_mobile_lexicon(args.src, args.lemma, args.out)
    print(
        f"Built {args.out}: words={stats['words']:,} lemmas={stats['lemmas']:,} "
        f"raw={stats['raw_bytes'] / (1024 * 1024):.1f}MB gz={stats['gz_bytes'] / (1024 * 1024):.1f}MB"
    )


if __name__ == "__main__":
    main()
