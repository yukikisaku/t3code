import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ForkRewriteAssistantResponseError,
  type ForkRewriteAssistantResponseInput,
  type ForkRewriteAssistantResponseResult,
} from "@t3tools/contracts/forkRewrite";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CodexAdapterSupport from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { resolveClaudeSdkExecutablePath } from "../provider/Drivers/ClaudeExecutable.ts";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "../provider/Drivers/ClaudeHome.ts";
import * as Settings from "../serverSettings.ts";
import * as ActiveRewriteTracker from "./ActiveRewriteTracker.ts";
import * as AntigravityResponseRewrite from "./antigravityResponseRewrite.ts";
import { rewriteClaudeTranscriptFile, runClaudeForkedRewrite } from "./claudeResponseRewrite.ts";
import {
  initializeCodexRewriteClient,
  replaceCodexLatestTurnResponse,
  runCodexForkedRewrite,
} from "./codexResponseRewrite.ts";
import {
  buildRewritePrompt,
  locateSelectionSpan,
  resolveRewriteInstruction,
  validateAndNormalizeRewrittenText,
} from "./rewriteRange.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");
const isForkRewriteError = Schema.is(ForkRewriteAssistantResponseError);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);

type ProviderHistoryCommit = Effect.Effect<{
  readonly mode: "native" | "fallback";
  readonly needsFreshSession: boolean;
  readonly fallbackReason?: string | undefined;
}>;

export class ResponseRewriteService extends Context.Service<
  ResponseRewriteService,
  {
    readonly isRewriting: (threadId: ThreadId) => boolean;
    readonly rewriteAssistantResponse: (
      input: ForkRewriteAssistantResponseInput,
    ) => Effect.Effect<ForkRewriteAssistantResponseResult, ForkRewriteAssistantResponseError>;
  }
>()("t3/fork/ResponseRewriteService") {}

