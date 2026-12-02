<!-- BEGIN:blog-three-levels-20260914 -->
## ブログ3段階運用（先生の明示変更、2026-09-14）

Policy version: `aisoukai-media-tiered-blog-2026-09-14`。
根拠: `teacher_20260914_explicit_blog_three_levels_and_scoped_validator_execution_amendment`。
この節が、上記のこのブログ限定の「すべてHuman記事承認」「自動承認禁止」と矛盾する部分を置き換える。対象外の禁止は維持する。

- 軽微: 既に正確な内容版で先生承認済みの記事の誤字・書式・リンク修正で、医療的意味が変わらないもの。元承認版、差分、validation、独立レビューを確認した同一内容hashだけ自動公開可。
- 通常: 先生が新たに採用したネタと承認済み編集方針に沿う記事。本文・画像・重複・医療表現・validation の独立レビューをすべて通過した同一内容hashだけ自動公開可。今回、初期編集方針を承認した。個々のネタ採用は既存の認証済み採用操作に基づく署名証拠を必須とし、CSVのapproved等の自己申告だけでは足りない。
- 重要: 新たな治療方針、効果、安全性、費用に関する説明変更は先生の個別承認を要する。曖昧・レビュー不備・画像権利不明・重複・内容変更があれば下書きに残す。
- 生成とレビューは別の実際の実行identity。署名付きレビュー証拠は内容版・独立identity・採用証拠・policy versionに結び付ける。古いauto_approvedフラグを承認とみなさない。従来の有効な同一hashのHuman承認は保持する。
- 公開一覧・詳細・category・sitemap・metadata・CLIで同一公開判定を使う。rejected、archived、future dateを除外する。患者情報・私的メッセージ・対象外送信・破壊操作は禁止のまま。
- この実装phaseはローカルコードと架空データ検証のみ。実API・実env・記事実データ・push/deploy・ジョブ変更は実施しない。次段階の実運用は別途この範囲を表現できる検証済み契約に従う。
<!-- END:blog-three-levels-20260914 -->
