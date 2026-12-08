# 07: Claude の Rewrite が `result` 受信後もストリーム終了を待ち続けてハングする

**Status:** resolved

## Problem

パッケージ版 `v0.1.1404` で Claude（`Claude Haiku 5.5`）の Rewrite を実行すると、05 の修正により `pathToClaudeCodeExecutable` の解決・`forkSession`・`ClaudeAgentSdkQueryRunner.open` までは正常に通り、`claude.exe` 自体も約 9 秒で書き直し生成を完了する。しかし UI は `Rewriting...` のまま永遠に完了せず（`Some requests are slow: 1 request waiting longer than 15s.`）、`claude.exe` 子プロセスも終了せず残り続ける。

## Root Cause

`apps/server/src/fork/claudeResponseRewrite.ts` の `runClaudeForkedRewrite`（361 行目付近）で、`session.messages` を `Stream.runForEach` で末尾まで消費し続けている：

```ts
yield* Stream.runForEach(session.messages, (msg) =>
  Effect.sync(() => {
    if (!isRecord(msg) || msg.type !== "result") return;
    ...
  }),
)
```

Claude Agent SDK の `open` は `--input-format stream-json --output-format stream-json` の持続セッションとして `claude.exe` を起動するため、1 ターン目の `{ type: "result" }` を出力したあとも stdin が閉じられる（`session.close` が呼ばれる）までプロセス・ストリームは終了しない。`Effect.ensuring(session.close)` は `Stream.runForEach` が終わらない限り呼ばれないためデッドロックする。

## Reproduction

1. パッケージ版 `v0.1.1404` の `T3 Code (Beta).exe` を起動する
2. Claude（`Claude Haiku 5.5`）で短い回答を得る
3. 回答下の Rewrite アイコンから全体 Rewrite を実行する
4. `server.trace.ndjson` 上では `resolveClaudeSdkExecutablePath` → `forkSession` (380ms) → `ClaudeAgentSdkQueryRunner.open` (373ms) が成功し、フォーク先 JSONL（例: `77c0a969-74cc-4b85-bb65-f48169232bed.jsonl`）には約 9 秒後に `Stop` フックまで記録されるが、UI は 2 分以上経っても `Rewriting...` のまま止まる

## Expected Behavior

`session.messages` から `msg.type === "result"` を 1 件受け取った時点でストリーム購読を終了する（例: `Stream.takeUntil((msg) => isRecord(msg) && msg.type === "result")` 等）ことで、直ちに `Effect.ensuring(session.close)` が走り、フォーク済み `claude.exe` プロセスを終了して書き直し結果を返すこと。

## Evidence

- スクリーンショット:
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-claude-01-initial.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-claude-02-after-full.png`
- 動画: `C:\Users\yukik\dev\t3code\temp\video\2026-12-08 23-49-28.mp4`

## Acceptance Criteria

- [x] `runClaudeForkedRewrite` が `msg.type === "result"` 受信時点で `session.messages` の購読を打ち切り、`session.close` を呼んで結果を返す
- [x] `session.messages` が `result` 後に終了しない（持続ストリーム）モックを使った自動テストで、`runClaudeForkedRewrite` がハングせず完了し `session.close` が呼ばれることを検証する
- [x] パッケージ版 Windows アプリで Claude の全体 Rewrite・範囲 Rewrite・「直前の回答をそのまま繰り返して」の再現確認が通る

## Comments

### 2026-12-09 実機再確認結果（v0.1.1404 / run 48090517155 / commit `6bd79661d6` 隔離起動）

- OBS 録画動画: `C:\Users\yukik\dev\t3code\temp\video\2026-12-09 00-59-14.mp4`
- スクリーンショット:
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404b-claude-01-initial.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404b-claude-02-after-full.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404b-claude-03-after-range.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404b-claude-04-repeat-verify.png`
- 結果: PASS
  - 全体 Rewrite: ハングせず 12 秒以内に完了し、その場で置き換わり・エラーなし・メッセージ増加なし。
  - 範囲 Rewrite: `"quiet shadows, "` → `"velvet ghosts, "` のみ変更され、範囲外不変・エラーなし・メッセージ増加なし。
  - 繰り返し確認 (`直前の回答をそのまま繰り返して`): `Context handoff` バナーなしで書き直し後の全文をそのまま返答し、ネイティブ JSONL 書き換え + resume が正常に動作することを確認。