const make = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const serverSettings = yield* Settings.ServerSettingsService;
  const claudeQueryRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner;
  const codexClientFactory = yield* CodexAdapterSupport.CodexAppServerClientFactory;
  const antigravityRuntimeFactory =
    yield* AntigravityResponseRewrite.AntigravityRewriteRuntimeFactory;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostHomeDir = yield* HostProcess.HomeDirectory;
  const hostEnv = yield* HostProcess.Environment;
  const activeRewrites = yield* ActiveRewriteTracker.ActiveRewriteTracker;

  const isRewriting = (threadId: ThreadId): boolean => activeRewrites.isRewriting(threadId);

  const isThreadBusy = (projection: OrchestrationV2ThreadProjection): boolean =>
    projection.runs.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "queued" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    );

  const resolveRewriteTarget = (
    projection: OrchestrationV2ThreadProjection,
    messageId: ForkRewriteAssistantResponseInput["messageId"],
  ):
    | {
        readonly ok: true;
        readonly latestRun: OrchestrationV2Run;
        readonly message: OrchestrationV2ConversationMessage | undefined;
        readonly turnItem: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;
        readonly providerThread: OrchestrationV2ProviderThread;
      }
    | {
        readonly ok: false;
        readonly error: ForkRewriteAssistantResponseError;
      } => {
    if (isThreadBusy(projection)) {
      return {
        ok: false,
        error: new ForkRewriteAssistantResponseError({
          code: "thread_busy",
          detail: "スレッドが実行中のため、回答を書き直せません。",
        }),
      };
    }

    const latestRun = [...projection.runs]
      .filter((run) => run.status !== "rolled_back")
      .sort((a, b) => b.ordinal - a.ordinal)[0];
    if (latestRun === undefined) {
      return {
        ok: false,
        error: new ForkRewriteAssistantResponseError({
          code: "not_latest_turn",
          detail: "書き直し対象のターンが見つかりませんでした。",
        }),
      };
    }

    const assistantItems = projection.turnItems
      .filter(
        (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
          item.type === "assistant_message" &&
          item.runId === latestRun.id &&
          item.status === "completed" &&
          item.text.trim().length > 0,
      )
      .sort((a, b) => a.ordinal - b.ordinal);
    const latestAssistantItem = assistantItems[assistantItems.length - 1];
    if (latestAssistantItem === undefined || latestAssistantItem.messageId !== messageId) {
      return {
        ok: false,
        error: new ForkRewriteAssistantResponseError({
          code: "not_latest_turn",
          detail: "直近のターンの回答だけが書き直し対象です。",
        }),
      };
    }

    const message = projection.messages.find(
      (candidate) => candidate.id === messageId && candidate.role === "assistant",
    );

    const providerThread =
      projection.providerThreads.find((candidate) => candidate.id === latestRun.providerThreadId) ??
      projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
    if (providerThread === undefined) {
      return {
        ok: false,
        error: new ForkRewriteAssistantResponseError({
          code: "rewrite_failed",
          detail: "対象のプロバイダースレッドが見つかりませんでした。",
        }),
      };
    }

    return {
      ok: true,
      latestRun,
      message,
      turnItem: latestAssistantItem,
      providerThread,
    };
  };

  const resolveThreadCwd = Effect.fn("ResponseRewriteService.resolveThreadCwd")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const project = yield* projectStore
      .get(projection.thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return (
      projection.thread.worktreePath ??
      (Option.isSome(project) ? project.value.workspaceRoot : hostHomeDir)
    );
  });

  const releaseLiveSession = (providerThread: OrchestrationV2ProviderThread) =>
    providerThread.providerSessionId === null
      ? Effect.void
      : providerSessions
          .release({
            providerSessionId: providerThread.providerSessionId,
            reason: "manual_shutdown",
            detail: "fork-rewrite",
          })
          .pipe(Effect.ignore);

  const rewriteAssistantResponse = Effect.fn("ResponseRewriteService.rewriteAssistantResponse")(
    function* (input: ForkRewriteAssistantResponseInput) {
      if (!activeRewrites.tryBegin(input.threadId)) {
        return yield* new ForkRewriteAssistantResponseError({
          code: "thread_busy",
          detail: "このスレッドではすでに書き直し処理を実行中です。",
        });
      }

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const projection = yield* projectionStore.getThreadProjection(input.threadId).pipe(
            Effect.mapError(
              (cause) =>
                new ForkRewriteAssistantResponseError({
                  code: "thread_not_found",
                  detail: "対象のスレッドが見つかりませんでした。",
                  cause,
                }),
            ),
          );

          const resolved = resolveRewriteTarget(projection, input.messageId);
          if (!resolved.ok) {
            return yield* resolved.error;
          }

          const { latestRun, message, turnItem, providerThread } = resolved;
          const originalText = message?.text ?? turnItem.text;
          const instruction = resolveRewriteInstruction(input.instruction, input.selection);
          const model = latestRun.modelSelection.model ?? projection.thread.modelSelection.model;

          let rewrittenCandidate: string;
          let commitProviderHistory: (finalText: string) => ProviderHistoryCommit = () =>
            Effect.succeed({
              mode: "native" as const,
              needsFreshSession: false,
            });

          if (providerThread.providerInstanceId === DEV_REPLAY_INSTANCE_ID) {
            if (input.selection) {
              const span = locateSelectionSpan(originalText, input.selection);
              if (span === null) {
                return yield* new ForkRewriteAssistantResponseError({
                  code: "validation_failed",
                  detail: "選んだ範囲を元の回答の中で特定できませんでした。",
                });
              }
              const before = originalText.slice(0, span.start);
              const after = originalText.slice(span.end);
              rewrittenCandidate = `${before}[Rewritten: ${instruction}] ${input.selection.text}${after}`;
            } else {
              rewrittenCandidate = `[Rewritten: ${instruction}] ${originalText}`;
            }
          } else if (providerThread.driver === CLAUDE_DRIVER) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeThreadId) {
              return yield* new ForkRewriteAssistantResponseError({
                code: "rewrite_failed",
                detail: "ClaudeのセッションIDが見つかりませんでした。",
              });
            }

            const cwd = yield* resolveThreadCwd(projection);
            const settings = yield* serverSettings.getSettings.pipe(Effect.option);
            const providerInstance =
              settings._tag === "Some"
                ? settings.value.providerInstances[providerThread.providerInstanceId]
                : undefined;
            const rawClaudeConfig = providerInstance?.config ?? {};
            const claudeSettings = yield* decodeClaudeSettings(rawClaudeConfig).pipe(
              Effect.orElseSucceed(
                () =>
                  ({
                    enabled: true,
                    binaryPath: "claude",
                    homePath: "",
                    customModels: [],
                    launchArgs: "",
                  }) as unknown as ClaudeSettings,
              ),
            );
            const baseClaudeEnv = yield* mergeClaudeProcessEnvironment(
              claudeSettings,
              providerInstance?.environment,
              hostEnv,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
            const claudeEnv = yield* makeClaudeEnvironment(claudeSettings, baseClaudeEnv).pipe(
              Effect.provideService(Path.Path, path),
            );
            const configuredBinaryPath =
              claudeSettings.binaryPath.trim().length > 0 ? claudeSettings.binaryPath : "claude";
            const pathToClaudeCodeExecutable = yield* resolveClaudeSdkExecutablePath(
              expandHomePath(configuredBinaryPath, hostHomeDir),
              claudeEnv,
            );

            yield* releaseLiveSession(providerThread);

            const prompt = buildRewritePrompt({
              originalText,
              selection: input.selection,
              instruction,
            });

            rewrittenCandidate = yield* runClaudeForkedRewrite({
              queryRunner: claudeQueryRunner,
              sourceNativeThreadId: nativeThreadId,
              model,
              cwd,
              environment: claudeEnv,
              pathToClaudeCodeExecutable,
              homeDir: hostHomeDir,
              threadId: input.threadId,
              providerSessionId:
                providerThread.providerSessionId ??
                (projection.thread.activeProviderThreadId as never),
              prompt,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.mapError(
                (cause) =>
                  new ForkRewriteAssistantResponseError({
                    code: "rewrite_failed",
                    detail: "Claudeの書き直し処理に失敗しました。",
                    cause,
                  }),
              ),
            );

            commitProviderHistory = (finalText) =>
              rewriteClaudeTranscriptFile({
                claudeConfigDir: claudeEnv.CLAUDE_CONFIG_DIR,
                homeDir: hostHomeDir,
                cwd,
                nativeThreadId,
                originalText,
                rewrittenText: finalText,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.map((jsonlOutcome) =>
                  jsonlOutcome.ok
                    ? { mode: "native" as const, needsFreshSession: false }
                    : {
                        mode: "fallback" as const,
                        needsFreshSession: true,
                        fallbackReason: jsonlOutcome.reason,
                      },
                ),
              );
          } else if (providerThread.driver === CODEX_DRIVER) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeThreadId) {
              return yield* new ForkRewriteAssistantResponseError({
                code: "rewrite_failed",
                detail: "CodexのスレッドIDが見つかりませんでした。",
              });
            }

            const cwd = yield* resolveThreadCwd(projection);
            const settings = yield* serverSettings.getSettings.pipe(Effect.option);
            const rawCodexConfig =
              settings._tag === "Some"
                ? (settings.value.providerInstances[providerThread.providerInstanceId]?.config ??
                  {})
                : {};
            const codexSettings = yield* decodeCodexSettings(rawCodexConfig).pipe(
              Effect.orElseSucceed(
                () =>
                  ({
                    enabled: true,
                    binaryPath: "",
                    homePath: "",
                    launchArgs: "",
                    customModels: [],
                  }) as unknown as CodexSettings,
              ),
            );

            yield* releaseLiveSession(providerThread);

            const prompt = buildRewritePrompt({
              originalText,
              selection: input.selection,
              instruction,
            });

            const client = yield* codexClientFactory
              .open({
                instanceId: providerThread.providerInstanceId,
                threadId: input.threadId,
                providerSessionId:
                  providerThread.providerSessionId ??
                  (projection.thread.activeProviderThreadId as never),
                runtimePolicy: {
                  cwd,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                },
                settings: codexSettings,
                environment: hostEnv,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ForkRewriteAssistantResponseError({
                      code: "rewrite_failed",
                      detail: "Codex app-server の起動に失敗しました。",
                      cause,
                    }),
                ),
              );

            yield* initializeCodexRewriteClient(client).pipe(
              Effect.mapError(
                (cause) =>
                  new ForkRewriteAssistantResponseError({
                    code: "rewrite_failed",
                    detail: "Codex app-server の初期化に失敗しました。",
                    cause,
                  }),
              ),
            );

            rewrittenCandidate = yield* runCodexForkedRewrite({
              client,
              sourceNativeThreadId: nativeThreadId,
              model,
              prompt,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ForkRewriteAssistantResponseError({
                    code: "rewrite_failed",
                    detail: "Codexの書き直し処理に失敗しました。",
                    cause,
                  }),
              ),
            );

            commitProviderHistory = (finalText) =>
              replaceCodexLatestTurnResponse({
                client,
                nativeThreadId,
                originalText,
                rewrittenText: finalText,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.map((replaceOutcome) =>
                  replaceOutcome.ok
                    ? { mode: "native" as const, needsFreshSession: false }
                    : {
                        mode: "fallback" as const,
                        needsFreshSession: true,
                        fallbackReason: replaceOutcome.reason,
                      },
                ),
              );
          } else if (providerThread.driver === ANTIGRAVITY_DRIVER) {
            const originalUserPrompt =
              projection.messages.find((candidate) => candidate.id === latestRun.userMessageId)
                ?.text ??
              projection.messages.find(
                (candidate) => candidate.runId === latestRun.id && candidate.role === "user",
              )?.text;

            yield* releaseLiveSession(providerThread);

            rewrittenCandidate = yield* AntigravityResponseRewrite.runAntigravityOneShotRewrite({
              runtimeFactory: antigravityRuntimeFactory,
              providerInstanceId: providerThread.providerInstanceId,
              model,
              originalUserPrompt,
              originalText,
              selection: input.selection,
              instruction,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.mapError(
                (cause) =>
                  new ForkRewriteAssistantResponseError({
                    code: "rewrite_failed",
                    detail: "Antigravityの書き直し処理に失敗しました。",
                    cause,
                  }),
              ),
            );

            commitProviderHistory = () =>
              Effect.succeed({
                mode: "native" as const,
                needsFreshSession: true,
              });
          } else {
            return yield* new ForkRewriteAssistantResponseError({
              code: "unsupported_provider",
              detail: `このプロバイダー（${providerThread.driver}）の書き直しはまだ対応していません。`,
            });
          }

          const validatedFinal = validateAndNormalizeRewrittenText({
            originalText,
            selection: input.selection,
            rewrittenCandidate,
          });
          if (!validatedFinal.ok) {
            return yield* new ForkRewriteAssistantResponseError({
              code: "validation_failed",
              detail: validatedFinal.reason,
            });
          }
          const finalText = validatedFinal.rewrittenText;

          const commitResult = yield* threadCommands
            .withLock(
              input.threadId,
              Effect.gen(function* () {
                const freshProjection = yield* projectionStore
                  .getThreadProjection(input.threadId)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ForkRewriteAssistantResponseError({
                          code: "thread_not_found",
                          detail: "対象のスレッドが見つかりませんでした。",
                          cause,
                        }),
                    ),
                  );
                const freshTarget = resolveRewriteTarget(freshProjection, input.messageId);
                if (!freshTarget.ok) {
                  return yield* freshTarget.error;
                }

                const providerOutcome = yield* commitProviderHistory(finalText);

                const now = yield* DateTime.now;
                const events: Array<OrchestrationV2DomainEvent> = [];
                if (freshTarget.message !== undefined) {
                  const messageEventId = yield* idAllocator.allocate.event({
                    threadId: input.threadId,
                  });
                  events.push({
                    id: messageEventId,
                    type: "message.updated",
                    threadId: input.threadId,
                    runId: freshTarget.latestRun.id,
                    providerInstanceId: freshTarget.latestRun.providerInstanceId,
                    occurredAt: now,
                    payload: {
                      ...freshTarget.message,
                      text: finalText,
                      updatedAt: now,
                    },
                  });
                }
                const turnItemEventId = yield* idAllocator.allocate.event({
                  threadId: input.threadId,
                });
                events.push({
                  id: turnItemEventId,
                  type: "turn-item.updated",
                  threadId: input.threadId,
                  runId: freshTarget.latestRun.id,
                  ...(freshTarget.turnItem.nodeId === null
                    ? {}
                    : { nodeId: freshTarget.turnItem.nodeId }),
                  providerInstanceId: freshTarget.latestRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...freshTarget.turnItem,
                    text: finalText,
                    updatedAt: now,
                  },
                });

                if (providerOutcome.needsFreshSession) {
                  const providerThreadEventId = yield* idAllocator.allocate.event({
                    threadId: input.threadId,
                  });
                  events.push({
                    id: providerThreadEventId,
                    type: "provider-thread.updated",
                    threadId: input.threadId,
                    driver: freshTarget.providerThread.driver,
                    providerInstanceId: freshTarget.providerThread.providerInstanceId,
                    occurredAt: now,
                    payload: {
                      ...freshTarget.providerThread,
                      nativeMetadata: {
                        ...freshTarget.providerThread.nativeMetadata,
                        forkRewriteNeedsFreshSession: true,
                      },
                      updatedAt: now,
                    },
                  });
                }

                yield* eventSink.write({ events }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ForkRewriteAssistantResponseError({
                        code: "rewrite_failed",
                        detail: "書き直した回答の保存に失敗しました。",
                        cause,
                      }),
                  ),
                );

                return providerOutcome;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isForkRewriteError(cause)
                  ? cause
                  : new ForkRewriteAssistantResponseError({
                      code: "rewrite_failed",
                      detail: "書き直した回答の反映に失敗しました。",
                      cause,
                    }),
              ),
            );

          return {
            rewrittenText: finalText,
            mode: commitResult.mode,
            ...(commitResult.fallbackReason === undefined
              ? {}
              : { fallbackReason: commitResult.fallbackReason }),
          };
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeRewrites.end(input.threadId);
          }),
        ),
      );
    },
  );

  return ResponseRewriteService.of({ isRewriting, rewriteAssistantResponse });
});

export const layer = Layer.effect(ResponseRewriteService, make).pipe(
  // ActiveRewriteTracker.layer は参照でメモ化され、Orchestrator と同じインスタンスを共有する
  Layer.provide(ActiveRewriteTracker.layer),
);
