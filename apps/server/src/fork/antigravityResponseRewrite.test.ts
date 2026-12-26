import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePlatformPath from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import * as AntigravityResponseRewrite from "./antigravityResponseRewrite.ts";
import {
  type AntigravityRewriteRuntime,
  runAntigravityOneShotRewrite,
} from "./antigravityResponseRewrite.ts";

const NodeFsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePlatformPath.layer);
const SESSION_ID = "11111111-2222-4333-8444-555555555555";

function makeFakeAntigravityRuntime(options: {
  readonly chunks: ReadonlyArray<string>;
  readonly triggerToolCall?: boolean;
  readonly capturedPrompts: Array<string>;
  readonly capturedModels: Array<string>;
}): AntigravityRewriteRuntime {
  let sessionUpdateHandler:
    | ((notification: {
        readonly sessionId: string;
        readonly update: Record<string, unknown>;
      }) => Effect.Effect<void>)
    | undefined;

  return {
    start: () =>
      Effect.succeed({
        sessionId: SESSION_ID,
        models: {
          currentModelId: "gemini-2.5-pro",
          availableModels: [
            { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
          ],
        },
        configOptions: [],
      } as never),
    setMode: () => Effect.succeed({} as never),
    getConfigOptions: Effect.succeed([
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "gemini-2.5-pro",
        options: [
          { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
          { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
        ],
      },
    ] as never),
    getEvents: () => Stream.empty,
    setModel: () => Effect.void,
    // フォーク: 上流はモデルを setConfigOption("model", ...) で選ぶので、そこで受け取ったモデルを記録する
    setConfigOption: (id: string, value: string | boolean) =>
      Effect.sync(() => {
        if (id === "model" && typeof value === "string") options.capturedModels.push(value);
        return { configOptions: [] } as never;
      }),
    prompt: (input: {
      readonly prompt: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    }) =>
      Effect.gen(function* () {
        const text = input.prompt
          .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
          .join("");
        options.capturedPrompts.push(text);
        if (options.triggerToolCall && sessionUpdateHandler) {
          yield* sessionUpdateHandler({
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              title: "Read file",
            },
          });
        }
        if (sessionUpdateHandler) {
          for (const chunk of options.chunks) {
            yield* sessionUpdateHandler({
              sessionId: SESSION_ID,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: chunk },
              },
            });
          }
        }
        return { stopReason: "end_turn" } as never;
      }),
    cancel: Effect.void,
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        sessionUpdateHandler = handler as never;
      }),
    handleRequestPermission: () => Effect.void,
    handleElicitation: () => Effect.void,
    handleReadTextFile: () => Effect.void,
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: () => Effect.void,
    handleTerminalOutput: () => Effect.void,
    handleTerminalWaitForExit: () => Effect.void,
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
  };
}

describe("antigravityResponseRewrite", () => {
  it.effect(
    "runs a one-shot rewrite with the thread model even when global hooks/MCP exist, and passes original user prompt, response, selection, and instruction",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-agy-rewrite-profile-",
          });
          // Simulate global hooks.json and mcp_config.json that would block AntigravityTextGeneration.
          yield* fs.makeDirectory(path.join(profileDirectory, "config"), { recursive: true });
          yield* fs.writeFileString(
            path.join(profileDirectory, "config", "mcp_config.json"),
            JSON.stringify({ mcpServers: { demo: { command: "echo" } } }),
          );
          yield* fs.writeFileString(
            path.join(profileDirectory, "config", "hooks.json"),
            JSON.stringify({ hooks: { preToolUse: [] } }),
          );

          const capturedPrompts: Array<string> = [];
          const capturedModels: Array<string> = [];
          const runtimeFactory: AntigravityResponseRewrite.AntigravityRewriteRuntimeFactory["Service"] =
            {
              open: () =>
                Effect.succeed({
                  profileDirectory,
                  runtime: makeFakeAntigravityRuntime({
                    chunks: [
                      "```json\n",
                      JSON.stringify({ rewrittenText: "最初の文。詳しく直した部分。最後の文。" }),
                      "\n```",
                    ],
                    capturedPrompts,
                    capturedModels,
                  }),
                }),
            };

          const rewritten = yield* runAntigravityOneShotRewrite({
            runtimeFactory,
            providerInstanceId: ProviderInstanceId.make("antigravity-default"),
            model: "gemini-2.5-flash",
            originalUserPrompt: "仕組みを説明して",
            originalText: "最初の文。元の部分。最後の文。",
            selection: {
              text: "元の部分。",
              prefix: "最初の文。",
              suffix: "最後の文。",
              start: 5,
              end: 10,
            },
            instruction: "具体例を足して",
          });

          expect(rewritten).toBe("最初の文。詳しく直した部分。最後の文。");
          expect(capturedModels).toEqual(["gemini-2.5-flash"]);
          expect(capturedPrompts).toHaveLength(1);
          expect(capturedPrompts[0]).toContain("仕組みを説明して");
          expect(capturedPrompts[0]).toContain("最初の文。元の部分。最後の文。");
          expect(capturedPrompts[0]).toContain("元の部分。");
          expect(capturedPrompts[0]).toContain("具体例を足して");
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect("fails cleanly when Antigravity attempts a tool call during rewrite", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-rewrite-tool-",
        });
        const runtimeFactory: AntigravityResponseRewrite.AntigravityRewriteRuntimeFactory["Service"] =
          {
            open: () =>
              Effect.succeed({
                profileDirectory,
                runtime: makeFakeAntigravityRuntime({
                  chunks: [JSON.stringify({ rewrittenText: "should not be used" })],
                  triggerToolCall: true,
                  capturedPrompts: [],
                  capturedModels: [],
                }),
              }),
          };

        const exit = yield* Effect.result(
          runAntigravityOneShotRewrite({
            runtimeFactory,
            providerInstanceId: ProviderInstanceId.make("antigravity-default"),
            model: "gemini-2.5-pro",
            originalText: "元の回答",
            instruction: "分かりやすくして",
          }),
        );

        expect(exit._tag).toBe("Failure");
      }),
    ).pipe(Effect.provide(NodeFsLayer)),
  );
});
