"""Reviewed source expressions whose gloss is independent of the dictionary."""

import unicodedata
from bisect import bisect_right

from wise_reader.models import Annotation, Kind
from wise_reader.source_urls import overlaps_url

GLOSSES = {
    # Greek theological terms
    "arche": "始初 / 本源",
    "telos": "终局 / 目的",
    "egeneto": "成了",
    "energeia": "作用、运作",
    "kenosis": "虚己 / 倒空",
    "ekklesia": "教会 / 会众",
    "metanoia": "悔改 / 心意回转",
    "pneuma": "灵 / 圣灵",
    "baptizo": "施洗 / 浸入",
    "diatheke": "约 / 遗约",
    "psuche": "魂 / 生命",
    "pistis": "信 / 信心",
    "soma": "身体",
    "morphe": "本质形象 / 形态",
    "charis": "恩典",
    "ousia": "本质 / 本体",
    "diakonia": "服侍 / 事奉",
    "dikaiosune": "义 / 公义",
    "sarx": "肉体 / 血气",
    "aletheia": "真理",
    "hamartia": "罪",
    "palingenesia": "重生 / 复兴",
    # English loanwords / homographs: admitted only when italicized (see ITALIC_ONLY)
    "logos": "道 / 圣言",
    "parousia": "再临 / 降临",
    "sheol": "阴间 / 冥府",
    "hades": "阴间 / 冥府",
    # Latin theological terms and phrases
    "sub specie aeternitatis": "在永恒的面向之下",
    "communicatio idiomatum": "属性相通",
    "communicatio apotelesmatum": "功用相通",
    "communicatio operationum": "功用相通",
    "communicatio charismatum": "恩赐相通",
    "communicatio gratiarum": "恩赐相通",
    "gratia unionis": "联合之恩",
    "unio mystica": "奥秘联合",
    "ordo salutis": "救恩次序",
    "imago dei": "上帝的形象",
    "sola fide": "唯独因信",
    "passio magna": "大受苦 / 受难的极致",
    "incarnatio": "道成肉身",
    "exinanitio": "虚己 / 倒空",
    "praepositiones distinctionales": "区分性介词",
    "communio sanctorum": "圣徒相通",
    "ex opere operato": "因礼仪本身生效",
    "opera ad extra": "向外的作为 / 对受造界的工作",
    "opera ad intra": "向内的作为 / 三一神内在的工作",
    "limbus patrum": "先祖林布 / 古圣徒拘留所",
    "pactum salutis": "救赎之约",
    "pactum": "约 / 盟约",
    "vocatio": "呼召",
    "regeneratio": "重生",
    "poenitentia": "悔改 / 痛悔",
    "justificatio": "称义",
    "foedus": "盟约 / 圣约",
    "testamentum": "约 / 遗约",
    "consummatio saeculi": "世代的终结",
}
SOURCE = "curated-term"

# Loanwords or homographs with common non-theological English senses (e.g.
# "company logos", Greek mythology "Hades"): require italic evidence on the
# base spelling so ordinary prose is never forced into a theological gloss.
ITALIC_ONLY = frozenset({"logos", "parousia", "sheol", "hades"})

_WORD_FORMS = {
    "communicationis": "communicatio",
    "consummatione": "consummatio",
    # Greek oblique / inflected forms
    "pisteos": "pistis",
    "pistei": "pistis",
    "pistin": "pistis",
    "sarkos": "sarx",
    "hamartias": "hamartia",
    "logou": "logos",
    "pneumatos": "pneuma",
    "somatos": "soma",
    "charitos": "charis",
    "diathekes": "diatheke",
    "ekklesias": "ekklesia",
    "metanoias": "metanoia",
    "aletheias": "aletheia",
    "psuches": "psuche",
    "ousias": "ousia",
    "morphes": "morphe",
    "diakonias": "diakonia",
    "dikaiosunes": "dikaiosune",
    "palingenesias": "palingenesia",
    # Latin oblique forms
    "incarnationis": "incarnatio",
    "incarnatione": "incarnatio",
    "exinanitionis": "exinanitio",
    "exinanitione": "exinanitio",
    "vocationis": "vocatio",
    "vocatione": "vocatio",
    "regenerationis": "regeneratio",
    "regeneratione": "regeneratio",
    "justificationis": "justificatio",
    "justificatione": "justificatio",
    "poenitentiae": "poenitentia",
    "pacti": "pactum",
    "pacto": "pactum",
    "foederis": "foedus",
    "foedere": "foedus",
    "testamenti": "testamentum",
    "testamento": "testamentum",
}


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


_BY_FIRST_CACHE: tuple[int, int, dict[str, list[tuple[tuple[str, ...], str]]]] | None = None


def _index_glosses():
    global _BY_FIRST_CACHE
    sig = (id(GLOSSES), len(GLOSSES))
    if _BY_FIRST_CACHE is not None and _BY_FIRST_CACHE[:2] == sig:
        return _BY_FIRST_CACHE[2]
    by_first: dict[str, list[tuple[tuple[str, ...], str]]] = {}
    for term in GLOSSES:
        words = tuple(term.split())
        by_first.setdefault(words[0], []).append((words, term))
    _BY_FIRST_CACHE = (sig[0], sig[1], by_first)
    return by_first


def annotations(doc, blocks, urls):
    by_first = _index_glosses()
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
        italic = [span for span in (block.get("inline_styles") or ()) if span["kind"] == "italic"]
        for words, term in terms:
            last = first + len(words) - 1
            if last >= len(tokens) or tokens[last].sent_id != head.sent_id:
                continue
            end = tokens[last].end
            if end > block["end"] or not _word_edge(doc.text, end) or overlaps_url(urls, head.start, end):
                continue
            if any(
                _WORD_FORMS.get(tokens[i].key, tokens[i].key) != word
                or not _term_gap(doc.text[tokens[i-1].end:tokens[i].start])
                for i, word in enumerate(words[1:], first + 1)
            ):
                continue
            offset = block["start"]
            italic_match = all(
                any(s["start"] <= t.start - offset and t.end - offset <= s["end"] for s in italic)
                for t in tokens[first:last + 1]
            )
            if term in ITALIC_ONLY and key == term and not italic_match:
                continue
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
