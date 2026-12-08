# 03: 壊れたことの検知

**What to build:** 上流の取り込みやCLIの更新で Rewrite が壊れたとき、普段の動作に負荷をかけずに気づける。fork-oss で上流を取り込んだときは、Rewrite のe2eシナリオと差し替えのテストがビルドの中で走り、落ちたら更新が止まって通知される。週1回の定期更新のときは、Claude Code・Codex・Gemini のCLIのバージョンが前回と変わっていれば、そのAIだけで本物のCLIを使って小さな会話を作り、回答を書き直したあと「直前の回答をそのまま繰り返して」と聞いて、書き直した文が返るかを確かめ、結果を通知する。詳細は spec（`../spec.md`）。

**Blocked by:** 02

**Status:** resolved

- [x] 上流の取り込みでテストが落ちると、更新（ビルドとインストール）が止まり、通知が出る
- [x] CLIのバージョンを記録し、変わったAIだけで本物のCLIでの確認が走る。変わっていなければ何もしない
- [x] 本物のCLIでの確認の結果（成功・失敗）が通知で届く
- [x] Rewrite を押していないときの普段の動作には、検知の処理が一切走らない

## Comments

- 統合ブランチ `feat/assistant-response-rewrite` に実装・コードレビュー修正を統合済み（`15e50de80a`, `66b7521191`）。
- `.github/workflows/fork-release.yml` に `rewrite_tests` ゲートを追加し、`scripts/fork-rewrite-cli-smoke.ts` と chezmoi 管理の `fork-oss`（`t3code.json` / `fork_oss.py` / `SKILL.md`）へ週次確認を接続済み。
