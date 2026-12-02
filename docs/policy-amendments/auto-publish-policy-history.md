## Retired Auto Publish Policy（aisoukai-media 共通ルール附属。移動元: AGENTS.md）

- 旧 `Auto Publish Policy` は履歴参照専用で、実行・承認・公開の権限を与えない
- `medical_risk`、legal/image checks、重複、build結果はローカルreview候補の判定にだけ利用する
- blocker、出典不足、画像ライセンス不明、重複、build失敗があればローカルのpending reviewに残す
- 旧 `auto_approved` 記録は既存データ互換の表示・検証に限り、新規の自動承認判断を生成しない
