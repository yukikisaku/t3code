import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AntigravitySettings } from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AcpRequestError } from "effect-acp/errors";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../config.ts";
import {
  applyAntigravityAcpModelSelection,
  makeAntigravityAcpRuntime,
} from "../provider/acp/AntigravityAcpSupport.ts";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";
import {
  antigravityAuthConfigIssue,
  buildAntigravityAcpSpawnInput,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../provider/antigravityAuthSupport.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as Settings from "../serverSettings.ts";
import { buildRewritePrompt, type RewriteSelectionRange } from "./rewriteRange.ts";

const MAX_OUTPUT_CHARS = 128_000;
const ANTIGRAVITY_REWRITE_TIMEOUT = "180 seconds";
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);

export class AntigravityRewriteExecutionError extends Schema.TaggedError<AntigravityRewriteExecutionError>()(
  "AntigravityRewriteExecutionError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type AntigravityRewriteRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  | "start"
  | "setMode"
  | "getConfigOptions"
  | "getEvents"
  | "setModel"
  | "setConfigOption"
  | "prompt"
  | "cancel"
  | "handleSessionUpdate"
  | "handleRequestPermission"
  | "handleElicitation"
  | "handleReadTextFile"
  | "handleWriteTextFile"
  | "handleCreateTerminal"
  | "handleTerminalOutput"
  | "handleTerminalWaitForExit"
  | "handleTerminalKill"
  | "handleTerminalRelease"
  | "handleUnknownExtRequest"
>;

export interface AntigravityRewriteRuntimeFactoryShape {
  readonly open: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly cwd: string;
  }) => Effect.Effect<
    {
      readonly runtime: AntigravityRewriteRuntime;
      readonly profileDirectory: string;
    },
    AntigravityRewriteExecutionError,
    Scope.Scope
  >;
}

export class AntigravityRewriteRuntimeFactory extends Context.Service<
  AntigravityRewriteRuntimeFactory,
  AntigravityRewriteRuntimeFactoryShape
>()("t3/fork/antigravityResponseRewrite/AntigravityRewriteRuntimeFactory") {
  static readonly layer = Layer.effect(
    AntigravityRewriteRuntimeFactory,
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig;
      const serverSettings = yield* Settings.ServerSettingsService;
      const installation = yield* AntigravityInstallation.AntigravityInstallation;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const random = yield* SecureRandom.SecureRandom;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const homeDir = yield* HostProcess.HomeDirectory;
      const hostEnv = yield* HostProcess.Environment;

      return AntigravityRewriteRuntimeFactory.of({
        open: Effect.fn("AntigravityRewriteRuntimeFactory.open")(function* (input) {
          const allSettings = yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new AntigravityRewriteExecutionError({
                  detail: "Antigravityのプロバイダー設定を読み込めませんでした。",
                  cause,
                }),
            ),
          );
          const rawConfig = allSettings.providerInstances[input.providerInstanceId]?.config ?? {};
          const settings = yield* decodeAntigravitySettings(rawConfig).pipe(
            Effect.mapError(
              (cause) =>
                new AntigravityRewriteExecutionError({
                  detail: "Antigravityのプロバイダー設定が不正です。",
                  cause,
                }),
            ),
          );

          const auth: AntigravityAuthConfig = {
            authMethod: settings.authMethod,
            apiKey: settingsSecretLiteral(settings.apiKey),
            gcpProject: settings.gcpProject,
            gcpLocation: settings.gcpLocation,
          };
          const authIssue = antigravityAuthConfigIssue(auth);
          if (authIssue !== null) {
            return yield* new AntigravityRewriteExecutionError({
              detail: authIssue,
            });
          }

          const directories = yield* resolveAntigravityInstanceDirectories(
            serverConfig.stateDir,
            input.providerInstanceId,
          ).pipe(
            Effect.provideService(Digest.Digest, digest),
            Effect.provideService(Path.Path, path),
            Effect.mapError(
              (cause) =>
                new AntigravityRewriteExecutionError({
                  detail: "Antigravityのプロファイルディレクトリを特定できませんでした。",
                  cause,
                }),
            ),
          );

          const executable = yield* installation.acquire(settings.binaryPath, hostEnv).pipe(
            Effect.mapError(
              (cause) =>
                new AntigravityRewriteExecutionError({
                  detail: cause.detail,
                  cause,
                }),
            ),
          );

          const profile = yield* prepareAntigravityProfile({
            profileDirectory: directories.profile,
            baseEnv: hostEnv,
            auth,
            userHome: homeDir,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError(
              (cause) =>
                new AntigravityRewriteExecutionError({
                  detail: "Antigravityプロファイルの準備に失敗しました。",
                  cause,
                }),
            ),
          );

          const spawn = buildAntigravityAcpSpawnInput({
            installation: executable,
            profile,
            cwd: input.cwd,
            baseEnv: hostEnv,
            auth,
          });

          const runtime = yield* makeAntigravityAcpRuntime({
            cwd: input.cwd,
            mcpServers: [],
            authMethod: auth.authMethod,
            childProcessSpawner: spawner,
            spawn,
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.mapError(
              (cause) =>
                new AntigravityRewriteExecutionError({
                  detail: "Antigravity ACP ランタイムの起動に失敗しました。",
                  cause,
                }),
            ),
          );

          return { runtime, profileDirectory: directories.profile };
        }),
      });
    }),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAntigravityRewrittenJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const fencedMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed;
  try {
    const parsed = JSON.parse(candidate);
    if (isRecord(parsed) && typeof parsed.rewrittenText === "string") {
      return parsed.rewrittenText;
    }
  } catch {
    return null;
  }
  return null;
}

