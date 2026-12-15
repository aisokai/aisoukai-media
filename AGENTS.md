<!-- BEGIN:repository-policy -->
# Canonical repository policy（要約）

## Policy record

- Policy version: `aisoukai-media-tiered-blog-sns-2026-11-06`
- Gate profile: `STANDARD_NON_STOP`
- Answer date: `2026-08-18`
- Evidence reference: `teacher_message_2026_08_18_yes_gui_and_aisoukai_standard_non_stop_policy`
- Teacher data handling declaration: `NO_SENSITIVE_DATA`
- Declaration scope: DMP code, configuration, documentation, and tests only; no real data, secrets, credentials, patient data, or private-message bodies.

## Declared boundary

- Allowed reversible work: local edits, validation, tests, lint, builds, browser verification, bounded repairs, targeted local commits after the seven completion gates. Reviewed non-force push / preview or production deploy only when separately declared by a v3 task contract.
- Prohibited at all times: reading or writing secrets, credentials, tokens, production environment values, patient data, or private-message text; `THIRD_PARTY_HUMAN_DATA_TRANSFER`; external AI API use (except Teacher-explicitly-approved blog/SNS operations); payment or contractual actions; destructive or irreversible operations; cron, auto-dispatch, send-keys, and live execution. These standing prohibitions cannot be unlocked by any old authorization or Human Gate approval.

## v3 execution

- Active protocol: `manager_worker_reviewer_v3`, `execution_container: "visible_task"`.
- Every intake records one Teacher-first data declaration, bounded non-overlapping worker ownership, operation risk, standing authorization, and the seven completion gates. Independent review must clear correctness and safety before completion.

全文: `docs/policy-amendments/canonical-repository-policy.md`
<!-- END:repository-policy -->

<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

<!-- BEGIN:aisoukai-media-rules -->
# aisoukai-media 共通ルール

この repo の作業では、以下を前提にする。

## 基本方針

- この repo は医療法人藍想会の公開メディア運用 repo
- 医療広告ガイドラインを重視する
- agentが扱う記事はローカル下書きとHuman review準備までとし、agentによる公開・外部送信は行わない
- 管理画面は裏方用であり、UI polish より安全性と運用性を優先する

## 絶対禁止

- 未審査記事の自動公開禁止
- AI 自動 approve 禁止
- `reviewed:false` かつ `auto_approved:false` の公開禁止
- Telegram からの approve / publish 禁止
- publish API の実装禁止
- approve API は原則禁止。ただし `/admin/pending-review` の認証済み Human 操作に限り、reviewed/frontmatter と review log を更新する管理画面アクションを許可する
- cron、自動公開、外部通知、外部AI API利用は禁止する
- `git push` はv3 task contractが `reviewed_non_force_push` を明示し、canonical policy・authorization・review・7 gatesの全条件を満たす場合だけ対象になり得る。現在のローカル下書き作業から暗黙に継承しない

## Retired Auto Publish Policy（詳細は docs へ）

旧 `Auto Publish Policy` は履歴参照専用で、実行・承認・公開の権限を与えない。全文: `docs/policy-amendments/auto-publish-policy-history.md`

## 既存公開状態の互換条件

- `reviewed:true` または `auto_approved:true` のみ公開対象
- 既存 `auto_approved:true` は履歴状態として扱い、agentの公開権限にはしない
- `rejected` 記事は通常 `pending` に混ぜない
- `future date` / `future publish_at` 記事は、承認済みでも公開対象から除外する
- `sitemap` / `category` / `blog` 一覧 / `blog` 詳細 / `metadata` はすべて同じ公開条件に従う
- `admin` 配下は `noindex`

## review 運用

- approve / reject は認証済み `/admin/pending-review` の Human 操作、または Human が明示実行する CLI コマンドで行う
- `scripts/auto-review-post.mjs` が残る場合もローカル診断専用とし、自動 approve・publish・外部送信を行わない
- 管理画面は publish しない。reviewed/frontmatter と review history の更新のみ許可する
- review history は append-only
- 誰が・いつ・何を approve / reject したかを残す

## Telegram

- 旧Telegram通知は履歴上の運用記録であり、agentは送信しない
- ローカルに表示するreview digestから approve / publish しない
- 件数が多い場合の要約もローカルreview準備に限定する

## 作業完了時の報告

必ず以下を報告する。

