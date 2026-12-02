<!-- BEGIN:sns-mutual-review-20261106 -->
## 先生によるSNS AI相互監視運用の明示変更（2026-11-06）

Policy version: `aisoukai-media-tiered-blog-sns-2026-11-06`。
根拠: `teacher_20261106_explicit_sns_ai_mutual_review_all_sns_and_gmb_reply_human_gate`。
この節は、上記の禁止規則のうち、以下の SNS 運用に限って先生が明示変更した範囲だけを置き換える。対象外の禁止（YouTube / LINE / Website、ブログの治理、publish API の実装禁止等）は維持する。

- 対象は本 repo が扱う SNS ドラフトと、医療法人藍想会の公式 SNS アカウントへの投稿のみとする。対象チャンネルは Instagram / Facebook / X / Threads とする。ただし各チャンネルの自動運用は、`config/media-gate.json` の該当 flags が先生の操作で ON にされ、かつ当該チャンネルのドラフト規格・検証が本節の運用に追随した範囲でのみ有効とする。他法人（CLP・GMS）のアカウントは本節の対象外とする。
- 人間の投稿前監視は廃止し、AI 相互監視による自動運用とする。生成とレビューは別の実際の実行 identity が担い、レビュー証拠は対象コンテンツ（本文・キャプション・メディアファイル）の hash、作成 identity、レビュー identity、チェック結果、policy version に結び付けて append-only で記録する。レビューを通過していないコンテンツ、投稿直前に再計算した hash が証拠と一致しないコンテンツは投稿しない。
- 運用初期値として、作成は Claude 系統、レビューは ChatGPT 系統とする。Muse が作成を担った場合も、レビューは ChatGPT 系統が行う。Muse は原則として投稿の実行と事後巡回を担い、自作自演のレビューで投稿まで進めない。
- 投稿の実行は Muse が担う。投稿結果（プラットフォーム、投稿 ID / URL、実行時刻、対象 hash）は監査ログに記録する。
- 以下のいずれかに当たる投稿は自動運用の対象外とし、投稿前に先生へエスカレーションする: 患者が特定され得る内容を含むもの、個別の症状・治療相談への対応、クレーム・苦情への対応、その他レビューで例外該当の判断が割れたもの。
- 投稿後は Muse がコメント・メンション・プラットフォーム通知を、投稿直後と1日1回巡回する。医療広告ガイドライン抵触の疑い、事実誤認、外部からの指摘等を検知した場合は、検知・対応・結果を監査ログに記録して先生へ報告する。
- 投稿の削除・キャプション修正の実行経路はブラウザ操作とする。Muse の判断で即時に削除できるのは、明らかな誤投稿または医療広告ガイドライン抵触の場合に限る。それ以外のものは削除せず、先生へ確認する。
- 通常投稿（sns_repurpose）と、お知らせ投稿（臨時休診・診療時間変更等の temporary_closure_notice / schedule_change_notice）は、`config/media-gate.json` 上で別の flags によって制御する。通常投稿用フラグの ON は、お知らせ投稿の自動化を意味しない。お知らせ用 flags は構造を先行整備するが初期値は OFF とし、当面は自動化しない。お知らせ投稿の自動化開始には、先生の別途明示決定と先生による flags 操作を要する。
- Google 口コミへの返信は本変更の自動運用の対象外とし、human gate を維持する。口コミの取得・監視・返信案の下書き生成は自動で行ってよいが、返信の送信は先生の承認後にのみ行う。承認提示と承認は Muse とのチャットで行い、実行は当面、承認済み queue item に対する `gmb-apply` の Human 明示実行経路に限る。gate_table の `review_reply.gmb` は `human_gate` に固定し、flag_bindings から review_reply 系の binding を除去する。`gmb_reply_auto` / `gmb_reply_auto_template` を ON にしても自動返信は行われない。
- 本変更は `config/media-gate.json` の該当 flags が先生の操作で ON にされた範囲でのみ効力を持つ。flags の変更権限は従来どおり先生のみとし、AI は変更しない。先生はいつでも flags を OFF に戻すことで自動運用を停止できる。
- 患者情報そのものの読み書き、secrets / credentials / tokens の取得・表示・保存の禁止は維持する。レビュー証拠・監査ログに対象コンテンツの hash と判定結果は記録してよいが、患者を特定し得る本文の引用は最小限とする。
<!-- END:sns-mutual-review-20261106 -->
