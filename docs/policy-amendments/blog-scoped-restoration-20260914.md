<!-- BEGIN:blog-mwf-20260914 -->
## 先生によるブログ限定の再許可（2026-09-14）

根拠: `canonical_policy_and_teacher_20260914_approved_blog_scoped_restoration`。この節は上の退役記録・禁止規則のうち、以下のブログ運用に限って先生が明示変更した範囲だけを置き換える。

- 対象は aisoukai-media ブログのみ。月水金 08:30 JST の予定下書き生成、記事生成用の既存外部 AI サービス、先生への既存 Telegram レビュー依頼を許可する。他媒体・他宛先・agent dispatch の許可ではない。
- 非機密の対象ネタから未審査下書きを永続保存し、隔離された Git 領域から対象記事だけを通常同期する。開発 checkout の dirty/ahead/behind は同期基準にしない。対象記事の競合はその記事だけを保留し、main 更新競合は最新 main から bounded retry する。
- 通知は本番の認証済み admin ソースが同一記事・同一内容版をレビュー可能と確認してから行う。push 成功・HTTP 200・ログイン画面だけでは反映確認にならない。
- `draft:true`、`reviewed:false`、`auto_approved:false` を維持する。自動承認・未審査公開・Telegram 経由の approve/publish は引き続き禁止。
- 既存認証機構を用い、認証情報そのものの取得・表示・保存は行わない。患者情報・私的メッセージ・secrets/credentials/tokens の agent による読み書き禁止は維持する。破壊・削除・支払・契約・対象外の第三者送信は禁止のまま。
- 今回の実装契約は隔離 checkout のコードと架空データ検証のみ。push/deploy/live_execution は false。実行 checkout・既存ジョブは変更しない。導入・実運用確認はこのローカル検証の完了と区別する。
<!-- END:blog-mwf-20260914 -->
