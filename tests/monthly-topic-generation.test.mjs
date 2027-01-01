import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { normalizeTopicTitle, selectFreshTopics, validateCandidateMonth } from '../scripts/lib/monthly-topic-generation.mjs'
import { generateMonthlyCandidates, TOPIC_BANK } from '../scripts/generate-monthly-topic-candidates.mjs'
import { TOPIC_CSV_COLUMNS } from '../src/lib/selectedTopicAdoptions.mjs'

const monthPath = (root, month) => join(root, 'data/monthly-topic-candidates', month + '.json')
const csvPath = root => join(root, 'data/article-topics.sample.csv')
const header = TOPIC_CSV_COLUMNS.join(',') + '\n'
function freshRoot(csv = header) {
  const root = mkdtempSync(join(tmpdir(), 'monthly-synthetic-'))
  mkdirSync(join(root, 'data/monthly-topic-candidates'), { recursive: true })
  mkdirSync(join(root, 'content/posts'), { recursive: true })
  if (csv !== null) writeFileSync(csvPath(root), csv)
  return root
}
const generate = (root, month = '2027-02', options = {}) => generateMonthlyCandidates({ root, month, yes: true, log: () => {}, ...options })
const writeMonth = (root, month, topics) => writeFileSync(monthPath(root, month), JSON.stringify({ month, topics, candidateCount: topics.length }))
const readTopics = (root, month) => JSON.parse(readFileSync(monthPath(root, month))).topics
const bank = title => ['その他', title, 'key ' + title, 'intent ' + title, 'low']

// 213c9fa's entire retired bank, as title-only history in a synthetic checkout.
const retired = [
  '定期検診は何か月ごとが目安？通院間隔の考え方',
  '冷たいものがしみるのは虫歯？受診が必要なサイン',
  '歯ぐきから血が出るときに確認したいポイント',
  '子どもの仕上げ磨きはいつまで必要？年齢ごとの目安',
  '根管治療後の違和感はいつまで？注意したい症状',
  '親知らずが腫れたときはどうする？受診を急ぐ目安',
  'インプラント相談前に確認したい検査と通院の流れ',
  '歯医者が苦手な人が受診前にできる準備',
  '歯石は自分で取れる？歯科で取るべき理由',
  '詰め物が取れたらどうする？受診までの注意点',
  '口臭が続くときは歯周病のサイン？確認したいこと',
  'フッ素塗布は何歳から？子どもの予防ケアの基本',
  '根管治療は何回かかる？通院回数の目安',
  '親知らずは抜くべき？相談の目安と判断材料',
  'インプラントのメンテナンスはどれくらい必要？',
  '急な歯の痛みで予約するときに伝えるとよいこと',
  '歯ブラシだけで足りる？デンタルフロスの使いどころ',
  '初期虫歯はどう見分ける？白い斑点やしみる症状',
  '歯ぐきが下がった気がするときに考えられる原因',
  '乳歯の虫歯は放置してもいい？受診が必要な理由',
  '根管治療中の仮詰めが取れたときの注意点',
  '親知らず抜歯後の腫れはいつまで？過ごし方の注意点',
  'インプラントと入れ歯の違いは？相談前の整理',
  'セカンドオピニオンを相談したいときの準備',
]

test('every maintained row has a stateless question pattern, valid fields and no conflict with any other row', () => {
  const categories = ['予防歯科', '虫歯治療', '歯周病治療', '小児歯科', '根管治療', '親知らず', 'インプラント', 'その他']
  for (const [category, title, keyword, intent, risk, pattern] of TOPIC_BANK) {
    assert.ok(categories.includes(category))
    assert.ok(['low', 'medium', 'high'].includes(risk))
    assert.ok([title, keyword, intent].every(value => typeof value === 'string' && value.trim()))
    assert.ok(pattern instanceof RegExp && !pattern.global && !pattern.sticky)
    assert.match(normalizeTopicTitle(title), pattern)
  }
  assert.equal(selectFreshTopics(TOPIC_BANK).availableBefore, TOPIC_BANK.length)
})

test('NFKC matches titles across sources and the batch; protected title, keyword and intent are ineligible', () => {
  const result = selectFreshTopics([
    bank('ＡＢＣ？！'), bank('Article'), bank('Fresh'), bank('Ｆｒｅｓｈ'), bank('患者ID 123'),
    ['その他', 'B', '患者ＩＤ', 'test', 'low'], ['その他', 'C', 'clean', 'カルテ番号', 'low'],
  ], { historyTitles: ['a b c'], articleTitles: ['ARTICLE!'], limit: 5 })
  assert.deepEqual(result.topics.map(t => t[1]), ['Fresh'])
  assert.equal(result.shortage, 4)
})

