import type { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { ClaudeAgentSdkQueryRunnerShape } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  isRecord,
  parseRewrittenTextFromJson,
  REWRITE_RESPONSE_JSON_SCHEMA,
} from "./rewriteRange.ts";

export class ClaudeRewriteExecutionError extends Schema.TaggedError<ClaudeRewriteExecutionError>()(
  "ClaudeRewriteExecutionError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type ClaudeJsonlRewriteResult =
  | { readonly ok: true; readonly jsonlContent: string }
  | { readonly ok: false; readonly reason: string };

interface ClaudeAssistantContentBlock {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly [key: string]: unknown;
}

function extractAssistantText(record: Record<string, unknown>): string | null {
  if (record.type !== "assistant" || !isRecord(record.message)) return null;
  const content = record.message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) return null;
  const textParts: Array<string> = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }
  return textParts.length > 0 ? textParts.join("") : null;
}

function replaceAssistantText(
  record: Record<string, unknown>,
  rewrittenText: string,
): Record<string, unknown> {
  const message = record.message as Record<string, unknown>;
  const content = message.content;
  if (typeof content === "string") {
    return {
      ...record,
      message: {
        ...message,
        content: rewrittenText,
      },
    };
  }
  if (!Array.isArray(content)) return record;

  let replacedFirstText = false;
  const nextContent: Array<unknown> = [];
  for (const block of content as ReadonlyArray<ClaudeAssistantContentBlock>) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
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
    message: {
      ...message,
      content: nextContent,
    },
  };
}

export function rewriteClaudeTranscriptJsonl(input: {
  readonly jsonlContent: string;
  readonly originalText: string;
  readonly rewrittenText: string;
}): ClaudeJsonlRewriteResult {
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
    const text = extractAssistantText(parsed);
    if (text === null) continue;
    if (text === input.originalText || text.trim() === input.originalText.trim()) {
      matchedIndices.push(i);
      parsedByIndex.set(i, parsed);
    }
  }

  if (matchedIndices.length === 0) {
    return {
      ok: false,
      reason: "Claudeのセッション記録（JSONL）から対象の回答を見つけられませんでした。",
    };
  }
  if (matchedIndices.length > 1) {
    return {
      ok: false,
      reason:
        "Claudeのセッション記録（JSONL）に同じ文面の回答が複数あり、1か所に特定できませんでした。",
    };
  }

  const targetIndex = matchedIndices[0]!;
  const targetRecord = parsedByIndex.get(targetIndex)!;
  const updatedRecord = replaceAssistantText(targetRecord, input.rewrittenText);
  const nextLines = [...rawLines];
  nextLines[targetIndex] = JSON.stringify(updatedRecord);

  return {
    ok: true,
    jsonlContent: `${nextLines.join("\n")}${hasTrailingNewline ? "\n" : ""}`,
  };
}

const resolveClaudeProjectsDir = (input: {
  readonly claudeConfigDir?: string | undefined;
  readonly homeDir: string;
  readonly cwd: string;
  readonly path: Path.Path;
}): string => {
  const configuredDir = input.claudeConfigDir?.trim() ?? "";
  return input.path.join(
    configuredDir.length > 0
      ? input.path.resolve(input.cwd, configuredDir)
      : input.path.join(input.homeDir, ".claude"),
    "projects",
  );
};

