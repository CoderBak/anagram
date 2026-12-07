// Adapted from the pinned scorer's markdown-it source-position adapter (MIT notices in anagramd/anagram_filter).
import MarkdownIt, { type StateInline, type Token } from "markdown-it";
import { View, join, whitespace } from "./text";
export interface Block {
  raw: View;
  body: View;
  kind: string;
}
export const contentHint = (s: string) =>
  /^ {0,3}(?:#{1,6}\s|`{3,}|~{3,}|>\s|[-+*]\s+\S|\d+[.)]\s+\S)|\[[^\]\n]+\]\([^\n]+\)|\*\*\S[^\n]*?\*\*|__\S[^\n]*?__/mu.test(
    s,
  );
const md = new MarkdownIt("commonmark", { html: true }).enable([
  "table",
  "strikethrough",
]);
md.inline.ruler2.disable("fragments_join");
md.core.ruler.disable("text_join");
const pending = new WeakMap<StateInline, number>();
class PositionedState extends md.inline.State {
  override pushPending() {
    const text = this.pending,
      start = pending.get(this) ?? this.pos - text.length;
    const token = super.pushPending();
    token.meta = { source: [start, start + text.length] };
    pending.delete(this);
    return token;
  }
}
md.inline.State = PositionedState;
md.inline.tokenize = function (state) {
  const rules = this.ruler.getRules(""),
    end = state.posMax;
  while (state.pos < end) {
    const start = state.pos,
      before = state.tokens.length;
    if (!state.pending) pending.set(state, start);
    if (
      state.level >= state.md.options.maxNesting ||
      !rules.some((rule) => rule(state, false))
    ) {
      state.pending += state.src[state.pos++];
    }
    let marker = start;
    for (let i = before; i < state.tokens.length; i++) {
      const token = state.tokens[i]!;
      if (token.meta?.source) continue;
      if (
        token.type === "text" &&
        ["*", "_", "~", "~~"].includes(token.content)
      ) {
        token.meta = { source: [marker, marker + token.content.length] };
        marker += token.content.length;
      } else token.meta = { source: [start, state.pos] };
    }
    if (state.pending && !pending.has(state))
      pending.set(state, state.pos - state.pending.length);
  }
  if (state.pending) state.pushPending();
};
function inlineSource(raw: View, content: string) {
  const lines = [...raw.text.matchAll(/[^\n]*\n|[^\n]+$/g)],
    wanted = content.split("\n"),
    parts: View[] = [];
  let row = 0;
  for (const [i, line] of wanted.entries()) {
    let found = false;
    while (row < lines.length) {
      const physical = lines[row++]!,
        at = physical.index;
      const pos = line
        ? physical[0].indexOf(line)
        : physical[0].replace(/\n$/, "").length;
      if (pos >= 0) parts.push(raw.slice(at + pos, at + pos + line.length));
      else if (line.startsWith(" ") && physical[0].includes("\t")) {
        const body = line.trimStart(),
          offset = physical[0].indexOf(body);
        if (offset < 0 || !body) continue;
        const prefix: View[] = [];
        let col = 0;
        for (let j = 0; j < offset; j++) {
          const s = raw.slice(at + j, at + j + 1),
            width = s.text === "\t" ? 4 - (col % 4) : 1;
          prefix.push(s.text === "\t" ? s.glyph(" ".repeat(width)) : s);
          col += width;
        }
        const pad = line.length - body.length,
          expanded = join(prefix);
        if (!expanded.text.endsWith(" ".repeat(pad))) continue;
        parts.push(
          expanded.slice(col - pad),
          raw.slice(at + offset, at + offset + body.length),
        );
      } else continue;
      if (i < wanted.length - 1)
        parts.push(
          physical[0].endsWith("\n")
            ? raw.slice(at + physical[0].length - 1, at + physical[0].length)
            : View.inserted("\n"),
        );
      found = true;
      break;
    }
    if (!found) throw new Error("Unmappable Markdown source");
  }
  return join(parts);
}
function render(tokens: Token[], source: View): View {
  const parts: View[] = [];
  for (const t of tokens) {
    const [a, b] = (t.meta?.source as [number, number] | undefined) ?? [0, 0],
      raw = source.slice(a, b);
    if (t.type === "hardbreak" || t.type === "softbreak") {
      const j = raw.text.indexOf("\n");
      parts.push(j >= 0 ? raw.slice(j, j + 1) : raw.glyph("\n"));
    } else if (t.type === "code_inline") {
      let body = raw
        .slice(t.markup.length, -t.markup.length)
        .replace(/\n/g, (s) => s.glyph(" "));
      if (
        body.text.startsWith(" ") &&
        body.text.endsWith(" ") &&
        body.text.trim()
      )
        body = body.slice(1, -1);
      parts.push(body);
    } else if (t.type === "image")
      parts.push(render(t.children ?? [], raw.slice(2, 2 + t.content.length)));
    else if ((t.type === "text" || t.type === "text_special") && t.content) {
      const pos = raw.text.indexOf(t.content);
      parts.push(
        t.info === "entity" || pos < 0
          ? raw.glyph(t.content)
          : raw.slice(pos, pos + t.content.length),
      );
    } else if (t.type === "html_inline" && /^<br\s*\/?>$/i.test(t.content))
      parts.push(raw.glyph("\n"));
  }
  return join(parts);
}
export const markdownEnv = (text: string) => {
  const env = {};
  md.parse(text, env);
  return env;
};
export function blocks(
  v: View,
  markdown: boolean,
  env: Record<string, unknown>,
): Block[] {
  const out: Block[] = [];
  if (!markdown) {
    let start = 0;
    for (const m of [
      ...v.text.matchAll(/\n[ \t]*\n+/g),
      { index: v.text.length, 0: "" },
    ]) {
      const raw = v.slice(start, m.index),
        body = whitespace(raw);
      if (body.text) out.push({ raw, body, kind: "prose" });
      start = m.index + m[0].length;
    }
    return out;
  }
  const starts = [
    0,
    ...Array.from(v.text.matchAll(/\n/g), (m) => m.index + 1),
    v.text.length,
  ];
  const list: Array<number | null> = [];
  let number: number | null = null,
    skip = -1;
  for (const t of md.parse(v.text, { ...env })) {
    if (t.type === "ordered_list_open")
      list.push(Number(t.attrGet("start") ?? 1));
    if (t.type === "bullet_list_open") list.push(null);
    if (t.type.endsWith("_list_close")) list.pop();
    if (t.type === "list_item_open") {
      number = list.at(-1) ?? null;
      if (number !== null) list[list.length - 1] = number + 1;
    }
    if (!t.map || t.map[0] < skip) continue;
    const raw = v.slice(starts[t.map[0]]!, starts[t.map[1]]!);
    const excluded: Record<string, string> = {
      fence: /^(math|latex|tex)$/i.test(t.info.trim()) ? "equation" : "code",
      code_block: "code",
      table_open: "table",
      html_block: "raw_html",
    };
    if (excluded[t.type]) {
      out.push({ raw, body: raw, kind: excluded[t.type]! });
      skip = t.map[1];
    } else if (t.type === "inline") {
      let body = render(t.children ?? [], inlineSource(raw, t.content));
      if (number !== null) {
        const m = /(?:^|>\s*)(\d+[.)])\s+/.exec(raw.text);
        const pos = m ? m.index + m[0].indexOf(m[1]!) : 0;
        body = join([
          m ? raw.slice(pos, pos + m[1]!.length) : View.inserted(number + "."),
          View.inserted(" "),
          body,
        ]);
        number = null;
      }
      out.push({ raw, body: whitespace(body), kind: "prose" });
    }
  }
  return out;
}