test('invalid months fail and existing Human decisions remain byte-for-byte intact', () => {
  for (const month of ['2026-00', '2026-13', '0000-01', '2026-1', '../2026-01']) assert.throws(() => validateCandidateMonth(month))
  validateCandidateMonth('2026-12')
  const root = freshRoot()
  const existing = '{"month":"2026-11","topics":[{"status":"selected"},{"status":"rejected"}]}\n'
  writeFileSync(monthPath(root, '2026-11'), existing)
  assert.throws(() => generate(root, '2026-11'), /上書き/)
  assert.equal(readFileSync(monthPath(root, '2026-11'), 'utf8'), existing)
})

test('February after all 24 old titles: pending only, advance warning, 24 more independent themes in March', () => {
  const root = freshRoot()
  assert.equal(retired.length, 24)
  assert.equal(selectFreshTopics(retired.map(bank), { historyTitles: retired }).shortage, 24)
  writeMonth(root, '2026-07', retired.map((title, i) => ({ title, status: ['selected', 'hold', 'rejected', 'pending'][i % 4] })))
  writeMonth(root, '2027-01', [{ title: 'Synthetic other question', status: 'backup' }])
  const logs = []
  const feb = generate(root, '2027-02', { log: msg => logs.push(msg) })
  assert.equal(feb.saved, true)
  assert.equal(feb.availableBefore, TOPIC_BANK.length)
  assert.equal(feb.availableAfter, feb.availableBefore - 24)
  assert.ok(feb.availableAfter >= 24)
  if (feb.availableAfter < 48) assert.match(logs.join('\n'), /::warning::.*補充/)
  const before = readFileSync(monthPath(root, '2027-02'))
  assert.throws(() => generate(root), /上書き/)
  const mar = generate(root, '2027-03')
  assert.equal(mar.saved, true)
  assert.equal(mar.availableBefore, feb.availableAfter)
  assert.deepEqual(readFileSync(monthPath(root, '2027-02')), before)
  const topics = ['2027-02', '2027-03'].flatMap(month => readTopics(root, month))
  assert.equal(topics.length, 48)
  assert.equal(new Set(topics.map(t => t.searchIntent)).size, 48)
  assert.equal(new Set(topics.map(t => t.title)).size, 48)
  assert.ok(topics.every(t => t.status === 'pending' && !retired.includes(t.title)))
  assert.deepEqual(readdirSync(join(root, 'data')).sort(), ['article-topics.sample.csv', 'monthly-topic-candidates'])
  assert.deepEqual(readdirSync(join(root, 'content/posts')), [])
})

test('refill warning is based on filtered remaining stock, including while a full next batch remains', () => {
  const pool = Array.from({ length: 72 }, (_, i) => bank('synthetic ' + i))
  assert.equal(selectFreshTopics(pool).refillNeeded, false)
  for (const remaining of [47, 24, 23, 0]) {
    const result = selectFreshTopics(pool, { historyTitles: pool.slice(24 + remaining).map(row => row[1]) })
    assert.equal(result.availableAfter, remaining)
    assert.equal(result.refillNeeded, true)
  }
})

test('shortage never consumes a partial batch or reuses future history in a backfill', () => {
  for (const remaining of [0, 23]) {
    const root = freshRoot()
    writeMonth(root, '2027-03', TOPIC_BANK.slice(remaining).map((row, i) => ({ title: row[1], status: i % 2 ? 'hold' : 'rejected' })))
    const before = readFileSync(monthPath(root, '2027-03'))
    const logs = []
    const result = generate(root, '2027-02', { log: msg => logs.push(msg) })
    assert.equal(result.saved, false)
    assert.equal(result.shortage, 24 - remaining)
    assert.equal(result.availableBefore, remaining)
    assert.equal(result.availableAfter, remaining)
    assert.match(logs.join('\n'), /件不足/)
    assert.equal(existsSync(monthPath(root, '2027-02')), false)
    assert.deepEqual(readFileSync(monthPath(root, '2027-03')), before)
  }
})

