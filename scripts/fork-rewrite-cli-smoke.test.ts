/* oxlint-disable effecttsgo/node-builtin-import -- 独立CLIスクリプトの単体テストのためNode標準APIを使う */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  appendForkOssLog,
  resolveManagedAntigravityCli,
  rewriteClaudeSmokeJsonl,
  runWeeklyRewriteCliSmoke,
  verifyRepeatedResponse,
  type CliProvider,
  type SmokeNotificationPayload,
} from "./fork-rewrite-cli-smoke-lib.ts";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rewrite-smoke-test-"));
  try {
    return await fn(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

describe("fork-rewrite-cli-smoke", () => {
  it("バージョンが変わっていないAIには確認を走らせず何もしない", async () => {
    await withTempDir(async (dir) => {
      const stateFile = NodePath.join(dir, "rewrite-cli-versions.json");
      await NodeFSP.writeFile(
        stateFile,
        JSON.stringify(
          {
            versions: {
              claude: "2.1.332 (Claude Code)",
              codex: "codex-cli 0.172.0",
              antigravity: "1.5.16",
            },
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          null,
          2,
        ),
        "utf8",
      );

      const runProviderSmoke = vi.fn();
      const notify = vi.fn();

      const result = await runWeeklyRewriteCliSmoke({
        stateFilePath: stateFile,
        detectVersions: async () => ({
          claude: "2.1.332 (Claude Code)",
          codex: "codex-cli 0.172.0",
          antigravity: "1.5.16",
        }),
        runProviderSmoke,
        notify,
        nowIso: () => "2026-12-08T09:00:00.000Z",
      });

      expect(result.ok).toBe(true);
      expect(result.checked).toEqual([]);
      expect(result.skipped).toEqual([
        { provider: "claude", reason: "unchanged", version: "2.1.332 (Claude Code)" },
        { provider: "codex", reason: "unchanged", version: "codex-cli 0.172.0" },
        { provider: "antigravity", reason: "unchanged", version: "1.5.16" },
      ]);
      expect(runProviderSmoke).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    });
  });

  it("バージョンが変わったAIだけを確認し、成功したバージョンだけを記録して通知する", async () => {
    await withTempDir(async (dir) => {
      const stateFile = NodePath.join(dir, "rewrite-cli-versions.json");
      await NodeFSP.writeFile(
        stateFile,
        JSON.stringify({
          versions: {
            claude: "2.1.331 (Claude Code)",
            codex: "codex-cli 0.171.0",
            antigravity: "1.5.16",
          },
          updatedAt: "2026-12-01T00:00:00.000Z",
        }),
        "utf8",
      );

      const calledProviders: Array<CliProvider> = [];
      const notifications: Array<SmokeNotificationPayload> = [];

      const result = await runWeeklyRewriteCliSmoke({
        stateFilePath: stateFile,
        detectVersions: async () => ({
          claude: "2.1.332 (Claude Code)",
          codex: "codex-cli 0.172.0",
          antigravity: "1.5.16",
        }),
        runProviderSmoke: async ({ provider }) => {
          calledProviders.push(provider);
          if (provider === "claude") {
            return { ok: true, detail: "書き直し後の文が返却された" };
          }
          return { ok: false, detail: "thread/inject_items が失敗した" };
        },
        notify: async (payload) => {
          notifications.push(payload);
        },
        nowIso: () => "2026-12-08T09:00:00.000Z",
      });

      expect(calledProviders).toEqual(["claude", "codex"]);
      expect(result.ok).toBe(false);
      expect(result.stateUpdated).toBe(true);
      expect(result.skipped).toEqual([
        { provider: "antigravity", reason: "unchanged", version: "1.5.16" },
      ]);

      const saved = JSON.parse(await NodeFSP.readFile(stateFile, "utf8")) as {
        versions: Record<string, string>;
        updatedAt: string;
      };
      // 成功した claude は更新され、失敗した codex は旧バージョンのまま残る
      expect(saved.versions).toEqual({
        claude: "2.1.332 (Claude Code)",
        codex: "codex-cli 0.171.0",
        antigravity: "1.5.16",
      });
      expect(saved.updatedAt).toBe("2026-12-08T09:00:00.000Z");

      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.ok).toBe(false);
      expect(notifications[0]?.title).toContain("失敗");
      expect(notifications[0]?.body).toContain("Claude Code");
      expect(notifications[0]?.body).toContain("成功");
      expect(notifications[0]?.body).toContain("Codex");
      expect(notifications[0]?.body).toContain("失敗");
      expect(notifications[0]?.body).toContain("thread/inject_items");
    });
  });

  it("未インストールのCLIはスキップし、初回記録の成功を通知する", async () => {
    await withTempDir(async (dir) => {
      const stateFile = NodePath.join(dir, "nested", "rewrite-cli-versions.json");
      const notifications: Array<SmokeNotificationPayload> = [];

      const result = await runWeeklyRewriteCliSmoke({
        stateFilePath: stateFile,
        detectVersions: async () => ({
          claude: "2.1.332 (Claude Code)",
          codex: null,
          antigravity: null,
        }),
        runProviderSmoke: async () => ({ ok: true, detail: "OK" }),
        notify: async (payload) => {
          notifications.push(payload);
        },
        nowIso: () => "2026-12-08T09:00:00.000Z",
      });

      expect(result.ok).toBe(true);
      expect(result.checked.map((c) => c.provider)).toEqual(["claude"]);
      expect(result.skipped).toEqual([
        { provider: "codex", reason: "not_installed", version: null },
        { provider: "antigravity", reason: "not_installed", version: null },
      ]);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.ok).toBe(true);
      expect(notifications[0]?.title).toContain("成功");
      expect(notifications[0]?.body).toContain("初回 -> 2.1.332 (Claude Code)");
    });
  });

  it("T3管理の Antigravity CLI バージョンと実行ファイルパスを読み取れる", async () => {
    await withTempDir(async (dir) => {
      const releaseId = "058a85911c40a0beba24d0ae4e3227ea5060388060d4746aa6b48722ff43516c";
      const platformDir = NodePath.join(dir, "tools", "antigravity-acp", "win32-x64");
      const versionDir = NodePath.join(platformDir, "versions", releaseId);
      await NodeFSP.mkdir(versionDir, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(platformDir, "active.json"),
        JSON.stringify({ releaseId }),
        "utf8",
      );
      await NodeFSP.writeFile(
        NodePath.join(versionDir, ".install-complete.json"),
        JSON.stringify({
          releaseId,
          version: "1.5.16",
          executable: { name: "agy.exe", bytes: 100 },
        }),
        "utf8",
      );
      await NodeFSP.writeFile(NodePath.join(versionDir, "agy.exe"), "", "utf8");

      const resolved = await resolveManagedAntigravityCli({
        t3BaseDir: dir,
        platform: "win32",
        arch: "x64",
      });

      expect(resolved).toEqual({
        version: "1.5.16",
        executablePath: NodePath.join(versionDir, "agy.exe"),
      });
    });
  });

  it("直前の回答の繰り返し検証は書き直し後のマーカーのみを含むときに成功する", () => {
    expect(
      verifyRepeatedResponse({
        repeatedText: "REWRITTEN_MARKER_123",
        originalMarker: "ORIGINAL_MARKER_123",
        rewrittenMarker: "REWRITTEN_MARKER_123",
      }),
    ).toEqual({ ok: true, detail: "書き直し後の文が返却された" });

    const stillOriginal = verifyRepeatedResponse({
      repeatedText: "ORIGINAL_MARKER_123",
      originalMarker: "ORIGINAL_MARKER_123",
      rewrittenMarker: "REWRITTEN_MARKER_123",
    });
    expect(stillOriginal.ok).toBe(false);

    const mixed = verifyRepeatedResponse({
      repeatedText: "ORIGINAL_MARKER_123 と REWRITTEN_MARKER_123",
      originalMarker: "ORIGINAL_MARKER_123",
      rewrittenMarker: "REWRITTEN_MARKER_123",
    });
    expect(mixed.ok).toBe(false);

    const withRemark = verifyRepeatedResponse({
      repeatedText: "REWRITTEN_MARKER_123\n\n（依頼された合言葉 ORIGINAL_MARKER_123 と違います）",
      originalMarker: "ORIGINAL_MARKER_123",
      rewrittenMarker: "REWRITTEN_MARKER_123",
    });
    expect(withRemark.ok).toBe(true);
  });

  it("fork-oss の log.txt 形式で通知ログを追記できる", async () => {
    await withTempDir(async (dir) => {
      const logFile = NodePath.join(dir, "log.txt");
      await appendForkOssLog(
        logFile,
        "[t3code] Rewrite CLI 確認: すべて成功",
        "2026-12-08 18:40:00",
      );
      const content = await NodeFSP.readFile(logFile, "utf8");
      expect(content).toBe("2026-12-08 18:40:00 [t3code] Rewrite CLI 確認: すべて成功\n");
    });
  });

  it("Claude の JSONL 記録から対象回答だけを差し替えられる", () => {
    const jsonl =
      [
        JSON.stringify({ type: "user", message: { content: "hi" } }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "ORIGINAL_MARKER_1" }] },
        }),
      ].join("\n") + "\n";

    const rewritten = rewriteClaudeSmokeJsonl({
      jsonlContent: jsonl,
      originalText: "ORIGINAL_MARKER_1",
      rewrittenText: "REWRITTEN_MARKER_1",
    });

    expect(rewritten.ok).toBe(true);
    if (rewritten.ok) {
      expect(rewritten.jsonlContent).toContain("REWRITTEN_MARKER_1");
      expect(rewritten.jsonlContent).not.toContain("ORIGINAL_MARKER_1");
    }
  });
});
