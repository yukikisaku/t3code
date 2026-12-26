import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePlatformPath from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import {
  ClaudeAgentSdkQueryRunner,
  ClaudeProviderCapabilities,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { CodexAppServerClientFactory } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ThreadCommandExecutor } from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../serverSettings.ts";
import * as AntigravityResponseRewrite from "./antigravityResponseRewrite.ts";
import type { AntigravityRewriteRuntime } from "./antigravityResponseRewrite.ts";
import * as ResponseRewriteService from "./ResponseRewriteService.ts";

const NodeFsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePlatformPath.layer);

interface CapturedAdapterTurn {
  readonly nativeThreadId: string | null;
  readonly promptText: string;
}

function makeFakeOrchestrationAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly responseByTurn: Readonly<Record<number, string>>;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedAdapterTurn>>;
}): ProviderAdapter.ProviderAdapter["Service"] {
  let nativeGen = 0;
  let turnCounter = 0;

  return {
    driver: input.driver,
    instanceId: input.instanceId,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (openInput) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = DateTime.nowUnsafe();
        const providerSession = {
          id: openInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready" as const,
          cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        const ensureThread: ProviderAdapter.ProviderAdapterSessionRuntime["ensureThread"] = (req) =>
          Effect.sync(() => {
            const existing = req.existingProviderThread;
            const reuseExisting =
              existing !== undefined &&
              existing.nativeThreadRef !== null &&
              req.forceNewNativeThread !== true;
            const nativeId = reuseExisting
              ? existing.nativeThreadRef.nativeId
              : `${input.driver}-native-${++nativeGen}`;
            return {
              id: existing?.id ?? ProviderThreadId.make(`pt-${nativeGen}`),
              driver: input.driver,
              providerInstanceId: input.instanceId,
              providerSessionId: req.providerSessionId ?? null,
              appThreadId: req.threadId,
              ownerNodeId: existing?.ownerNodeId ?? null,
              nativeThreadRef: {
                driver: input.driver,
                nativeId,
                strength: "strong" as const,
              },
              nativeConversationHeadRef: existing?.nativeConversationHeadRef ?? null,
              status: "idle" as const,
              firstRunOrdinal: existing?.firstRunOrdinal ?? 1,
              lastRunOrdinal: existing?.lastRunOrdinal ?? 0,
              handoffIds: existing?.handoffIds ?? [],
              forkedFrom: existing?.forkedFrom ?? null,
              pendingBackgroundTasks: existing?.pendingBackgroundTasks ?? [],
              contextUsage: existing?.contextUsage ?? null,
              nativeMetadata: existing?.nativeMetadata ?? null,
              goal: existing?.goal ?? null,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            } satisfies OrchestrationV2ProviderThread;
          });

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: openInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ensureThread,
          resumeThread: (req) => Effect.succeed(req.providerThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              const turnNum = ++turnCounter;
              const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
              yield* Ref.update(input.capturedTurns, (prev) => [
                ...prev,
                { nativeThreadId, promptText: turnInput.message.text },
              ]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              const responseText = input.responseByTurn[turnNum] ?? `response-${turnNum}`;
              const eventTime = yield* DateTime.now;
              const providerTurn = {
                id: providerTurnId,
                providerThreadId: turnInput.providerThread.id,
                nodeId: turnInput.rootNodeId,
                runAttemptId: turnInput.attemptId,
                nativeTurnRef: {
                  driver: input.driver,
                  nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                  strength: "strong" as const,
                },
                ordinal: turnInput.runOrdinal,
                status: "completed" as const,
                startedAt: eventTime,
                completedAt: eventTime,
              };
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn,
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: "completed",
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: responseText,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ];
              for (const event of providerEvents) {
                yield* PubSub.publish(events, event);
              }
            }),
          interruptTurn: () => Effect.void,
          steerTurn: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: input.driver,
                detail: "unused",
              }),
            ),
          readThreadSnapshot: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: input.driver,
                detail: "unused",
              }),
            ),
          respondToRuntimeRequest: () => Effect.void,
          rollbackThread: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: input.driver,
                detail: "unused",
              }),
            ),
          forkThread: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: input.driver,
                detail: "unused",
              }),
            ),
        };
        return runtime;
      }),
  };
}

