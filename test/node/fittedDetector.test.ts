import { describe, expect, it, vi } from "vitest";
import { countingInputs, prepareFitted } from "../../lib/fitted/filter";
import { fittedModel } from "../../lib/fitted/release";
import { proseLanguage } from "../../lib/fitted/language";
import { detectorScore } from "../../lib/webengine/detectorScore";
import { unitVerdict, readDetectorPassages } from "../../lib/capture/windows";
import { band } from "../../lib/render/band";
import { parseScoreResponse } from "../../lib/backend/scoreProtocol";
import type { ScoreBlock } from "../../lib/contract";

const prose = (prefix: string, n = 55) =>
  Array.from({ length: n }, (_, i) => prefix + i).join(" ");
const first = prose("word"),
  second = prose("term");
const release = "2026-11-28-400m-ettin_research";
const md = {
  release_id: release,
  min_words: 50,
  window: 512,
  stride: 256,
  document_fraction_basis: "all_labeled_characters" as const,
};
const weights = {
  W: [
    [1, 0, 0, 0, 0, 0],
    [0, 1, 0, 0, 0, 0],
    [0, 0, 1, 0, 0, 0],
  ],
  alpha: [0, 0, 0],
  delta: [0, 0, 0],
  lambda: 0,
  gamma: 0,
  l_min: 1,
};
function tokenizer() {
  return {
    clsId: 99,
    sepId: 100,
    encodeWithOffsets: vi.fn((s: string) => ({
      ids: [s.includes("term") ? 2 : 0],
      offsets: [[0, Array.from(s).length] as [number, number]],
    })),
  };
}
const run = async (ids: number[]) => {
  const token = new Float32Array(9);
  token[3 + ids[1]!] = 1;
  return { token, segment: new Float32Array(15), mixed: new Float32Array(2) };
};

