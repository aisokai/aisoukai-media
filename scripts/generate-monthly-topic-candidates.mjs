#!/usr/bin/env node
// 月次ネタ候補を24件生成する。記事本文は生成しない。
import { existsSync, readdirSync, readFileSync, writeFileSync, openSync, readSync, closeSync, lstatSync, constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCsvRows } from './csv-parser.mjs'
import { TOPIC_CSV_COLUMNS } from '../src/lib/selectedTopicAdoptions.mjs'
import { TOPIC_BANK } from './lib/monthly-topic-bank.mjs'
import {extractEditorialMetadata} from './lib/mwf-inventory.mjs'
import {normalizeTopicTitle,selectFreshTopics,validateCandidateMonth} from './lib/monthly-topic-generation.mjs'
import {isProtectedEditorialInput} from '../src/lib/tieredPublication.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const candidateCount = 24
const targetPostCount = 12

const CATEGORIES = [
  '予防歯科',
  '虫歯治療',
  '歯周病治療',
  '小児歯科',
  '根管治療',
  '親知らず',
  'インプラント',
  'その他',
]

export { TOPIC_BANK }

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2).replace(/-/g, '_')
      const next = argv[i + 1]
      args[key] = next && !next.startsWith('--') ? argv[++i] : true
    }
  }
  return args
}

function nextMonth(today = new Date()) {
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)).toISOString().slice(0, 7)
}

function mondayWednesdayFridayDates(month) {
  const dates = []
  const start = new Date(`${month}-01T00:00:00Z`)
  for (let day = 1; day <= 31; day++) {
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), day))
    if (date.getUTCMonth() !== start.getUTCMonth()) break
    if ([1, 3, 5].includes(date.getUTCDay())) dates.push(date.toISOString().slice(0, 10))
  }
  return dates
}

// Read frontmatter only: article bodies are not needed for title comparison.
function articleMetadata(postsDir) {
  return readdirSync(postsDir).filter(name=>name.endsWith('.md')).map(name=>{
    const path=join(postsDir,name)
    if(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink())throw Error('article_metadata_unavailable')
    const fd=openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW),byte=Buffer.alloc(1),bytes=[]
    let lineStart=0,delimiters=0
    try {
      while(bytes.length<65536&&readSync(fd,byte,0,1,null)){
        bytes.push(byte[0])
        if(byte[0]===10){
          const line=Buffer.from(bytes.slice(lineStart,bytes.length-1))
          if(line.equals(Buffer.from('---'))||line.equals(Buffer.from('---\r')))delimiters++
          else if(delimiters===0)throw Error('article_metadata_unavailable')
          lineStart=bytes.length
          if(delimiters===2)break
        }
      }
    } finally {closeSync(fd)}
    if(delimiters!==2)throw Error('article_metadata_unavailable')
    const metadata=extractEditorialMetadata(Buffer.from(bytes))
    if(!metadata)throw Error('article_title_unavailable')
    return { title: metadata.title, excerpt: metadata.excerpt }
  })
}

function comparisonText(path) {
  if (!lstatSync(path).isFile()) throw Error('comparison_file_invalid')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))
  } finally {
    closeSync(fd)
  }
}

function historyFields(outDir) {
  // Include later files too when backfilling an earlier month.
  return readdirSync(outDir).filter(name => name.endsWith('.json')).flatMap(name => {
    if (!/^\d{4}-(0[1-9]|1[0-2])\.json$/.test(name)) throw Error('candidate_history_unavailable')
    let file
    try {
      file = JSON.parse(comparisonText(join(outDir, name)))
    } catch {
      throw Error('candidate_history_unavailable')
    }
    if (file?.month !== name.slice(0, 7) || !Array.isArray(file.topics) || !file.topics.length ||
        (file.candidateCount !== undefined && file.candidateCount !== file.topics.length) || isProtectedEditorialInput(file)) {
      throw Error('candidate_history_unavailable')
    }
    return file.topics.flatMap(topic => {
      if (isProtectedEditorialInput(topic) || typeof topic?.title !== 'string' || !topic.title.trim()) throw Error('candidate_history_unavailable')
      return [topic.title, topic.targetKeyword, topic.searchIntent, topic.patientConcern].filter(value => value !== undefined)
    })
  })
}

