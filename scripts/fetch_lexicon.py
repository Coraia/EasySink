"""拉取 ECDICT 词库与 lemma 表，构建本地查询索引。

数据来源：https://github.com/skywind3000/ECDICT (MIT)
"""

from __future__ import annotations

import sqlite3
import sys
import urllib.request
import zipfile
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "data"

SQLITE_ZIP = "https://github.com/skywind3000/ECDICT/releases/download/1.0.28/ecdict-sqlite-28.zip"
LEMMA_TXT = "https://raw.githubusercontent.com/skywind3000/ECDICT/master/lemma.en.txt"


def _download(url: str, dest: Path) -> None:
    if dest.exists():
        print(f"[skip] {dest.name} 已存在")
        return
    print(f"[get ] {url}")
    tmp = dest.with_suffix(dest.suffix + ".part")

    def progress(count: int, block: int, total: int) -> None:
        if total > 0:
            pct = min(100, count * block * 100 // total)
            print(f"\r       {pct:3d}%  {count * block // 1048576}MB", end="", flush=True)

    urllib.request.urlretrieve(url, tmp, reporthook=progress)
    print()
    tmp.rename(dest)


def _parse_lemmas(lemma_path: Path) -> list[tuple[str, str]]:
    table: dict[str, str] = {}
    if not lemma_path.exists():
        return []
    with open(lemma_path, encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith(";") or "->" not in line:
                continue
            head, _, forms = line.partition("->")
            base = head.split("/")[0].strip().lower()
            for form in forms.split(","):
                form = form.split("/")[0].strip().lower()
                if form and form != base:
                    table.setdefault(form, base)
    return sorted(table.items())


def compact_lexicon(db_path: Path, lemma_path: Path | None = None) -> None:
    """Rebuild stardict.db as a compact WITHOUT ROWID database with embedded lemmas.

    Keeps 100% of dictionary entries and queried columns while dropping redundant
    indexes (~592 MB) and unused sw/audio columns, cutting disk size by ~72%.
    """
    # A development slot references its sealed dictionary. Never open that
    # reference or another read-only baseline with a SQLite write connection.
    db_path = Path(db_path)
    if (db_path.is_symlink() or not db_path.is_file()
            or not db_path.stat().st_mode & 0o222
            or not db_path.parent.stat().st_mode & 0o222):
        raise ValueError("Dictionary compaction requires an independent writable file and directory")
    lemma_path = Path(lemma_path) if lemma_path is not None else db_path.parent / "lemma.en.txt"

    # Skip rebuild when already compacted with embedded lemmas & band_sample index.
    check = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        names = {r[0] for r in check.execute("SELECT name FROM sqlite_master WHERE type IN ('table','index')")}
    finally:
        check.close()
    if {"stardict", "lemmas", "idx_band_sample"} <= names and "stardict_3" not in names:
        print(f"[skip] 词库已压缩：{db_path} ({db_path.stat().st_size / 1048576:.0f}MB)")
        return

    before_mb = db_path.stat().st_size / 1048576
    tmp_path = db_path.with_suffix(".compact.tmp")
    if tmp_path.exists():
        tmp_path.unlink()

    print("[pack] 压缩词库并内嵌词形还原表…")
    con = sqlite3.connect(tmp_path)
    try:
        con.execute("PRAGMA page_size = 8192")
        con.execute("PRAGMA journal_mode = OFF")
        con.execute("PRAGMA synchronous = OFF")
        con.execute("PRAGMA temp_store = MEMORY")
        con.execute("PRAGMA cache_size = -200000")
        con.execute("""
            CREATE TABLE stardict (
                word TEXT PRIMARY KEY COLLATE NOCASE,
                phonetic TEXT,
                definition TEXT,
                translation TEXT,
                pos TEXT,
                collins INTEGER DEFAULT 0,
                oxford INTEGER DEFAULT 0,
                tag TEXT,
                bnc INTEGER DEFAULT 0,
                frq INTEGER DEFAULT 0,
                exchange TEXT,
                detail TEXT
            ) WITHOUT ROWID
        """)
        con.execute("""
            CREATE TABLE lemmas (
                form TEXT PRIMARY KEY,
                base TEXT NOT NULL
            ) WITHOUT ROWID
        """)
        src_uri = db_path.resolve().as_uri() + "?mode=ro&immutable=1"
        con.execute(f"ATTACH DATABASE '{src_uri}' AS src")
        con.execute("""
            INSERT INTO stardict(
                word, phonetic, definition, translation, pos,
                collins, oxford, tag, bnc, frq, exchange, detail
            )
            SELECT word,
                   NULLIF(phonetic, ''),
                   NULLIF(definition, ''),
                   NULLIF(translation, ''),
                   NULLIF(pos, ''),
                   COALESCE(collins, 0),
                   COALESCE(oxford, 0),
                   NULLIF(tag, ''),
                   COALESCE(bnc, 0),
                   COALESCE(frq, 0),
                   NULLIF(exchange, ''),
                   NULLIF(detail, '')
            FROM src.stardict
            ORDER BY word COLLATE NOCASE
        """)
        con.commit()
        con.execute("DETACH DATABASE src")

        lemmas = _parse_lemmas(lemma_path)
        if lemmas:
            con.executemany("INSERT INTO lemmas(form, base) VALUES(?, ?)", lemmas)
        con.execute(
            "CREATE INDEX idx_band_sample ON stardict(frq) "
            "WHERE frq > 0 AND translation IS NOT NULL"
        )
        con.commit()
        con.execute("PRAGMA optimize")
        total = con.execute("SELECT COUNT(*) FROM stardict").fetchone()[0]
        ranked = con.execute("SELECT COUNT(*) FROM stardict WHERE frq > 0").fetchone()[0]
    except Exception:
        con.close()
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    con.close()
    tmp_path.replace(db_path)
    after_mb = db_path.stat().st_size / 1048576
    print(f"[ok  ] 词条 {total:,} 条（{ranked:,} 条有 COCA 词频，{len(lemmas):,} 条词形映射），"
          f"{before_mb:.0f}MB → {after_mb:.0f}MB")


def build_indexes(db_path: Path) -> None:
    compact_lexicon(db_path)


def main() -> int:
    DATA.mkdir(exist_ok=True)

    zip_path = DATA / "ecdict-sqlite.zip"
    db_path = DATA / "stardict.db"

    if not db_path.exists():
        _download(SQLITE_ZIP, zip_path)
        print("[unzip] 解压中…")
        with zipfile.ZipFile(zip_path) as zf:
            for name in zf.namelist():
                if name.endswith(".db"):
                    with zf.open(name) as src, open(db_path, "wb") as dst:
                        while chunk := src.read(1 << 20):
                            dst.write(chunk)
                    break
            else:
                print(f"[err ] 压缩包内未找到 .db 文件：{zf.namelist()}")
                return 1
        zip_path.unlink()
    else:
        print("[skip] stardict.db 已存在")

    _download(LEMMA_TXT, DATA / "lemma.en.txt")
    build_indexes(db_path)
    print(f"[done] 词库就绪：{db_path} ({db_path.stat().st_size / 1048576:.0f}MB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
