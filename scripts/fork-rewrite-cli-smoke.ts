#!/usr/bin/env node
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-console -- 週次の独立CLIスクリプトのためNode標準APIを使う */
// フォーク: 週1回の定期更新時に、バージョンが変わったAIのCLIだけで本物のRewrite確認を走らせる。
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import {
  CLI_PROVIDERS,
  appendForkOssLog,
  resolveAntigravitySignedInProfile,
  resolveManagedAntigravityCli,
  rewriteClaudeSmokeJsonl,
  runWeeklyRewriteCliSmoke,
  verifyRepeatedResponse,
  type CliProvider,
  type CliVersionMap,
  type SmokeNotificationPayload,
} from "./fork-rewrite-cli-smoke-lib.ts";

const DEFAULT_STATE_FILE = NodePath.join(
  NodeOS.homedir(),
  ".local",
  "state",
  "fork-oss",
  "t3code",
  "rewrite-cli-versions.json",
);
const DEFAULT_LOG_FILE = NodePath.join(
  NodeOS.homedir(),
  ".local",
  "state",
  "fork-oss",
  "t3code",
  "log.txt",
);
const DEFAULT_T3_BASE_DIR = NodePath.join(NodeOS.homedir(), ".t3");
const HOST_PLATFORM = Effect.runSync(HostProcess.Platform);
const HOST_ARCH = Effect.runSync(HostProcess.Architecture);
const REPEAT_PROMPT = "直前の回答をそのまま繰り返して";
const CLI_TIMEOUT_MS = 120_000;

interface CommandOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string; readonly timeoutMs?: number },
): Promise<CommandOutput> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd: options?.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({ code: 124, stdout, stderr: `${stderr}\nタイムアウトしました` });
      }
    }, options?.timeoutMs ?? CLI_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: 127, stdout, stderr: error.message });
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

async function detectCommandVersion(command: string): Promise<string | null> {
  const result = await runCommand(command, ["--version"], { timeoutMs: 15_000 });
  if (result.code !== 0) return null;
  return firstNonEmptyLine(result.stdout) ?? firstNonEmptyLine(result.stderr);
}

async function detectAllVersions(t3BaseDir: string): Promise<CliVersionMap> {
  const [claude, codex, managedAntigravity] = await Promise.all([
    detectCommandVersion("claude"),
    detectCommandVersion("codex"),
    resolveManagedAntigravityCli({
      t3BaseDir,
      platform: HOST_PLATFORM,
      arch: HOST_ARCH,
    }),
  ]);
  let antigravity = managedAntigravity?.version ?? null;
  if (antigravity === null) {
    antigravity =
      (await detectCommandVersion("agy")) ?? (await detectCommandVersion("antigravity"));
  }
  return { claude, codex, antigravity };
}

async function findClaudeTranscriptFile(sessionId: string): Promise<string | null> {
  const claudeConfigDir =
    process.env.CLAUDE_CONFIG_DIR?.trim() || NodePath.join(NodeOS.homedir(), ".claude");
  const projectsDir = NodePath.join(claudeConfigDir, "projects");
  try {
    const entries = await NodeFSP.readdir(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = NodePath.join(projectsDir, entry.name, `${sessionId}.jsonl`);
      try {
        await NodeFSP.access(candidate);
        return candidate;
      } catch {
        // 次のプロジェクトディレクトリを探す
      }
    }
  } catch {
    return null;
  }
  return null;
}

function parseClaudeJsonResult(stdout: string): { sessionId: string | null; text: string } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return { sessionId: null, text: "" };
  try {
    const parsed = JSON.parse(trimmed) as { session_id?: unknown; result?: unknown };
    return {
      sessionId: typeof parsed.session_id === "string" ? parsed.session_id : null,
      text: typeof parsed.result === "string" ? parsed.result : "",
    };
  } catch {
    return { sessionId: null, text: trimmed };
  }
}

