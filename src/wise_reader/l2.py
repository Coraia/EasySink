"""Personal selection with a soft density budget and explicit forced overrides."""

from wise_reader.models import Annotation, Kind
from wise_reader.semantics import target


def filter_candidates(l0, l1, profile, word_count, density=None, verdicts=None, *, curated=()):
    """Select automatic annotations; contextual overrides are applied by the reader."""
    density = profile.density if density is None else density
    budget = max(1, round(word_count * density / 100)) if density > 0 else 0
    verdicts = verdicts or {}
    # More assistance widens the candidate vocabulary, not just the cap.
    threshold = (
        profile.rank_threshold() * min(1.0, 4 / density)
        if density > 0
        else profile.rank_threshold()
    )
    known = profile.known
    unknown = profile.unknown
    focus_domains = profile.focus_domains
    l1_enabled = profile.l1_enabled
    repeat = profile.repeat
    word_kind = Kind.WORD

    eligible = []
    for source_list in (l0, l1):
        for a in source_list:
            key = a.lemma or a.surface.lower() if a.kind is word_kind else target(a)
            if not a.forced and (key in known or verdicts.get(key) == "known"):
                continue
            forced = a.forced or key in unknown or verdicts.get(key) == "unknown"
            if a.kind is word_kind:
                if not forced and (a.suppressed or 0 < a.rarity <= threshold):
                    continue
            else:
                if not l1_enabled and a.source != "dictionary-phrase" and not forced:
                    continue
            if forced != a.forced:
                a = Annotation(
                    a.first_token, a.last_token, a.kind, a.note,
                    a.surface, a.rarity, a.lemma, a.domain,
                    a.detail, forced, a.suppressed, a.source,
                )
            eligible.append((a, key))

    # Focus reorders eligible candidates within the existing budget; it neither
    # forces annotations nor overrides mastery, density or disabled assistance.
    # Legacy familiarity (domains) intentionally has no selection effect.
    eligible.sort(
        key=lambda item: (
            item[0].forced,
            item[0].domain in focus_domains,
            item[0].kind is not word_kind,
            item[0].last_token - item[0].first_token,
            item[0].rarity,
        ),
        reverse=True,
    )
    chosen = list(curated)
    occupied = {token for a in curated for token in range(a.first_token, a.last_token + 1)}
    seen = set()
    automatic_count = 0
    for a, key in eligible:
        if not a.forced and automatic_count >= budget:
            break  # eligible is sorted by forced descending; no forced items remain
        if not repeat and key in seen and a.source != "usage-preference":
            continue
        first, last = a.first_token, a.last_token
        if first == last:
            if first in occupied:
                continue
            occupied.add(first)
        else:
            span = range(first, last + 1)
            if any(tok in occupied for tok in span):
                continue
            occupied.update(span)
        chosen.append(a)
        if not a.forced:
            automatic_count += 1
        seen.add(key)
    chosen.sort(key=lambda a: a.first_token)
    return chosen
