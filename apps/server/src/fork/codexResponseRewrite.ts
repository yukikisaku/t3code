import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  isRecord,
  parseRewrittenTextFromJson,
  REWRITE_RESPONSE_JSON_SCHEMA,
} from "./rewriteRange.ts";

export class CodexRewriteExecutionError extends Schema.TaggedError<CodexRewriteExecutionError>()(
  "CodexRewriteExecutionError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type CodexHistoryReplaceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export const initializeCodexRewriteClient = Effect.fn("CodexResponseRewrite.initializeClient")(
  function* (client: CodexClient.CodexAppServerClient["Service"]) {
    yield* client
      .request("initialize", {
        clientInfo: { name: "t3-code", title: "T3 Code", version: "0.0.0" },
        capabilities: {
          experimentalApi: true,
          optOutNotificationMethods: null,
        },
      })
      .pipe(
        Effect.catchTags({
          CodexAppServerRequestError: (error) =>
            error.code === -32600 && error.errorMessage === "Already initialized"
              ? Effect.void
              : Effect.fail(error),
        }),
        Effect.mapError(
          (cause) =>
            new CodexRewriteExecutionError({
              detail: "Codex app-server の初期化に失敗しました。",
              cause,
            }),
        ),
      );
  },
);

export const runCodexForkedRewrite = Effect.fn("CodexResponseRewrite.runForkedRewrite")(
  function* (input: {
    readonly client: CodexClient.CodexAppServerClient["Service"];
    readonly sourceNativeThreadId: string;
    readonly model: string;
    readonly prompt: string;
  }) {
    const forkRequest = input.client.request("thread/fork", {
      threadId: input.sourceNativeThreadId,
      excludeTurns: true,
    });

    const forked = yield* forkRequest.pipe(
      Effect.catchTags({
        CodexAppServerRequestError: (cause) =>
          /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)
            ? input.client.raw
                .request("thread/unarchive", { threadId: input.sourceNativeThreadId })
                .pipe(Effect.andThen(forkRequest))
            : Effect.fail(cause),
      }),
      Effect.mapError(
        (cause) =>
          new CodexRewriteExecutionError({
            detail: "書き直し用のCodexスレッドの複製に失敗しました。",
            cause,
          }),
      ),
    );

    const forkedThreadId = forked.thread.id;
    const cleanupFork = input.client
      .request("thread/archive", { threadId: forkedThreadId })
      .pipe(Effect.ignore);

    return yield* Effect.gen(function* () {
      const latestAgentText = yield* Ref.make<string | null>(null);
      const turnCompleted = yield* Deferred.make<
        { readonly status: string; readonly errorMessage?: string | undefined },
        CodexRewriteExecutionError
      >();

      yield* input.client.handleServerNotification("item/completed", (params) =>
        Effect.gen(function* () {
          if (params.threadId !== forkedThreadId) return;
          if (params.item.type === "agentMessage") {
            yield* Ref.set(latestAgentText, params.item.text);
          }
        }),
      );

      yield* input.client.handleServerNotification("turn/completed", (params) =>
        Effect.gen(function* () {
          if (params.threadId !== forkedThreadId) return;
          const turnError = params.turn.error;
          yield* Deferred.succeed(turnCompleted, {
            status: params.turn.status,
            ...(turnError?.message ? { errorMessage: turnError.message } : {}),
          }).pipe(Effect.asVoid);
        }),
      );

      yield* input.client
        .request("turn/start", {
          threadId: forkedThreadId,
          model: input.model,
          input: [{ type: "text", text: input.prompt, text_elements: [] }],
          outputSchema: REWRITE_RESPONSE_JSON_SCHEMA,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CodexRewriteExecutionError({
                detail: "複製したCodexスレッドへの書き直し依頼の送信に失敗しました。",
                cause,
              }),
          ),
        );

      const completion = yield* Effect.raceFirst(
        Deferred.await(turnCompleted),
        input.client.awaitTermination.pipe(
          Effect.mapError(
            (cause) =>
              new CodexRewriteExecutionError({
                detail: "複製したCodexスレッドが応答前に終了しました。",
                cause,
              }),
          ),
        ),
      );

      if (completion.status !== "completed") {
        return yield* new CodexRewriteExecutionError({
          detail: `Codexの書き直しターンが正常に完了しませんでした（${completion.status}）。`,
          ...(completion.errorMessage === undefined ? {} : { cause: completion.errorMessage }),
        });
      }

      const rawText = yield* Ref.get(latestAgentText);
      const parsed = rawText === null ? null : parseRewrittenTextFromJson(rawText);
      if (parsed === null) {
        return yield* new CodexRewriteExecutionError({
          detail: "Codexの構造化出力から書き直した文章（rewrittenText）を取得できませんでした。",
        });
      }
      return parsed;
    }).pipe(Effect.ensuring(cleanupFork));
  },
);