function csvFields(path) {
  const text = comparisonText(path).trim()
  // parseCsvRows tolerates broken quotes. Verify cell boundaries first to avoid
  // silently swallowing subsequent lines (including in the last notes column).
  const cell = /(?:"(?:[^"]|"")*"|[^",\r\n]*)(?:,|\r\n?|\n|$)/y
  while (cell.lastIndex < text.length) {
    if (!cell.test(text)) throw Error('topic_csv_unavailable')
  }
  const [header, ...rows] = parseCsvRows(text)
  if (header?.length !== TOPIC_CSV_COLUMNS.length || header.some((name, i) => name !== TOPIC_CSV_COLUMNS[i])) throw Error('topic_csv_unavailable')
  return rows.flatMap(cells => {
    if (cells.length !== header.length) throw Error('topic_csv_unavailable')
    const row = Object.fromEntries(header.map((name, i) => [name, cells[i]]))
    if (isProtectedEditorialInput(row)) throw Error('topic_csv_unavailable')
    return [row.title_candidate, row.topic, row.target_keyword, row.patient_intent]
  })
}

function duplicateRisk(title, titles) {
  const tokens = title.split(/[、。・\s]+/).filter((token) => token.length >= 2)
  if (titles.some((existing) => normalizeTopicTitle(existing) === normalizeTopicTitle(title))) return 'high'
  if (titles.some((existing) => tokens.some((token) => existing.includes(token)))) return 'medium'
  return 'low'
}

function buildFile(month, bank, titles) {
  const dates = mondayWednesdayFridayDates(month)
  const topics = bank.map(([category, title, keyword, intent, risk], index) => ({
    id: `${month}-topic-${String(index + 1).padStart(3, '0')}`,
    title,
    category: CATEGORIES.includes(category) ? category : 'その他',
    targetReader: '三谷ファミリー歯科クリニックの受診を検討している患者さん',
    searchIntent: intent,
    patientConcern: intent,
    recommendedReason: `${category}で「${intent}」という疑問を扱う編集案です。`,
    targetKeyword: keyword,
    sourceType: 'seo',
    medicalRisk: risk,
    duplicateRisk: duplicateRisk(title, titles),
    priority: index < targetPostCount ? 'high' : 'medium',
    recommendedPublishDate: dates[index % dates.length],
    status: 'pending',
  }))

  return {
    month,
    generatedAt: new Date().toISOString(),
    targetPostCount,
    candidateCount,
    cadence: 'MWF',
    notes: '週3回投稿のため、24件候補から12件を今月採用する。',
    topics,
  }
}

export function generateMonthlyCandidates({ root = ROOT, month = nextMonth(), yes = false, log = console.log } = {}) {
  validateCandidateMonth(month)
  const data = join(root, 'data')
  const outDir = join(data, 'monthly-topic-candidates')
  const outPath = join(outDir, `${month}.json`)
  const content = join(root, 'content')
  const postsDir = join(content, 'posts')
  for (const dir of [data, outDir]) {
    if (!lstatSync(dir).isDirectory()) throw Error('comparison_directory_invalid')
  }
  if (existsSync(outPath)) throw Error('既存の月次候補があります。判断済みの状態を守るため上書きしません。')
  if (!lstatSync(content).isDirectory() || !lstatSync(postsDir).isDirectory()) throw Error('article_metadata_unavailable')

  const history = historyFields(outDir)
  const csv = csvFields(join(data, 'article-topics.sample.csv'))
  const articles = articleMetadata(postsDir)
  const titles = articles.map(article => article.title)
  const selection = selectFreshTopics(TOPIC_BANK, {
    comparisons: [...history, ...csv, ...articles.flatMap(({ title, excerpt }) => [title, excerpt])],
    limit: candidateCount,
  })
  const { topics, shortage, availableBefore, availableAfter, refillThreshold, refillNeeded } = selection
  const result = { saved: false, shortage, candidateCount: topics.length, availableBefore, availableAfter, refillNeeded }
  log(`月次ネタ候補: ${month}`)
  log(`新しい候補: ${topics.length}件 / 必要候補: ${candidateCount}件`)
  log(`候補バンク: 選択前 ${availableBefore}件 / 選択後の見込み ${availableAfter}件`)
  if (refillNeeded) {
    log(`::warning::候補バンクの補充が必要です。残り${availableAfter}件（警告基準${refillThreshold}件未満）。次の月次実行前に新しい中心質問を追加してください。`)
  }
  if (shortage) {
    log(`候補が${shortage}件不足しています。過去の候補や記事を再利用せず、保存を見送りました。`)
    return result
  }
  if (!yes) {
    log('DRY-RUNです。保存するには --yes を付けてください。')
    return result
  }
  const file = buildFile(month, topics, titles)
  writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  log('月次ネタ候補を保存しました')
  return { ...result, saved: true }
}
function main(){
  const args=parseArgs(process.argv.slice(2))
  try{const result=generateMonthlyCandidates({month:String(args.month??nextMonth()).trim(),yes:args.yes===true});if(result.shortage)process.exitCode=1}
  catch{console.error('月次候補を保存できません。対象月・既存ファイル・候補履歴・記事メタデータ・CSVを確認してください。既存ファイルは上書きしません。');process.exitCode=1}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main()
