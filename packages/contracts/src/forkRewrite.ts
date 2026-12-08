import * as Schema from "effect/Schema";
import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
} from "./assistantCitations.ts";
import { MessageId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

export const FORK_REWRITE_MAX_INSTRUCTION_LENGTH = 8_000;

export const ForkRewriteAssistantSelection = Schema.Struct({
  text: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(ASSISTANT_CITATION_MAX_TEXT_LENGTH),
  ),
  start: NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  end: NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  prefix: Schema.String.check(Schema.isMaxLength(ASSISTANT_CITATION_CONTEXT_LENGTH)),
  suffix: Schema.String.check(Schema.isMaxLength(ASSISTANT_CITATION_CONTEXT_LENGTH)),
}).check(
  Schema.makeFilter(
    (selection) => selection.end > selection.start && selection.text.trim().length > 0,
  ),
);
export type ForkRewriteAssistantSelection = typeof ForkRewriteAssistantSelection.Type;

export const ForkRewriteAssistantResponseInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  instruction: Schema.optional(
    Schema.String.check(Schema.isMaxLength(FORK_REWRITE_MAX_INSTRUCTION_LENGTH)),
  ),
  selection: Schema.optional(ForkRewriteAssistantSelection),
});
export type ForkRewriteAssistantResponseInput = typeof ForkRewriteAssistantResponseInput.Type;

export const ForkRewriteAssistantResponseResult = Schema.Struct({
  rewrittenText: Schema.String,
  mode: Schema.Literals(["native", "fallback"]),
  fallbackReason: Schema.optional(Schema.String),
});
export type ForkRewriteAssistantResponseResult = typeof ForkRewriteAssistantResponseResult.Type;

export class ForkRewriteAssistantResponseError extends Schema.TaggedError<ForkRewriteAssistantResponseError>()(
  "ForkRewriteAssistantResponseError",
  {
    code: Schema.Literals([
      "thread_not_found",
      "thread_busy",
      "not_latest_turn",
      "unsupported_provider",
      "validation_failed",
      "rewrite_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
