"""组装 tokenizer / L0 / L1 / L2 的管线。"""

from __future__ import annotations

from bisect import bisect_right
import hashlib
import json
from collections import OrderedDict
from contextlib import nullcontext
from threading import RLock

from wise_reader import content, curated_terms, l0, l1, l2, render, semantics
from wise_reader.l1 import LLMClient, NullLLM
from wise_reader.lexicon import Lexicon
from wise_reader.models import Annotation
from wise_reader.profile import ReaderProfile
from wise_reader.store import Store
from wise_reader.store import _now
from wise_reader.source_cache import SourceCache
from wise_reader.source_urls import overlaps_url, url_ranges
from wise_reader.tokenize import Document, parse


def text_hash(text: str) -> str:
    normalized = "\n".join(
        line.rstrip() for line in text.replace("\r\n", "\n").split("\n")
    )
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


class Engine:
    def __init__(
        self,
        lexicon: Lexicon,
        store: Store,
        llm: LLMClient | None = None,
        l1_enabled: bool = False,
    ):
        self.lexicon = lexicon
        self.store = store
        self.llm = llm or NullLLM()
        self.l1_enabled = l1_enabled
        # Only content-derived analysis is cached. Personal selection stays live.
        self._analysis = OrderedDict()
        self._analysis_lock = RLock()
        self._analysis_tokens = 0
        self._curated_cache = OrderedDict()
        self._source_cache = SourceCache(store, lexicon)

    def ingest(
        self, title: str, text: str, profile: ReaderProfile, analyze: bool = True
    ) -> dict:
        doc = parse(text)
        h = text_hash(text)
        l0_cands = l0.candidates(doc, self.lexicon)
        l1_cands, l1_stats = (
            self._l1(doc, h) if analyze else ([], {"pending": self.l1_enabled})
        )
        doc_id = self.store.save_document(
            title=title or _title_from(text),
            text=text,
            word_count=len(doc.tokens),
            text_hash=h,
            l0=[],
            l1=l1_cands,
        )
        # Seed warm analysis cache directly so the immediate present() skips re-parsing.
        words = semantics.contextualize(doc, l0_cands)
        expressions = list(l1_cands) + semantics.phrases(doc, self.lexicon)
        l1_json = json.dumps([a.to_dict() for a in l1_cands], ensure_ascii=False)
        row = {"id": doc_id, "text": text, "text_hash": h, "l1_json": l1_json}
        self._source_cache.save(row, words, expressions)
        self._cache_analysis((doc_id, h, l1_json), (doc, words, expressions))
        return self.present(doc_id, profile, l1_stats=l1_stats)

    def prepare_import(self, title, text, blocks):
        """Prepare content-derived analysis without touching the user Store."""
        doc = parse(text)
        candidates = l0.candidates(doc, self.lexicon)
        words = semantics.contextualize(doc, candidates)
        expressions = semantics.phrases(doc, self.lexicon)
        row = {
            "title": title or _title_from(text), "text": text,
            "word_count": len(doc.tokens), "text_hash": text_hash(text),
            "l0_json": "[]",
            "l1_json": "[]", "created_at": _now(),
        }
        return {
            "row": row,
            "version": hashlib.sha256(text.encode()).hexdigest(),
            "blocks": json.dumps(blocks, ensure_ascii=False),
            "analysis": self._source_cache.prepare(words, expressions),
            "cache_key": self._source_cache.key(row),
        }

    def persist_import(self, prepared, *, cache_analysis=True):
        """Caller owns the transaction; URL imports must bypass best-effort cache writes."""
        row = prepared["row"]
        doc_id = int(self.store.execute(
            "INSERT INTO document(title,text,word_count,text_hash,l0_json,l1_json,created_at) "
            "VALUES(?,?,?,?,?,?,?)", tuple(row[k] for k in (
                "title", "text", "word_count", "text_hash", "l0_json", "l1_json", "created_at"
            ))
        ).lastrowid)
        self.store.execute("INSERT INTO wr_content(doc_id,version,blocks) VALUES(?,?,?)",
                           (doc_id, prepared["version"], prepared["blocks"]))
        if cache_analysis:
            self._source_cache.save_prepared({**row, "id": doc_id}, prepared["analysis"], prepared["cache_key"])
        return {"id": doc_id, "title": row["title"], "word_count": row["word_count"]}

    def _l1(self, doc: Document, h: str, *, provider_wait=nullcontext) -> tuple[list[Annotation], dict]:
        client = self.llm
        enabled = self.l1_enabled and not isinstance(client, NullLLM)
        h = text_hash(
            h
            + "|punctuated-v2|"
            + getattr(client, "base_url", "")
            + "|"
            + getattr(client, "model", "offline")
        )
        cached = self.store.get_l1_cache(h)
        if cached is not None:
            return cached, {
                "raw": len(cached),
                "dropped": 0,
                "calls": 0,
                "cache_hit": True,
            }
        with provider_wait():
            kept, stats = l1.generate(doc, client, enabled=enabled)
        stats = {**stats, "cache_hit": False}
        if enabled and not stats.get("failed"):
            self.store.put_l1_cache(h, kept)
        return kept, stats

    def _source_analysis(self, row):
        key = (row["id"], row["text_hash"], row["l1_json"])
        with self._analysis_lock:
            cached = self._analysis.get(key)
            if cached is not None and cached[0].text == row["text"]:
                self._analysis.move_to_end(key)
                return cached
        doc = parse(row["text"])
        persisted = self._source_cache.load(row, doc)
        if persisted is not None:
            words, expressions = persisted
        else:
            words = semantics.contextualize(doc, l0.candidates(doc, self.lexicon))
            expressions = [Annotation.from_dict(d) for d in _loads(row["l1_json"])]
            # Old tokenization split PDF ligatures: reject shifted annotations.
            expressions = [
                a for a in expressions
                if 0 <= a.first_token <= a.last_token < len(doc.tokens)
                and doc.text[slice(*doc.slice(a.first_token, a.last_token))] == a.surface
            ]
            expressions += semantics.phrases(doc, self.lexicon)
            self._source_cache.save(row, words, expressions)
        result = (doc, words, expressions)
        self._cache_analysis(key, result)
        return result

    def _cache_analysis(self, key, result):
        doc = result[0]
        with self._analysis_lock:
            # Token and entry bounds prevent a collection of large books accumulating.
            previous = self._analysis.pop(key, None)
            if previous is not None:
                self._analysis_tokens -= len(previous[0].tokens)
            if len(doc.tokens) <= 150000:
                self._analysis[key] = result
                self._analysis_tokens += len(doc.tokens)
            while self._analysis and (
                self._analysis_tokens > 150000 or len(self._analysis) > 4
            ):
                _, removed = self._analysis.popitem(last=False)
                self._analysis_tokens -= len(removed[0].tokens)

    def _curated(self, doc_id, text_hash_val, version, doc, blocks, urls):
        ckey = (doc_id, text_hash_val, version, id(curated_terms.GLOSSES), len(curated_terms.GLOSSES))
        with self._analysis_lock:
            cached = self._curated_cache.get(ckey)
            if cached is not None:
                self._curated_cache.move_to_end(ckey)
                return cached
        computed = curated_terms.annotations(doc, blocks, urls)
        with self._analysis_lock:
            self._curated_cache[ckey] = computed
            while len(self._curated_cache) > 8:
                self._curated_cache.popitem(last=False)
        return computed

    def present(
        self,
        doc_id: int,
        profile: ReaderProfile,
        density: float | None = None,
        l1_stats: dict | None = None,
        compact: bool = False,
    ) -> dict:
        row = self.store.query_one(
            "SELECT id,title,text,word_count,text_hash,l1_json,created_at "
            "FROM document WHERE id=?", (doc_id,)
        )
        if row is None:
            raise KeyError(doc_id)
        doc, l0_cands, l1_cands = self._source_analysis(row)
        # Apply to every presentation, including old persisted and warm caches.
        # Keep canonical text/token IDs intact and free the budget for prose.
        urls = url_ranges(doc.text)
        if urls:
            l0_cands = [a for a in l0_cands if not overlaps_url(urls, *doc.slice(a.first_token, a.last_token))]
            l1_cands = [a for a in l1_cands if not overlaps_url(urls, *doc.slice(a.first_token, a.last_token))]
        verdicts = {
            r["target"]: r["verdict"]
            for r in self.store.query("SELECT * FROM wr_target")
        }
        from wise_reader.reading_learning import effective_profile
        from wise_reader.usage_feedback import engine_preferences
        from wise_reader.collections_source import utf16
        version, blocks = content.get_content(self.store, row)
        curated = self._curated(doc_id, row["text_hash"], version, doc, blocks, urls)
        baseline = l2.filter_candidates(l0_cands, l1_cands, profile, len(doc.tokens), density, verdicts, curated=curated)
        adjusted, learning_model = effective_profile(self.store, self.lexicon, profile)
        hidden_words, hidden_spans, forced = engine_preferences(
            self.store, doc_id, doc, blocks, lexicon=self.lexicon
        )
        all_hidden = hidden_words + hidden_spans
        if not all_hidden and not forced and adjusted == profile:
            shown = baseline
        else:
            force_spans = {(a.first_token, a.last_token) for a in forced}
            if all_hidden:
                merged = []
                for lo, hi in sorted(all_hidden):
                    if merged and lo <= merged[-1][1]:
                        merged[-1] = (merged[-1][0], max(merged[-1][1], hi))
                    else:
                        merged.append((lo, hi))
                m_starts = [lo for lo, _ in merged]
                def overlaps_hidden(start, end):
                    idx = bisect_right(m_starts, end - 1) - 1
                    return idx >= 0 and merged[idx][1] > start
            else:
                overlaps_hidden = None
            if overlaps_hidden is None and not force_spans:
                selected_words = l0_cands
            else:
                selected_words = [
                    a for a in l0_cands
                    if (not force_spans or (a.first_token, a.last_token) not in force_spans)
                    and (overlaps_hidden is None or not overlaps_hidden(*doc.slice(a.first_token, a.last_token)))
                ]
            if not hidden_spans and not force_spans:
                selected_phrases = l1_cands
            else:
                selected_phrases = [
                    a for a in l1_cands
                    if (not force_spans or (a.first_token, a.last_token) not in force_spans)
                    and (not hidden_spans or not any(
                        lo <= s and hi >= e
                        for s, e in (doc.slice(a.first_token, a.last_token),)
                        for lo, hi in hidden_spans
                    ))
                ]
            shown = l2.filter_candidates(selected_words + forced, selected_phrases, adjusted, len(doc.tokens), density, verdicts, curated=curated)
        frags = render.fragments(doc, shown) if not compact else []
        dens = profile.density if density is None else density
        baseline_annotations = []
        block_idx = 0
        block_count = len(blocks)
        for annotation in baseline:
            if annotation.forced:
                continue
            start, end = doc.slice(annotation.first_token, annotation.last_token)
            while block_idx < block_count and blocks[block_idx]["end"] < end:
                block_idx += 1
            if block_idx < block_count and blocks[block_idx]["start"] <= start:
                block = blocks[block_idx]
                btext = block["text"]
                rel_s = start - block["start"]
                rel_e = end - block["start"]
                if btext.isascii():
                    u_s, u_e = rel_s, rel_e
                else:
                    u_s = utf16(btext[:rel_s])
                    u_e = u_s + utf16(btext[rel_s:rel_e])
                baseline_annotations.append({"block_id": block["id"], "start": u_s, "end": u_e})
        rendered = []
        annotations = iter((a, *doc.slice(a.first_token, a.last_token)) for a in shown)
        current = next(annotations, None)
        for block in blocks:
            pieces = []
            pos = block["start"]
            while current is not None and current[1] < block["end"]:
                a, start, end = current
                current = next(annotations, None)
                if start < block["start"] or end > block["end"]:
                    continue
                if start > pos:
                    pieces.append({"type": "plain", "text": doc.text[pos:start]})
                pieces.append(
                    {
                        "type": "anno",
                        "text": doc.text[start:end],
                        "note": a.note,
                        "detail": a.detail,
                        "lemma": a.lemma,
                        "kind": a.kind.value,
                        "forced": a.forced,
                        "target": semantics.target(a),
                        "source": a.source
                        if a.kind.value == "word" or a.source != "dictionary"
                        else "model",
                        "start": start - block["start"],
                        "end": end - block["start"],
                    }
                )
                pos = end
            if pos < block["end"]:
                pieces.append({"type": "plain", "text": doc.text[pos : block["end"]]})
            rendered.append({**block, "fragments": pieces})
        chapter = self.store.query_one(
            "SELECT c.*, b.source FROM wr_chapter c JOIN wr_book b ON b.id=c.book_id"
            " WHERE c.doc_id=? ORDER BY c.id LIMIT 1", (doc_id,)
        )
        siblings = (
            self.store.query(
                "SELECT doc_id,title,idx FROM wr_chapter WHERE book_id=? ORDER BY idx",
                (chapter["book_id"],),
            )
            if chapter
            else []
        )
        result = {
            "id": doc_id,
            "adaptive_profile": learning_model,
            "baseline_annotations": baseline_annotations,
            "text": row["text"],
            "version": version,
            "blocks": rendered,
            "chapter": chapter,
            "chapters": siblings,
            "forced_count": sum(a.forced and a.source != curated_terms.SOURCE for a in shown),
            "automatic_count": sum(not a.forced for a in shown),
            "automatic_budget": max(1, round(len(doc.tokens) * dens / 100))
            if dens > 0
            else 0,
            "archived": bool(
                self.store.query_one(
                    "SELECT doc_id FROM wr_archive WHERE doc_id=?", (doc_id,)
                )
            ),
            "title": row["title"],
            "word_count": row["word_count"],
            "annotation_count": len(shown),
            "density": dens,
            "density_actual": round(100 * len(shown) / max(row["word_count"], 1), 2),
            "fragments": [f.to_dict() for f in frags],
            "fragment_count": len(frags),
            "l1": l1_stats or {"cache_hit": True},
            "created_at": row["created_at"],
        }

        if compact:
            # The Web reader consumes canonical blocks, never these duplicate copies.
            for field in ("text", "fragments", "fragment_count"):
                result.pop(field)
        return result

    def lookup(self, word: str) -> dict:
        return self.lexicon.lookup_payload(word)


def _title_from(text: str) -> str:
    line = text.strip().splitlines()[0] if text.strip() else "untitled"
    return line[:60]


def _loads(s: str) -> list:
    import json

    return json.loads(s)