- 変更ファイル
- 実行した検証コマンド
- build結果
- commit hash
- `git status --short --branch`

## Next.js 補足

- この version は breaking changes が前提になることがある。API / conventions / file structure は学習済み知識と異なる可能性があるため、実装前に関連ガイドを確認すること
- deprecated notice を優先して確認すること

<!-- END:aisoukai-media-rules -->

## ブログ記事公開ランク（3段階判定）

詳細な運用と署名証拠の要件は `docs/policy-amendments/blog-three-levels-20260914.md` を参照。
Policy version: `aisoukai-media-tiered-blog-2026-09-14`。

- **軽微**: 先生承認済み記事の誤字・書式・リンク修正（医療的意味が変わらないもの）。元承認版・差分・validation・独立レビューを確認した同一内容 hash のみ自動公開可。
- **通常**: 先生が採用したネタと承認済み編集方針に沿う新規記事。本文・画像・重複・医療表現・validation の独立レビューをすべて通過した同一内容 hash のみ自動公開可。個々のネタ採用は認証済み採用操作に基づく署名証拠を必須とする。
- **重要**: 新たな治療方針・効果・安全性・費用に関する説明変更は先生の個別承認を要する。曖昧・レビュー不備・画像権利不明・重複・内容変更があれば下書きに残す。

<!-- BEGIN:sns-mutual-review-20261106 -->
## SNS AI相互監視（要約、2026-11-06）

Policy version: `aisoukai-media-tiered-blog-sns-2026-11-06`。
詳細全文: `docs/policy-amendments/sns-mutual-review-20261106.md`（関係する作業では必ず読むこと）

- **対象チャンネル**: Instagram / Facebook / X / Threads（医療法人藍想会の公式アカウントのみ）。各チャンネルの自動運用は `config/media-gate.json` の該当 flags が先生の操作で ON の場合にのみ有効。他法人（CLP・GMS）は対象外。
- **相互監視**: 生成と投稿レビューは別の実行 identity が担う。生成=Claude 系統、レビュー=ChatGPT 系統（Muse が生成した場合も同様）、投稿実行=Muse。レビュー証拠は hash・作成 identity・レビュー identity・チェック結果・policy version に結び付けて append-only で記録。hash 不一致のコンテンツは投稿しない。
- **エスカレーション**: 以下は自動運用対象外とし、投稿前に先生へエスカレーション: 患者が特定され得る内容、個別の症状・治療相談、クレーム・苦情、判断が割れたもの。
- **Google 口コミ返信**: human gate 維持。取得・監視・返信案の下書き生成は可。送信は先生承認後、`gmb-apply` の Human 明示実行経路のみ。`gmb_reply_auto` を ON にしても自動返信は行われない。
- **flags 管理**: 変更権限は先生のみ。AI は変更不可。先生は flags を OFF に戻すことでいつでも自動運用を停止できる。
- 患者情報そのものの読み書き、secrets / credentials / tokens の取得・表示・保存の禁止は維持する。
<!-- END:sns-mutual-review-20261106 -->

<!-- BEGIN:case-blog-intake-20261125 -->
## 症例ブログ取り込み（要約、2026-11-25）

Policy version: `aisoukai-media-tiered-blog-sns-2026-11-06`（変更なし）。
詳細全文: `docs/policy-amendments/case-blog-intake-20261125.md`（関係する作業では必ず読むこと）

- **対象操作**: @mfdc.cases 公開済み症例を aisoukai-media ブログ記事として手動取り込み。未承認ドラフト（draft:true / reviewed:false / auto_approved:false）の記事ファイルと写真の配置、validation、対象ファイルだけの commit、non-force push のみ。
- **写真**: 患者同意取得済み・匿名化済みの作業版のみ（EXIF 除去済み、氏名・顔など個人識別情報なし）。症例ごとに同意と匿名化を取り込み前に必ず確認する。確認できない症例は取り込まない。
- **承認**: approve / reject / 公開は先生本人の操作のみ。
- **公開リポジトリ例外（2026-11-28）**: 匿名化済み作業版写真の `public/images/cases/` への配置と Git 履歴残存は許可。force push・履歴改変は別途先生の明示決定が必要。
- データ宣言追加: 本節の対象操作に限り、同意取得済み・匿名化済みの症例写真と症例記事（未承認ドラフト）をスコープに追加。
<!-- END:case-blog-intake-20261125 -->