function convertUserMessageItem(
  item: Extract<CodexSchema.V2ThreadReadResponse__ThreadItem, { readonly type: "userMessage" }>,
): Schema.Json {
  const contentParts: Array<Schema.Json> = [];
  for (const part of item.content) {
    if (part.type === "text") {
      contentParts.push({ type: "input_text", text: part.text });
    } else if (part.type === "image" && "url" in part) {
      contentParts.push({ type: "input_image", image_url: part.url });
    }
  }
  return {
    type: "message",
    role: "user",
    content: contentParts.length > 0 ? contentParts : [{ type: "input_text", text: "" }],
  };
}

function convertCodexTurnItemsToInjectItems(input: {
  readonly items: ReadonlyArray<CodexSchema.V2ThreadReadResponse__ThreadItem>;
  readonly targetIndex: number;
  readonly rewrittenText: string;
}): Array<Schema.Json> {
  const result: Array<Schema.Json> = [];
  for (let i = 0; i < input.items.length; i += 1) {
    const item = input.items[i]!;
    switch (item.type) {
      case "userMessage": {
        result.push(convertUserMessageItem(item));
        break;
      }
      case "agentMessage": {
        result.push({
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: i === input.targetIndex ? input.rewrittenText : item.text,
            },
          ],
        });
        break;
      }
      case "commandExecution": {
        result.push(
          {
            type: "function_call",
            call_id: item.id,
            name: "shell",
            arguments: JSON.stringify({ command: item.command, cwd: item.cwd }),
          },
          {
            type: "function_call_output",
            call_id: item.id,
            output: item.aggregatedOutput ?? "",
          },
        );
        break;
      }
      case "mcpToolCall": {
        result.push(
          {
            type: "function_call",
            call_id: item.id,
            name: `${item.server}__${item.tool}`,
            arguments: JSON.stringify(item.arguments),
          },
          {
            type: "function_call_output",
            call_id: item.id,
            output: item.error ? JSON.stringify(item.error) : JSON.stringify(item.result ?? ""),
          },
        );
        break;
      }
      case "dynamicToolCall": {
        result.push(
          {
            type: "function_call",
            call_id: item.id,
            name: item.tool,
            arguments: JSON.stringify(item.arguments),
          },
          {
            type: "function_call_output",
            call_id: item.id,
            output: JSON.stringify(item.contentItems ?? []),
          },
        );
        break;
      }
      case "functionCallOutput": {
        result.push({
          type: "function_call_output",
          call_id: item.id,
          output: typeof item.output === "string" ? item.output : JSON.stringify(item.output),
        });
        break;
      }
      case "fileChange": {
        result.push(
          {
            type: "function_call",
            call_id: item.id,
            name: "apply_patch",
            arguments: JSON.stringify({ changes: item.changes }),
          },
          {
            type: "function_call_output",
            call_id: item.id,
            output: JSON.stringify({ status: item.status }),
          },
        );
        break;
      }
      case "webSearch": {
        result.push(
          {
            type: "function_call",
            call_id: item.id,
            name: "web_search",
            arguments: JSON.stringify({ query: item.query }),
          },
          {
            type: "function_call_output",
            call_id: item.id,
            output: JSON.stringify(item.results ?? []),
          },
        );
        break;
      }
      case "plan": {
        result.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: item.text }],
        });
        break;
      }
      default:
        break;
    }
  }
  return result;
}

type CodexRolloutRewriteResult =
  | { readonly ok: true; readonly jsonlContent: string }
  | { readonly ok: false; readonly reason: string };

function extractCodexRolloutAssistantText(record: Record<string, unknown>): string | null {
  if (record.type !== "response_item" || !isRecord(record.payload)) return null;
  if (record.payload.type !== "message" || record.payload.role !== "assistant") return null;
  const content = record.payload.content;
  if (!Array.isArray(content)) return null;
  const textParts: Array<string> = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "output_text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }
  return textParts.length > 0 ? textParts.join("") : null;
}