function runRewriteAgainstHarness(options: {
  readonly tempDir: string;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly rewrittenText: string;
}) {
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadCommands = yield* ThreadCommandExecutor;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    let eventCounter = 0;

    const fakeClaudeSession: ClaudeAgentSdkQuerySession = {
      hasListeningServer: Effect.succeed(false),
      messages: Stream.fromIterable([
        {
          type: "result",
          subtype: "success",
          structured_output: { rewrittenText: options.rewrittenText },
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

    const fakeClaudeRunner: ClaudeAgentSdkQueryRunnerShape = {
      allocateSessionId: Effect.succeed("unused"),
      forkSession: () => Effect.succeed({ sessionId: "forked-sess-temp" }),
      open: () => Effect.succeed(fakeClaudeSession),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
    };

    const fakeAntigravityFactory = {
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
                options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
              },
            ] as never),
            getEvents: () => Stream.empty,
            setModel: () => Effect.void,
            setConfigOption: () => Effect.succeed({ configOptions: [] } as never),
            prompt: () =>
              Effect.gen(function* () {
                if (sessionUpdateHandler) {
                  yield* sessionUpdateHandler({
                    sessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: {
                        type: "text",
                        text: JSON.stringify({ rewrittenText: options.rewrittenText }),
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
          return { runtime, profileDirectory: options.tempDir };
        }),
    };

    return yield* Effect.gen(function* () {
      const rewriteService = yield* ResponseRewriteService.ResponseRewriteService;
      return yield* rewriteService.rewriteAssistantResponse({
        threadId: options.threadId,
        messageId: options.messageId,
      });
    }).pipe(
      Effect.provide(
        ResponseRewriteService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeFsLayer,
              Layer.succeed(HostProcess.HomeDirectory, options.tempDir),
              Layer.succeed(HostProcess.Environment, { CLAUDE_CONFIG_DIR: options.tempDir }),
              Layer.succeed(ClaudeAgentSdkQueryRunner, fakeClaudeRunner),
              Layer.succeed(CodexAppServerClientFactory, {
                open: () => Effect.die("unused"),
              }),
              Layer.succeed(
                AntigravityResponseRewrite.AntigravityRewriteRuntimeFactory,
                fakeAntigravityFactory,
              ),
              Layer.succeed(ProjectionStoreV2, {
                getThreadProjection: (id: ThreadId) => orchestrator.getThreadProjection(id),
              } as never),
              Layer.succeed(ProjectStoreV2, {
                get: () => Effect.succeedSome({ workspaceRoot: options.tempDir }),
              } as never),
              Layer.succeed(EventSink.EventSinkV2, eventSink),
              Layer.succeed(ThreadCommandExecutor, threadCommands),
              Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, providerSessions),
              Layer.succeed(IdAllocator.IdAllocatorV2, {
                allocate: {
                  event: () =>
                    Effect.sync(() => {
                      eventCounter += 1;
                      return EventId.make(`fork-rewrite-evt-${eventCounter}`);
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
                    "antigravity-default": {
                      driver: "antigravity",
                      config: {},
                    },
                  },
                }),
              } as never),
            ),
          ),
        ),
      ),
    );
  });
}