<!-- BEGIN:gmb-limited-exception-20261215 -->
## GMB限定例外（要約、2026-12-15）

Policy version: `aisoukai-media-tiered-blog-sns-2026-11-06`（変更なし）。
詳細全文: `docs/policy-amendments/gmb-limited-exception-20261215.md`（GMB に関係する作業では必ず読むこと）

- **対象**: 三谷ファミリー歯科クリニックの公式GMB拠点のみ。自動投稿は `blog_summary` と `monthly_notice` のみ（種別別フラグ。先生のみがON/OFF）。許可ホストは `aisoukai-media.vercel.app` のみ。
- **許可する実操作**: 先生本人の統合とGoogle側確認の後に限り、限定読取（接続・拠点一致・既存投稿確認）、承認済み初回お知らせ1件（2026-12-21まで）、読み戻し。初回成功後の自動化と定期実行は先生の有効化後のみ。
- **対象外のまま**: 口コミ返信（human gate 維持）、キャンペーン、患者特定可能内容、クレーム、個別相談、臨時休診・緊急告知の無人投稿、画像付き・イベント・オファー・定期投稿、自動削除・修正、外部通知。
- **解錠しないもの**: 秘密情報・患者情報・私信の読み書き、THIRD_PARTY_HUMAN_DATA_TRANSFER、外部AI API、破壊的操作、決済。旧 `one_shot_manual_gmb_public_read_only_retrieval` は復活しない。フラグ・launchd・cron の変更は先生のみ。
<!-- END:gmb-limited-exception-20261215 -->

---

## Policy Amendments 索引

以下のファイルは **正本の一部** である。関係する作業では必ず該当ファイルを読むこと。

| 日付 | 名称 | policy version | ファイル | どんな作業で読むか |
|---|---|---|---|---|
| 2026-08-24 | MWF 未審査下書き同期の退役記録 | — | `docs/policy-amendments/mwf-unreviewed-draft-retirement-20260824.md` | MWF・下書き同期関連の作業時 |
| 2026-08-18 | Canonical Repository Policy（全文） | aisoukai-media-tiered-blog-sns-2026-11-06 | `docs/policy-amendments/canonical-repository-policy.md` | policy 判定・gate profile 確認時 |
| — | Retired Auto Publish Policy（詳細） | — | `docs/policy-amendments/auto-publish-policy-history.md` | 旧 auto_approved 判定・履歴データ確認時 |
| 2026-09-14 | ブログ限定の再許可 | aisoukai-media-tiered-blog-2026-09-14 | `docs/policy-amendments/blog-scoped-restoration-20260914.md` | ブログ MWF 生成・Telegram 通知関連の作業時 |
| 2026-09-14 | ブログ3段階運用（全文） | aisoukai-media-tiered-blog-2026-09-14 | `docs/policy-amendments/blog-three-levels-20260914.md` | 公開判定・自動公開 hash 署名関連の作業時 |
| 2026-09-14 | Server authority amendment | aisoukai-media-tiered-blog-2026-09-14 | `docs/policy-amendments/server-authority-amendment-20260914.md` | 承認署名・CAS 操作・Mac runner の権限確認時 |
| 2026-09-19 | Storage optimization rollout | aisoukai-media-tiered-blog-2026-09-14 | `docs/policy-amendments/storage-optimization-rollout-20260919.md` | ストレージ最適化・MWF デプロイ関連の作業時 |
| 2026-10-07 | 画像生成の改定 | aisoukai-media-tiered-blog-2026-09-14 | `docs/policy-amendments/image-generation-amendment-20261007.md` | ブログ画像生成・OpenAI 画像 API 使用時 |
| 2026-11-06 | SNS AI相互監視（全文） | aisoukai-media-tiered-blog-sns-2026-11-06 | `docs/policy-amendments/sns-mutual-review-20261106.md` | SNS 投稿・GMB 口コミ返信・media-gate.json 設定時 |
| 2026-11-25 | 症例ブログ取り込み（全文） | aisoukai-media-tiered-blog-sns-2026-11-06 | `docs/policy-amendments/case-blog-intake-20261125.md` | 症例写真・症例記事の取り込み・push 時 |
| 2026-12-15 | GMB限定例外 | aisoukai-media-tiered-blog-sns-2026-11-06 | `docs/policy-amendments/gmb-limited-exception-20261215.md` | GMB 投稿・読み戻し・実行契約・gmb-safety 設定時 |
