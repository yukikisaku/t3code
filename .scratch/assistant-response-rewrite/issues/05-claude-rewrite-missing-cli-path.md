# 05: パッケージ版 Windows アプリで Claude の Rewrite が CLI バイナリ未検出で失敗する

**Status:** resolved

## Problem

実機（フォーク版 `v0.1.1403` のパッケージ済み Windows Electron アプリ、`resources/server.asar`）で Claude 会話の Rewrite を実行すると、裏のセッション複製起動時に即座に失敗し、回答が書き換わらない。

## Reproduction

1. パッケージ済みの Windows 版 `T3 Code (Beta).exe` (`v0.1.1403`) を起動する
2. Claude（例: `Claude Haiku 5.5`）で新しいスレッドを作り、短い回答を得る
3. 回答下の Rewrite アイコン（`Rewrite this response`）を押し、青い `Rewrite` ボタンで書き直しを実行する
4. 約 0.6 秒後に失敗し、回答は元のまま残る

## Observed Error (`server.trace.ndjson`)

```
ClaudeAgentSdkQueryRunnerError: Claude Agent SDK query failed.
  [cause]: Error: Native CLI binary for win32-x64 not found. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set options.pathToClaudeCodeExecutable.
    at ClaudeAgentSdkQueryRunner.open
    at ClaudeResponseRewrite.runForkedRewrite
    at ResponseRewriteService.rewriteAssistantResponse
```

## Expected Behavior

通常の Claude セッション起動時と同じく、解決済みの Claude Code 実行ファイルパス（`pathToClaudeCodeExecutable`、設定値または PATH 解決結果）を `ClaudeResponseRewrite.runForkedRewrite` から `ClaudeAgentSdkQueryRunner.open` に渡し、パッケージ済み `server.asar` 環境でも Claude の Rewrite（全体・範囲）が完了すること。

## Acceptance Criteria

- [x] `ClaudeResponseRewrite.runForkedRewrite` が通常の Claude アダプターと同様に `pathToClaudeCodeExecutable`（および必要な実行環境オプション）を解決して `ClaudeAgentSdkQueryRunner.open` に渡す
- [x] `pathToClaudeCodeExecutable` が渡されることを自動テストで検証する
- [ ] パッケージ版 Windows アプリで Claude の全体 Rewrite・範囲 Rewrite・「直前の回答をそのまま繰り返して」の再現確認が通る（CLI パス解決・起動自体は v0.1.1404 で修正済みを確認。後段のストリーム待機ハングは `07-claude-rewrite-stream-hang.md` として別起票）

## Comments

### 2026-12-08 再確認結果（v0.1.1404 隔離起動）— 05 の原因は解消、別不具合 07 を発見

- `server.trace.ndjson` で `resolveClaudeSdkExecutablePath` (9.6ms) → `ClaudeAgentSdkQueryRunner.forkSession` (380.7ms) → `ClaudeAgentSdkQueryRunner.open` (373.8ms) がすべて成功し、`C:\Users\yukik\.local\bin\claude.exe` が起動して約 9 秒で書き直し生成を完了することを確認（`Native CLI binary for win32-x64 not found` は解消）。
- ただし後段の `Stream.runForEach(session.messages, ...)` が `result` 受信後もストリーム終了を待ち続けてハングする別不具合が露呈したため、`07-claude-rewrite-stream-hang.md` を新規起票した。
- 録画動画: `C:\Users\yukik\dev\t3code\temp\video\2026-12-08 23-49-28.mp4`
- スクリーンショット:
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-claude-01-initial.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-claude-02-after-full.png`
