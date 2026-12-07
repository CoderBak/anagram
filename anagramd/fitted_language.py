"""Corpus voting rule, using the local component's verified language identifier."""

import re

_BOUNDARY = re.compile(r"\n+|(?<=[.!?。！？])\s+")
_LETTER = re.compile(r"[^\W\d_]", re.UNICODE)
_LATIN_WORD = re.compile(r"\b[A-Za-z]+\b")


def _windows(text):
    """Use short paragraphs/sentences when possible and sample across long works."""
    size = len(text)
    if size < 120:
        if size >= 36:
            boundary = _BOUNDARY.search(text, 14, size - 14)
            if boundary:
                return [text[: boundary.start()], text[boundary.end() :]]
        return [text]
    count = min(5, max(2, (size + 239) // 240))
    if size > 1200:
        return [
            text[
                i * (size - 240) // (count - 1) : i * (size - 240) // (count - 1) + 240
            ]
            for i in range(count)
        ]
    edges = [0]
    for i in range(1, count):
        target = i * size // count
        margin = min(48, size // (count * 3))
        boundaries = [
            m.end() for m in _BOUNDARY.finditer(text, target - margin, target + margin)
        ]
        edges.append(
            min(boundaries, key=lambda x: abs(x - target)) if boundaries else target
        )
    edges.append(size)
    return [text[start:stop] for start, stop in zip(edges, edges[1:])]


def _score(text, predict):
    """Chunks only enter this cache, never whole book-length strings."""
    normalized = " ".join(text.replace("\x00", " ").split())
    if not _LETTER.search(normalized) or re.fullmatch(r"[a-zA-Z][.!?]?", normalized):
        return "und", 0.0
    pairs = predict(normalized, 2)
    if not pairs:
        return "und", 0.0
    labels, scores = zip(*pairs)
    if labels[0] == "en":
        if scores[0] >= 0.55:
            return "en", scores[0]
        # A fragment such as "Fix grammatical errors" supplies fewer n-grams.
        # Permit a clear top-label margin on multiword fragments without treating
        # ambiguous single words or proper names as affirmative English evidence.
        if (
            len(normalized) <= 80
            and scores[0] >= 0.28
            and len(scores) > 1
            and scores[0] - scores[1] >= 0.13
            and len(_LATIN_WORD.findall(normalized)) >= 2
        ):
            return "en", scores[0]
    # Titles and imperative fragments often omit terminal punctuation. Ask the
    # same model about a normalized form only if it already ranked English in
    # the top two. This supplies no extra words or purported English content.
    if (
        len(normalized) <= 80
        and scores[0] < 0.68
        and "en" in labels
        and len(_LATIN_WORD.findall(normalized)) >= 2
    ):
        normalized_title = normalized.lower().rstrip(".!?") + "."
        title = predict(normalized_title, 1)
        threshold = 0.55 if labels[0] == "en" else 0.68
        if title and title[0][0] == "en" and title[0][1] >= threshold:
            return title[0]
    return pairs[0] if labels[0] != "en" and scores[0] >= 0.60 else ("und", 0.0)


def document_language(text, predict):
    votes = [_score(piece, predict) for piece in _windows(text)]
    english = [v for v in votes if v[0] == "en"]
    foreign = [v for v in votes if v[0] not in ("en", "und")]
    if english and foreign:
        return "mul", 0.0
    if len(english) * 2 >= len(votes):
        return english[0]
    if len(foreign) * 2 >= len(votes):
        return foreign[0]
    return "und", 0.0
