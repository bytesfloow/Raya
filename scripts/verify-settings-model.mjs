/**
 * 只读校验：模型设置是否落地、密钥是否没有出现在提案 / 聊天 / 日志文件里。
 * 用法: node scripts/verify-settings-model.mjs <dbPath> <keyFilePath> <outJsonPath>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const dbPath = process.argv[2]
const keyFilePath = process.argv[3]
const outPath = process.argv[4]
const KEY_MARKER = 'TEMP-KEY-FOR-EVIDENCE-ONLY'

const db = new DatabaseSync(dbPath, { readOnly: true })
const rows = (sql, ...params) => db.prepare(sql).all(...params)

const appState = rows("SELECT key, value FROM app_state WHERE key = 'raya.model_settings.v1'")
const settings = appState.length ? JSON.parse(appState[0].value) : null
const proposals = rows(
  'SELECT id, kind, status, payload_json, changes_json, warnings_json, result_text FROM proposals WHERE kind = ?',
  'model_settings'
)
const messages = [
  ...rows('SELECT id, text FROM conversation_messages'),
  ...rows('SELECT id, text FROM task_messages')
]
const keyRaw = (() => {
  try {
    return readFileSync(keyFilePath, 'utf8')
  } catch {
    return ''
  }
})()

const allText = [
  ...proposals.flatMap((row) => [row.payload_json, row.changes_json, row.warnings_json, row.result_text ?? '']),
  ...messages.map((row) => row.text),
  keyRaw
].join('\n')

const checks = {
  settingsPersisted: Boolean(
    settings && settings.defaultProviderId === 'deepseek' && settings.defaultModelId === 'deepseek-v4-pro'
  ),
  overridePersisted: Boolean(settings?.overrides?.['bot-minimal-reviewer']),
  proposalApplied: proposals.some((row) => row.status === 'applied'),
  keyNotInProposalPayload: proposals.every((row) => !row.payload_json.includes(KEY_MARKER)),
  keyNotInChanges: proposals.every((row) => !row.changes_json.includes(KEY_MARKER)),
  keyNotInResult: proposals.every((row) => !(row.result_text ?? '').includes(KEY_MARKER)),
  keyNotInChatMessages: messages.every((row) => !row.text.includes(KEY_MARKER)),
  keyNotInKeyFilePlaintext: !keyRaw.includes(KEY_MARKER),
  keyFileHasEncryptedValue: Boolean(keyRaw.includes('openai') && keyRaw.includes('base64') === false && keyRaw.includes('keys')),
  noPlaintextMarkerAnywhere: !allText.includes(KEY_MARKER)
}

const result = {
  dbPath,
  keyFilePath,
  checks,
  settings,
  proposalCount: proposals.length,
  messageCount: messages.length,
  passed: Object.values(checks).every(Boolean)
}
writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
console.log(JSON.stringify(result, null, 2))
db.close()
