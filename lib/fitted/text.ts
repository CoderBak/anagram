// Source coordinates are UTF-16 for DOM Range. Inserted characters have no origin.
export class View {
  constructor(
    readonly text: string,
    readonly starts: Int32Array,
    readonly ends: Int32Array,
  ) {}
  static original(text: string) {
    const starts = new Int32Array(text.length),
      ends = new Int32Array(text.length);
    let i = 0;
    for (const ch of text) {
      starts.fill(i, i, i + ch.length);
      ends.fill(i + ch.length, i, i + ch.length);
      i += ch.length;
    }
    return new View(text, starts, ends);
  }
  static inserted(text: string) {
    return new View(
      text,
      new Int32Array(text.length).fill(-1),
      new Int32Array(text.length).fill(-1),
    );
  }
  slice(a: number, b = this.text.length) {
    return new View(
      this.text.slice(a, b),
      this.starts.subarray(a, b),
      this.ends.subarray(a, b),
    );
  }
  glyph(text: string) {
    let first = -1,
      last = -1;
    for (let i = 0; i < this.starts.length; ++i) {
      if (this.starts[i]! < 0) continue;
      if (first === -1) first = this.starts[i]!;
      last = this.ends[i]!;
    }
    return new View(
      text,
      new Int32Array(text.length).fill(first),
      new Int32Array(text.length).fill(last),
    );
  }
  replace(re: RegExp, fn: (v: View) => View): View {
    const parts: View[] = [];
    let end = 0;
    for (const m of this.text.matchAll(re)) {
      const pos = m.index,
        v = this.slice(pos, pos + m[0].length),
        next = fn(v);
      if (v.text === next.text) continue;
      parts.push(this.slice(end, pos), next);
      end = pos + m[0].length;
    }
    return parts.length ? join([...parts, this.slice(end)]) : this;
  }
}
export function join(parts: View[], sep = ""): View {
  if (parts.length === 1) return parts[0]!;
  const text = parts.map((p) => p.text).join(sep);
  const starts = new Int32Array(text.length).fill(-1),
    ends = new Int32Array(text.length).fill(-1);
  let pos = 0;
  for (const p of parts) {
    starts.set(p.starts, pos);
    ends.set(p.ends, pos);
    pos += p.text.length + sep.length;
  }
  return new View(text, starts, ends);
}
export const length = (text: string) => [...text].length;
export const words = (text: string) =>
  text.match(/[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*/gu)?.length ?? 0;
export const solid = (text: string) =>
  length(text.replace(/[\p{White_Space}\u001c-\u001f]/gu, ""));
export function trim(v: View) {
  const re = /[\p{White_Space}\u001c-\u001f]/u;
  let a = 0,
    b = v.text.length;
  while (a < b && re.test(v.text[a]!)) a++;
  while (b > a && re.test(v.text[b - 1]!)) b--;
  return v.slice(a, b);
}
export function whitespace(v: View) {
  return trim(
    v
      .replace(/(?:[^\S\n\ufeff]|[\u0085\u001c-\u001f])+/gu, (s) =>
        s.glyph(" "),
      )
      .replace(/^ +| +$/gm, () => View.inserted(""))
      .replace(/\n{3,}/g, (s) => s.glyph("\n\n")),
  );
}
export const typography: Record<string, string> = {
  "‐": "-",
  "‑": "-",
  "–": "-",
  "—": "--",
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
};
export function canonical(v: View) {
  return nfc(
    v
      .replace(/\r\n?|[\u2028\u2029]/g, (s) => s.glyph("\n"))
      .replace(/\0/g, (s) => s.glyph("\ufffd")),
  );
}

export function nfc(v: View) {
  if (v.text.normalize("NFC") === v.text) return v;
  const parts: View[] = [];
  for (const { segment, index } of new Intl.Segmenter(undefined, {
    granularity: "grapheme",
  }).segment(v.text)) {
    const s = v.slice(index, index + segment.length);
    parts.push(
      s.text === s.text.normalize("NFC") ? s : s.glyph(s.text.normalize("NFC")),
    );
  }
  return join(parts);
}
