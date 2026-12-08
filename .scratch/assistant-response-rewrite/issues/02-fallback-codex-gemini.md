# 02: 予備の方式と Codex・Gemini 対応

**What to build:** どのAIでも Rewrite が使え、専用の方式が使えないときも書き直しが完了する。専用の方式が使えないとき（セッションの記録の中に元の回答の文が正確に1か所ない、など）は、T3 が保存している回答を書き換え、Edit from here と同じ処理で次のターンを新しいセッションで始めて履歴を渡し直す予備の方式に切り替え、通知を出す。Codex の会話では、スレッドのフォークで書き直し、rollback と inject_items でターンを入れ直す。Gemini（Antigravity / ACP）の会話では、単発のリクエストで書き直し、予備の方式で差し替える。詳細は spec（`../spec.md`）。

**Blocked by:** 01

**Status:** resolved

- [x] Claude で元の文が JSONL の中に見つからないとき、JSONL は変えずに予備の方式で書き直しが完了し、通知が出る
- [x] 書き直しに失敗したときは元の回答がそのまま残り、理由が表示される
- [x] Codex の会話で Rewrite（回答全体と範囲）が使え、ツール実行の記録を残したまま最終回答だけが差し替わる。使えないときは予備の方式に切り替わる
- [x] Gemini（Antigravity / ACP）の会話で Rewrite（回答全体と範囲）が使え、次のターンの新しいセッションに書き直した回答が渡る
- [x] テストが通る: 予備の方式への切り替え、Codex の偽の app-server に rollback と inject_items が正しい順と中身で届く、Gemini の新しいセッションに書き直した回答が渡る

## Comments

- 統合ブランチ `feat/assistant-response-rewrite` に実装・コードレビュー修正を統合済み（`917ec90997`, `66b7521191`）。
- `apps/server/src/fork/` の全テスト（予備方式・Codex `thread/resume`→`thread/revert`→`thread/inject_items`・Gemini handoff 統合テスト）のパスを確認済み。
