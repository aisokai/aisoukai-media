// kinds.mjs — GMB投稿種別の固定表（第1段階）。
// 自動送信の対象になり得るのは blog_summary と monthly_notice だけ。
// それ以外（update / oral_care_tip / emergency_notice / schedule_change / campaign / 返信 / 削除）は
// 自動送信の対象外。Human明示実行でも送信前の共通検証（guard）は必ず通る。

export const GMB_POST_KINDS = Object.freeze({
  blog_summary: Object.freeze({ jobType: 'gmb_blog_summary', autoEligible: true, flag: 'gmb_post_auto_blog_summary' }),
  monthly_notice: Object.freeze({ jobType: 'gmb_monthly_notice', autoEligible: true, flag: 'gmb_post_auto_monthly_notice' }),
  update: Object.freeze({ jobType: 'gmb_update', autoEligible: false, flag: null }),
  oral_care_tip: Object.freeze({ jobType: 'gmb_update', autoEligible: false, flag: null }),
  emergency_notice: Object.freeze({ jobType: 'gmb_emergency_notice', autoEligible: false, flag: null }),
  schedule_change: Object.freeze({ jobType: 'gmb_emergency_notice', autoEligible: false, flag: null }),
  campaign: Object.freeze({ jobType: 'gmb_campaign', autoEligible: false, flag: null }),
})

// job.type から一意に決まる種別（gmb_update は複数種別が共有するため下書きのpost_kindを優先する）
const KIND_BY_JOB_TYPE = Object.freeze({
  gmb_blog_summary: 'blog_summary',
  gmb_monthly_notice: 'monthly_notice',
  gmb_update: 'update',
  gmb_emergency_notice: 'emergency_notice',
  temporary_closure_notice: 'emergency_notice',
  schedule_change_notice: 'schedule_change',
  gmb_campaign: 'campaign',
})

export const AUTO_ELIGIBLE_JOB_TYPES = Object.freeze(
  Object.values(GMB_POST_KINDS).filter((k) => k.autoEligible).map((k) => k.jobType),
)

export function resolvePostKind({ jobType, draftKind = null }) {
  if (draftKind) {
    if (!(draftKind in GMB_POST_KINDS)) return null
    // 下書きのpost_kindがjob.typeと矛盾する場合は無効（種別すり替え防止）
    if (GMB_POST_KINDS[draftKind].jobType !== jobType
      && !(jobType === 'temporary_closure_notice' || jobType === 'schedule_change_notice')) return null
    return draftKind
  }
  return KIND_BY_JOB_TYPE[jobType] ?? null
}

export function isAutoEligibleJobType(jobType) {
  return AUTO_ELIGIBLE_JOB_TYPES.includes(jobType)
}

// 自動投稿の対象外とする内容（キャンペーン・患者特定・クレーム・個別相談）の保守的な検知。
// 検知 = 自動送信ブロック（先生へエスカレーション）。誤検知は安全側。
export const ESCALATION_PATTERNS = Object.freeze([
  /キャンペーン|割引|特典|クーポン|モニター募集|先着/,
  /クレーム|苦情|お詫び|謝罪|返金/,
  /患者様?[「『（(]|さん[がのは]|様[がのは]|症例|個別(の)?相談|ご相談内容/,
])

export function detectEscalationContent(text) {
  if (typeof text !== 'string') return []
  return ESCALATION_PATTERNS.filter((re) => re.test(text)).map((re) => re.source)
}