function replaceCodexRolloutAssistantText(
  record: Record<string, unknown>,
  rewrittenText: string,
): Record<string, unknown> {
  const payload = record.payload as Record<string, unknown>;
  const content = payload.content;
  if (!Array.isArray(content)) return record;

  let replacedFirstText = false;
  const nextContent: Array<unknown> = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "output_text" && typeof block.text === "string") {
      if (!replacedFirstText) {
        nextContent.push({ ...block, text: rewrittenText });
        replacedFirstText = true;
      }
      continue;
    }
    nextContent.push(block);
  }
  return {
    ...record,
    payload: {
      ...payload,
      content: nextContent,
    },
  };
}

function rewriteCodexRolloutJsonl(input: {
  readonly jsonlContent: string;
  readonly originalText: string;
  readonly rewrittenText: string;
}): CodexRolloutRewriteResult {
  const hasTrailingNewline = input.jsonlContent.endsWith("\n");
  const rawLines = input.jsonlContent.split("\n");
  if (hasTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const matchedIndices: Array<number> = [];
  const parsedByIndex = new Map<number, Record<string, unknown>>();

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line === undefined || line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const text = extractCodexRolloutAssistantText(parsed);
    if (text === null) continue;
    if (text === input.originalText || text.trim() === input.originalText.trim()) {
      matchedIndices.push(i);
      parsedByIndex.set(i, parsed);
    }
  }

  if (matchedIndices.length === 0) {
    return {
      ok: false,
      reason: "Codexのセッション記録（rollout JSONL）から対象の回答を見つけられませんでした。",
    };
  }
  if (matchedIndices.length > 1) {
    return {
      ok: false,
      reason:
        "Codexのセッション記録（rollout JSONL）に同じ文面の回答が複数あり、1か所に特定できませんでした。",
    };
  }

  const targetIndex = matchedIndices[0]!;
  const targetRecord = parsedByIndex.get(targetIndex)!;
  const updatedRecord = replaceCodexRolloutAssistantText(targetRecord, input.rewrittenText);
  const nextLines = [...rawLines];
  nextLines[targetIndex] = JSON.stringify(updatedRecord);

  return {
    ok: true,
    jsonlContent: `${nextLines.join("\n")}${hasTrailingNewline ? "\n" : ""}`,
  };
}

const rewriteCodexRolloutFile = Effect.fn("CodexResponseRewrite.rewriteRolloutFile")(
  function* (input: {
    readonly rolloutPath: string;
    readonly originalText: string;
    readonly rewrittenText: string;
  }): Effect.fn.Return<CodexHistoryReplaceResult> {
    const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
    if (Option.isNone(fileSystemOption)) {
      return {
        ok: false,
        reason:
          "Codexのセッション記録（rollout JSONL）を読み取るためのファイルシステムが利用できませんでした。",
      };
    }
    const fileSystem = fileSystemOption.value;

    const content = yield* fileSystem.readFileString(input.rolloutPath).pipe(Effect.option);
    if (Option.isNone(content)) {
      return {
        ok: false,
        reason: "Codexのセッション記録ファイル（rollout JSONL）を読み取れませんでした。",
      };
    }

    const rewritten = rewriteCodexRolloutJsonl({
      jsonlContent: content.value,
      originalText: input.originalText,
      rewrittenText: input.rewrittenText,
    });
    if (!rewritten.ok) {
      return rewritten;
    }

    const nowMillis = yield* Clock.currentTimeMillis;
    const tempPath = `${input.rolloutPath}.rewrite-tmp-${nowMillis}`;
    return yield* Effect.gen(function* () {
      yield* fileSystem.writeFileString(tempPath, rewritten.jsonlContent);
      yield* fileSystem.rename(tempPath, input.rolloutPath);
    }).pipe(
      Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      Effect.as({ ok: true as const }),
      Effect.orElseSucceed(() => ({
        ok: false as const,
        reason: "Codexのセッション記録ファイル（rollout JSONL）の書き込みに失敗しました。",
      })),
    );
  },
);