test('past decisions, CSV, draft and archived metadata exclude paraphrases; opaque text is not propagated', () => {
  const csv = header + 'test,,,,分岐,別タイトル,,指しゃぶり,ラバーダムの用途,,,hold,,"quoted,note\ncontinued"\n' +
    'more,,,,訪問歯科の流れ,洗口液の種類,,別キーワード,別の疑問,,,rejected,,\n'
  const root = freshRoot(csv)
  writeMonth(root, '2026-06', [
    { title: '部分磨き用ブラシについて', status: 'rejected', reviewerNote: 'OPAQUE_SENTINEL' },
    { title: '別案', searchIntent: '歯の根元のむし歯を知りたい', status: 'hold' },
    { title: '別の案', targetKeyword: '歯周ポケット', status: 'backup' },
  ])
  const before = readFileSync(monthPath(root, '2026-06'))
  writeFileSync(join(root, 'content/posts/draft.md'), '---\ntitle: ＣＴ撮影の説明\nexcerpt: Synthetic\ncategory: その他\ndraft: true\n---\nBODY_SENTINEL 試適')
  writeFileSync(join(root, 'content/posts/archived.md'), '---\ntitle: 別の記事\nexcerpt: 隣接面のむし歯の調べ方\ncategory: その他\narchived: true\nprivate_field: OPAQUE_SENTINEL 試適\n---\nBODY_SENTINEL')
  const logs = []
  const result = generate(root, '2027-02', { log: msg => logs.push(msg) })
  assert.equal(result.availableBefore, TOPIC_BANK.length - 9)
  assert.deepEqual(readTopics(root, '2027-02').map(t => t.title), TOPIC_BANK.slice(9, 33).map(row => row[1]))
  assert.deepEqual(readFileSync(monthPath(root, '2026-06')), before)
  assert.equal(readFileSync(csvPath(root), 'utf8'), csv)
  assert.doesNotMatch(logs.join('\n') + readFileSync(monthPath(root, '2027-02')), /OPAQUE_SENTINEL|BODY_SENTINEL/)
})

test('identical central intents or keywords disqualify reworded titles within the bank and against prior metadata', () => {
  const first = ['その他', 'First', 'main key', 'central question', 'low']
  const second = ['その他', 'Second', 'other', 'Ｃｅｎｔｒａｌ question？', 'low']
  const third = ['その他', 'Third', 'MAIN-KEY', 'unrelated', 'low']
  assert.deepEqual(selectFreshTopics([first, second, third]).topics, [first])
  assert.deepEqual(selectFreshTopics([second, third], { comparisons: [first[2], first[3]] }).topics, [])
})

test('malformed or protected history, CSV and article inputs fail before creating output', () => {
  const valid = 'id,,,,topic,title,,key,intent,,,used,,'
  for (const csv of [null, '', 'wrong,header\n', header + 'short,row', header + valid + '"open', header + valid + '患者ID']) {
    const root = freshRoot(csv)
    assert.throws(() => generate(root))
    assert.equal(existsSync(monthPath(root, '2027-02')), false)
  }
  for (const topic of [{ title: 'Synthetic', contains_patient_data: true }, { title: null }]) {
    const root = freshRoot()
    writeMonth(root, '2026-10', [topic])
    assert.throws(() => generate(root), /candidate_history_unavailable/)
    assert.equal(existsSync(monthPath(root, '2027-02')), false)
  }
  const root = freshRoot()
  writeFileSync(join(root, 'content/posts/protected.md'), '---\ntitle: Synthetic\nexcerpt: Synthetic\ncategory: その他\nsensitive_data: true\n---\n')
  assert.throws(() => generate(root), /article_title_unavailable/)
  assert.equal(existsSync(monthPath(root, '2027-02')), false)
})

test('Action CLI --yes then validation works offline; dry run, rerun and depleted CLI never write candidates', () => {
  const root = freshRoot()
  const generator = 'scripts/generate-monthly-topic-candidates.mjs'
  const validator = 'scripts/validate-monthly-topic-candidates.mjs'
  for (const path of [generator, validator, 'scripts/csv-parser.mjs', 'scripts/lib/mwf-inventory.mjs',
    'scripts/lib/monthly-topic-generation.mjs', 'scripts/lib/monthly-topic-bank.mjs',
    'src/lib/tieredPublication.mjs', 'src/lib/selectedTopicAdoptions.mjs', 'src/lib/reviewContentFingerprint.mjs']) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    copyFileSync(path, join(root, path))
  }
  const cli = (script, ...args) => spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: 'utf8', env: { NODE_OPTIONS: '--permission --allow-fs-read=* --allow-fs-write=' + root },
  })
  const dry = cli(generator)
  assert.equal(dry.status, 0, dry.stderr)
  assert.deepEqual(readdirSync(join(root, 'data/monthly-topic-candidates')), [])
  const generated = cli(generator, '--yes')
  assert.equal(generated.status, 0, generated.stderr)
  const validation = cli(validator)
  assert.equal(validation.status, 0, validation.stderr)
  assert.match(validation.stdout, /24 件, selected 0\/12/)
  assert.equal(cli(generator, '--yes').status, 1)
  writeMonth(root, '2001-01', TOPIC_BANK.map(row => ({ title: row[1] })))
  const depleted = cli(generator, '--month', '2001-02', '--yes')
  assert.equal(depleted.status, 1)
  assert.match(depleted.stdout, /24件不足/)
  assert.equal(existsSync(monthPath(root, '2001-02')), false)
})