const locateClaudeTranscriptFile = Effect.fn("ClaudeResponseRewrite.locateTranscriptFile")(
  function* (input: {
    readonly claudeConfigDir?: string | undefined;
    readonly homeDir: string;
    readonly cwd: string;
    readonly nativeThreadId: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectsDir = resolveClaudeProjectsDir({
      claudeConfigDir: input.claudeConfigDir,
      homeDir: input.homeDir,
      cwd: input.cwd,
      path,
    });
    const projects = yield* fileSystem.readDirectory(projectsDir).pipe(Effect.option);
    if (Option.isNone(projects)) return undefined;

    let newest: { readonly filePath: string; readonly mtime: number } | undefined;
    for (const project of projects.value) {
      const candidate = path.join(projectsDir, project, `${input.nativeThreadId}.jsonl`);
      const info = yield* fileSystem.stat(candidate).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") continue;
      const mtime = Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0;
      if (newest === undefined || mtime > newest.mtime) {
        newest = { filePath: candidate, mtime };
      }
    }
    return newest?.filePath;
  },
);

export const rewriteClaudeTranscriptFile = Effect.fn("ClaudeResponseRewrite.rewriteTranscriptFile")(
  function* (input: {
    readonly claudeConfigDir?: string | undefined;
    readonly homeDir: string;
    readonly cwd: string;
    readonly nativeThreadId: string;
    readonly originalText: string;
    readonly rewrittenText: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const transcriptPath = yield* locateClaudeTranscriptFile(input);
    if (transcriptPath === undefined) {
      return {
        ok: false as const,
        reason: "Claudeのセッション記録ファイル（JSONL）が見つかりませんでした。",
      };
    }

    const content = yield* fileSystem.readFileString(transcriptPath).pipe(Effect.option);
    if (Option.isNone(content)) {
      return {
        ok: false as const,
        reason: "Claudeのセッション記録ファイル（JSONL）を読み取れませんでした。",
      };
    }

    const rewritten = rewriteClaudeTranscriptJsonl({
      jsonlContent: content.value,
      originalText: input.originalText,
      rewrittenText: input.rewrittenText,
    });
    if (!rewritten.ok) {
      return rewritten;
    }

    const nowMillis = yield* Clock.currentTimeMillis;
    const tempPath = `${transcriptPath}.rewrite-tmp-${nowMillis}`;
    const writeOutcome = yield* Effect.gen(function* () {
      yield* fileSystem.writeFileString(tempPath, rewritten.jsonlContent);
      yield* fileSystem.rename(tempPath, transcriptPath);
    }).pipe(
      Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      Effect.as({ ok: true as const }),
      Effect.orElseSucceed(() => ({
        ok: false as const,
        reason: "Claudeのセッション記録ファイル（JSONL）の書き込みに失敗しました。",
      })),
    );
    return writeOutcome;
  },
);

function parseStructuredRewrittenText(message: Record<string, unknown>): string | null {
  const structured = message.structured_output;
  if (isRecord(structured) && typeof structured.rewrittenText === "string") {
    return structured.rewrittenText;
  }
  if (typeof message.result === "string" && message.result.trim().length > 0) {
    return parseRewrittenTextFromJson(message.result);
  }
  return null;
}

export const runClaudeForkedRewrite = Effect.fn("ClaudeResponseRewrite.runForkedRewrite")(
  function* (input: {
    readonly queryRunner: ClaudeAgentSdkQueryRunnerShape;
    readonly sourceNativeThreadId: string;
    readonly model: string;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly pathToClaudeCodeExecutable?: string | undefined;
    readonly homeDir: string;
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly prompt: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;

    const forked = yield* input.queryRunner
      .forkSession({
        sessionId: input.sourceNativeThreadId,
        options: {},
        environment: input.environment,
        threadId: input.threadId,
        providerSessionId: input.providerSessionId,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ClaudeRewriteExecutionError({
              detail: "書き直し用のClaudeセッションの複製に失敗しました。",
              cause,
            }),
        ),
      );

    const cleanupForkFile = Effect.gen(function* () {
      const forkedPath = yield* locateClaudeTranscriptFile({
        claudeConfigDir: input.environment.CLAUDE_CONFIG_DIR,
        homeDir: input.homeDir,
        cwd: input.cwd,
        nativeThreadId: forked.sessionId,
      });
      if (forkedPath !== undefined) {
        yield* fileSystem.remove(forkedPath, { force: true }).pipe(Effect.ignore);
      }
    }).pipe(Effect.ignore);

    return yield* Effect.gen(function* () {
      const session = yield* input.queryRunner
        .open({
          resume: true,
          options: {
            cwd: input.cwd,
            env: input.environment,
            model: input.model,
            resume: forked.sessionId,
            ...(input.pathToClaudeCodeExecutable
              ? { pathToClaudeCodeExecutable: input.pathToClaudeCodeExecutable }
              : {}),
            tools: [],
            permissionMode: "dontAsk",
            outputFormat: {
              type: "json_schema",
              schema: REWRITE_RESPONSE_JSON_SCHEMA,
            },
          },
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ClaudeRewriteExecutionError({
                detail: "複製したClaudeセッションの起動に失敗しました。",
                cause,
              }),
          ),
        );

      return yield* Effect.gen(function* () {
        yield* session
          .offer({
            type: "user",
            message: {
              role: "user",
              content: input.prompt,
            },
            parent_tool_use_id: null,
            session_id: forked.sessionId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ClaudeRewriteExecutionError({
                  detail: "複製したClaudeセッションへの書き直し依頼の送信に失敗しました。",
                  cause,
                }),
            ),
          );

        let extracted: string | null = null;
        let hasProviderError = false;
        let providerErrorCause: unknown = undefined;
        yield* session.messages.pipe(
          // Claude Agent SDK の持続ストリームは session.close まで EOF にならないため、result 受信で購読を打ち切る。
          Stream.takeUntil((msg) => isRecord(msg) && msg.type === "result"),
          Stream.runForEach((msg) =>
            Effect.sync(() => {
              if (!isRecord(msg) || msg.type !== "result") return;
              const parsed = parseStructuredRewrittenText(msg);
              if (parsed !== null) {
                extracted = parsed;
              } else if (msg.is_error === true || msg.subtype !== "success") {
                hasProviderError = true;
                providerErrorCause = "result" in msg ? msg.result : msg.subtype;
              }
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ClaudeRewriteExecutionError({
                detail: "複製したClaudeセッションからの応答取得に失敗しました。",
                cause,
              }),
          ),
        );

        if (extracted === null) {
          return yield* new ClaudeRewriteExecutionError({
            detail: hasProviderError
              ? "Claudeの書き直し処理がエラーを返しました。"
              : "Claudeの構造化出力から書き直した文章（rewrittenText）を取得できませんでした。",
            ...(providerErrorCause === undefined ? {} : { cause: providerErrorCause }),
          });
        }
        return extracted;
      }).pipe(Effect.ensuring(session.close.pipe(Effect.ignore)));
    }).pipe(Effect.ensuring(cleanupForkFile));
  },
);
