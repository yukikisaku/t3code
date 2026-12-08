import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_FULL_REWRITE_INSTRUCTION,
  DEFAULT_RANGE_REWRITE_INSTRUCTION,
  REWRITE_RESPONSE_JSON_SCHEMA,
  buildRewritePrompt,
  resolveRewriteInstruction,
  validateAndNormalizeRewrittenText,
} from "./rewriteRange.ts";

describe("rewriteRange", () => {
  it("uses default instructions when user instruction is empty or whitespace", () => {
    expect(resolveRewriteInstruction("", undefined)).toBe(DEFAULT_FULL_REWRITE_INSTRUCTION);
    expect(resolveRewriteInstruction("   \n ", undefined)).toBe(
      "この回答の説明を少し増やして、分かりやすくしてください。",
    );

    const selection = { text: "対象", prefix: "前の文", suffix: "後の文", start: 3, end: 5 };
    expect(resolveRewriteInstruction("", selection)).toBe(DEFAULT_RANGE_REWRITE_INSTRUCTION);
    expect(resolveRewriteInstruction("  ", selection)).toBe(
      "この部分の説明を少し増やして、分かりやすくしてください。",
    );
    expect(resolveRewriteInstruction("  箇条書きにして  ", selection)).toBe("箇条書きにして");
  });

  it("exposes a strict JSON schema with rewrittenText", () => {
    expect(REWRITE_RESPONSE_JSON_SCHEMA).toEqual({
      type: "object",
      properties: {
        rewrittenText: { type: "string" },
      },
      required: ["rewrittenText"],
      additionalProperties: false,
    });
  });

  it("builds a prompt that includes original response, selection, and strict preservation rules", () => {
    const prompt = buildRewritePrompt({
      originalText: "冒頭です。ここが分かりにくいです。結びです。",
      selection: {
        text: "ここが分かりにくいです。",
        prefix: "冒頭です。",
        suffix: "結びです。",
        start: 5,
        end: 17,
      },
      instruction: "具体例を足してください",
    });

    expect(prompt).toContain("冒頭です。ここが分かりにくいです。結びです。");
    expect(prompt).toContain("ここが分かりにくいです。");
    expect(prompt).toContain("具体例を足してください");
    expect(prompt).toContain("1文字も変えない");
  });

  it("accepts a range rewrite when text outside the selection is completely unchanged", () => {
    const originalText = "最初の段落です。\n\n対象の説明です。\n\n最後の段落です。";
    const selection = {
      text: "対象の説明です。",
      prefix: "最初の段落です。\n\n",
      suffix: "\n\n最後の段落です。",
      start: 10,
      end: 18,
    };
    const candidate =
      "最初の段落です。\n\n対象について詳しく説明します。具体例は次の通りです。\n\n最後の段落です。";

    const result = validateAndNormalizeRewrittenText({
      originalText,
      selection,
      rewrittenCandidate: candidate,
    });

    expect(result).toEqual({
      ok: true,
      rewrittenText: candidate,
    });
  });

  it("restores text outside the selection when the model slightly altered outside text", () => {
    const originalText = "導入の文章です。ここに手順があります。結論の文章です。";
    const selection = {
      text: "ここに手順があります。",
      prefix: "導入の文章です。",
      suffix: "結論の文章です。",
      start: 8,
      end: 19,
    };
    // The model altered the outside text slightly ("導入の文章です!" and "結論の文章です!"),
    // while keeping recognizable boundary context or only altering outside edges.
    const candidate =
      "導入の文章です! 導入の文章です。手順は1から3の順に進めます。結論の文章です。まとめ。";

    const result = validateAndNormalizeRewrittenText({
      originalText,
      selection,
      rewrittenCandidate: candidate,
    });

    expect(result).toEqual({
      ok: true,
      rewrittenText: "導入の文章です。手順は1から3の順に進めます。結論の文章です。",
    });
  });

  it("disambiguates repeated selected text using prefix and suffix", () => {
    const originalText = "A: foo bar. B: foo baz.";
    const selection = {
      text: "foo",
      prefix: "B: ",
      suffix: " baz.",
      start: 15,
      end: 18,
    };
    const candidate = "A: foo bar. B: detailed foo baz.";

    const result = validateAndNormalizeRewrittenText({
      originalText,
      selection,
      rewrittenCandidate: candidate,
    });

    expect(result).toEqual({
      ok: true,
      rewrittenText: "A: foo bar. B: detailed foo baz.",
    });
  });

  it("fails cleanly without modifying anything when selected range cannot be extracted", () => {
    const originalText = "導入の文章です。ここに手順があります。結論の文章です。";
    const selection = {
      text: "ここに手順があります。",
      prefix: "導入の文章です。",
      suffix: "結論の文章です。",
      start: 8,
      end: 19,
    };

    const result = validateAndNormalizeRewrittenText({
      originalText,
      selection,
      rewrittenCandidate: "まったく別の文章だけで境界が取れない",
    });

    expect(result.ok).toBe(false);
  });

  it("accepts non-empty rewritten text for full response rewrite", () => {
    const result = validateAndNormalizeRewrittenText({
      originalText: "元の回答です。",
      selection: undefined,
      rewrittenCandidate: "より分かりやすい新しい回答です。",
    });
    expect(result).toEqual({
      ok: true,
      rewrittenText: "より分かりやすい新しい回答です。",
    });
  });
});
