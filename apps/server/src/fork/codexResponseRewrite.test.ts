import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePlatformPath from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import * as CodexError from "effect-codex-app-server/errors";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";
import { replaceCodexLatestTurnResponse, runCodexForkedRewrite } from "./codexResponseRewrite.ts";
import { REWRITE_RESPONSE_JSON_SCHEMA } from "./rewriteRange.ts";

const NodeFsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePlatformPath.layer);

interface RecordedCodexCall {
  readonly method: string;
  readonly payload: unknown;
}

function makeFakeCodexClient(options: {
  readonly forkThreadId?: string;
  readonly forkedAgentMessageText?: string;
  readonly turns?: ReadonlyArray<Record<string, unknown>>;
  readonly getTurns?: () => ReadonlyArray<Record<string, unknown>>;
  readonly threadPath?: string | null;
  readonly onRevert?: (payload: unknown) => Effect.Effect<void>;
  readonly onInjectItems?: (payload: unknown) => Effect.Effect<void>;
  readonly injectItemsError?: CodexError.CodexAppServerError;
  readonly readError?: CodexError.CodexAppServerError;
}) {
  const calls: Array<RecordedCodexCall> = [];
  const notificationHandlers = new Map<
    string,
    Array<(payload: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>>
  >();

  const emitNotification = (method: string, payload: unknown) =>
    Effect.forEach(notificationHandlers.get(method) ?? [], (handler) => handler(payload), {
      discard: true,
    });

  const client = {
    raw: {
      request: (method: string, payload: unknown) =>
        Effect.sync(() => {
          calls.push({ method: `raw:${method}`, payload });
          return {};
        }),
    },
    awaitTermination: Deferred.make<never, CodexError.CodexAppServerError>().pipe(
      Effect.flatMap(Deferred.await),
    ),
    handleServerNotification: (
      method: string,
      handler: (payload: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>,
    ) =>
      Effect.sync(() => {
        const list = notificationHandlers.get(method) ?? [];
        list.push(handler);
        notificationHandlers.set(method, list);
      }),
    request: (method: string, payload: unknown) =>
      Effect.gen(function* () {
        calls.push({ method, payload });
        if (method === "initialize") {
          return { userAgent: "codex-test/1.0.0" };
        }
        if (method === "thread/fork") {
          return {
            thread: {
              id: options.forkThreadId ?? "codex-fork-1",
              turns: [],
            },
          };
        }
        if (method === "turn/start") {
          const params = payload as { readonly threadId: string };
          yield* emitNotification("item/completed", {
            threadId: params.threadId,
            turnId: "fork-turn-1",
            item: {
              type: "agentMessage",
              id: "msg-fork-1",
              text:
                options.forkedAgentMessageText ??
                JSON.stringify({ rewrittenText: "書き直したCodex回答" }),
            },
          });
          yield* emitNotification("turn/completed", {
            threadId: params.threadId,
            turn: {
              id: "fork-turn-1",
              status: "completed",
              items: [],
              error: null,
            },
          });
          return {
            turn: {
              id: "fork-turn-1",
              status: "inProgress",
              items: [],
              error: null,
            },
          };
        }
        if (method === "thread/archive") {
          return {};
        }
        if (method === "thread/read") {
          if (options.readError) {
            return yield* options.readError;
          }
          return {
            thread: {
              id: (payload as { readonly threadId: string }).threadId,
              ...(options.threadPath === undefined ? {} : { path: options.threadPath }),
              turns: options.getTurns ? options.getTurns() : (options.turns ?? []),
            },
          };
        }
        if (method === "thread/resume") {
          return {
            thread: {
              id: (payload as { readonly threadId: string }).threadId,
              turns: [],
            },
          };
        }
        if (method === "thread/revert") {
          if (options.onRevert) {
            yield* options.onRevert(payload);
          }
          return {
            thread: {
              id: (payload as { readonly threadId: string }).threadId,
              turns: [],
            },
          };
        }
        if (method === "thread/inject_items") {
          if (options.injectItemsError) {
            return yield* options.injectItemsError;
          }
          if (options.onInjectItems) {
            yield* options.onInjectItems(payload);
          }
          return {};
        }
        return {};
      }),
  } as unknown as CodexClient.CodexAppServerClient["Service"];

  return { client, calls };
}

describe("codexResponseRewrite", () => {
  it.effect(
    "forks thread, requests structured output with the thread model, and archives the fork",
    () =>
      Effect.gen(function* () {
        const { client, calls } = makeFakeCodexClient({
          forkThreadId: "codex-fork-42",
          forkedAgentMessageText: JSON.stringify({ rewrittenText: "改善された回答です。" }),
        });

        const rewritten = yield* runCodexForkedRewrite({
          client,
          sourceNativeThreadId: "codex-thread-1",
          model: "gpt-5.4",
          prompt: "書き直してください",
        });

        expect(rewritten).toBe("改善された回答です。");
        expect(calls.map((call) => call.method)).toEqual([
          "thread/fork",
          "turn/start",
          "thread/archive",
        ]);
        expect(calls[0]?.payload).toMatchObject({
          threadId: "codex-thread-1",
          excludeTurns: true,
        });
        expect(calls[1]?.payload).toMatchObject({
          threadId: "codex-fork-42",
          model: "gpt-5.4",
          outputSchema: REWRITE_RESPONSE_JSON_SCHEMA,
        });
        expect(calls[2]?.payload).toEqual({
          threadId: "codex-fork-42",
        });
      }),
  );

  it.effect(
    "calls thread/resume before thread/revert and thread/inject_items, preserving tool calls and outputs while replacing only the final assistant response",
    () =>
      Effect.gen(function* () {
        const originalText = "元の回答です。";
        const rewrittenText = "詳しく書き直した回答です。";
        const { client, calls } = makeFakeCodexClient({
          turns: [
            {
              id: "turn-1",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  id: "u-1",
                  content: [{ type: "text", text: "ファイルを調べて" }],
                },
                {
                  type: "commandExecution",
                  id: "cmd-1",
                  command: "cat README.md",
                  commandActions: [],
                  cwd: "/repo",
                  aggregatedOutput: "# Readme content",
                  exitCode: 0,
                  status: "completed",
                },
                {
                  type: "mcpToolCall",
                  id: "mcp-1",
                  server: "docs",
                  tool: "search",
                  arguments: { query: "rewrite" },
                  result: { content: [{ type: "text", text: "hit" }] },
                  status: "completed",
                },
                {
                  type: "agentMessage",
                  id: "a-1",
                  text: originalText,
                },
              ],
            },
          ],
        });

        const outcome = yield* replaceCodexLatestTurnResponse({
          client,
          nativeThreadId: "codex-thread-1",
          originalText,
          rewrittenText,
        });

        expect(outcome).toEqual({ ok: true });
        expect(calls.map((call) => call.method)).toEqual([
          "thread/read",
          "thread/resume",
          "thread/revert",
          "thread/inject_items",
        ]);
        expect(calls[1]?.payload).toEqual({
          threadId: "codex-thread-1",
          excludeTurns: true,
        });
        expect(calls[2]?.payload).toEqual({
          threadId: "codex-thread-1",
          beforeTurnId: "turn-1",
        });

        const injectPayload = calls[3]?.payload as {
          readonly threadId: string;
          readonly items: ReadonlyArray<Record<string, unknown>>;
        };
        expect(injectPayload.threadId).toBe("codex-thread-1");
        expect(injectPayload.items).toEqual([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "ファイルを調べて" }],
          },
          {
            type: "function_call",
            call_id: "cmd-1",
            name: "shell",
            arguments: JSON.stringify({ command: "cat README.md", cwd: "/repo" }),
          },
          {
            type: "function_call_output",
            call_id: "cmd-1",
            output: "# Readme content",
          },
          {
            type: "function_call",
            call_id: "mcp-1",
            name: "docs__search",
            arguments: JSON.stringify({ query: "rewrite" }),
          },
          {
            type: "function_call_output",
            call_id: "mcp-1",
            output: JSON.stringify({ content: [{ type: "text", text: "hit" }] }),
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: rewrittenText }],
          },
        ]);
      }),
  );

  it.effect(
    "does not roll back or inject when originalText is missing or ambiguous in the latest turn",
    () =>
      Effect.gen(function* () {
        const missing = makeFakeCodexClient({
          turns: [
            {
              id: "turn-1",
              status: "completed",
              items: [{ type: "agentMessage", id: "a-1", text: "別の文章" }],
            },
          ],
        });
        const missingOutcome = yield* replaceCodexLatestTurnResponse({
          client: missing.client,
          nativeThreadId: "codex-thread-1",
          originalText: "見つからない文章",
          rewrittenText: "新しい文章",
        });
        expect(missingOutcome.ok).toBe(false);
        expect(missing.calls.map((c) => c.method)).toEqual(["thread/read"]);

        const duplicate = makeFakeCodexClient({
          turns: [
            {
              id: "turn-1",
              status: "completed",
              items: [
                { type: "agentMessage", id: "a-1", text: "重複する文章" },
                { type: "agentMessage", id: "a-2", text: "重複する文章" },
              ],
            },
          ],
        });
        const duplicateOutcome = yield* replaceCodexLatestTurnResponse({
          client: duplicate.client,
          nativeThreadId: "codex-thread-1",
          originalText: "重複する文章",
          rewrittenText: "新しい文章",
        });
        expect(duplicateOutcome.ok).toBe(false);
        expect(duplicate.calls.map((c) => c.method)).toEqual(["thread/read"]);
      }),
  );

  it.effect("returns fallback outcome when thread/inject_items is unsupported (-32601)", () =>
    Effect.gen(function* () {
      const { client } = makeFakeCodexClient({
        turns: [
          {
            id: "turn-1",
            status: "completed",
            items: [{ type: "agentMessage", id: "a-1", text: "元の回答" }],
          },
        ],
        injectItemsError: new CodexError.CodexAppServerRequestError({
          method: "thread/inject_items",
          code: -32601,
          errorMessage: "Method not found",
        }),
      });

      const outcome = yield* replaceCodexLatestTurnResponse({
        client,
        nativeThreadId: "codex-thread-1",
        originalText: "元の回答",
        rewrittenText: "新しい回答",
      });

      expect(outcome.ok).toBe(false);
    }),
  );

  it.effect(
    "handles two consecutive Codex rewrites on the same turn natively without falling back",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-rewrite-2x-" });
          const rolloutPath = path.join(tempDir, "rollout-codex-thread-1.jsonl");

          const originalText = "元の回答です。";
          const firstRewrite = "1回目の書き直し回答です。";
          const secondRewrite = "2回目の書き直し回答です。";

          // Codex app-server の実挙動を再現:
          // 1回目: thread/read が turn-1 を返し、thread/revert で turn-1 が消え、
          // thread/inject_items は rollout JSONL に response_item だけを追記する（turns には新しいターンを作らない）。
          let currentTurns: ReadonlyArray<Record<string, unknown>> = [
            {
              id: "turn-1",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  id: "u-1",
                  content: [{ type: "text", text: "ファイルを調べて" }],
                },
                {
                  type: "commandExecution",
                  id: "cmd-1",
                  command: "cat README.md",
                  commandActions: [],
                  cwd: "/repo",
                  aggregatedOutput: "# Readme",
                  exitCode: 0,
                  status: "completed",
                },
                {
                  type: "agentMessage",
                  id: "a-1",
                  text: originalText,
                },
              ],
            },
          ];

          const { client, calls } = makeFakeCodexClient({
            getTurns: () => currentTurns,
            threadPath: rolloutPath,
            onRevert: () =>
              Effect.sync(() => {
                currentTurns = [];
              }),
            onInjectItems: (payload) =>
              Effect.gen(function* () {
                const items = (
                  payload as { readonly items: ReadonlyArray<Record<string, unknown>> }
                ).items;
                const lines = [
                  JSON.stringify({
                    timestamp: "2026-12-08T14:00:00.000Z",
                    ordinal: 0,
                    type: "session_meta",
                    payload: { id: "codex-thread-1" },
                  }),
                  ...items.map((item, idx) =>
                    JSON.stringify({
                      timestamp: "2026-12-08T14:00:01.000Z",
                      ordinal: idx + 1,
                      type: "response_item",
                      payload: item,
                    }),
                  ),
                ];
                yield* fs.writeFileString(rolloutPath, `${lines.join("\n")}\n`).pipe(Effect.orDie);
              }),
          });

          const firstOutcome = yield* replaceCodexLatestTurnResponse({
            client,
            nativeThreadId: "codex-thread-1",
            originalText,
            rewrittenText: firstRewrite,
          });
          expect(firstOutcome).toEqual({ ok: true });
          expect(calls.map((c) => c.method)).toEqual([
            "thread/read",
            "thread/resume",
            "thread/revert",
            "thread/inject_items",
          ]);

          // 2回目: thread/read の turns は空だが、rollout JSONL に 1回目の injected response_item がある
          const secondOutcome = yield* replaceCodexLatestTurnResponse({
            client,
            nativeThreadId: "codex-thread-1",
            originalText: firstRewrite,
            rewrittenText: secondRewrite,
          });
          expect(secondOutcome).toEqual({ ok: true });

          const updatedRollout = yield* fs.readFileString(rolloutPath);
          const parsedLines = updatedRollout
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(parsedLines).toHaveLength(5);
          // ツール呼び出し（function_call / function_call_output）はそのまま残る
          expect(parsedLines[2]?.payload).toEqual({
            type: "function_call",
            call_id: "cmd-1",
            name: "shell",
            arguments: JSON.stringify({ command: "cat README.md", cwd: "/repo" }),
          });
          expect(parsedLines[3]?.payload).toEqual({
            type: "function_call_output",
            call_id: "cmd-1",
            output: "# Readme",
          });
          expect(parsedLines[4]?.payload).toEqual({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: secondRewrite }],
          });
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );
});
