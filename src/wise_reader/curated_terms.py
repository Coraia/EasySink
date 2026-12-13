"""Reviewed source expressions whose gloss is independent of the dictionary."""

import re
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
    "ek": "出 / 从……而出",
    "kaleo": "呼召",
    "metanoia": "悔改 / 心意回转",
    "pneuma": "灵 / 圣灵",
    "baptizo": "施洗 / 浸入",
    "diatheke": "约 / 遗约",
    "psuche": "魂 / 生命",
    "pistis": "信 / 信心",
    "pisteuein": "相信 / 信靠（不定式）",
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
    "theos": "上帝 / 神",
    "metanoeo": "悔改 / 回转",
    "bapto": "浸 / 蘸",
    "hagios": "圣洁的 / 圣徒",
    "mesites": "中保 / 调停者",
    "presbuteros": "长老",
    "presbuteroi": "长老（复数）",
    "hoi neoteroi": "较年轻的人（复数）",
    "aggeloi": "使者 / 天使（复数）",
    "diakonoi": "仆人 / 执事（复数）",
    "episkopoi": "监督 / 主教（复数）",
    "poimenes": "牧者 / 牧人（复数）",
    "hegoumenoi": "治理者 / 引导者（复数）",
    "proistamenoi": "管理者 / 治理者（复数）",
    "kuberneseis": "治理 / 治理的恩赐（复数）",
    "didaskalia": "教义 / 教导",
    "agapae": "爱筵",
    "nous": "心智 / 理性",
    "eudokia": "美意 / 喜悦",
    # Hebrew theological terms
    "yahweh": "耶和华",
    "elohim": "上帝 / 神",
    "adonai": "主 / 我主",
    "qahal": "会众 / 集会",
    "berith": "约 / 盟约",
    "edhah": "会众 / 社群",
    "ruach": "灵 / 气息",
    "nephesh": "魂 / 生命",
    # Theological terms that also appear as English loanwords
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
    "communio fidelium": "信徒相通",
    "coetus fidelium": "信徒的聚会 / 群体",
    "mater fidelium": "信徒之母",
    "jus divinum": "神圣权柄 / 神授之权",
    "ex opere operato": "因礼仪本身生效",
    "opera ad extra": "向外的作为 / 对受造界的工作",
    "opera ad intra": "向内的作为 / 三一神内在的工作",
    "status generis": "类属状态 / 身份地位",
    "status modi": "样式状态 / 存在形态",
    "fides caritate formata": "由爱成全之信",
    "fides formata": "成形之信 / 由爱成全的信",
    "fides informis": "未成形之信 / 缺乏爱的信",
    "fides": "信 / 信心",
    "fiducia": "信靠 / 笃信",
    "notitia": "认知 / 真理知识",
    "assensus": "认同 / 同意",
    "credo": "信经 / 信条",
    "bona fide": "真诚的 / 善意的",
    "providentia": "护理 / 神的护理",
    "regnum gratiae": "恩典之国",
    "regnum potentiae": "权能之国",
    "regnum gloriae": "荣耀之国",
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
    "actu primo": "第一实现 / 潜能已具（能力层面）",
    "actu secundo": "第二实现 / 实际运作（行动层面）",
    # Citation / comparison abbreviations
    "comp": "参见 / 比较（compare 缩写）",
    "cp": "参见 / 比较（compare 缩写）",
}
SOURCE = "curated-term"

# Homographs / loanwords with common non-theological English or mythology senses
# (e.g. "company logos", Greek myth "Hades", business "credo", British "nous").
# Require italic evidence or theological document context (plus capitalization
# for "Logos") so ordinary non-theological books are never mis-glossed. Very
# short etymological roots require both italic evidence and theological context.
ITALIC_ONLY = frozenset({"logos"})
CONTEXT_GATED = frozenset({"logos", "hades", "credo", "nous"})
ITALIC_CONTEXT_GATED = frozenset({"ek", "kaleo"})
ABBREV_CITE_ONLY = frozenset({"comp", "cp"})
_ABBREV_CITE = re.compile(r"^\.\s*(?:\d|also\b|pp?\.|vol\.|chap\.|[A-Z])")
_THEOLOGY_SIGNALS = frozenset({
    "christ", "scripture", "scriptural", "theology", "theological", "dogmatics",
    "dogmatic", "trinity", "triune", "salvation", "redemption", "covenant",
    "resurrection", "apostle", "gospel", "testament", "reformed", "ecclesiology",
    "christology", "soteriology", "eschatology", "church", "bible", "biblical",
    "kuyper", "bavinck", "berkhof", "calvin", "augustine",
    "sheol", "parousia", "passio", "communicatio", "ordo", "pactum", "opera",
    "fides", "communio", "mater", "regnum", "imago", "sola", "gratia", "unio",
    "praepositiones", "limbus", "consummatio", "pneuma", "psuche", "kenosis",
    "hamartia", "ekklesia", "charis", "pistis", "pisteuein", "theos", "yahweh",
    "elohim", "adonai", "qahal", "berith", "edhah", "ruach", "nephesh",
})
_BIBLIO_HEAD = re.compile(r"^\s*(?:literature|bibliography|references)\s*:", re.IGNORECASE)
_PAGE_CITE = re.compile(r"\bpp?\.\s*\d+")
_FOLLOWING_CITE = re.compile(r"^\s*,\s*(?:pp?\.|vol\.|chap\.)\s*\d", re.IGNORECASE)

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
    "theou": "theos",
    "hagiou": "hagios",
    "hagioi": "hagios",
    "eudokias": "eudokia",
    "noos": "nous",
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
    "providentiae": "providentia",
    "fiduciae": "fiducia",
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


