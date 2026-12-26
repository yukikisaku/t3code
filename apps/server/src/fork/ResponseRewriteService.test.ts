import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePlatformPath from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexError from "effect-codex-app-server/errors";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import {
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  CodexAppServerClientFactory,
  type CodexAppServerClientFactoryShape,
} from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { ThreadCommandExecutor } from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../serverSettings.ts";
import * as AntigravityResponseRewrite from "./antigravityResponseRewrite.ts";
import type { AntigravityRewriteRuntime } from "./antigravityResponseRewrite.ts";
import * as ResponseRewriteService from "./ResponseRewriteService.ts";

const NodeFsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePlatformPath.layer);

function makeProjection(options: {
  readonly driver?: "claudeAgent" | "codex" | "antigravity";
  readonly runStatus?: "completed" | "running";
  readonly userText?: string;
  readonly assistantText?: string;
  readonly nativeThreadId?: string;
  readonly model?: string;
}): OrchestrationV2ThreadProjection {
  const now = DateTime.nowUnsafe();
  const driverKind = options.driver ?? "claudeAgent";
  const driver = ProviderDriverKind.make(driverKind);
  const threadId = ThreadId.make("thread-1");
  const projectId = ProjectId.make("proj-1");
  const providerInstanceId = ProviderInstanceId.make(
    driverKind === "codex"
      ? "codex-default"
      : driverKind === "antigravity"
        ? "antigravity-default"
        : "claude-default",
  );
  const providerSessionId = ProviderSessionId.make("ps-1");
  const providerThreadId = ProviderThreadId.make("pt-1");
  const run1Id = RunId.make("run-1");
  const run2Id = RunId.make("run-2");
  const rootNode1 = NodeId.make("node-1");
  const rootNode2 = NodeId.make("node-2");
  const userMsg2Id = MessageId.make("msg-user-2");
  const msg1Id = MessageId.make("msg-assistant-1");
  const msg2Id = MessageId.make("msg-assistant-2");
  const item1Id = TurnItemId.make("item-assistant-1");
  const itemUser2Id = TurnItemId.make("item-user-2");
  const item2Id = TurnItemId.make("item-assistant-2");

  const userText = options.userText ?? "元の質問です";
  const assistantText = options.assistantText ?? "最初の文。ここを直す。最後の文。";
  const model =
    options.model ??
    (driverKind === "codex"
      ? "gpt-5.4"
      : driverKind === "antigravity"
        ? "gemini-2.5-pro"
        : "claude-sonnet-4-5");

  return {
    thread: {
      id: threadId,
      projectId,
      title: "Test thread",
      activeRunId: options.runStatus === "running" ? run2Id : null,
      activeProviderThreadId: providerThreadId,
      providerInstanceId,
      modelSelection: {
        driver,
        providerInstanceId,
        model,
      },
      branch: null,
      worktreePath: null,
      lineage: {},
      createdAt: now,
      updatedAt: now,
    } as never,
    messages: [
      {
        id: msg1Id,
        threadId,
        runId: run1Id,
        role: "assistant",
        text: "古いターンの回答",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: userMsg2Id,
        threadId,
        runId: run2Id,
        role: "user",
        text: userText,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: msg2Id,
        threadId,
        runId: run2Id,
        role: "assistant",
        text: assistantText,
        createdAt: now,
        updatedAt: now,
      },
    ] as never,
    runs: [
      {
        id: run1Id,
        threadId,
        ordinal: 1,
        status: "completed",
        rootNodeId: rootNode1,
        activeAttemptId: RunAttemptId.make("att-1"),
        providerInstanceId,
        providerThreadId,
        modelSelection: {
          driver,
          providerInstanceId,
          model,
        },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: run2Id,
        threadId,
        ordinal: 2,
        status: options.runStatus ?? "completed",
        rootNodeId: rootNode2,
        userMessageId: userMsg2Id,
        activeAttemptId: RunAttemptId.make("att-2"),
        providerInstanceId,
        providerThreadId,
        modelSelection: {
          driver,
          providerInstanceId,
          model,
        },
        createdAt: now,
        updatedAt: now,
      },
    ] as never,
    turnItems: [
      {
        id: item1Id,
        threadId,
        runId: run1Id,
        nodeId: rootNode1,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        type: "assistant_message",
        messageId: msg1Id,
        text: "古いターンの回答",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
      {
        id: itemUser2Id,
        threadId,
        runId: run2Id,
        nodeId: rootNode2,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        type: "user_message",
        messageId: userMsg2Id,
        text: userText,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
      {
        id: item2Id,
        threadId,
        runId: run2Id,
        nodeId: rootNode2,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        status: "completed",
        type: "assistant_message",
        messageId: msg2Id,
        text: assistantText,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    ] as never,
    providerThreads: [
      {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId:
            options.nativeThreadId ??
            (driverKind === "codex"
              ? "codex-thread-1"
              : driverKind === "antigravity"
                ? "agy-sess-1"
                : "claude-sess-1"),
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        contextUsage: null,
        nativeMetadata: null,
        goal: null,
        createdAt: now,
        updatedAt: now,
      },
    ] as never,
    attempts: [],
    nodes: [],
    providerSessions: [],
    providerTurns: [],
    checkpoints: [],
    runtimeRequests: [],
    subagents: [],
    contextHandoffs: [],
    contextTransfers: [],
    plans: [],
    prompts: [],
    workflows: [],
  } as never;
}

function makeFakeCodexClientFactory(options: {
  readonly structuredOutputText: string;
  readonly turns?: ReadonlyArray<Record<string, unknown>> | undefined;
  readonly calls?: Array<{ readonly method: string; readonly payload: unknown }> | undefined;
}): CodexAppServerClientFactoryShape {
  return {
    open: () =>
      Effect.sync(() => {
        const notificationHandlers = new Map<
          string,
          Array<(payload: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>>
        >();
        const emit = (method: string, payload: unknown) =>
          Effect.forEach(notificationHandlers.get(method) ?? [], (handler) => handler(payload), {
            discard: true,
          });
        const client = {
          raw: {
            request: (method: string, payload: unknown) =>
              Effect.sync(() => {
                options.calls?.push({ method: `raw:${method}`, payload });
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
              options.calls?.push({ method, payload });
              if (method === "initialize") return { userAgent: "codex-test/1.0.0" };
              if (method === "thread/fork") return { thread: { id: "codex-fork-1", turns: [] } };
              if (method === "turn/start") {
                const params = payload as { readonly threadId: string };
                yield* emit("item/completed", {
                  threadId: params.threadId,
                  turnId: "fork-turn-1",
                  item: {
                    type: "agentMessage",
                    id: "fork-msg-1",
                    text: JSON.stringify({ rewrittenText: options.structuredOutputText }),
                  },
                });
                yield* emit("turn/completed", {
                  threadId: params.threadId,
                  turn: { id: "fork-turn-1", status: "completed", items: [], error: null },
                });
                return {
                  turn: { id: "fork-turn-1", status: "inProgress", items: [], error: null },
                };
              }
              if (method === "thread/archive") return {};
              if (method === "thread/read") {
                return {
                  thread: {
                    id: (payload as { readonly threadId: string }).threadId,
                    turns: options.turns ?? [],
                  },
                };
              }
              if (method === "thread/resume") {
                return {
                  thread: { id: (payload as { readonly threadId: string }).threadId, turns: [] },
                };
              }
              if (method === "thread/revert") {
                return {
                  thread: { id: (payload as { readonly threadId: string }).threadId, turns: [] },
                };
              }
              if (method === "thread/inject_items") return {};
              return {};
            }),
        } as unknown as CodexClient.CodexAppServerClient["Service"];
        return client;
      }),
  };
}

function makeFakeAntigravityFactory(options: {
  readonly profileDirectory: string;
  readonly structuredOutputText: string;
  readonly capturedPrompts?: Array<string> | undefined;
  readonly capturedModels?: Array<string> | undefined;
}): AntigravityResponseRewrite.AntigravityRewriteRuntimeFactory["Service"] {
  return {
    open: () =>
      Effect.sync(() => {
        let sessionUpdateHandler:
          | ((notification: {
              readonly sessionId: string;
              readonly update: Record<string, unknown>;
            }) => Effect.Effect<void>)
          | undefined;
        const sessionId = "11111111-2222-4333-8444-555555555555";
        const runtime: AntigravityRewriteRuntime = {
          start: () => Effect.succeed({ sessionId, configOptions: [] } as never),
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
              if (id === "model" && typeof value === "string") options.capturedModels?.push(value);
              return { configOptions: [] } as never;
            }),
          prompt: (input: {
            readonly prompt: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
          }) =>
            Effect.gen(function* () {
              const text = input.prompt
                .map((part) =>
                  part.type === "text" && typeof part.text === "string" ? part.text : "",
                )
                .join("");
              options.capturedPrompts?.push(text);
              if (sessionUpdateHandler) {
                yield* sessionUpdateHandler({
                  sessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                      type: "text",
                      text: JSON.stringify({ rewrittenText: options.structuredOutputText }),
                    },
                  },
                });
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
        return { runtime, profileDirectory: options.profileDirectory };
      }),
  };
}

function makeTestLayer(options: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly getProjection?: () => OrchestrationV2ThreadProjection;
  readonly onClaudeOpen?: Effect.Effect<void>;
  readonly claudeOpenCalls?: Array<ClaudeAgentSdkQueryOpenInput>;
  readonly claudeBinaryPath?: string;
  readonly hostEnvironment?: NodeJS.ProcessEnv;
  readonly tempDir: string;
  readonly structuredOutputText: string;
  readonly claudeErrorResult?: string;
  readonly codexTurns?: ReadonlyArray<Record<string, unknown>>;
  readonly codexCalls?: Array<{ readonly method: string; readonly payload: unknown }>;
  readonly antigravityPrompts?: Array<string>;
  readonly antigravityModels?: Array<string>;
  readonly writtenEvents: Array<OrchestrationV2DomainEvent>;
  readonly releasedSessionIds: Array<ProviderSessionId>;
}) {
  let eventCounter = 0;
  const fakeSession: ClaudeAgentSdkQuerySession = {
    hasListeningServer: Effect.succeed(false),
    messages: Stream.fromIterable([
      options.claudeErrorResult
        ? ({
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            result: options.claudeErrorResult,
          } as never)
        : ({
            type: "result",
            subtype: "success",
            structured_output: { rewrittenText: options.structuredOutputText },
          } as never),
    ]),
    offer: () => Effect.void,
    setModel: () => Effect.void,
    applyFlagSettings: () => Effect.void,
    setPermissionMode: () => Effect.void,
    renameSession: () => Effect.void,
    stopTask: () => Effect.void,
    backgroundTasks: () => Effect.succeed(false),
    mcpServerStatus: Effect.succeed([]),
    readMcpResource: () => Effect.succeed({ contents: [] }),
    mcpAuthenticate: () => Effect.succeed(null),
    mcpSubmitOAuthCallbackUrl: () => Effect.void,
    reconnectMcpServer: () => Effect.void,
    callMcpTool: () => Effect.succeed(null),
    listPermissionRules: Effect.succeed([]),
    interrupt: Effect.void,
    close: Effect.void,
  };

  const fakeRunner: ClaudeAgentSdkQueryRunnerShape = {
    allocateSessionId: Effect.succeed("unused"),
    forkSession: () => Effect.succeed({ sessionId: "forked-sess-temp" }),
    open: (openInput) =>
      Effect.sync(() => {
        options.claudeOpenCalls?.push(openInput);
      }).pipe(Effect.andThen(options.onClaudeOpen ?? Effect.void), Effect.as(fakeSession)),
    subagentLaunchToolUseId: () => Effect.succeed(null),
    subagentModel: () => Effect.succeed(null),
    assertComplete: Effect.void,
  };

  return ResponseRewriteService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeFsLayer,
        Layer.succeed(HostProcess.HomeDirectory, options.tempDir),
        Layer.succeed(
          HostProcess.Environment,
          options.hostEnvironment ?? { CLAUDE_CONFIG_DIR: options.tempDir },
        ),
        Layer.succeed(ClaudeAgentSdkQueryRunner, fakeRunner),
        Layer.succeed(
          CodexAppServerClientFactory,
          makeFakeCodexClientFactory({
            structuredOutputText: options.structuredOutputText,
            turns: options.codexTurns,
            calls: options.codexCalls,
          }),
        ),
        Layer.succeed(
          AntigravityResponseRewrite.AntigravityRewriteRuntimeFactory,
          makeFakeAntigravityFactory({
            profileDirectory: options.tempDir,
            structuredOutputText: options.structuredOutputText,
            capturedPrompts: options.antigravityPrompts,
            capturedModels: options.antigravityModels,
          }),
        ),
        Layer.succeed(ProjectionStoreV2, {
          getThreadProjection: () =>
            Effect.sync(() =>
              options.getProjection ? options.getProjection() : options.projection,
            ),
        } as never),
        Layer.succeed(ProjectStoreV2, {
          get: () => Effect.succeedSome({ workspaceRoot: options.tempDir }),
        } as never),
        Layer.succeed(EventSinkV2, {
          write: (input: { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
            Effect.sync(() => {
              options.writtenEvents.push(...input.events);
              return [];
            }),
        } as never),
        Layer.succeed(ThreadCommandExecutor, {
          withLock: <A, E, R>(_threadId: ThreadId, effect: Effect.Effect<A, E, R>) => effect,
        } as never),
        Layer.succeed(ProviderSessionManagerV2, {
          release: (input: { readonly providerSessionId: ProviderSessionId }) =>
            Effect.sync(() => {
              options.releasedSessionIds.push(input.providerSessionId);
            }),
        } as never),
        Layer.succeed(IdAllocator.IdAllocatorV2, {
          allocate: {
            event: () =>
              Effect.sync(() => {
                eventCounter += 1;
                return EventId.make(`evt-${eventCounter}`);
              }),
          },
        } as never),
        Layer.succeed(Settings.ServerSettingsService, {
          getSettings: Effect.succeed({
            providerInstances: {
              "claude-default": {
                driver: "claudeAgent",
                config: {
                  homePath: options.tempDir,
                  ...(options.claudeBinaryPath ? { binaryPath: options.claudeBinaryPath } : {}),
                },
              },
              "codex-default": {
                driver: "codex",
                config: {},
              },
              "antigravity-default": {
                driver: "antigravity",
                config: {},
              },
            },
          }),
        } as never),
      ),
    ),
  );
}

describe("ResponseRewriteService", () => {
  it.effect("rejects rewriting while the thread is busy or when targeting an older turn", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-svc-" });

        const busyExit = yield* Effect.gen(function* () {
          const service = yield* ResponseRewriteService.ResponseRewriteService;
          return yield* Effect.result(
            service.rewriteAssistantResponse({
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("msg-assistant-2"),
            }),
          );
        }).pipe(
          Effect.provide(
            makeTestLayer({
              projection: makeProjection({ runStatus: "running" }),
              tempDir,
              structuredOutputText: "unused",
              writtenEvents: [],
              releasedSessionIds: [],
            }),
          ),
        );
        expect(busyExit._tag).toBe("Failure");
        if (busyExit._tag === "Failure") {
          expect(busyExit.failure.code).toBe("thread_busy");
        }

        const oldTurnExit = yield* Effect.gen(function* () {
          const service = yield* ResponseRewriteService.ResponseRewriteService;
          return yield* Effect.result(
            service.rewriteAssistantResponse({
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("msg-assistant-1"),
            }),
          );
        }).pipe(
          Effect.provide(
            makeTestLayer({
              projection: makeProjection({ runStatus: "completed" }),
              tempDir,
              structuredOutputText: "unused",
              writtenEvents: [],
              releasedSessionIds: [],
            }),
          ),
        );
        expect(oldTurnExit._tag).toBe("Failure");
        if (oldTurnExit._tag === "Failure") {
          expect(oldTurnExit.failure.code).toBe("not_latest_turn");
        }
      }),
    ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect(
    "rewrites Claude JSONL in-place, releases live session, and emits message.updated + turn-item.updated",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-svc-ok-" });
          const projectDir = path.join(tempDir, "projects", "proj");
          yield* fs.makeDirectory(projectDir, { recursive: true });
          const jsonlPath = path.join(projectDir, "claude-sess-1.jsonl");
          const originalText = "最初の文。ここを直す。最後の文。";
          yield* fs.writeFileString(
            jsonlPath,
            `${JSON.stringify({
              type: "assistant",
              uuid: "a2",
              message: { role: "assistant", content: [{ type: "text", text: originalText }] },
            })}\n`,
          );

          const writtenEvents: Array<OrchestrationV2DomainEvent> = [];
          const releasedSessionIds: Array<ProviderSessionId> = [];
          const claudeOpenCalls: Array<ClaudeAgentSdkQueryOpenInput> = [];

          const result = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService.ResponseRewriteService;
            return yield* service.rewriteAssistantResponse({
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("msg-assistant-2"),
              selection: {
                text: "ここを直す。",
                prefix: "最初の文。",
                suffix: "最後の文。",
                start: 5,
                end: 11,
              },
              instruction: "詳しくして",
            });
          }).pipe(
            Effect.provide(
              makeTestLayer({
                projection: makeProjection({ assistantText: originalText }),
                tempDir,
                claudeBinaryPath: "/opt/claude/bin/claude",
                hostEnvironment: {
                  CLAUDE_CONFIG_DIR: tempDir,
                  ELECTRON_RUN_AS_NODE: "1",
                },
                claudeOpenCalls,
                structuredOutputText:
                  "余計な前置き 最初の文。ここを詳しく直しました。最後の文。 余計な後置き",
                writtenEvents,
                releasedSessionIds,
              }),
            ),
          );

          expect(result).toEqual({
            rewrittenText: "最初の文。ここを詳しく直しました。最後の文。",
            mode: "native",
          });
          expect(claudeOpenCalls).toHaveLength(1);
          expect(claudeOpenCalls[0]?.options.pathToClaudeCodeExecutable).toBe(
            "/opt/claude/bin/claude",
          );
          expect(claudeOpenCalls[0]?.options.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
          expect(releasedSessionIds).toEqual([ProviderSessionId.make("ps-1")]);
          expect(writtenEvents.map((e) => e.type)).toEqual([
            "message.updated",
            "turn-item.updated",
          ]);
          const updatedJsonl = yield* fs.readFileString(jsonlPath);
          expect(updatedJsonl).toContain("最初の文。ここを詳しく直しました。最後の文。");
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect(
    "leaves Claude JSONL untouched and falls back with notification when originalText is missing in JSONL",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-svc-fb-" });
          const projectDir = path.join(tempDir, "projects", "proj");
          yield* fs.makeDirectory(projectDir, { recursive: true });
          const jsonlPath = path.join(projectDir, "claude-sess-1.jsonl");
          const originalJsonl = `${JSON.stringify({
            type: "assistant",
            uuid: "a2",
            message: { role: "assistant", content: [{ type: "text", text: "別の文章" }] },
          })}\n`;
          yield* fs.writeFileString(jsonlPath, originalJsonl);

          const writtenEvents: Array<OrchestrationV2DomainEvent> = [];
          const releasedSessionIds: Array<ProviderSessionId> = [];

          const result = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService.ResponseRewriteService;
            return yield* service.rewriteAssistantResponse({
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("msg-assistant-2"),
            });
          }).pipe(
            Effect.provide(
              makeTestLayer({
                projection: makeProjection({ assistantText: "元の回答" }),
                tempDir,
                structuredOutputText: "新しい回答",
                writtenEvents,
                releasedSessionIds,
              }),
            ),
          );

          expect(result.mode).toBe("fallback");
          expect(result.rewrittenText).toBe("新しい回答");
          expect(result.fallbackReason).toBeTruthy();
          expect(yield* fs.readFileString(jsonlPath)).toBe(originalJsonl);
          expect(writtenEvents.map((e) => e.type)).toEqual([
            "message.updated",
            "turn-item.updated",
            "provider-thread.updated",
          ]);
          const ptEvent = writtenEvents[2];
          expect(
            ptEvent?.type === "provider-thread.updated"
              ? ptEvent.payload.nativeMetadata?.forkRewriteNeedsFreshSession
              : undefined,
          ).toBe(true);
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect(
    "leaves original response and JSONL untouched and returns failure detail when rewrite fails",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-svc-err-" });
          const projectDir = path.join(tempDir, "projects", "proj");
          yield* fs.makeDirectory(projectDir, { recursive: true });
          const jsonlPath = path.join(projectDir, "claude-sess-1.jsonl");
          const originalJsonl = `${JSON.stringify({
            type: "assistant",
            uuid: "a2",
            message: { role: "assistant", content: [{ type: "text", text: "元の回答" }] },
          })}\n`;
          yield* fs.writeFileString(jsonlPath, originalJsonl);

          const writtenEvents: Array<OrchestrationV2DomainEvent> = [];
          const exit = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService.ResponseRewriteService;
            return yield* Effect.result(
              service.rewriteAssistantResponse({
                threadId: ThreadId.make("thread-1"),
                messageId: MessageId.make("msg-assistant-2"),
              }),
            );
          }).pipe(
            Effect.provide(
              makeTestLayer({
                projection: makeProjection({ assistantText: "元の回答" }),
                tempDir,
                structuredOutputText: "unused",
                claudeErrorResult: "rate limit exceeded",
                writtenEvents,
                releasedSessionIds: [],
              }),
            ),
          );

          expect(exit._tag).toBe("Failure");
          if (exit._tag === "Failure") {
            expect(exit.failure.code).toBe("rewrite_failed");
            expect(exit.failure.detail).not.toContain("rate limit exceeded");
            expect(exit.failure.cause).toBeDefined();
          }
          expect(writtenEvents).toEqual([]);
          expect(yield* fs.readFileString(jsonlPath)).toBe(originalJsonl);
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect(
    "rewrites Codex thread natively via fork + rollback + inject_items preserving tool calls, and falls back when originalText is missing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-codex-" });
          const originalText = "最初の文。ここを直す。最後の文。";
          const codexCalls: Array<{ readonly method: string; readonly payload: unknown }> = [];
          const writtenEvents: Array<OrchestrationV2DomainEvent> = [];
          const releasedSessionIds: Array<ProviderSessionId> = [];

          const nativeResult = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService.ResponseRewriteService;
            return yield* service.rewriteAssistantResponse({
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("msg-assistant-2"),
              selection: {
                text: "ここを直す。",
                prefix: "最初の文。",
                suffix: "最後の文。",
                start: 5,
                end: 11,
              },
              instruction: "簡潔にして",
            });
          }).pipe(
            Effect.provide(
              makeTestLayer({
                projection: makeProjection({ driver: "codex", assistantText: originalText }),
                tempDir,
                structuredOutputText: "最初の文。直した部分。最後の文。",
                codexTurns: [
                  {
                    id: "turn-2",
                    status: "completed",
                    items: [
                      {
                        type: "userMessage",
                        id: "u-2",
                        content: [{ type: "text", text: "元の質問です" }],
                      },
                      {
                        type: "commandExecution",
                        id: "cmd-2",
                        command: "ls",
                        commandActions: [],
                        cwd: "/repo",
                        aggregatedOutput: "index.ts",
                        exitCode: 0,
                        status: "completed",
                      },
                      {
                        type: "agentMessage",
                        id: "a-2",
                        text: originalText,
                      },
                    ],
                  },
                ],
                codexCalls,
                writtenEvents,
                releasedSessionIds,
              }),
            ),
          );

          expect(nativeResult).toEqual({
            rewrittenText: "最初の文。直した部分。最後の文。",
            mode: "native",
          });
          expect(releasedSessionIds).toEqual([ProviderSessionId.make("ps-1")]);
          expect(codexCalls.map((c) => c.method)).toEqual([
            "initialize",
            "thread/fork",
            "turn/start",
            "thread/archive",
            "thread/read",
            "thread/resume",
            "thread/revert",
            "thread/inject_items",
          ]);
          expect(writtenEvents.map((e) => e.type)).toEqual([
            "message.updated",
            "turn-item.updated",
          ]);

          // Fallback case when originalText does not match in thread/read
          const fallbackCalls: Array<{ readonly method: string; readonly payload: unknown }> = [];
          const fallbackEvents: Array<OrchestrationV2DomainEvent> = [];
          const fallbackResult = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService.ResponseRewriteService;
            return yield* service.rewriteAssistantResponse({
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("msg-assistant-2"),
            });
          }).pipe(
            Effect.provide(
              makeTestLayer({
                projection: makeProjection({ driver: "codex", assistantText: "元の回答" }),
                tempDir,
                structuredOutputText: "新しいCodex回答",
                codexTurns: [
                  {
                    id: "turn-2",
                    status: "completed",
                    items: [{ type: "agentMessage", id: "a-2", text: "一致しない回答" }],
                  },
                ],
                codexCalls: fallbackCalls,
                writtenEvents: fallbackEvents,
                releasedSessionIds: [],
              }),
            ),
          );

          expect(fallbackResult.mode).toBe("fallback");
          expect(fallbackResult.fallbackReason).toBeTruthy();
          expect(fallbackCalls.map((c) => c.method)).not.toContain("thread/revert");
          expect(fallbackCalls.map((c) => c.method)).not.toContain("thread/inject_items");
          expect(fallbackEvents.map((e) => e.type)).toEqual([
            "message.updated",
            "turn-item.updated",
            "provider-thread.updated",
          ]);
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect(
    "rewrites Gemini (Antigravity) response via one-shot ACP call and flags fresh-session handoff for the next turn",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-agy-" });
          const capturedPrompts: Array<string> = [];
          const capturedModels: Array<string> = [];
          const writtenEvents: Array<OrchestrationV2DomainEvent> = [];
          const releasedSessionIds: Array<ProviderSessionId> = [];

          const result = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService.ResponseRewriteService;
            return yield* service.rewriteAssistantResponse({
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("msg-assistant-2"),
              instruction: "丁寧にして",
            });
          }).pipe(
            Effect.provide(
              makeTestLayer({
                projection: makeProjection({
                  driver: "antigravity",
                  model: "gemini-2.5-flash",
                  userText: "型安全について教えて",
                  assistantText: "元のGemini回答",
                }),
                tempDir,
                structuredOutputText: "丁寧にしたGemini回答",
                antigravityPrompts: capturedPrompts,
                antigravityModels: capturedModels,
                writtenEvents,
                releasedSessionIds,
              }),
            ),
          );

          expect(result).toEqual({
            rewrittenText: "丁寧にしたGemini回答",
            mode: "native",
          });
          expect(capturedModels).toEqual(["gemini-2.5-flash"]);
          expect(capturedPrompts[0]).toContain("型安全について教えて");
          expect(capturedPrompts[0]).toContain("元のGemini回答");
          expect(releasedSessionIds).toEqual([ProviderSessionId.make("ps-1")]);
          expect(writtenEvents.map((e) => e.type)).toEqual([
            "message.updated",
            "turn-item.updated",
            "provider-thread.updated",
          ]);
          const ptEvent = writtenEvents[2];
          expect(
            ptEvent?.type === "provider-thread.updated"
              ? ptEvent.payload.nativeMetadata?.forkRewriteNeedsFreshSession
              : undefined,
          ).toBe(true);
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect(
    "reports isRewriting while in flight and skips provider history mutation if thread becomes busy before commit lock",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-lock-" });
          const projectDir = path.join(tempDir, "projects", "proj");
          yield* fs.makeDirectory(projectDir, { recursive: true });
          const jsonlPath = path.join(projectDir, "claude-sess-1.jsonl");
          const originalJsonl = `${JSON.stringify({
            type: "assistant",
            uuid: "a2",
            message: { role: "assistant", content: [{ type: "text", text: "元の回答" }] },
          })}\n`;
          yield* fs.writeFileString(jsonlPath, originalJsonl);

          const enteredOpen = yield* Deferred.make<void>();
          const releaseOpen = yield* Deferred.make<void>();
          let currentProjection = makeProjection({ assistantText: "元の回答" });
          const writtenEvents: Array<OrchestrationV2DomainEvent> = [];

          const outcome = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService.ResponseRewriteService;
            const threadId = ThreadId.make("thread-1");
            expect(service.isRewriting(threadId)).toBe(false);

            const fiber = yield* Effect.forkChild(
              Effect.result(
                service.rewriteAssistantResponse({
                  threadId,
                  messageId: MessageId.make("msg-assistant-2"),
                }),
              ),
            );

            yield* Deferred.await(enteredOpen);
            expect(service.isRewriting(threadId)).toBe(true);

            // Simulate a concurrent turn becoming active before the commit lock re-verifies state.
            currentProjection = makeProjection({
              assistantText: "元の回答",
              runStatus: "running",
            });
            yield* Deferred.succeed(releaseOpen, undefined);

            const exit = yield* Fiber.join(fiber);
            expect(service.isRewriting(threadId)).toBe(false);
            return exit;
          }).pipe(
            Effect.provide(
              makeTestLayer({
                projection: currentProjection,
                getProjection: () => currentProjection,
                onClaudeOpen: Deferred.succeed(enteredOpen, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseOpen)),
                ),
                tempDir,
                structuredOutputText: "書き直し後の回答",
                writtenEvents,
                releasedSessionIds: [],
              }),
            ),
          );

          expect(outcome._tag).toBe("Failure");
          if (outcome._tag === "Failure") {
            expect(outcome.failure.code).toBe("thread_busy");
          }
          expect(writtenEvents).toEqual([]);
          expect(yield* fs.readFileString(jsonlPath)).toBe(originalJsonl);
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );
});
