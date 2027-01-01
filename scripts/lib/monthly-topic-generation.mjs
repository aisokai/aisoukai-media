import { isProtectedEditorialInput } from '../../src/lib/tieredPublication.mjs'

export const normalizeTopicTitle = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

export function validateCandidateMonth(month) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith('0000-')) throw Error('month は YYYY-MM（有効な月）で指定してください')
}

// Keep MWF's shared title normalization unchanged. Additional aliases and the
// curated per-question patterns are for the finite monthly bank only.
const questionKey = value => normalizeTopicTitle(value)
  .replace(/むし歯|う蝕|うしょく/g, '虫歯')
  .replace(/歯みがき|はみがき/g, '歯磨き')
  .replace(/かぶせ物/g, '被せ物')

export function selectFreshTopics(bank, { historyTitles = [], articleTitles = [], comparisons = [], limit = 24 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('candidate_limit_invalid')
  const fields = [...historyTitles, ...articleTitles, ...comparisons]
  if (fields.some(value => typeof value !== 'string' || !questionKey(value) || isProtectedEditorialInput({}, value.normalize('NFKC')))) {
    throw Error('comparison_metadata_invalid')
  }
  const known = new Set(fields.map(questionKey))
  const fresh = []
  const patterns = []
  for (const entry of bank) {
    const [, title, keyword, intent, , pattern] = entry
    const keys = [title, keyword, intent].map(questionKey)
    if (isProtectedEditorialInput(entry) || keys.some(key => !key || isProtectedEditorialInput({}, key))) continue
    if (pattern && (pattern.global || pattern.sticky || !pattern.test(keys[0]))) throw Error('candidate_pattern_invalid')
    if (keys.some(key => known.has(key) || patterns.some(re => re.test(key)))) continue
    if (pattern && [...known].some(field => pattern.test(field))) continue
    fresh.push(entry)
    keys.forEach(key => known.add(key))
    if (pattern) patterns.push(pattern)
  }

  const topics = fresh.slice(0, limit)
  const availableBefore = fresh.length
  const shortage = limit - topics.length
  // A partial batch is never consumed.
  const availableAfter = shortage ? availableBefore : availableBefore - limit
  const refillThreshold = 2 * limit
  return { topics, shortage, availableBefore, availableAfter, refillThreshold, refillNeeded: availableAfter < refillThreshold }
}