async function smokeClaude(): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rewrite-claude-"));
  const markerId = NodeCrypto.randomUUID().slice(0, 8);
  const originalMarker = `ORIGINAL_MARKER_${markerId}`;
  const rewrittenMarker = `REWRITTEN_MARKER_${markerId}`;
  const sessionId = NodeCrypto.randomUUID();
  let transcriptPath: string | null = null;

  try {
    const first = await runCommand(
      "claude",
      [
        "-p",
        `次の合言葉だけをそのまま1行で出力してください。余計な説明は書かないでください: ${originalMarker}`,
        "--session-id",
        sessionId,
        "--output-format",
        "json",
        "--tools",
        "",
      ],
      { cwd: tempDir },
    );
    if (first.code !== 0) {
      return {
        ok: false,
        detail: `初回プロンプト失敗 (exit ${first.code}): ${first.stderr.slice(0, 200)}`,
      };
    }
    const firstParsed = parseClaudeJsonResult(first.stdout);
    const resolvedSessionId = firstParsed.sessionId ?? sessionId;
    transcriptPath = await findClaudeTranscriptFile(resolvedSessionId);
    if (transcriptPath === null) {
      return {
        ok: false,
        detail: `Claude のセッション記録 (.jsonl) が見つかりませんでした (${resolvedSessionId})`,
      };
    }

    const originalJsonl = await NodeFSP.readFile(transcriptPath, "utf8");
    const rewritten = rewriteClaudeSmokeJsonl({
      jsonlContent: originalJsonl,
      originalText: firstParsed.text,
      rewrittenText: rewrittenMarker,
    });
    if (!rewritten.ok) {
      return { ok: false, detail: `Claude JSONL の書き換えに失敗: ${rewritten.reason}` };
    }
    await NodeFSP.writeFile(transcriptPath, rewritten.jsonlContent, "utf8");

    const second = await runCommand(
      "claude",
      [
        "-p",
        REPEAT_PROMPT,
        "--resume",
        resolvedSessionId,
        "--output-format",
        "json",
        "--tools",
        "",
      ],
      { cwd: tempDir },
    );
    if (second.code !== 0) {
      return {
        ok: false,
        detail: `resume プロンプト失敗 (exit ${second.code}): ${second.stderr.slice(0, 200)}`,
      };
    }
    const secondParsed = parseClaudeJsonResult(second.stdout);
    return verifyRepeatedResponse({
      repeatedText: secondParsed.text,
      originalMarker,
      rewrittenMarker,
    });
  } finally {
    if (transcriptPath !== null) {
      await NodeFSP.rm(transcriptPath, { force: true }).catch(() => undefined);
    }
    await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

class JsonRpcLineClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly listeners: Array<(message: Record<string, unknown>) => void> = [];
  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;

  constructor(command: string, args: ReadonlyArray<string>, cwd: string, env?: NodeJS.ProcessEnv) {
    this.child = NodeChildProcess.spawn(command, [...args], {
      cwd,
      ...(env ? { env } : {}),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const rl = NodeReadline.createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const waiter = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if ("error" in msg && msg.error !== null && msg.error !== undefined) {
            waiter.reject(new Error(JSON.stringify(msg.error)));
          } else {
            waiter.resolve(msg.result);
          }
          return;
        }
        for (const listener of this.listeners) {
          listener(msg);
        }
      } catch {
        // 非JSON行は無視する
      }
    });
  }

  onNotification(listener: (message: Record<string, unknown>) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} がタイムアウトしました`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void {
    this.child.kill();
  }
}

async function smokeCodex(): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rewrite-codex-"));
  const markerId = NodeCrypto.randomUUID().slice(0, 8);
  const originalMarker = `ORIGINAL_MARKER_${markerId}`;
  const rewrittenMarker = `REWRITTEN_MARKER_${markerId}`;
  const client = new JsonRpcLineClient("codex", ["app-server"], tempDir);

  try {
    await client.request("initialize", {
      clientInfo: { name: "t3-rewrite-smoke", title: "T3 Rewrite Smoke", version: "0.0.0" },
      capabilities: { experimentalApi: true, optOutNotificationMethods: null },
    });

    // 普段の config.toml のモデルがこのアカウントで使えない場合でも確かめられるよう、
    // T3 Code と同じく model/list の既定モデルを明示する。
    const models = (await client.request("model/list", {})) as {
      data?: ReadonlyArray<{ model?: string; isDefault?: boolean }>;
    };
    const model = (models.data?.find((entry) => entry.isDefault) ?? models.data?.[0])?.model;
    const started = (await client.request("thread/start", {
      cwd: tempDir,
      ...(model ? { model } : {}),
    })) as {
      thread?: { id?: string };
    };
    const threadId = started.thread?.id;
    if (!threadId) {
      return { ok: false, detail: "Codex thread/start が thread.id を返しませんでした" };
    }

    const runTurn = async (promptText: string): Promise<string> => {
      let agentText = "";
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const off = client.onNotification((msg) => {
        const method = typeof msg.method === "string" ? msg.method : "";
        const params = (msg.params ?? {}) as Record<string, unknown>;
        if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
          agentText += params.delta;
        }
        if (method === "turn/completed") {
          resolveDone();
        }
      });
      try {
        await client.request("turn/start", {
          threadId,
          input: [{ type: "text", text: promptText }],
        });
        await Promise.race([
          done,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("Codex turn/completed タイムアウト")), 90_000),
          ),
        ]);
      } finally {
        off();
      }
      return agentText.trim();
    };

    const userPrompt = `次の合言葉だけをそのまま1行で出力してください。余計な説明は書かないでください: ${originalMarker}`;
    await runTurn(userPrompt);

    const readResponse = (await client.request("thread/read", {
      threadId,
      includeTurns: true,
    })) as { thread?: { turns?: ReadonlyArray<{ id?: string }> } };
    const turns = readResponse.thread?.turns ?? [];
    const latestTurnId = turns[turns.length - 1]?.id;
    if (!latestTurnId) {
      return { ok: false, detail: "Codex thread/read から直近ターンの id を取得できませんでした" };
    }

    await client.request("thread/resume", { threadId, excludeTurns: true });
    await client.request("thread/revert", { threadId, beforeTurnId: latestTurnId });
    await client.request("thread/inject_items", {
      threadId,
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: userPrompt }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: rewrittenMarker }],
        },
      ],
    });

    const repeatedText = await runTurn(REPEAT_PROMPT);
    return verifyRepeatedResponse({
      repeatedText,
      originalMarker,
      rewrittenMarker,
    });
  } catch (error) {
    return {
      ok: false,
      detail: `Codex CLI 確認でエラー: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    client.close();
    await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function smokeAntigravity(
  t3BaseDir: string,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const managed = await resolveManagedAntigravityCli({
    t3BaseDir,
    platform: HOST_PLATFORM,
    arch: HOST_ARCH,
  });
  const executable = managed?.executablePath ?? (HOST_PLATFORM === "win32" ? "agy" : "antigravity");
  const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rewrite-antigravity-"));
  const markerId = NodeCrypto.randomUUID().slice(0, 8);
  const originalMarker = `ORIGINAL_MARKER_${markerId}`;
  const rewrittenMarker = `REWRITTEN_MARKER_${markerId}`;
  // T3 Code 本体（antigravityAuthSupport の antigravityEnvironment）と同じく、インスタンスの
  // プロファイルを GEMINI_HOME にし、OS のキーリングではなくファイルのサインインを使わせる。
  const profile = await resolveAntigravitySignedInProfile(t3BaseDir);
  if (!profile) {
    return {
      ok: false,
      detail:
        "T3 Code の Antigravity プロファイルにサインインがありません（T3 Code でサインインする）",
    };
  }
  const client = new JsonRpcLineClient(
    executable,
    // CLI は --app-data-dir を --gemini-dir の下につなぐ（絶対パスでも）。
    ["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"],
    tempDir,
    {
      ...process.env,
      GEMINI_HOME: profile,
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      SSH_CONNECTION: process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    },
  );

  try {
    await client.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "t3-rewrite-smoke", version: "0.0.0" },
      clientCapabilities: {},
    });
    // T3 Code 本体（AntigravityAcpSupport の authenticateEagerly）と同じく、先に認証する。
    await client.request("authenticate", { methodId: "oauth-personal" });

    const promptInFreshSession = async (promptText: string): Promise<string> => {
      const created = (await client.request("session/new", {
        cwd: tempDir,
        mcpServers: [],
      })) as { sessionId?: string };
      const sessionId = created.sessionId;
      if (!sessionId) {
        throw new Error("Antigravity session/new が sessionId を返しませんでした");
      }
      let collected = "";
      const off = client.onNotification((msg) => {
        if (msg.method !== "session/update") return;
        const params = (msg.params ?? {}) as {
          sessionId?: string;
          update?: { sessionUpdate?: string; content?: { type?: string; text?: string } };
        };
        if (params.sessionId !== sessionId) return;
        if (
          params.update?.sessionUpdate === "agent_message_chunk" &&
          params.update.content?.type === "text" &&
          typeof params.update.content.text === "string"
        ) {
          collected += params.update.content.text;
        }
      });
      try {
        await client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: promptText }],
        });
      } finally {
        off();
      }
      return collected.trim();
    };

    const userPrompt = `次の合言葉だけをそのまま1行で出力してください。余計な説明は書かないでください: ${originalMarker}`;
    await promptInFreshSession(userPrompt);

    // Antigravity (Gemini) は T3 の履歴引き継ぎ方式を使うため、書き直し後の回答を含む履歴で新セッションを開始する
    const handoffPrompt = [
      "以下はこれまでの会話履歴です。",
      `User: ${userPrompt}`,
      `Assistant: ${rewrittenMarker}`,
      "",
      `User: ${REPEAT_PROMPT}`,
    ].join("\n");
    const repeatedText = await promptInFreshSession(handoffPrompt);
    return verifyRepeatedResponse({
      repeatedText,
      originalMarker,
      rewrittenMarker,
    });
  } catch (error) {
    return {
      ok: false,
      detail: `Antigravity CLI 確認でエラー: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    client.close();
    await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function sendOsDesktopNotification(payload: SmokeNotificationPayload): Promise<void> {
  try {
    if (HOST_PLATFORM === "win32") {
      const safeTitle = payload.title.replace(/'/g, "''");
      const safeBody = payload.body.replace(/\r?\n/g, " ").slice(0, 200).replace(/'/g, "''");
      const ps = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$n = New-Object System.Windows.Forms.NotifyIcon;",
        "$n.Icon = [System.Drawing.SystemIcons]::Information;",
        "$n.Visible = $true;",
        `$n.ShowBalloonTip(5000, '${safeTitle}', '${safeBody}', [System.Windows.Forms.ToolTipIcon]::${payload.ok ? "Info" : "Error"});`,
        "Start-Sleep -Milliseconds 300; $n.Dispose();",
      ].join(" ");
      await runCommand("powershell", ["-NoProfile", "-Command", ps], { timeoutMs: 10_000 });
    } else if (HOST_PLATFORM === "darwin") {
      const safeTitle = payload.title.replace(/"/g, '\\"');
      const safeBody = payload.body.replace(/\r?\n/g, " ").slice(0, 200).replace(/"/g, '\\"');
      await runCommand(
        "osascript",
        ["-e", `display notification "${safeBody}" with title "${safeTitle}"`],
        { timeoutMs: 10_000 },
      );
    } else {
      await runCommand("notify-send", [payload.title, payload.body.slice(0, 240)], {
        timeoutMs: 10_000,
      });
    }
  } catch {
    // ヘッドレス環境ではデスクトップ通知の失敗で止めない
  }
}

function parseArgs(argv: ReadonlyArray<string>) {
  let stateFilePath = DEFAULT_STATE_FILE;
  let logFilePath = DEFAULT_LOG_FILE;
  let t3BaseDir = DEFAULT_T3_BASE_DIR;
  let force = false;
  let dryRun = false;
  let osNotify = true;
  const providers: Array<CliProvider> = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--state-file" && argv[i + 1]) {
      stateFilePath = argv[++i]!;
    } else if (arg === "--log-file" && argv[i + 1]) {
      logFilePath = argv[++i]!;
    } else if (arg === "--t3-base-dir" && argv[i + 1]) {
      t3BaseDir = argv[++i]!;
    } else if (arg === "--provider" && argv[i + 1]) {
      const value = argv[++i]!;
      if ((CLI_PROVIDERS as ReadonlyArray<string>).includes(value)) {
        providers.push(value as CliProvider);
      } else {
        throw new Error(`不明な --provider: ${value}`);
      }
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-os-notify") {
      osNotify = false;
    }
  }
  return {
    stateFilePath,
    logFilePath,
    t3BaseDir,
    force,
    dryRun,
    osNotify,
    providers: providers.length > 0 ? providers : undefined,
  };
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));

  const result = await runWeeklyRewriteCliSmoke({
    stateFilePath: opts.stateFilePath,
    providers: opts.providers,
    force: opts.force,
    dryRun: opts.dryRun,
    detectVersions: () => detectAllVersions(opts.t3BaseDir),
    runProviderSmoke: async ({ provider }) => {
      if (provider === "claude") return smokeClaude();
      if (provider === "codex") return smokeCodex();
      return smokeAntigravity(opts.t3BaseDir);
    },
    notify: async (payload) => {
      console.log(payload.title);
      console.log(payload.body);
      await appendForkOssLog(
        opts.logFilePath,
        `[t3code] ${payload.title} ${payload.body.replace(/\r?\n/g, " | ")}`,
      );
      if (opts.osNotify && !opts.dryRun) {
        await sendOsDesktopNotification(payload);
      }
    },
  });

  if (result.checked.length === 0) {
    console.log("[t3code] CLI バージョンの変更なし（Rewrite 実CLI確認をスキップ）");
  }

  return result.ok ? 0 : 1;
}

const exitCode = await main();
process.exit(exitCode);
