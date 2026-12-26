# 契約チェック（contract-check）

契約書・保険の書類を撮ると、AI（Claude）が **要点**・**損になりそうな条件（要注意／確認／参考）**・**担当者に聞くことリスト** をまとめるアプリ。結果をもとにAIに追加で質問もできる。

- 画面：GitHub Pages（`index.html` / `app.js`）
- データ：Supabase「quruquruyuki's Project」のテーブル `cc_checks`（本人の記録だけ読める）
- AI：Edge Function `contract-check`（`supabase/functions/`）。APIキーは Supabase のシークレット `ANTHROPIC_API_KEY`、使えるのは `ALLOWED_EMAIL` と `FAMILY_EMAILS`（家族、カンマ区切り）のアカウントだけ。記録は人ごとに分かれる
- モデル：共通設定 `app_settings` の `contract-check/analyze_model`・`ask_model`（未設定なら claude-sonnet-5-5）

## プライバシー
- 写真・PDFは読み取りにだけ使い、保存しない
- 保存するのはチェック結果と、氏名・住所・番号などを「●●」で伏せた書類の文字（追加質問用）

AIによる見落とし防止のチェックで、法律上の判断や助言ではありません。

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
