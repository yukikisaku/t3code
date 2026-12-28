#!/usr/bin/env node
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- fork-oss から呼ぶ独立CLIスクリプトのためNode標準APIを使う */
// フォーク: 手元の Windows でインストーラーを作る。fork-oss（~/.claude/skills/fork-oss）の build が
// `node scripts/fork-build-windows.ts <version>` で呼ぶ。更新フィード（GITHUB_REPOSITORY）を渡さないので、
// アプリ内のアップデートは無効になり、fork-oss の install が入れ直す。
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const OUTPUT_DIR = "release-local";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("使い方: node scripts/fork-build-windows.ts <version>（例: 0.1.18）");
  process.exit(2);
}

const repoRoot = NodePath.resolve(import.meta.dirname, "..");

// T3 Connect（リモート接続・モバイル）の公開設定。公式の本番と同じ値が .env.example にある。
const envExample = NodeFS.readFileSync(NodePath.join(repoRoot, ".env.example"), "utf8");
const publicConfig = (name: string): string =>
  envExample.match(new RegExp(`^T3CODE_${name}=(.*)$`, "m"))?.[1]?.trim() ?? "";

const env: NodeJS.ProcessEnv = { ...process.env };
delete env.GITHUB_REPOSITORY;
delete env.T3CODE_DESKTOP_UPDATE_REPOSITORY;
for (const name of [
  "CLERK_PUBLISHABLE_KEY",
  "CLERK_JWT_TEMPLATE",
  "CLERK_CLI_OAUTH_CLIENT_ID",
  "RELAY_URL",
]) {
  env[`T3CODE_${name}`] = publicConfig(name);
}

// install がインストーラーをちょうど1つ見つけられるよう、前回の出力を消す。
NodeFS.rmSync(NodePath.join(repoRoot, OUTPUT_DIR), { recursive: true, force: true });

const result = NodeChildProcess.spawnSync(
  process.execPath,
  [
    "scripts/build-desktop-artifact.ts",
    "--platform",
    "win",
    "--target",
    "nsis",
    "--arch",
    "x64",
    "--build-version",
    version,
    "--output-dir",
    OUTPUT_DIR,
  ],
  { cwd: repoRoot, env, stdio: "inherit" },
);
process.exit(result.status ?? 1);
