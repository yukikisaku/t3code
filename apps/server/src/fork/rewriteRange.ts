export interface RewriteSelectionRange {
  readonly text: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly start: number;
  readonly end: number;
}

export const DEFAULT_RANGE_REWRITE_INSTRUCTION =
  "この部分の説明を少し増やして、分かりやすくしてください。";
export const DEFAULT_FULL_REWRITE_INSTRUCTION =
  "この回答の説明を少し増やして、分かりやすくしてください。";

export const REWRITE_RESPONSE_JSON_SCHEMA = {
  type: "object",
  properties: {
    rewrittenText: { type: "string" },
  },
  required: ["rewrittenText"],
  additionalProperties: false,
} as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRewrittenTextFromJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const tryParse = (candidate: string): string | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed) && typeof parsed.rewrittenText === "string") {
        return parsed.rewrittenText;
      }
    } catch {
      return null;
    }
    return null;
  };
  const direct = tryParse(trimmed);
  if (direct !== null) return direct;
  const fencedMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  return fencedMatch?.[1] ? tryParse(fencedMatch[1].trim()) : null;
}

export function resolveRewriteInstruction(
  instruction: string | undefined,
  selection: RewriteSelectionRange | undefined,
): string {
  const trimmed = instruction?.trim() ?? "";
  if (trimmed.length > 0) return trimmed;
  return selection ? DEFAULT_RANGE_REWRITE_INSTRUCTION : DEFAULT_FULL_REWRITE_INSTRUCTION;
}

export function buildRewritePrompt(input: {
  readonly originalText: string;
  readonly selection?: RewriteSelectionRange | undefined;
  readonly instruction: string;
}): string {
  if (input.selection) {
    return [
      "直前のあなたの回答の一部を、ユーザーの指示に沿って書き直してください。",
      "ルール:",
      "- 選んだ範囲以外は1文字も変えないでください。",
      "- 書き直した回答の全文だけをJSONの rewrittenText に出力し、前置きや説明は書かないでください。",
      "",
      "## 元の回答（全文）",
      input.originalText,
      "",
      "## 選んだ範囲",
      input.selection.text,
      ...(input.selection.prefix ? ["", "## 選んだ範囲の直前の文脈", input.selection.prefix] : []),
      ...(input.selection.suffix ? ["", "## 選んだ範囲の直後の文脈", input.selection.suffix] : []),
      "",
      "## ユーザーの指示",
      input.instruction,
    ].join("\n");
  }

  return [
    "直前のあなたの回答全体を、ユーザーの指示に沿って書き直してください。",
    "ルール:",
    "- 書き直した回答の全文だけをJSONの rewrittenText に出力し、前置きや説明は書かないでください。",
    "",
    "## 元の回答（全文）",
    input.originalText,
    "",
    "## ユーザーの指示",
    input.instruction,
  ].join("\n");
}

function commonSuffixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let matched = 0;
  while (
    matched < limit &&
    a.charCodeAt(a.length - 1 - matched) === b.charCodeAt(b.length - 1 - matched)
  ) {
    matched += 1;
  }
  return matched;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let matched = 0;
  while (matched < limit && a.charCodeAt(matched) === b.charCodeAt(matched)) {
    matched += 1;
  }
  return matched;
}

export function locateSelectionSpan(
  originalText: string,
  selection: RewriteSelectionRange,
): { readonly start: number; readonly end: number } | null {
  const target = selection.text;
  if (target.length === 0) return null;

  const candidates: Array<{
    readonly start: number;
    readonly end: number;
    readonly score: number;
  }> = [];
  let searchFrom = 0;
  while (searchFrom <= originalText.length - target.length) {
    const index = originalText.indexOf(target, searchFrom);
    if (index === -1) break;
    const end = index + target.length;
    const prefixScore = commonSuffixLength(originalText.slice(0, index), selection.prefix);
    const suffixScore = commonPrefixLength(originalText.slice(end), selection.suffix);
    const distancePenalty = Math.abs(index - selection.start) * 0.0001;
    candidates.push({
      start: index,
      end,
      score: prefixScore * 2 + suffixScore * 2 - distancePenalty,
    });
    searchFrom = index + 1;
  }

  if (candidates.length > 0) {
    candidates.sort((left, right) => right.score - left.score);
    const best = candidates[0]!;
    return { start: best.start, end: best.end };
  }

  return null;
}

function findBeforeEndIndex(candidate: string, before: string): number | null {
  if (before.length === 0) return 0;
  if (candidate.startsWith(before)) return before.length;

  const maxAnchorLen = Math.min(before.length, 32);
  const minAnchorLen = Math.min(before.length, 4);
  for (let len = maxAnchorLen; len >= minAnchorLen; len -= 1) {
    const anchor = before.slice(before.length - len);
    const idx = candidate.indexOf(anchor);
    if (idx !== -1) {
      return idx + anchor.length;
    }
  }
  return null;
}

function findAfterStartIndex(candidate: string, after: string, minStart: number): number | null {
  if (after.length === 0) return candidate.length;
  if (candidate.endsWith(after) && candidate.length - after.length >= minStart) {
    return candidate.length - after.length;
  }

  const maxAnchorLen = Math.min(after.length, 32);
  const minAnchorLen = Math.min(after.length, 4);
  for (let len = maxAnchorLen; len >= minAnchorLen; len -= 1) {
    const anchor = after.slice(0, len);
    const idx = candidate.lastIndexOf(anchor);
    if (idx !== -1 && idx >= minStart) {
      return idx;
    }
  }
  return null;
}

export type RewriteValidationResult =
  | { readonly ok: true; readonly rewrittenText: string }
  | { readonly ok: false; readonly reason: string };

export function validateAndNormalizeRewrittenText(input: {
  readonly originalText: string;
  readonly selection?: RewriteSelectionRange | undefined;
  readonly rewrittenCandidate: string;
}): RewriteValidationResult {
  if (input.rewrittenCandidate.trim().length === 0) {
    return { ok: false, reason: "書き直し結果が空でした。" };
  }

  if (!input.selection) {
    return { ok: true, rewrittenText: input.rewrittenCandidate };
  }

  const span = locateSelectionSpan(input.originalText, input.selection);
  if (span === null) {
    return { ok: false, reason: "選んだ範囲を元の回答の中で特定できませんでした。" };
  }

  const before = input.originalText.slice(0, span.start);
  const after = input.originalText.slice(span.end);

  if (
    input.rewrittenCandidate.startsWith(before) &&
    input.rewrittenCandidate.endsWith(after) &&
    input.rewrittenCandidate.length >= before.length + after.length
  ) {
    return { ok: true, rewrittenText: input.rewrittenCandidate };
  }

  const beforeEnd = findBeforeEndIndex(input.rewrittenCandidate, before);
  if (beforeEnd === null) {
    return { ok: false, reason: "書き直し結果から選択範囲の前境界を取り出せませんでした。" };
  }
  const afterStart = findAfterStartIndex(input.rewrittenCandidate, after, beforeEnd);
  if (afterStart === null || afterStart < beforeEnd) {
    return { ok: false, reason: "書き直し結果から選択範囲の後境界を取り出せませんでした。" };
  }

  const middle = input.rewrittenCandidate.slice(beforeEnd, afterStart);
  if (middle.trim().length === 0) {
    return { ok: false, reason: "書き直し結果の選択範囲が空でした。" };
  }

  return { ok: true, rewrittenText: `${before}${middle}${after}` };
}
