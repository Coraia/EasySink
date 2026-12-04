"""Reviewed source expressions whose gloss is independent of the dictionary."""

import unicodedata
from bisect import bisect_right

from wise_reader.models import Annotation, Kind
from wise_reader.source_urls import overlaps_url

GLOSSES = {
    "arche": "始初 / 本源",
    "telos": "终局 / 目的",
    "sub specie aeternitatis": "在永恒的面向之下",
    "egeneto": "成了",
    "communicatio idiomatum": "属性相通",
    "communicatio apotelesmatum": "功用相通",
    "communicatio operationum": "功用相通",
    "communicatio charismatum": "恩赐相通",
    "communicatio gratiarum": "恩赐相通",
    "gratia unionis": "联合之恩",
    "energeia": "作用、运作",
    "unio mystica": "奥秘联合",
    "ordo salutis": "救恩次序",
    "imago dei": "上帝的形象",
    "sola fide": "唯独因信",
}
SOURCE = "curated-term"

_WORD_FORMS = {"communicationis": "communicatio"}


def _word_edge(text, pos):
    if pos < 0 or pos >= len(text):
        return True
    char = text[pos]
    return not (char.isalnum() or char == "_" or unicodedata.category(char).startswith("M"))


def _term_gap(text):
    return (
        bool(text)
        and text.count("\n") <= 1
        and all(char.isspace() or (char != "_" and unicodedata.category(char).startswith("P"))
                for char in text)
    )


def annotations(doc, blocks, urls):
    by_first = {}
    for term in GLOSSES:
        words = tuple(term.split())
        by_first.setdefault(words[0], []).append((words, term))
    if not by_first:
        return []
    tokens = doc.tokens
    starts = [block["start"] for block in blocks]
    matched = []
    for first, head in enumerate(tokens):
        key = head.key
        terms = by_first.get(_WORD_FORMS.get(key, key))
        if not terms or not _word_edge(doc.text, head.start - 1):
            continue
        index = bisect_right(starts, head.start) - 1
        if index < 0:
            continue
        block = blocks[index]
        italic = [span for span in block.get("inline_styles", ()) if span["kind"] == "italic"]
        for words, term in terms:
            last = first + len(words) - 1
            if last >= len(tokens) or tokens[last].sent_id != head.sent_id:
                continue
            end = tokens[last].end
            if end > block["end"] or not _word_edge(doc.text, end) or overlaps_url(urls, head.start, end):
                continue
            if any(
                tokens[i].key != word
                or not _term_gap(doc.text[tokens[i-1].end:tokens[i].start])
                for i, word in enumerate(words[1:], first + 1)
            ):
                continue
            offset = block["start"]
            italic_match = all(
                any(s["start"] <= t.start - offset and t.end - offset <= s["end"] for s in italic)
                for t in tokens[first:last + 1]
            )
            kind = Kind.WORD if first == last else Kind.PHRASE
            matched.append((italic_match, Annotation(
                first, last, kind, GLOSSES[term], doc.text[head.start:end],
                lemma=term, forced=True, source=SOURCE,
            )))

    # A phrase owns its entire token range. Italic is evidence only when two
    # overlapping table entries of equal length compete, not an admission rule.
    matched.sort(key=lambda pair: (pair[1].last_token - pair[1].first_token, pair[0]), reverse=True)
    chosen, occupied = [], set()
    for _, annotation in matched:
        span = range(annotation.first_token, annotation.last_token + 1)
        if occupied.isdisjoint(span):
            chosen.append(annotation)
            occupied.update(span)
    return chosen
