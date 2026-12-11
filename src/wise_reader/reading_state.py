"""Single source of truth for reading states (GLOSSARY.md: 未读 / 在读 / 读完)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from wise_reader.store import Store

ReadingStateValue = Literal["unread", "reading", "finished"]
FINISHED_SCROLL_RATIO = 0.98


@dataclass(frozen=True)
class ReadingState:
    reading_state: ReadingStateValue
    progress_percent: int
    last_read_at: str | None

    def as_dict(self) -> dict[str, object]:
        return {
            "reading_state": self.reading_state,
            "progress_percent": self.progress_percent,
            "last_read_at": self.last_read_at,
        }


@dataclass(frozen=True)
class ReadingStates:
    documents: dict[int, ReadingState]
    books: dict[int, ReadingState]
    progress_enabled: bool

    def for_document(self, doc_id: int) -> ReadingState:
        return self.documents.get(doc_id, ReadingState("unread", 0, None))

    def for_book(self, book_id: int) -> ReadingState:
        return self.books.get(book_id, ReadingState("unread", 0, None))


def _max_ts(*values: str | None) -> str | None:
    present = [v for v in values if v]
    return max(present) if present else None


def _clamp_ratio(ratio: float) -> float:
    return max(0.0, min(1.0, float(ratio)))


def compute_reading_states(store: Store) -> ReadingStates:
    """Compute reading states for documents and books from reading_log and (if enabled) wr_progress."""
    progress_enabled = store.is_plugin_enabled("progress", True)

    finished_at_by_doc: dict[int, str] = {
        r["doc_id"]: r["finished_at"]
        for r in store.query(
            "SELECT doc_id, MAX(finished_at) AS finished_at FROM reading_log GROUP BY doc_id"
        )
    }

    progress_by_doc: dict[int, dict] = {}
    if progress_enabled:
        progress_by_doc = {
            r["doc_id"]: r
            for r in store.query("SELECT doc_id, scroll_ratio, updated_at FROM wr_progress")
        }

    doc_states: dict[int, ReadingState] = {}
    for doc_id in set(finished_at_by_doc) | set(progress_by_doc):
        fin_at = finished_at_by_doc.get(doc_id)
        prog = progress_by_doc.get(doc_id)
        last_read_at = _max_ts(prog["updated_at"] if prog else None, fin_at)
        if fin_at is not None or (
            prog is not None and float(prog["scroll_ratio"]) >= FINISHED_SCROLL_RATIO
        ):
            doc_states[doc_id] = ReadingState("finished", 100, last_read_at)
        elif prog is not None:
            pct = min(99, max(0, round(_clamp_ratio(prog["scroll_ratio"]) * 100)))
            doc_states[doc_id] = ReadingState("reading", pct, last_read_at)

    book_states: dict[int, ReadingState] = {}
    if store.is_plugin_enabled("library", True):
        chapters_by_book: dict[int, list[int]] = {}
        for row in store.query("SELECT book_id, doc_id FROM wr_chapter ORDER BY book_id, idx"):
            chapters_by_book.setdefault(row["book_id"], []).append(row["doc_id"])

        for book_id, doc_ids in chapters_by_book.items():
            fin_times = [finished_at_by_doc[d] for d in doc_ids if d in finished_at_by_doc]
            prog_times = [progress_by_doc[d]["updated_at"] for d in doc_ids if d in progress_by_doc]
            last_read_at = _max_ts(*fin_times, *prog_times)

            all_chapters_finished = (
                progress_enabled
                and bool(doc_ids)
                and all(
                    d in progress_by_doc
                    and float(progress_by_doc[d]["scroll_ratio"]) >= FINISHED_SCROLL_RATIO
                    for d in doc_ids
                )
            )
            if fin_times or all_chapters_finished:
                book_states[book_id] = ReadingState("finished", 100, last_read_at)
            elif progress_enabled and prog_times:
                total_ratio = sum(
                    _clamp_ratio(progress_by_doc[d]["scroll_ratio"]) if d in progress_by_doc else 0.0
                    for d in doc_ids
                )
                pct = min(99, max(0, round((total_ratio / len(doc_ids)) * 100)))
                book_states[book_id] = ReadingState("reading", pct, last_read_at)

    return ReadingStates(
        documents=doc_states,
        books=book_states,
        progress_enabled=progress_enabled,
    )
