import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePlatformPath from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import type {
  ClaudeAgentSdkQueryOpenInput,
  ClaudeAgentSdkQueryRunnerShape,
  ClaudeAgentSdkQuerySession,
  ClaudeAgentSdkSessionForkInput,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { REWRITE_RESPONSE_JSON_SCHEMA } from "./rewriteRange.ts";
import {
  rewriteClaudeTranscriptFile,
  rewriteClaudeTranscriptJsonl,
  runClaudeForkedRewrite,
} from "./claudeResponseRewrite.ts";

const NodeFsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePlatformPath.layer);

function makeFixtureJsonl(lines: ReadonlyArray<Record<string, unknown>>): string {
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

describe("claudeResponseRewrite", () => {
  it("replaces only the target assistant text in JSONL and preserves tool executions verbatim", () => {
    const toolUseLine = {
      type: "assistant",
      uuid: "msg-tool-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me inspect README.md" },
          {
            type: "tool_use",
            id: "toolu_123",
            name: "Read",
            input: { file_path: "README.md" },
          },
        ],
      },
    };
    const toolResultLine = {
      type: "user",
      uuid: "msg-tool-result-1",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_123",
            content: "# T3 Code\nREADME contents",
          },
        ],
      },
    };
    const finalAssistantLine = {
      type: "assistant",
      uuid: "msg-final-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Now summarize the file" },
          { type: "text", text: "READMEを読みました。簡単な説明です。" },
        ],
      },
    };

    const jsonl = makeFixtureJsonl([
      { type: "user", uuid: "msg-user-1", message: { role: "user", content: "READMEを読んで" } },
      toolUseLine,
      toolResultLine,
      finalAssistantLine,
    ]);

    const result = rewriteClaudeTranscriptJsonl({
      jsonlContent: jsonl,
      originalText: "READMEを読みました。簡単な説明です。",
      rewrittenText: "READMEを読みました。構成と起動手順まで詳しく説明します。",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const parsedLines = result.jsonlContent
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(parsedLines).toHaveLength(4);
    expect(parsedLines[1]).toEqual(toolUseLine);
    expect(parsedLines[2]).toEqual(toolResultLine);
    expect(parsedLines[3]).toEqual({
      type: "assistant",
      uuid: "msg-final-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Now summarize the file" },
          { type: "text", text: "READMEを読みました。構成と起動手順まで詳しく説明します。" },
        ],
      },
    });
  });

  it("returns fallback signal without modifying JSONL when original text is missing or appears multiple times", () => {
    const missingJsonl = makeFixtureJsonl([
      {
        type: "assistant",
        uuid: "msg-1",
        message: { role: "assistant", content: [{ type: "text", text: "別の回答です。" }] },
      },
    ]);

    const missingResult = rewriteClaudeTranscriptJsonl({
      jsonlContent: missingJsonl,
      originalText: "見つからない回答",
      rewrittenText: "書き直し後",
    });
    expect(missingResult.ok).toBe(false);

    const duplicateJsonl = makeFixtureJsonl([
      {
        type: "assistant",
        uuid: "msg-1",
        message: { role: "assistant", content: [{ type: "text", text: "同じ回答です。" }] },
      },
      {
        type: "assistant",
        uuid: "msg-2",
        message: { role: "assistant", content: [{ type: "text", text: "同じ回答です。" }] },
      },
    ]);

    const duplicateResult = rewriteClaudeTranscriptJsonl({
      jsonlContent: duplicateJsonl,
      originalText: "同じ回答です。",
      rewrittenText: "書き直し後",
    });
    expect(duplicateResult.ok).toBe(false);
  });

  it.effect("updates transcript file on disk and leaves it untouched on fallback", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-rewrite-" });
        const projectDir = path.join(tempDir, "projects", "sample-project");
        yield* fs.makeDirectory(projectDir, { recursive: true });
        const transcriptPath = path.join(projectDir, "sess-abc.jsonl");
        const initial = makeFixtureJsonl([
          {
            type: "assistant",
            uuid: "a1",
            message: { role: "assistant", content: [{ type: "text", text: "元の回答" }] },
          },
        ]);
        yield* fs.writeFileString(transcriptPath, initial);

        const fallbackOutcome = yield* rewriteClaudeTranscriptFile({
          claudeConfigDir: tempDir,
          homeDir: tempDir,
          cwd: tempDir,
          nativeThreadId: "sess-abc",
          originalText: "存在しない文",
          rewrittenText: "新しい文",
        });
        expect(fallbackOutcome.ok).toBe(false);
        expect(yield* fs.readFileString(transcriptPath)).toBe(initial);

        const okOutcome = yield* rewriteClaudeTranscriptFile({
          claudeConfigDir: tempDir,
          homeDir: tempDir,
          cwd: tempDir,
          nativeThreadId: "sess-abc",
          originalText: "元の回答",
          rewrittenText: "書き直した回答",
        });
        expect(okOutcome.ok).toBe(true);
        const updated = yield* fs.readFileString(transcriptPath);
        expect(updated).toContain("書き直した回答");
        expect(updated).not.toContain("元の回答");
      }),
    ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.effect(
    "forks the Claude session, requests structured output with the same model, and discards the fork file",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-fork-" });
          const projectDir = path.join(tempDir, "projects", "sample-project");
          yield* fs.makeDirectory(projectDir, { recursive: true });
          const forkedSessionId = "forked-sess-999";
          const forkedTranscriptPath = path.join(projectDir, `${forkedSessionId}.jsonl`);

          const forkCalls: Array<ClaudeAgentSdkSessionForkInput> = [];
          const openCalls: Array<ClaudeAgentSdkQueryOpenInput> = [];
          const offeredPrompts: Array<unknown> = [];
          let closedCount = 0;

          const fakeSession: ClaudeAgentSdkQuerySession = {
            hasListeningServer: Effect.succeed(false),
            messages: Stream.fromIterable([
              {
                type: "result",
                subtype: "success",
                structured_output: { rewrittenText: "フォーク経由で書き直した回答" },
              } as never,
            ]),
            offer: (message) =>
              Effect.sync(() => {
                offeredPrompts.push(message);
              }),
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
            close: Effect.sync(() => {
              closedCount += 1;
            }),
          };

          const fakeRunner: ClaudeAgentSdkQueryRunnerShape = {
            allocateSessionId: Effect.succeed("unused"),
            forkSession: (input) =>
              fs.writeFileString(forkedTranscriptPath, '{"type":"user"}\n').pipe(
                Effect.orDie,
                Effect.tap(() =>
                  Effect.sync(() => {
                    forkCalls.push(input);
                  }),
                ),
                Effect.as({ sessionId: forkedSessionId }),
              ),
            open: (input) =>
              Effect.sync(() => {
                openCalls.push(input);
                return fakeSession;
              }),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          };

          const rewritten = yield* runClaudeForkedRewrite({
            queryRunner: fakeRunner,
            sourceNativeThreadId: "orig-sess-1",
            model: "claude-sonnet-4-5",
            cwd: tempDir,
            environment: { CLAUDE_CONFIG_DIR: tempDir },
            pathToClaudeCodeExecutable: "C:\\Program Files\\Claude\\claude.exe",
            homeDir: tempDir,
            threadId: ThreadId.make("thread-1"),
            providerSessionId: ProviderSessionId.make("ps-1"),
            prompt: "書き直してください",
          });

          expect(rewritten).toBe("フォーク経由で書き直した回答");
          expect(forkCalls).toHaveLength(1);
          expect(forkCalls[0]?.sessionId).toBe("orig-sess-1");
          expect(openCalls).toHaveLength(1);
          expect(openCalls[0]?.resume).toBe(true);
          expect(openCalls[0]?.options.model).toBe("claude-sonnet-4-5");
          expect(openCalls[0]?.options.pathToClaudeCodeExecutable).toBe(
            "C:\\Program Files\\Claude\\claude.exe",
          );
          expect(openCalls[0]?.options.tools).toEqual([]);
          expect(openCalls[0]?.options.outputFormat).toEqual({
            type: "json_schema",
            schema: REWRITE_RESPONSE_JSON_SCHEMA,
          });
          expect(offeredPrompts).toHaveLength(1);
          expect(closedCount).toBe(1);

          const existsAfterCleanup = yield* fs.exists(forkedTranscriptPath);
          expect(existsAfterCleanup).toBe(false);
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );

  it.live(
    "stops consuming a persistent session stream as soon as the result message arrives and closes the session",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-claude-fork-persistent-",
          });
          const projectDir = path.join(tempDir, "projects", "sample-project");
          yield* fs.makeDirectory(projectDir, { recursive: true });
          const forkedSessionId = "forked-sess-persistent";
          const forkedTranscriptPath = path.join(projectDir, `${forkedSessionId}.jsonl`);

          let closedCount = 0;

          const persistentSession: ClaudeAgentSdkQuerySession = {
            hasListeningServer: Effect.succeed(false),
            messages: Stream.concat(
              Stream.make(
                { type: "assistant", message: { role: "assistant", content: [] } } as never,
                {
                  type: "result",
                  subtype: "success",
                  structured_output: { rewrittenText: "持続ストリームでも完了した回答" },
                } as never,
              ),
              Stream.never,
            ),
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
            close: Effect.sync(() => {
              closedCount += 1;
            }),
          };

          const fakeRunner: ClaudeAgentSdkQueryRunnerShape = {
            allocateSessionId: Effect.succeed("unused"),
            forkSession: () =>
              fs
                .writeFileString(forkedTranscriptPath, '{"type":"user"}\n')
                .pipe(Effect.orDie, Effect.as({ sessionId: forkedSessionId })),
            open: () => Effect.succeed(persistentSession),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          };

          const rewritten = yield* runClaudeForkedRewrite({
            queryRunner: fakeRunner,
            sourceNativeThreadId: "orig-sess-1",
            model: "claude-haiku-5-5",
            cwd: tempDir,
            environment: { CLAUDE_CONFIG_DIR: tempDir },
            homeDir: tempDir,
            threadId: ThreadId.make("thread-1"),
            providerSessionId: ProviderSessionId.make("ps-1"),
            prompt: "書き直してください",
          }).pipe(Effect.timeout("2 seconds"));

          expect(rewritten).toBe("持続ストリームでも完了した回答");
          expect(closedCount).toBe(1);
          expect(yield* fs.exists(forkedTranscriptPath)).toBe(false);
        }),
      ).pipe(Effect.provide(NodeFsLayer)),
  );
});
