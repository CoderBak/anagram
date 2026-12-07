"""Inference adapter for the 0.4.0 prose filter shipped on the two November 28 branches."""

from fitted_language import document_language
from anagram_filter import Policy, Preprocessor
from training_input import source_view, training_passages

_COUNTING = Preprocessor(Policy(min_words=1))


def count_inputs(texts, tokenizer, window):
    alone, following = [], []
    for text in texts:
        # The planner needs counts for sub-minimum fragments before joining them.
        try:
            prepared = _COUNTING(source_view(text, "rendered_prose").text)
            inputs = [item["text"] for item in prepared["model_inputs"]]
        except RecursionError:
            inputs = []
        for prefix, counts in (("", alone), (" ", following)):
            counts.append(
                sum(
                    len(tokenizer.encode(prefix + t, add_special_tokens=False).ids)
                    for t in inputs
                    if t
                )
            )
    return dict(alone=alone, following=following, window=window)


def utf16_edges(text):
    edges = [0]
    for c in text:
        edges.append(edges[-1] + 1 + (ord(c) > 0xFFFF))
    return edges


def score(raw, run, lid):
    import numpy as np

    try:
        passages, prep = training_passages(raw, "rendered_prose")
    except RecursionError:
        passages, prep = (
            [],
            dict(
                version="0.4.0", status="not_applicable", reasons=["unparseable_text"]
            ),
        )
    empty = dict(
        bucket=0,
        probs=[1 / 3] * 3,
        score=0,
        tokens=0,
        truncated=False,
        preprocessing=prep,
    )
    if not passages:
        return dict(empty, insufficient=True)
    language = {}
    if lid is not None and lid.enabled:
        lang, _ = document_language(
            "\n\n".join(v.text for v, _ in passages), lid.predict_many
        )
        language = dict(lang=lang)
        if lang != "en":
            return dict(empty, unsupported=True, **language)
    edges = utf16_edges(raw)
    ranges, sentences, tokens = [], [], 0
    counts = np.zeros(3, dtype=np.int64)
    evidence = np.zeros(len(raw), dtype=np.uint8)
    for view, _ in passages:
        result, labels = run(view.text, fitted=True)
        tokens += result["tokens"]
        sentences.extend(result["sentenceLabels"])
        counts += np.bincount(labels, minlength=3)
        bits = np.left_shift(np.uint8(1), labels.astype(np.uint8))
        for a, b, left, right, linear in view.runs:
            evidence[left:right] |= (
                bits[a:b] if linear else np.bitwise_or.reduce(bits[a:b])
            )
    cuts = np.r_[0, np.flatnonzero(np.diff(evidence)) + 1, len(raw)]
    for a, b in zip(cuts[:-1], cuts[1:]):
        mask = int(evidence[a])
        if mask in (1, 2, 4):
            ranges.append([edges[a], edges[b], mask.bit_length() - 1])
    h, a, g = map(int, counts)
    total = h + a + g
    probs = (counts / total).tolist()
    return dict(
        bucket=0 if 10 * h >= 9 * total else 2 if 5 * (2 * g + a) >= 8 * total else 1,
        probs=probs,
        score=probs[2] + probs[1] / 2,
        tokens=tokens,
        truncated=False,
        documentFractionBasis="all_labeled_characters",
        labeledChars=total,
        sourceRanges=ranges,
        sentenceLabels=sentences,
        preprocessing=prep,
        **language,
    )
