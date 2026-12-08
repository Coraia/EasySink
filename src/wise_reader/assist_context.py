"""Bounded source context and durable receipts for explicit context explanations."""

from __future__ import annotations

import hashlib
import json
from bisect import bisect_left, bisect_right

from fastapi import HTTPException

from wise_reader.tokenize import sentence_spans

PROTOCOL = "context-meaning-v23"
LIMIT = 6000


def units(text):
    return len(text.encode("utf-16-le")) // 2


def text_block(block):
    return bool(block.get("text", "").strip()) and not (
        block.get("asset_url") and block.get("type") in {"image", "image_fallback", "formula", "table"}
    )


def is_non_body(block):
    return bool(block.get("pdf_role") or block.get("type") == "footnote")


def body_blocks(blocks, parts):
    selected = {part.block_id for part in parts}
    return [b for b in blocks if not is_non_body(b) or b["id"] in selected]


def paragraph_bounds(blocks, indexes, first, last):
    left, right = first, last + 1
    if not blocks[first].get("source_page"):
        while left > 0 and text_block(blocks[left - 1]):
            left -= 1
        while right < len(blocks) and text_block(blocks[right]):
            right += 1
        return left, right
    one, two = blocks[first].get("paragraph_group"), blocks[last].get("paragraph_group")
    if one:
        left = min(indexes[id] for id in one["blocks"])
    if two:
        right = max(indexes[id] for id in two["blocks"]) + 1
    return left, right


def assemble(blocks, texts, length):
    offsets, pieces, position = [], [], 0
    for i, (block, text) in enumerate(zip(blocks, texts)):
        if i:
            group = block.get("paragraph_group")
            separator = blocks[i - 1].get("prose_separator", " ") if group and group == blocks[i - 1].get("paragraph_group") else "\n\n"
            pieces.append(separator)
            position += len(separator)
        offsets.append(position)
        pieces.append(text)
        position += length(text)
    return "".join(pieces), offsets


def source_revision(block):
    return ({"doc_id": block["prose_doc_id"], "revision": block["prose_revision"]}
            if "prose_revision" in block else {})


def sentence_ranges(blocks, indexes, parts):
    """Map the sentences intersecting a selection to Python offsets within blocks."""
    first, last = indexes[parts[0].block_id], indexes[parts[-1].block_id]
    left, right = paragraph_bounds(blocks, indexes, first, last)
    texts = [b["text"] for b in blocks[left:right]]
    joined, offsets = assemble(blocks[left:right], texts, len)
    start = offsets[first - left] + len(texts[first - left].encode("utf-16-le")[:parts[0].start * 2].decode("utf-16-le"))
    end = offsets[last - left] + len(texts[last - left].encode("utf-16-le")[:parts[-1].end * 2].decode("utf-16-le"))
    spans = [(a, b) for a, b in sentence_spans(joined) if a < end and b > start]
    a, b = spans[0][0], spans[-1][1]
    literal = joined[a:b]
    a += len(literal) - len(literal.lstrip())
    b -= len(literal) - len(literal.rstrip())
    return [(i + left, max(0, a - offset), min(len(text), b - offset))
            for i, (text, offset) in enumerate(zip(texts, offsets))
            if a < offset + len(text) and b > offset]


