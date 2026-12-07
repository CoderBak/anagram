// The corpus language gate samples up to five retained prose windows. Coordinates
// for sampling are Unicode code points, just as they are in the reference scorer.
import type { Prediction } from "../webengine/fasttext";
type Predict = (text: string, k: number) => Prediction[];
const boundary = /\n+|(?<=[.!?。！？])[\p{White_Space}\u001c-\u001f]+/gu;
function windows(text: string): string[] {
  const points = Array.from(text),
    size = points.length;
  const between = (a: number, b: number) => points.slice(a, b).join("");
  const boundaries = (a: number, b: number) => {
    // Include the preceding character so lookbehind works at the left edge.
    const start = Math.max(0, a - 1),
      region = between(start, b);
    return Array.from(region.matchAll(boundary), (m) => {
      const begin = start + Array.from(region.slice(0, m.index)).length;
      return [begin, begin + Array.from(m[0]).length] as const;
    }).filter(([begin]) => begin >= a);
  };
  if (size < 120) {
    const match = size >= 36 && boundaries(14, size - 14)[0];
    return match ? [between(0, match[0]), between(match[1], size)] : [text];
  }
  const count = Math.min(5, Math.max(2, Math.ceil(size / 240)));
  if (size > 1200)
    return Array.from({ length: count }, (_, i) => {
      const a = Math.floor((i * (size - 240)) / (count - 1));
      return between(a, a + 240);
    });
  const edges = [0];
  for (let i = 1; i < count; i++) {
    const target = Math.floor((i * size) / count),
      margin = Math.min(48, Math.floor(size / (3 * count)));
    const matches = boundaries(target - margin, target + margin).map(
      (m) => m[1],
    );
    edges.push(
      matches.sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0] ??
        target,
    );
  }
  edges.push(size);
  return edges.slice(1).map((end, i) => between(edges[i]!, end));
}

function vote(text: string, predict: Predict): Prediction {
  const s = text.replace(/[\p{White_Space}\u001c-\u001f\0]+/gu, " ").trim();
  const uncertain = { label: "und", prob: 0 };
  if (!/[\p{L}\p{Nl}\p{No}]/u.test(s) || /^[a-zA-Z][.!?]?$/.test(s))
    return uncertain;
  const [top, second] = predict(s, 2);
  if (!top) return uncertain;
  const brief =
    Array.from(s).length <= 80 &&
    (s.match(/(?<![\p{L}\p{N}_])[a-zA-Z]+(?![\p{L}\p{N}_])/gu)?.length ?? 0) >=
      2;
  if (
    top.label === "en" &&
    (top.prob >= 0.55 ||
      (brief && top.prob >= 0.28 && second && top.prob - second.prob >= 0.13))
  )
    return top;
  if (
    brief &&
    top.prob < 0.68 &&
    (top.label === "en" || second?.label === "en")
  ) {
    const title = predict(s.toLowerCase().replace(/[.!?]+$/, "") + ".", 1)[0];
    if (
      title?.label === "en" &&
      title.prob >= (top.label === "en" ? 0.55 : 0.68)
    )
      return title;
  }
  return top.label !== "en" && top.prob >= 0.6 ? top : uncertain;
}
export function proseLanguage(text: string, predict: Predict): Prediction {
  const votes = windows(text).map((s) => vote(s, predict));
  const en = votes.filter((v) => v.label === "en"),
    other = votes.filter((v) => v.label !== "und" && v.label !== "en");
  if (en.length && other.length) return { label: "mul", prob: 0 };
  if (en.length * 2 >= votes.length) return en[0]!;
  if (other.length * 2 >= votes.length) return other[0]!;
  return { label: "und", prob: 0 };
}