describe("rewrite fresh-session handoff integration", () => {
  it.live(
    "passes the rewritten Gemini (Antigravity) response to the next turn's fresh native session",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewrite-handoff-agy-" });
          const cwd = yield* checkpointWorkspace("rewrite-handoff-agy");
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedAdapterTurn>>([]);
          const driver = ProviderDriverKind.make("antigravity");
          const instanceId = ProviderInstanceId.make("antigravity-default");
          const modelSelection: ModelSelection = {
            instanceId,
            model: "gemini-2.5-pro",
          };
          const threadId = ThreadId.make("thread:rewrite-agy");
          const projectId = ProjectId.make("project:rewrite-agy");

          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeFakeOrchestrationAdapter({
              instanceId,
              driver,
              model: "gemini-2.5-pro",
              capabilities: AcpProviderCapabilities,
              responseByTurn: {
                1: "元のGemini回答",
                2: "書き直し後の続きの回答",
              },
              capturedTurns,
            }),
          ]);

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const waitForRun = (ordinal: number) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              );

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-thread"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Gemini Rewrite",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd-turn-1"),
              threadId,
              messageId: MessageId.make("msg-u1"),
              createdBy: "user",
              creationSource: "web",
              text: "最初の質問",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* waitForRun(1);

            const projAfterTurn1 = yield* orchestrator.getThreadProjection(threadId);
            const assistantItem1 = projAfterTurn1.turnItems.find(
              (item) => item.type === "assistant_message",
            );
            expect(assistantItem1?.text).toBe("元のGemini回答");

            const rewriteResult = yield* runRewriteAgainstHarness({
              tempDir,
              threadId,
              messageId: assistantItem1!.messageId,
              rewrittenText: "書き直したGemini回答",
            });
            expect(rewriteResult).toEqual({
              rewrittenText: "書き直したGemini回答",
              mode: "native",
            });

            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd-turn-2"),
              threadId,
              messageId: MessageId.make("msg-u2"),
              createdBy: "user",
              creationSource: "web",
              text: "直前の回答を繰り返して",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* waitForRun(2);

            const turns = yield* Ref.get(capturedTurns);
            expect(turns).toHaveLength(2);
            expect(turns[0]?.nativeThreadId).toBe("antigravity-native-1");
            expect(turns[1]?.nativeThreadId).toBe("antigravity-native-2");
            expect(turns[1]?.promptText).toContain("書き直したGemini回答");
            expect(turns[1]?.promptText).not.toContain("元のGemini回答");
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "rewrite-handoff-agy",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.live(
    "passes the rewritten Claude response to the next turn's fresh native session when JSONL fallback triggers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-rewrite-handoff-claude-",
          });
          const cwd = yield* checkpointWorkspace("rewrite-handoff-claude");
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedAdapterTurn>>([]);
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-default");
          const modelSelection: ModelSelection = {
            instanceId,
            model: "claude-sonnet-4-5",
          };
          const threadId = ThreadId.make("thread:rewrite-claude-fb");
          const projectId = ProjectId.make("project:rewrite-claude-fb");

          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeFakeOrchestrationAdapter({
              instanceId,
              driver,
              model: "claude-sonnet-4-5",
              capabilities: ClaudeProviderCapabilities,
              responseByTurn: {
                1: "元のClaude回答",
                2: "書き直し後のClaude続き",
              },
              capturedTurns,
            }),
          ]);

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const waitForRun = (ordinal: number) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              );

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-thread-c"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Claude Fallback Rewrite",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd-turn-c1"),
              threadId,
              messageId: MessageId.make("msg-cu1"),
              createdBy: "user",
              creationSource: "web",
              text: "最初の質問",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* waitForRun(1);

            const projAfterTurn1 = yield* orchestrator.getThreadProjection(threadId);
            const assistantItem1 = projAfterTurn1.turnItems.find(
              (item) => item.type === "assistant_message",
            );
            expect(assistantItem1?.text).toBe("元のClaude回答");

            // No JSONL exists in tempDir, so Claude triggers fallback mode!
            const rewriteResult = yield* runRewriteAgainstHarness({
              tempDir,
              threadId,
              messageId: assistantItem1!.messageId,
              rewrittenText: "書き直したClaude回答",
            });
            expect(rewriteResult.mode).toBe("fallback");
            expect(rewriteResult.fallbackReason).toBeTruthy();

            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd-turn-c2"),
              threadId,
              messageId: MessageId.make("msg-cu2"),
              createdBy: "user",
              creationSource: "web",
              text: "続きを教えて",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* waitForRun(2);

            const turns = yield* Ref.get(capturedTurns);
            expect(turns).toHaveLength(2);
            expect(turns[0]?.nativeThreadId).toBe("claudeAgent-native-1");
            expect(turns[1]?.nativeThreadId).toBe("claudeAgent-native-2");
            expect(turns[1]?.promptText).toContain("書き直したClaude回答");
            expect(turns[1]?.promptText).not.toContain("元のClaude回答");
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "rewrite-handoff-claude",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );
});
