/**
 * BUG-NAV-5 回归：密钥加解密走 safeStorage 的异步 API，不再触发弃用警告。
 *
 * 只验 API 可用性与警告：不读取、不打印任何真实密钥；探针用的是写死的假字符串，
 * 存储格式与同步 API 一致（Electron 文档：两者可互解）。
 *
 * 运行：
 *   npx esbuild scripts/verify-safe-storage.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-safe-storage/verify-safe-storage.mjs
 *   node tmp/verify-safe-storage/verify-safe-storage.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-safe-storage')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const ELECTRON_BIN = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe')
const FIXTURE = join(WORK_DIR, 'fixture.js')

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

const FIXTURE_SOURCE = `
const { app, safeStorage } = require('electron')

app.whenReady().then(async () => {
  try {
    const available = await safeStorage.isAsyncEncryptionAvailable()
    const plain = 'verify-safe-storage-fixture-value'
    const encrypted = await safeStorage.encryptStringAsync(plain)
    const decrypted = await safeStorage.decryptStringAsync(encrypted)
    console.log('PROBE ' + JSON.stringify({
      available,
      encryptedIsBuffer: Buffer.isBuffer(encrypted),
      encryptedBytes: encrypted.length,
      roundTrip: decrypted.result === plain,
      payloadLooksBase64: encrypted.toString('base64').length > 0
    }))
  } catch (error) {
    console.log('PROBE ' + JSON.stringify({ error: String(error && error.message ? error.message : error) }))
  } finally {
    app.exit(0)
  }
})
`

function collectSources(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) collectSources(path, found)
    else if (path.endsWith('.ts') || path.endsWith('.tsx')) found.push(path)
  }
  return found
}

rmSync(WORK_DIR, { recursive: true, force: true })
mkdirSync(WORK_DIR, { recursive: true })
writeFileSync(FIXTURE, FIXTURE_SOURCE)

const fixtureEnv: NodeJS.ProcessEnv = { ...process.env }
delete fixtureEnv.ELECTRON_RUN_AS_NODE
delete fixtureEnv.ELECTRON_RENDERER_URL
delete fixtureEnv.NODE_OPTIONS

const result = spawnSync(ELECTRON_BIN, [FIXTURE], {
  cwd: process.cwd(),
  encoding: 'utf8',
  timeout: 60_000,
  env: fixtureEnv
})

const stdout = result.stdout ?? ''
const stderr = result.stderr ?? ''
const probeLine = stdout.split('\n').find((line) => line.startsWith('PROBE ')) ?? ''
const probe = probeLine ? (JSON.parse(probeLine.slice('PROBE '.length)) as Record<string, unknown>) : null
record(
  'async-safe-storage-round-trip',
  probe !== null &&
    probe.available === true &&
    probe.roundTrip === true &&
    probe.encryptedIsBuffer === true,
  `probe=${probeLine || '(none)'} exit=${String(result.status)}`
)
const deprecationLines = stderr
  .split('\n')
  .filter((line) => line.includes('safeStorage') && line.includes('deprecated'))
record(
  'no-safe-storage-deprecation-warning',
  deprecationLines.length === 0,
  `warnings=${deprecationLines.length} ${deprecationLines.join(' | ')}`
)

const sources = collectSources(join(process.cwd(), 'src'))
const offenders = sources.filter((path) => {
  const text = readFileSync(path, 'utf8')
  return (
    text.includes('safeStorage.isEncryptionAvailable') ||
    /safeStorage\.encryptString\(/.test(text) ||
    /safeStorage\.decryptString\(/.test(text)
  )
})
record(
  'no-deprecated-safe-storage-calls-in-src',
  offenders.length === 0,
  `offenders=${offenders.map((path) => path.replace(process.cwd(), '')).join(',') || 'none'}`
)

writeFileSync(
  join(OUTPUT_DIR, 'verification.json'),
  JSON.stringify(
    { checks, stdout: probeLine, stderr: stderr.split('\n').slice(0, 20), electron: existsSync(ELECTRON_BIN) },
    null,
    2
  ),
  'utf8'
)

const passed = checks.filter((check) => check.ok).length
const failed = checks.length - passed
console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
if (failed > 0) process.exitCode = 1