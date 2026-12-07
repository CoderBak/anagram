"""Prepare the exact detector passages and project their offsets into raw input."""
import re

from anagram_filter import Preprocessor, VERSION
import corpus_text
from raw_offsets import HTML, View, _canonical, _finish, join, visible


_FILTER = Preprocessor()
_HTML_DOCUMENT = re.compile(r"^\s*<(?:!doctype\s+html|html|article|section|main|body|head|script|style|nav|header|footer)\b", re.I)


def source_view(raw, source_id):
    if source_id == "corpus_prose":
        return View.original(raw)
    if source_id not in ("rendered_prose", "html"):
        return visible(raw, source_id)
    if source_id == "html" or _HTML_DOCUMENT.match(raw) or (
            corpus_text._HTML_WRAPPER.match(raw) and corpus_text._HTML_END.search(raw)):
        return _finish(HTML.render(_canonical(raw)))
    view = View.original(raw)
    # Corpus ingestion removes bare URLs. Keep Markdown link destinations intact
    # for the training parser, which retains and maps the link's authored label.
    if ("://" in raw or "www." in raw.lower()) and corpus_text.content_hint(raw) != "markdown":
        view = view.substitute((m.start(), m.end(), View("")) for m in corpus_text._URL.finditer(raw))
    return view


def project_passage(item, source):
    parts = []
    text = item["text"]
    for mapping in item["source_map"]:
        a, b = mapping["start"], mapping["end"]
        left, right = mapping["source_start"], mapping["source_end"]
        if left is None:
            parts.append(View(text[a:b]))
        else:
            span = source.slice(left, right)
            parts.append(View(text[a:b], span.runs) if mapping["kind"] == "linear"
                         else span.as_glyph(text[a:b]))
    return join(parts)


def training_passages(raw, source_id):
    if len(raw) > _FILTER.policy.max_chars:
        return [], dict(version=VERSION, status="not_applicable", reasons=["input_too_long"])
    source = source_view(raw, source_id)
    prepared = _FILTER(source.text)
    passages = [(project_passage(item, source), item["word_count"]) for item in prepared["model_inputs"]]
    reasons = list(dict.fromkeys(f["reason"] for f in prepared["findings"] if f["action"] in {"exclude", "reject"}))
    return passages, dict(version=prepared["preprocessing_version"], status=prepared["status"], reasons=reasons)