describe("November 28 fitted releases, upstream 3c1c990", () => {
  it("recognizes both runtime-suffixed browser versions and the native host", () => {
    for (const ver of [
      "revision-crf4-fit040-wasm",
      "revision-crf4-fit040-weighted-wasm",
      "revision-ort-cpu-fit040-weighted",
      "revision-crf4-fit040-webgpu",
      "revision-ort-cpu-fit040",
    ])
      expect(fittedModel({ id: release, ver })).toBe(true);
    expect(fittedModel({ id: release, ver: "revision-crf4-wasm" })).toBe(false);
  });
  it("decodes disjoint passages independently and pools only their labeled characters", async () => {
    const text = [first, "```python\nx=2\n```", second, first].join("\n\n");
    const tok = tokenizer(),
      r = await detectorScore(text, tok, md, weights, run);
    expect(tok.encodeWithOffsets.mock.calls.flat()).toEqual([first, second]);
    expect(r.preprocessing).toEqual({
      version: "0.4.0",
      status: "adjusted",
      reasons: ["code", "duplicate_block"],
    });
    expect(r.labeledChars).toBe(first.length + second.length);
    expect(r.probs).toEqual([0.5, 0, 0.5]);
    const verdict = unitVerdict(
      "a",
      text.length,
      [{ start: 0, end: text.length, result: { ...r, id: "a" } }],
      text,
    );
    expect(
      verdict.stretches.map((s) => [
        text.slice(s.start, s.end),
        s.result.bucket,
      ]),
    ).toEqual([
      [first, 0],
      [second, 2],
    ]);
    const [scored] = parseScoreResponse(
      {
        v: "3",
        model: {
          id: release,
          ver: "x-fit040",
          calibration: "anagram-detector/1",
        },
        results: [{ id: "a", ...r }],
      },
      [{ id: "a", text }],
    ).results;
    expect(scored?.sourceRanges).toEqual(r.sourceRanges);
    expect(scored?.labeledChars).toBe(r.labeledChars);
  });
  it("maps authored glyphs and omits markup, hidden elements and bare URLs", () => {
    const raw =
      "<p hidden>skip</p><p>😀 A&amp;B&mdash;C e\u0301 6′ 2″… " +
      first +
      "</p>";
    const [v] = prepareFitted(raw).passages;
    expect(v!.text).toBe("😀 A&B--C é 6′ 2″… " + first);
    const pos = v!.text.indexOf("--");
    for (const i of [pos, pos + 1])
      expect(raw.slice(v!.starts[i], v!.ends[i])).toBe("&mdash;");
    const link = "**“Hi”** [label](https://invalid.test/) " + first;
    const [body] = prepareFitted(link).passages;
    expect(body!.text).toBe('"Hi" label ' + first);
    expect(link.slice(body!.starts[5], body!.ends[9])).toBe("label");
    const [plain] = prepareFitted(
      "A https://invalid.test/path and " + first,
    ).passages;
    expect(plain!.text).toBe("A and " + first);
    expect(plain!.starts[1]).toBe(-1);
  });
  it("decodes HTML text entities and leaves a glyph assembled across removed source unmapped", () => {
    const raw =
      "<html><textarea>A &amp; B</textarea><p>cafe\u0000\u0301 " +
      first +
      "</p></html>";
    const [view] = prepareFitted(raw).passages;
    expect(view!.text).toContain("A & B");
    expect(view!.text).toContain("café");
    expect(view!.starts[view!.text.indexOf("é")]).toBe(-1);
  });

  it.each([
    ["code", "~~~js\nx=2\n~~~"],
    ["equation", "\\[ a+b \\]"],
    ["table", "a|b|c\nd|e|f\ng|h|i"],
    ["structured_data", '{"hello":"world"}'],
    ["code_or_log", "const a = 1\nconst b = 2\nconst c = 3"],
    ["corrupted_text", "bad\u0000\u0000\u0000"],
    ["mostly_nonprose", prose("123").replaceAll("123", "123-")],
    ["excessive_repetition", "a repeated phrase of five words ".repeat(30)],
    [
      "mostly_unsupported_content",
      "~~~\n" + "x".repeat(2000) + "\n~~~\n" + first,
    ],
    [
      "excessive_document_repetition",
      first + " ending one\n\n" + first + " ending two",
    ],
  ])("rejects %s without running the neural model", async (reason, raw) => {
    const tok = tokenizer(),
      r = await detectorScore(raw, tok, md, weights, run);
    expect(r.preprocessing?.reasons).toContain(reason);
    expect(r.preprocessing?.status).toBe("not_applicable");
    expect(tok.encodeWithOffsets).not.toHaveBeenCalled();
    expect(band({ ...r, id: "x" })).toBe("inapplicable");
  });
  it("counts a short fragment for grouping in the same form it would be scored", () => {
    expect(countingInputs("**A—B** and\tC")).toEqual(["A--B and C"]);
    expect(countingInputs("```\nonly code\n```")).toEqual([]);
  });

  it("keeps the 50-word boundary distinct from unsuitable input", () => {
    expect(prepareFitted(prose("word", 49)).passages).toHaveLength(0);
    expect(prepareFitted(prose("word", 50)).passages).toHaveLength(1);
  });
  it("preserves a complete long document across the scoring transport", async () => {
    const text = prose("word", 4000) + "\n\n" + prose("word", 4000);
    let sent: ScoreBlock[] = [];
    await readDetectorPassages(
      [{ id: "doc", text, order: 0 }],
      async (blocks) => {
        sent = blocks;
        return new Map();
      },
      true,
    );
    expect(sent).toEqual([{ id: "doc", text, fitted: true }]);
    expect(prepareFitted(sent[0]!.text).info.reasons).toContain(
      "duplicate_block",
    );
  });
  it("applies the language vote only to retained prose", () => {
    const src = first + "\n\n```\nforeign\n```\n\n" + second;
    const input = prepareFitted(src)
      .passages.map((p) => p.text)
      .join("\n\n");
    const predict = vi.fn((s: string) => [
      { label: s.includes("foreign") ? "fr" : "en", prob: 0.9 },
    ]);
    expect(proseLanguage(input, predict).label).toBe("en");
    expect(predict.mock.calls.flat().join(" ")).not.toContain("foreign");
    expect(
      proseLanguage(first + "\n\n" + "foreign ".repeat(80), predict).label,
    ).toBe("mul");
  });
  it("retains the earlier typography and repetition behavior on older releases", async () => {
    const tok = tokenizer(),
      text = "Wait—here… ".repeat(50);
    const r = await detectorScore(
      text,
      tok,
      { ...md, release_id: "older" },
      weights,
      run,
    );
    expect(r.preprocessing).toBeUndefined();
    expect(tok.encodeWithOffsets.mock.calls[0]?.[0]).toContain(
      "Wait -- here...",
    );
  });
});