function buildAntigravityOneShotPrompt(input: {
  readonly originalUserPrompt?: string | undefined;
  readonly originalText: string;
  readonly selection?: RewriteSelectionRange | undefined;
  readonly instruction: string;
}): string {
  const basePrompt = buildRewritePrompt({
    originalText: input.originalText,
    selection: input.selection,
    instruction: input.instruction,
  });
  return [
    "以下の入力だけを使って回答を書き直してください。ツール実行・ファイル読み書き・コマンド実行・質問は一切行わないでください。",
    '出力は {"rewrittenText": "..."} のJSONオブジェクトのみにしてください。',
    ...(input.originalUserPrompt ? ["", "## 元のユーザーの質問", input.originalUserPrompt] : []),
    "",
    basePrompt,
  ].join("\n");
}

export const runAntigravityOneShotRewrite = Effect.fn(
  "AntigravityResponseRewrite.runOneShotRewrite",
)(function* (input: {
  readonly runtimeFactory: AntigravityRewriteRuntimeFactoryShape;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly originalUserPrompt?: string | undefined;
  readonly originalText: string;
  readonly selection?: RewriteSelectionRange | undefined;
  readonly instruction: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-rewrite-agy-" }).pipe(
        Effect.mapError(
          (cause) =>
            new AntigravityRewriteExecutionError({
              detail: "書き直し用の一時ディレクトリ作成に失敗しました。",
              cause,
            }),
        ),
      );

      const { runtime, profileDirectory } = yield* input.runtimeFactory.open({
        providerInstanceId: input.providerInstanceId,
        cwd,
      });

      let sessionId: string | undefined;
      yield* Effect.addFinalizer(() =>
        removeAntigravitySessionFiles({
          profileDirectory,
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.ignore,
        ),
      );

      yield* runtime.getEvents().pipe(
        Stream.runForEach((event) =>
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.forkScoped,
      );

      const output = yield* Ref.make("");
      const rejected = yield* Deferred.make<never, AntigravityRewriteExecutionError>();
      const reject = (detail: string) =>
        Deferred.fail(rejected, new AntigravityRewriteExecutionError({ detail })).pipe(
          Effect.asVoid,
        );
      const rejectToolRequest = () =>
        reject("書き直し処理中にツール呼び出しが要求されたため中断しました。").pipe(
          Effect.andThen(
            Effect.fail(
              new AcpRequestError({
                code: -32601,
                errorMessage: "Tools and user input are disabled for response rewrite.",
              }),
            ),
          ),
        );

      yield* runtime.handleRequestPermission(() =>
        reject("書き直し処理中に権限確認が要求されたため中断しました。").pipe(
          Effect.as({ outcome: { outcome: "cancelled" as const } }),
        ),
      );
      yield* runtime.handleElicitation(() =>
        reject("書き直し処理中にユーザー入力が要求されたため中断しました。").pipe(
          Effect.as({ action: "decline" as const }),
        ),
      );
      yield* runtime.handleReadTextFile(rejectToolRequest);
      yield* runtime.handleWriteTextFile(rejectToolRequest);
      yield* runtime.handleCreateTerminal(rejectToolRequest);
      yield* runtime.handleTerminalOutput(rejectToolRequest);
      yield* runtime.handleTerminalWaitForExit(rejectToolRequest);
      yield* runtime.handleTerminalKill(rejectToolRequest);
      yield* runtime.handleTerminalRelease(rejectToolRequest);
      yield* runtime.handleUnknownExtRequest(rejectToolRequest);
      yield* runtime.handleSessionUpdate((notification) =>
        Effect.gen(function* () {
          const update = notification.update;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            return yield* reject("書き直し処理中にツール実行が試みられたため中断しました。");
          }
          if (
            notification.sessionId !== sessionId ||
            update.sessionUpdate !== "agent_message_chunk" ||
            update.content.type !== "text"
          ) {
            return;
          }
          const text = update.content.text;
          const exceeded = yield* Ref.modify(output, (current) =>
            current.length + text.length > MAX_OUTPUT_CHARS
              ? [true, current]
              : [false, current + text],
          );
          if (exceeded) {
            return yield* reject("書き直し出力が上限サイズを超えました。");
          }
        }),
      );

      const started = yield* runtime.start().pipe(
        Effect.mapError(
          (cause) =>
            new AntigravityRewriteExecutionError({
              detail: "Antigravityセッションの開始に失敗しました。",
              cause,
            }),
        ),
      );
      sessionId = started.sessionId;

      yield* runtime.setMode("default").pipe(Effect.ignore);
      yield* applyAntigravityAcpModelSelection({
        runtime,
        model: input.model,
        mapError: (cause) =>
          new AntigravityRewriteExecutionError({
            detail: "書き直しに使用するAntigravityモデルを選択できませんでした。",
            cause,
          }),
      });

      const promptText = buildAntigravityOneShotPrompt({
        originalUserPrompt: input.originalUserPrompt,
        originalText: input.originalText,
        selection: input.selection,
        instruction: input.instruction,
      });

      const promptResult = yield* Effect.raceFirst(
        runtime
          .prompt({
            prompt: [{ type: "text", text: promptText }],
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new AntigravityRewriteExecutionError({
                  detail: "Antigravityへの書き直し依頼に失敗しました。",
                  cause,
                }),
            ),
          ),
        Deferred.await(rejected),
      ).pipe(
        Effect.timeoutOrElse({
          duration: ANTIGRAVITY_REWRITE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new AntigravityRewriteExecutionError({
                detail: "Antigravityの書き直し処理がタイムアウトしました。",
              }),
            ),
        }),
      );

      if (yield* Deferred.isDone(rejected)) {
        return yield* Deferred.await(rejected);
      }

      if (promptResult.stopReason !== "end_turn") {
        return yield* new AntigravityRewriteExecutionError({
          detail: `Antigravityの書き直し処理が完了しませんでした（${promptResult.stopReason}）。`,
        });
      }

      const rawOutput = yield* Ref.get(output);
      const parsed = parseAntigravityRewrittenJson(rawOutput);
      if (parsed === null) {
        return yield* new AntigravityRewriteExecutionError({
          detail:
            "Antigravityの出力から書き直した文章（rewrittenText）をJSONとして読み取れませんでした。",
        });
      }
      return parsed;
    }),
  );
});
