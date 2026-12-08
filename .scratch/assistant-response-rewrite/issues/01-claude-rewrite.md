# 01: Claude で Rewrite（回答全体と範囲）

**What to build:** Claude の会話（通常の会話とサイドチャット）で、直近のターンの回答を書き直せる。回答の下のアイコン列の Rewrite アイコン（ホバーで「Rewrite this response」）からは回答全体を、テキストを選んだときに Cite の隣に出る Rewrite からは選んだ範囲だけを書き直す。どちらも Cite のコメント入力と同じ形の入力欄が出て、青い Rewrite ボタンで確定する。書き直しは裏でフォークしたセッションに頼み、AIは返事をせず、元の回答がその場で置き換わる。AIの会話履歴（JSONL）も差し替わり、次のターンのAIは書き直した回答を前提に答える。詳細は spec（`../spec.md`）。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 直近のターンの回答で、スレッドが実行中でないときだけ、Rewrite アイコンと選択時の Rewrite が出る
- [x] Rewrite アイコンにホバーすると「Rewrite this response」が出る
- [x] 入力欄の Cancel で何も変わらずに閉じる
- [x] 指示が空なら、範囲は「この部分の説明を少し増やして、分かりやすくしてください。」、回答全体は「この回答の説明を少し増やして、分かりやすくしてください。」で書き直す
- [x] 書き直しの依頼は、会話と同じモデルの、フォークしたセッションに送る。出力は構造化出力で書き直した全文の欄だけを受け取り、フォークは捨てる
- [x] 会話にメッセージが増えず、元の回答がその場で置き換わる。再起動後や別の端末でも書き直した文で表示される
- [x] 範囲の Rewrite で、範囲の外は1文字も変わらない（変わった出力を受け取ったら範囲の外を元の文に戻す）
- [x] 書き直し中は回答に Rewriting… が出て、送信できない
- [x] JSONL で対象の回答の文章だけが変わり、ツール実行の記録は変わらない。次のターンは書き直した記録から resume する
- [x] サイドチャットでも同じように使える
- [x] 書き直しの処理は新しいモジュールにまとめ、上流のモジュールへの変更は `フォーク:` コメント付きの数行の呼び出しにとどめる
- [x] e2eシナリオ（回答全体、範囲、既定の指示、サイドチャット、Rewrite が出ない条件）と、Claude の差し替えのテスト（JSONL の見本）が通る

## Comments

- 統合ブランチ `feat/assistant-response-rewrite` に実装・コードレビュー修正を統合済み（`5814fd92d3`, `66b7521191`）。
- `apps/server/src/fork/` の単体・統合テスト、`apps/web/src/reactCompilerCoverage.test.ts`、各パッケージの typecheck、`vp run scenarios --target web scenarios/fork-rewrite-response.e2e.ts` のパスを確認済み。
