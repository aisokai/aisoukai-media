<!-- BEGIN:mwf-unreviewed-draft-sync-policy -->
## MWF 未審査下書き同期の退役記録（2026-08-24）

旧 MWF 処理は、allowlist に一致する `draft:true`、`reviewed:false`、`auto_approved:false` の編集用artifactだけを GitHub `main` へ同期する設計だった。これは履歴説明であり、cron、agent dispatch、push、通知、approve、publish を許可または起動する現行ポリシーではない。

現行のagent作業はローカル下書き生成・validation・Human review準備までに限定する。GitHub同期は別途v3 task contractが `reviewed_non_force_push` を明示し全条件を満たす場合だけ検討できるが、第三者への通知・コンテンツ送信、approve、publish、cron、auto-dispatch、send-keys、live executionはTeacher standing directiveにより禁止する。
<!-- END:mwf-unreviewed-draft-sync-policy -->