export const replaceCodexLatestTurnResponse = Effect.fn(
  "CodexResponseRewrite.replaceLatestTurnResponse",
)(function* (input: {
  readonly client: CodexClient.CodexAppServerClient["Service"];
  readonly nativeThreadId: string;
  readonly originalText: string;
  readonly rewrittenText: string;
}): Effect.fn.Return<CodexHistoryReplaceResult> {
  const readResult = yield* input.client
    .request("thread/read", {
      threadId: input.nativeThreadId,
      includeTurns: true,
    })
    .pipe(
      Effect.map((response) => ({ ok: true as const, response })),
      Effect.orElseSucceed(() => ({
        ok: false as const,
        reason: "Codexの会話履歴（thread/read）を読み取れませんでした。",
      })),
    );
  if (!readResult.ok) {
    return readResult;
  }

  const rolloutPath =
    typeof readResult.response.thread.path === "string" &&
    readResult.response.thread.path.trim().length > 0
      ? readResult.response.thread.path.trim()
      : undefined;

  const turns = readResult.response.thread.turns;
  const latestTurn = turns[turns.length - 1];
  const matchedIndices: Array<number> = [];
  if (latestTurn !== undefined) {
    for (let i = 0; i < latestTurn.items.length; i += 1) {
      const item = latestTurn.items[i];
      if (item?.type !== "agentMessage") continue;
      if (item.text === input.originalText || item.text.trim() === input.originalText.trim()) {
        matchedIndices.push(i);
      }
    }
  }

  if (matchedIndices.length > 1) {
    return {
      ok: false,
      reason: "Codexの直近ターンに同じ文面の回答が複数あり、1か所に特定できませんでした。",
    };
  }

  // thread/inject_items で差し替えた直後のターンは thread/read の turns に現れず rollout JSONL のみに残るため、
  // 2回目以降の連続 Rewrite は rollout JSONL の該当 response_item を直接差し替える。
  if (latestTurn === undefined || matchedIndices.length === 0) {
    if (rolloutPath !== undefined) {
      return yield* rewriteCodexRolloutFile({
        rolloutPath,
        originalText: input.originalText,
        rewrittenText: input.rewrittenText,
      });
    }
    return {
      ok: false,
      reason:
        latestTurn === undefined
          ? "Codexの会話履歴に直近のターンが見つかりませんでした。"
          : "Codexの直近ターンから対象の回答を見つけられませんでした。",
    };
  }

  const targetIndex = matchedIndices[0]!;
  const itemsToInject = convertCodexTurnItemsToInjectItems({
    items: latestTurn.items,
    targetIndex,
    rewrittenText: input.rewrittenText,
  });

  // thread/revert と thread/inject_items は新しい app-server 上でスレッドが読み込み済みである必要がある
  const resumeRequest = input.client.request("thread/resume", {
    threadId: input.nativeThreadId,
    excludeTurns: true,
  });
  const resumeOutcome = yield* resumeRequest.pipe(
    Effect.catchTags({
      CodexAppServerRequestError: (cause) =>
        /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)
          ? input.client.raw
              .request("thread/unarchive", { threadId: input.nativeThreadId })
              .pipe(Effect.andThen(resumeRequest))
          : Effect.fail(cause),
    }),
    Effect.as({ ok: true as const }),
    Effect.orElseSucceed(() => ({
      ok: false as const,
      reason: "Codexスレッドの読み込み（thread/resume）に失敗しました。",
    })),
  );
  if (!resumeOutcome.ok) {
    return resumeOutcome;
  }

  const rollbackOutcome = yield* input.client
    .request("thread/revert", {
      threadId: input.nativeThreadId,
      beforeTurnId: latestTurn.id,
    })
    .pipe(
      Effect.as({ ok: true as const }),
      Effect.orElseSucceed(() => ({
        ok: false as const,
        reason: "Codexの直近ターンの巻き戻し（thread/revert）に失敗しました。",
      })),
    );
  if (!rollbackOutcome.ok) {
    return rollbackOutcome;
  }

  return yield* input.client
    .request("thread/inject_items", {
      threadId: input.nativeThreadId,
      items: itemsToInject,
    })
    .pipe(
      Effect.as({ ok: true as const }),
      Effect.orElseSucceed(() => ({
        ok: false as const,
        reason: "Codexへの履歴の再注入（thread/inject_items）に失敗しました。",
      })),
    );
});