def _is_theological_doc(tokens):
    for token in tokens:
        key = token.key
        norm = _WORD_FORMS.get(key, key)
        if norm in _THEOLOGY_SIGNALS:
            return True
        if "-" in key:
            for part in key.split("-"):
                if _WORD_FORMS.get(part, part) in _THEOLOGY_SIGNALS:
                    return True
    return False


def _is_bibliography_block(text):
    return bool(_BIBLIO_HEAD.match(text)) or len(_PAGE_CITE.findall(text)) >= 3


def _admits_term(term, raw_surface, surface_key, italic_match, theology_doc):
    if term in ITALIC_CONTEXT_GATED and surface_key == term:
        return italic_match and theology_doc
    if term not in CONTEXT_GATED or surface_key != term:
        return True
    if term == "logos":
        return italic_match or (raw_surface[:1].isupper() and theology_doc)
    return italic_match or theology_doc


def _match_hyphenated_compound(head, italic_match, theology_doc):
    if "-" not in head.key:
        return None
    raw_parts = head.text.split("-")
    key_parts = head.key.split("-")
    if len(raw_parts) != len(key_parts) or any(not p for p in key_parts):
        return None
    matched_terms = []
    notes = []
    for raw_part, part_key in zip(raw_parts, key_parts):
        term = _WORD_FORMS.get(part_key, part_key)
        if term not in GLOSSES or " " in term:
            continue
        if not _admits_term(term, raw_part, part_key, italic_match, theology_doc):
            continue
        matched_terms.append(term)
        note = GLOSSES[term]
        if note not in notes:
            notes.append(note)
    if not matched_terms:
        return None
    lemma = matched_terms[0] if len(set(matched_terms)) == 1 else "-".join(matched_terms)
    return lemma, "；".join(notes)


def annotations(doc, blocks, urls):
    by_first = _index_glosses()
    if not by_first:
        return []
    tokens = doc.tokens
    theology_doc = _is_theological_doc(tokens)
    starts = [block["start"] for block in blocks]
    biblio_blocks = {
        i for i, b in enumerate(blocks)
        if _is_bibliography_block(doc.text[b["start"]:b["end"]])
    }
    matched = []
    for first, head in enumerate(tokens):
        key = head.key
        terms = by_first.get(_WORD_FORMS.get(key, key))
        has_hyphen = "-" in key
        if (not terms and not has_hyphen) or not _word_edge(doc.text, head.start - 1):
            continue
        index = bisect_right(starts, head.start) - 1
        if index < 0 or index in biblio_blocks:
            continue
        block = blocks[index]
        italic = [span for span in (block.get("inline_styles") or ()) if span["kind"] == "italic"]
        offset = block["start"]
        if terms:
            for words, term in terms:
                last = first + len(words) - 1
                if last >= len(tokens) or tokens[last].sent_id != head.sent_id:
                    continue
                end = tokens[last].end
                if end > block["end"] or not _word_edge(doc.text, end) or overlaps_url(urls, head.start, end):
                    continue
                if _FOLLOWING_CITE.match(doc.text[end : min(block["end"], end + 24)]):
                    continue
                if any(
                    _WORD_FORMS.get(tokens[i].key, tokens[i].key) != word
                    or not _term_gap(doc.text[tokens[i-1].end:tokens[i].start])
                    for i, word in enumerate(words[1:], first + 1)
                ):
                    continue
                italic_match = all(
                    any(s["start"] <= t.start - offset and t.end - offset <= s["end"] for s in italic)
                    for t in tokens[first:last + 1]
                )
                if term in ABBREV_CITE_ONLY:
                    if not _ABBREV_CITE.match(doc.text[end : min(block["end"], end + 24)]):
                        continue
                if not _admits_term(term, head.text, key, italic_match, theology_doc):
                    continue
                kind = Kind.WORD if first == last else Kind.PHRASE
                matched.append((italic_match, Annotation(
                    first, last, kind, GLOSSES[term], doc.text[head.start:end],
                    lemma=term, forced=True, source=SOURCE,
                )))
        elif has_hyphen:
            end = head.end
            if end > block["end"] or not _word_edge(doc.text, end) or overlaps_url(urls, head.start, end):
                continue
            if _FOLLOWING_CITE.match(doc.text[end : min(block["end"], end + 24)]):
                continue
            italic_match = any(
                s["start"] <= head.start - offset and head.end - offset <= s["end"] for s in italic
            )
            compound = _match_hyphenated_compound(head, italic_match, theology_doc)
            if compound is not None:
                lemma, note = compound
                matched.append((italic_match, Annotation(
                    first, first, Kind.WORD, note, doc.text[head.start:end],
                    lemma=lemma, forced=True, source=SOURCE,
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
