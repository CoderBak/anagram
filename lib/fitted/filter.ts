// Browser implementation of training_input.training_passages(raw, "rendered_prose")
// from cal-data-audit/anagram-detector 3cddedc, filter policy 0.4.0.
import { decodeHTML } from "entities";
import { Tokenizer } from "htmlparser2";
import { blocks, contentHint, markdownEnv, type Block } from "./markdown";
import {
  View,
  canonical,
  nfc,
  join,
  length,
  solid,
  trim,
  typography,
  words,
} from "./text";
import type { Preprocessing } from "../contract";

export interface Prepared {
  passages: View[];
  info: Preprocessing;
}
const blank = () => View.inserted("");
const stripUrls = (v: View) =>
  v.replace(
    /(?<![\p{L}\p{N}_])(?:https?:\/\/|ftp:\/\/|www\.)[^\p{White_Space}\u001c-\u001f<>\[\]{}]+/giu,
    blank,
  );
const blockTags = new Set(
  "article aside blockquote br dd div dl dt h1 h2 h3 h4 h5 h6 hr li ol p section ul".split(
    " ",
  ),
);
const skipTags = new Set(
  "audio canvas figure footer form gallery head iframe map math nav noscript pre references script source style svg syntaxhighlight table template video".split(
    " ",
  ),
);
const voidTags = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(
    " ",
  ),
);
function sourceView(text: string): View {
  const raw = View.original(text);
  const html =
    /^\s*<(?:!doctype\s+html|html|article|section|main|body|head|script|style|nav|header|footer)\b/i.test(
      text,
    ) ||
    (/^\s*<(?:p|blockquote|pre|div|h[1-6]|ul|ol|table|hr|br)\b/i.test(text) &&
      /<\/(?:p|blockquote|pre|div|h[1-6]|ul|ol|table)>\s*$/i.test(text));
  if (!html)
    return /:\/\/|www\./i.test(text) && !contentHint(text)
      ? stripUrls(raw)
      : raw;
  const v = nfc(raw)
      .replace(/\r\n?/g, (s) => s.glyph("\n"))
      .replace(/[\0\ud800-\udfff]+/gu, blank),
    parts: View[] = [],
    hidden: string[] = [];
  const gap = View.inserted("\n\n");
  // Use lexical tags: DOM-style implied end tags would expose part of a hidden subtree.
  let tag = "",
    attr = "",
    value = "",
    suppress = false,
    aria: string | undefined;
  const separator = () => parts.push(gap);
  const open = () => {
    if (hidden.length) {
      if (tag === hidden.at(-1)) hidden.push(tag);
    } else if (skipTags.has(tag) || suppress || aria === "true") {
      separator();
      if (!voidTags.has(tag)) hidden.push(tag);
    } else if (blockTags.has(tag)) separator();
  };
  const close = (name: string) => {
    if (hidden.length) {
      if (name === hidden.at(-1)) hidden.pop();
    } else if (blockTags.has(name)) separator();
  };
  const ignore = () => {};
  const tokenizer = new Tokenizer(
    { xmlMode: false, decodeEntities: false },
    {
      onopentagname(a, b) {
        tag = v.text.slice(a, b).toLowerCase();
        suppress = false;
        aria = undefined;
      },
      onattribname(a, b) {
        attr = v.text.slice(a, b).toLowerCase();
        value = "";
      },
      onattribdata(a, b) {
        if (attr === "aria-hidden") value += v.text.slice(a, b);
      },
      onattribentity(cp) {
        if (attr === "aria-hidden") value += String.fromCodePoint(cp);
      },
      onattribend() {
        if (attr === "hidden") suppress = true;
        if (attr === "aria-hidden") aria = decodeHTML(value);
      },
      onopentagend: open,
      onselfclosingtag() {
        open();
        close(tag);
      },
      onclosetag(a, b) {
        close(v.text.slice(a, b).toLowerCase());
      },
      ontext(a, b) {
        // Decode the entire authored entity as one glyph, including multi-codepoint
        // entities and text inside textarea/title. Its raw interval stays intact.
        if (!hidden.length)
          parts.push(
            v
              .slice(a, b)
              .replace(
                /&(?:#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][.a-zA-Z0-9-]*);?/g,
                (span) => span.glyph(decodeHTML(span.text)),
              ),
          );
      },
      ontextentity: ignore,
      oncomment: ignore,
      oncdata: ignore,
      onprocessinginstruction: ignore,
      ondeclaration: ignore,
      onend: ignore,
    },
  );
  tokenizer.write(v.text);
  tokenizer.end();
  return trim(
    stripUrls(join(parts)).replace(/\n(?:[ \t]*\n)+/g, (s) =>
      join([s.slice(0, 1), s.slice(-1)]),
    ),
  );
}

function structuredBlocks(v: View): Block[] {
  const md = contentHint(v.text),
    lines = [
      ...v.text.matchAll(/[^\n\v\f\x1c-\x1e\x85]*(?:[\n\v\f\x1c-\x1e\x85]|$)/g),
    ];
  const ranges: Array<[number, number, string]> = [];
  const tableRow = (s: string) => /\|[^\n]*\||\t[^\n]*\t|\.{4,}\s*\d/.test(s);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]![0].trim(),
      fence = /^(`{3,}|~{3,})(.*)$/.exec(line);
    let end = i,
      kind: string;
    if (fence) {
      const close = new RegExp(
        "^" + fence[1]![0] + "{" + fence[1]!.length + ",}$",
      );
      while (++end < lines.length && !close.test(lines[end]![0].trim())) {
        /* seek closing fence */
      }
      kind = /^(tex|latex|math)$/i.test(fence[2]!.trim()) ? "equation" : "code";
    } else {
      const env =
        /^\\begin\{(equation\*?|align\*?|gather\*?|displaymath|eqnarray\*?)\}/.exec(
          line,
        );
      const close = line.startsWith("$$")
        ? "$$"
        : line.startsWith("\\[")
          ? "\\]"
          : env
            ? "\\end{" + env[1] + "}"
            : null;
      if (close) {
        if (!line.slice(env?.[0].length ?? 2).includes(close))
          while (++end < lines.length && !lines[end]![0].includes(close)) {
            /* seek closing delimiter */
          }
        kind = "equation";
      } else if (tableRow(lines[i]![0])) {
        while (end + 1 < lines.length && tableRow(lines[end + 1]![0])) end++;
        if (end - i < 2) continue;
        kind = "table";
      } else continue;
    }
    ranges.push([
      lines[i]!.index,
      lines[end + 1]?.index ?? v.text.length,
      kind,
    ]);
    i = end;
  }
  const out: Block[] = [],
    env = md && ranges.length ? markdownEnv(v.text) : {};
  let cursor = 0;
  for (const [a, b, kind] of ranges) {
    if (cursor < a) out.push(...blocks(v.slice(cursor, a), md, env));
    const raw = v.slice(a, b);
    out.push({ raw, body: raw, kind });
    cursor = b;
  }
  if (cursor < v.text.length) out.push(...blocks(v.slice(cursor), md, env));
  return out;
}

function issue(block: Block, n: number): string | undefined {
  if (block.kind !== "prose" && block.kind !== "formatting") return block.kind;
  const s = block.body.text,
    chars = solid(s),
    controls = s.match(/[\ufffd\0-\x08\x0e-\x1b]/g)?.length ?? 0;
  if (controls >= 3 && controls / Math.max(1, chars) > 0.01)
    return "corrupted_text";
  if (/^[{[]/.test(s)) {
    try {
      const value = JSON.parse(s);
      if (value !== null && typeof value === "object") return "structured_data";
    } catch {
      /* prose can start with punctuation */
    }
  }
  const lines = s
    .split(/[\n\v\f\x1c-\x1e\x85]/)
    .map((l) => l.trim())
    .filter(Boolean);
  const syntax =
    /^(?:def [\p{L}\p{N}_]+\(|class [\p{L}\p{N}_]+[:(]|(?:from [\p{L}\p{N}_.]+ )?import [\p{L}\p{N}_.{]|(?:const|let|var) [\p{L}\p{N}_]+\s*=|Traceback|File "|at [\p{L}\p{N}_]+[.(]|[{}\[\],;]+$|\d{4}-\d\d-\d\d[T ][\d:.]+)/u;
  const hits = lines.filter((l) => syntax.test(l)).length;
  if (hits >= 3 && hits / lines.length >= 0.5) return "code_or_log";
  if (
    lines.length === 1 &&
    n <= 12 &&
    s.includes("=") &&
    /[+^∑∫√]|\\(?:frac|sum|int|sqrt)\b/.test(s)
  )
    return "equation";
  if (n >= 20 && (s.match(/\p{L}/gu)?.length ?? 0) / Math.max(1, chars) < 0.35)
    return "mostly_nonprose";
}

export function repetitionFraction(text: string): number {
  const tokens =
    text.match(
      /[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*|[^\p{L}\p{N}_\p{White_Space}\u001c-\u001f]/gu,
    ) ?? [];
  const seen = new Set<string>();
  let repeated = 0,
    i = 0;
  while (i + 5 <= tokens.length) {
    const five = tokens.slice(i, i + 5),
      key = JSON.stringify(five);
    if (seen.has(key)) {
      repeated += five.reduce((s, t) => s + length(t), 0);
      i += 5;
    } else {
      seen.add(key);
      i++;
    }
  }
  return repeated / Math.max(1, length(text));
}

function prepare(raw: string, minimumWords: number): Prepared {
  const reasons = new Set<string>();
  const result = (
    passages: View[],
    status: Preprocessing["status"],
  ): Prepared => ({
    passages,
    info: { version: "0.4.0", status, reasons: [...reasons] },
  });
  if (raw.length > 1_000_000 && length(raw) > 1_000_000) {
    reasons.add("input_too_long");
    return result([], "not_applicable");
  }
  let parsed: Block[], source: View;
  try {
    source = sourceView(raw);
    parsed = structuredBlocks(
      canonical(source.text === raw ? source : View.original(source.text)),
    );
  } catch (error) {
    if (
      !(error instanceof RangeError) &&
      !(
        error instanceof Error && error.message === "Unmappable Markdown source"
      )
    )
      throw error;
    reasons.add("unparseable_text");
    return result([], "not_applicable");
  }
  const seen = new Set<string>(),
    groups: View[] = [],
    pending: View[] = [];
  const flush = () => {
    if (pending.length) {
      groups.push(join(pending, "\n\n"));
      pending.length = 0;
    }
  };
  let excluded = 0;
  for (const b of parsed) {
    const n = words(b.body.text),
      problem = issue(b, n);
    if (problem) {
      reasons.add(problem);
      excluded += solid(b.raw.text);
      flush();
      continue;
    }
    if (!b.body.text) continue;
    const v = b.body.replace(/[‐‑–—‘’“”]/g, (s) =>
      s.glyph(typography[s.text]!),
    );
    if (n >= 20 && seen.has(v.text)) {
      reasons.add("duplicate_block");
      flush();
      continue;
    }
    if (n >= 50 && repetitionFraction(v.text) >= 0.5) {
      reasons.add("excessive_repetition");
      excluded += solid(b.raw.text);
      flush();
      continue;
    }
    seen.add(v.text);
    pending.push(v);
  }
  flush();
  let retainedWords = 0;
  const passages = groups.filter((v) => {
    const count = words(v.text);
    if (count >= minimumWords) {
      retainedWords += count;
      return true;
    }
    reasons.add("insufficient_passage_length");
    return false;
  });
  const useful = passages.reduce((n, p) => n + solid(p.text), 0);
  const reject = !passages.length
    ? "insufficient_usable_text"
    : excluded / Math.max(1, excluded + useful) > 0.65
      ? "mostly_unsupported_content"
      : retainedWords >= 50 &&
          repetitionFraction(passages.map((p) => p.text).join("\n\n")) > 0.3
        ? "excessive_document_repetition"
        : null;
  if (reject) {
    reasons.add(reject);
    return result([], "not_applicable");
  }
  if (source.text !== raw) {
    // Compose the filter's coordinates with HTML/URL extraction. A collapsed
    // glyph spanning disjoint source runs has no single original interval.
    for (const view of passages)
      for (let i = 0; i < view.text.length; i++) {
        const a = view.starts[i]!,
          b = view.ends[i]!;
        if (a < 0) continue;
        let left = source.starts[a]!,
          right = source.ends[a]!;
        for (let j = a + 1; j < b; j++) {
          const start = source.starts[j]!,
            end = source.ends[j]!;
          if (start === left && end === right) continue;
          if (start !== right || start < 0) {
            left = right = -1;
            break;
          }
          right = end;
        }
        view.starts[i] = left;
        view.ends[i] = right;
      }
  }
  return result(passages, reasons.size ? "adjusted" : "ready");
}

export const prepareFitted = (raw: string): Prepared => prepare(raw, 50);

/** The planner also counts fragments before they have a neighbour. Use the same
 * rendering and exclusions, relaxing only the minimum passage length. */
export const countingInputs = (raw: string): string[] =>
  prepare(raw, 1).passages.map((p) => p.text);
