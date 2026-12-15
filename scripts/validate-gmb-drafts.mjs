#!/usr/bin/env node
// content/gmb-drafts/ の下書きJSONを検証する。外部通信なし。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { GMB_DRAFTS_DIR } from './generate-gmb-draft.mjs'
import { loadSafetyConfig } from './lib/gmb-safety/guard.mjs'
import { validateGmbDraft } from './lib/gmb-safety/draft-validate.mjs'

if (!existsSync(GMB_DRAFTS_DIR)) {
  console.log('✅ gmb drafts directory ready (0 件)')
  process.exit(0)
}

const safety = loadSafetyConfig()
const files = readdirSync(GMB_DRAFTS_DIR).filter((f) => f.endsWith('.json')).sort()
let hasErrors = false

for (const file of files) {
  const draft = JSON.parse(readFileSync(join(GMB_DRAFTS_DIR, file), 'utf8'))
  const errors = validateGmbDraft(draft, { safety })
  if (errors.length > 0) {
    hasErrors = true
    console.error(`❌ ${file}`)
    for (const error of errors) console.error(`   - ${error}`)
  }
}

if (hasErrors) process.exit(1)
console.log(`✅ All GMB drafts valid (${files.length} 件)`)