def window(text, budget, start, end):
    """A source window centered on a selection, never splitting a UTF-16 pair."""
    offsets = [0]
    for char in text:
        offsets.append(offsets[-1] + units(char))
    total = offsets[-1]
    left = max(0, min(total - budget, (start + end - budget) // 2))
    a = bisect_left(offsets, left)
    b = bisect_right(offsets, offsets[a] + budget) - 1
    return offsets[a], offsets[b], text[a:b]


def selection_occurrences(ranges, parts):
    """Disambiguate the actual occurrence using only the approved context.

    Numeric offsets alone are easy for a language model to misread when the
    same spelling occurs twice. These short source fragments preserve the
    selected grammatical form without adding any neighboring source scope.
    """
    current = {r["block_id"]: r for r in ranges if r["role"] == "current"}
    result = []
    for part in parts:
        entry = current.get(part.block_id)
        if not entry:
            continue
        start, end = max(part.start, entry["start"]), min(part.end, entry["end"])
        if start >= end:
            continue
        raw = entry["text"].encode("utf-16-le")
        a, b = (start - entry["start"]) * 2, (end - entry["start"]) * 2
        before, after = raw[:a].decode("utf-16-le"), raw[b:].decode("utf-16-le")
        result.append({"block_id": part.block_id,
                       "before": window(before, 80, units(before), units(before))[2],
                       "selected": raw[a:b].decode("utf-16-le"),
                       "after": window(after, 80, 0, 0)[2],
                       "selection_truncated": start != part.start or end != part.end})
    return result


def build_context(blocks, target, previous=False, following=False):
    """Selected paragraphs, complete focus sentences and explicitly requested neighbors.

    The separate selected source retains the existing 8000-unit limit. A larger
    selection is not shortened to fit the *context* budget; this is reported.
    """
    parts = target.segments or [target]
    blocks = body_blocks(blocks, parts)
    indexes = {block["id"]: i for i, block in enumerate(blocks)}
    first, last = indexes[parts[0].block_id], indexes[parts[-1].block_id]
    focus = sentence_ranges(blocks, indexes, parts)
    left, a, _ = focus[0]
    right, _, b = focus[-1]
    current = blocks[left:right + 1]
    first_text, last_text = current[0]["text"], current[-1]["text"]
    left_edge = a if left < first else 0
    right_edge = b if right > last else len(last_text)
    if previous and left == first - 1:
        size = units(first_text)
        left_edge = min(left_edge, len(first_text) - len(window(first_text, 1000, size, size)[2]))
    if following and right == last + 1:
        right_edge = max(right_edge, len(window(last_text, 1000, 0, 0)[2]))
    texts = [block["text"] for block in current]
    texts[0] = texts[0][left_edge:]
    texts[-1] = texts[-1][:right_edge - (left_edge if left == right else 0)]
    joined, offsets = assemble(current, texts, units)
    selection_start = offsets[first - left] + parts[0].start
    selection_end = offsets[last - left] + parts[-1].end
    focus_start = min(selection_start, units(first_text[left_edge:a]))
    focus_end = max(selection_end, offsets[-1] + units(last_text[left_edge if left == right else 0:b]))
    candidates = {
        "previous": blocks[first - 1] if first > 0 and text_block(blocks[first - 1]) else None,
        "next": blocks[last + 1] if last + 1 < len(blocks) and text_block(blocks[last + 1]) else None,
    }
    wanted = [(role, candidates[role]) for role, use in (("previous", previous), ("next", following))
              if use and candidates[role] is not None and not left <= indexes[candidates[role]["id"]] <= right]
    # When a neighbor is explicitly needed, a long current paragraph must not
    # swallow the entire allowance. Reserve up to 1000 units per neighbor while
    # keeping the selected span intact whenever it fits the overall budget.
    focus_fits = focus_end - focus_start <= LIMIT
    required_start, required_end = (focus_start, focus_end) if focus_fits else (selection_start, selection_end)
    spare = max(0, LIMIT - (required_end - required_start))
    reserve = min(spare, sum(min(1000, units(block["text"])) + 2 for _, block in wanted))
    start, stop, _ = window(joined, LIMIT - reserve, required_start, required_end)
    ranges, omitted = [], []
    for i, (block, text) in enumerate(zip(current, texts)):
        cursor = offsets[i]
        clip = units(first_text[:left_edge]) if i == 0 else 0
        size = units(text)
        source_size = units(block["text"])
        a, b = max(0, start - cursor), min(size, stop - cursor)
        if a < b:
            ranges.append({"block_id": block["id"], **source_revision(block), "role": "current", "start": clip + a, "end": clip + b,
                           "text": text.encode("utf-16-le")[a * 2:b * 2].decode("utf-16-le"),
                           "source_utf16_length": source_size, "truncated": a != 0 or b != size})
        else:
            omitted.append({"block_id": block["id"], "role": "current", "reason": "context_limit"})
    remaining = LIMIT - units("\n\n".join(r["text"] for r in ranges))
    # Reserve separators, divide fairly, then give unused space to the other
    # neighbor. The selected source span has first claim on the budget.
    budget = max(0, remaining - 2 * len(wanted))
    allocations = {role: min(units(block["text"]), budget // len(wanted)) for role, block in wanted}
    extra = budget - sum(allocations.values())
    for role, block in wanted:
        gain = min(extra, units(block["text"]) - allocations[role])
        allocations[role] += gain
        extra -= gain
    for role, block in wanted:
        size = units(block["text"])
        point = size if role == "previous" else 0
        a, b, text = window(block["text"], allocations[role], point, point)
        if not text:
            omitted.append({"block_id": block["id"], "role": role, "reason": "context_limit"})
            continue
        entry = {"block_id": block["id"], **source_revision(block), "role": role, "start": a, "end": b, "text": text,
                 "source_utf16_length": size, "truncated": a != 0 or b != size}
        if role == "previous":
            ranges.insert(0, entry)
        else:
            ranges.append(entry)
    text, _ = assemble([blocks[indexes[r["block_id"]]] for r in ranges],
                       [r["text"] for r in ranges], units)
    return {"protocol": PROTOCOL, "text": text, "utf16_length": units(text), "limit_utf16": LIMIT,
            "ranges": ranges, "omitted": omitted,
            "selected_occurrences": selection_occurrences(ranges, parts),
            "truncated": bool(omitted) or any(r["truncated"] for r in ranges),
            "selection_context_truncated": start > selection_start or stop < selection_end,
            "requested_neighbors": {"previous": previous, "next": following},
            "available_neighbors": {role: block is not None for role, block in candidates.items()}}


def cache_identity(doc_id, target, source, context):
    value = [PROTOCOL, doc_id, target.version, source,
             [[s.block_id, s.start, s.end] for s in (target.segments or [target])],
             [[r["block_id"], r["start"], r["end"], r["text"], *(
                 (r["doc_id"], r["revision"]) if "revision" in r else ())]
               for r in context["ranges"]],
             context.get("dictionary_candidates")]
    return hashlib.sha256(json.dumps(value, ensure_ascii=False).encode()).hexdigest()


def migrate(store):
    store.executescript("""
    CREATE TABLE IF NOT EXISTS wr_context_attempt (
      id TEXT PRIMARY KEY, doc_id INTEGER NOT NULL, cache_key TEXT NOT NULL,
      request_id TEXT NOT NULL, regenerate INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL, assist_id INTEGER, request TEXT NOT NULL,
      provider TEXT NOT NULL, response TEXT, error TEXT NOT NULL DEFAULT '',
      http_status INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(doc_id, request_id));
    CREATE INDEX IF NOT EXISTS wr_context_cache ON wr_context_attempt(cache_key, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS wr_context_pending ON wr_context_attempt(cache_key) WHERE state='pending';
    CREATE INDEX IF NOT EXISTS wr_assist_source ON wr_assist(doc_id, version, kind);
    """)
    # A receipt is committed before transport. A process restart must not infer
    # that an absent response means the provider did not execute the request.
    store.execute("UPDATE wr_context_attempt SET state='unknown',error=?,http_status=409 WHERE state='pending'",
                  ("服务曾中断，无法确认上次解释结果。不会自动重发；重新解释可能再次计费。",))


def cached(store, identity):
    return store.query_one("""SELECT a.* FROM wr_assist a JOIN wr_context_attempt c ON c.assist_id=a.id
        WHERE c.cache_key=? AND c.state='succeeded' ORDER BY a.id DESC LIMIT 1""", (identity,))


def latest_attempt(store, identity):
    return store.query_one("SELECT * FROM wr_context_attempt WHERE cache_key=? ORDER BY rowid DESC LIMIT 1", (identity,))


def public_attempt(row):
    if not row:
        return None
    return {key: row[key] for key in ("id", "state", "assist_id", "error", "http_status", "created_at")}


def guard_error(row):
    state = row["state"]
    message = row["error"] or ("这处解释仍在处理中，请稍后查看。" if state == "pending" else
                               "上次解释没有可用结果。不会自动重发；可明确重新解释，可能再次计费。")
    return HTTPException(row["http_status"] or 409,
                         {"code": "context_" + state, "message": message, "attempt": public_attempt(row)})


def public_payload(payload):
    """Expose source-backed fields without promoting model working diagnostics.

    Copy the response only: historic database rows and raw stage journals stay
    untouched. Collection adoption can reuse this boundary for older caches.
    """
    from copy import deepcopy
    result = deepcopy(payload)
    if isinstance(result, dict):
        grounding = result.get("grounding")
        diagnostics = grounding.get("diagnostics") if isinstance(grounding, dict) else None
        if isinstance(diagnostics, dict) and "target_usage" in diagnostics:
            usage = diagnostics["target_usage"]
            diagnostics["target_usage"] = ({"quote": usage["quote"]}
                if isinstance(usage, dict) and isinstance(usage.get("quote"), str) else {})
    return result
