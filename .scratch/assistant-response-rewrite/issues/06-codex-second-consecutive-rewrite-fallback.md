# 06: Codex で同じターンを 2 回連続で Rewrite すると予備の方式（Context handoff）へ落ちる

**Status:** resolved

## Problem

Codex（`GPT-6-Luna`）の会話で同じ直近ターンに対して 2 回連続で Rewrite（1 回目: 回答全体 Rewrite、2 回目: 範囲 Rewrite）を行うと、1 回目は専用の `thread/rollback` + `thread/inject_items` が成功するが、2 回目は `thread/read` のあとに専用差し替えを使わず予備の方式（`Context handoff 6 Luna → 6 Luna`）へフォールバックする。

## Reproduction

1. フォーク版 `v0.1.1403` で Codex（`GPT-6-Luna`）の新しいスレッドを作り、短い回答を得る
2. 1 回目: 回答下の Rewrite アイコンから回答全体の Rewrite を実行する
   - トレース確認: `CodexResponseRewrite.replaceLatestTurnResponse` が `thread/read` → `thread/rollback` → `thread/inject_items` を実行して成功（783ms）
3. 2 回目: 書き換わった直後の同じ回答の一部を選択し、範囲 Rewrite を実行する
   - トレース確認: `CodexResponseRewrite.replaceLatestTurnResponse` は `thread/read`（6.2ms）のみ実行し、`thread/rollback` / `thread/inject_items` を呼ばずに終了
4. 次のターンで `直前の回答をそのまま繰り返して` を送ると、画面に `⇄ Context handoff 6 Luna → 6 Luna` が表示される（なお、予備の方式により書き直した回答自体は正しく繰り返される）

## Expected Behavior

1 回目の `thread/inject_items` で差し替えた直後のターンに対しても、2 回目の Rewrite で `thread/read` の結果から元の回答を正しく検出し、専用の `rollback` + `inject_items` で差し替えられること（もし Codex app-server 側の仕様上 `inject_items` 後に `turns` 構造が変わる場合は、その構造も扱えるようにするか、フォールバック時の通知がユーザーに確実に見えること）。

## Evidence

- スクリーンショット: `C:\Users\yukik\dev\t3code\temp\screenshots\codex-06-repeat-verify.png`
- 動画: `C:\Users\yukik\dev\t3code\temp\video\2026-12-08 22-17-21.mp4`

## Acceptance Criteria

- [x] `thread/inject_items` 後に `thread/read` の `turns` に現れない直近ターンに対しても、`thread.path` の rollout JSONL 内の該当 `response_item`（assistant `message` の `output_text`）を直接差し替えてネイティブ成功させる
- [x] 同じターンに対する 2 回連続の Codex Rewrite がフォールバックせずネイティブに完了することを自動テストで検証する
- [x] パッケージ版 Windows アプリで Codex の 2 回連続 Rewrite 後に Context handoff が出ないことを再現確認する

## Comments

### 2026-12-08 再確認結果（v0.1.1404 隔離起動）— PASS

- Codex（`GPT-6-Luna`）で同一ターンに 2 回連続 Rewrite を実施:
  1. 全体 Rewrite: `Bananas are soft and sweet. Grapes are juicy and small.` → `Bananas are soft, creamy, and sweet. Grapes are plump, juicy, and bursting with flavor.`（その場で置き換わり・メッセージ増加なし）
  2. 2 回目連続（範囲 Rewrite）: `"soft, creamy, "` → `"smooth, velvety, "`（範囲外不変・メッセージ増加なし・フォールバック警告なし。トレース上で `CodexResponseRewrite.rewriteRolloutFile` 3.88ms / `replaceLatestTurnResponse` 8.92ms 成功を確認）
  3. `直前の回答をそのまま繰り返して`: 書き直した全文をそのまま返答し、`Context handoff` バナーは表示されないことを確認
- 録画動画: `C:\Users\yukik\dev\t3code\temp\video\2026-12-08 23-49-28.mp4`
- スクリーンショット:
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-codex-01-initial.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-codex-02-after-full.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-codex-03-after-range.png`
  - `C:\Users\yukik\dev\t3code\temp\screenshots\v1404-codex-04-repeat-verify.png`
