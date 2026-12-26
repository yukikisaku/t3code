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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import {
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { ThreadCommandExecutor } from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../serverSettings.ts";
import { ResponseRewriteService } from "./ResponseRewriteService.ts";

const NodeFsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePlatformPath.layer);

function makeProjection(options: {
  readonly runStatus?: "completed" | "running";
  readonly assistantText?: string;
  readonly nativeThreadId?: string;
  readonly model?: string;
}): OrchestrationV2ThreadProjection {
  const now = DateTime.nowUnsafe();
  const threadId = ThreadId.make("thread-1");
  const projectId = ProjectId.make("proj-1");
  const providerInstanceId = ProviderInstanceId.make("claude-default");
  const providerSessionId = ProviderSessionId.make("ps-1");
  const providerThreadId = ProviderThreadId.make("pt-1");
  const run1Id = RunId.make("run-1");
  const run2Id = RunId.make("run-2");
  const rootNode1 = NodeId.make("node-1");
  const rootNode2 = NodeId.make("node-2");
  const msg1Id = MessageId.make("msg-assistant-1");
  const msg2Id = MessageId.make("msg-assistant-2");
  const item1Id = TurnItemId.make("item-assistant-1");
  const item2Id = TurnItemId.make("item-assistant-2");

  const assistantText = options.assistantText ?? "最初の文。ここを直す。最後の文。";
  const model = options.model ?? "claude-sonnet-4-5";

  return {
    thread: {
      id: threadId,
      projectId,
      title: "Test thread",
      activeRunId: options.runStatus === "running" ? run2Id : null,
      activeProviderThreadId: providerThreadId,
      providerInstanceId,
      modelSelection: {
        driver: ProviderDriverKind.make("claudeAgent"),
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
          driver: ProviderDriverKind.make("claudeAgent"),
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
        activeAttemptId: RunAttemptId.make("att-2"),
        providerInstanceId,
        providerThreadId,
        modelSelection: {
          driver: ProviderDriverKind.make("claudeAgent"),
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
        id: item2Id,
        threadId,
        runId: run2Id,
        nodeId: rootNode2,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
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
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeId: options.nativeThreadId ?? "claude-sess-1",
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

function makeTestLayer(options: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly tempDir: string;
  readonly structuredOutputText: string;
  readonly writtenEvents: Array<OrchestrationV2DomainEvent>;
  readonly releasedSessionIds: Array<ProviderSessionId>;
}) {
  let eventCounter = 0;
  const fakeSession: ClaudeAgentSdkQuerySession = {
    hasListeningServer: Effect.succeed(false),
    messages: Stream.fromIterable([
      {
        type: "result",
        subtype: "success",
        structured_output: { rewrittenText: options.structuredOutputText },
      } as never,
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
    open: () => Effect.succeed(fakeSession),
    subagentLaunchToolUseId: () => Effect.succeed(null),
    subagentModel: () => Effect.succeed(null),
    assertComplete: Effect.void,
  };

  return ResponseRewriteService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeFsLayer,
        Layer.succeed(HostProcess.HomeDirectory, options.tempDir),
        Layer.succeed(HostProcess.Environment, { CLAUDE_CONFIG_DIR: options.tempDir }),
        Layer.succeed(ClaudeAgentSdkQueryRunner, fakeRunner),
        Layer.succeed(ProjectionStoreV2, {
          getThreadProjection: () => Effect.succeed(options.projection),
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
                config: { homePath: options.tempDir },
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
          const service = yield* ResponseRewriteService;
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
          const service = yield* ResponseRewriteService;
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

          const result = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService;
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
    "falls back to fresh-session handoff flag when Claude JSONL does not match originalText",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-svc-fb-" });
          const writtenEvents: Array<OrchestrationV2DomainEvent> = [];
          const releasedSessionIds: Array<ProviderSessionId> = [];

          const result = yield* Effect.gen(function* () {
            const service = yield* ResponseRewriteService;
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
});
