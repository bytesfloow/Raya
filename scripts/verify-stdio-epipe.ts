/**
 * EPIPE 守卫回归（两层，可判定）。
 *
 * 背景：调试启动（`Start-Process npm.cmd run dev -RedirectStandardOutput ...`）时父进程被回收，
 * 主进程 stdout / stderr 变成「无读者的管道」，下一次写入会以 EPIPE 冒出来；没有监听器时
 * 升级成 uncaughtException，弹出 Electron 的「A JavaScript error occurred in the main process」
 * 对话框（#32770）。src/main/stdio-guard.ts 负责降级，这个脚本负责证明降级真的生效。
 *
 * 第一层（纯 node，不需要 Electron）：直接驱动 src/main/stdio-guard-core.ts ——
 *   写时同步抛 EPIPE 的 stream、异步 emit EPIPE 的 stream、连续非断流失败，
 *   断言不抛到进程、断流后写入被丢弃、注入的日志目录里出现 `unusable (EPIPE`。
 * 第二层（端到端）：真拉起 Electron + 真管道，等到窗口出来后只关读端，再造主进程输出，
 *   断言子进程存活、守卫日志出现 `unusable (EPIPE`、没有 #32770 对话框。
 *
 * 任何一项失败 → exit 1（`SUMMARY ... failed=N`）。
 *
 * 依赖构建产物 out/（第二层直接跑 `electron .`）：先 `npm run build`。
 *
 * 运行：
 *   npx esbuild scripts/verify-stdio-epipe.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-stdio-epipe/run.mjs
 *   node tmp/verify-stdio-epipe/run.mjs
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import {
  BROKEN_CODES,
  CONSECUTIVE_FAILURE_LIMIT,
  createDiagnosticsLogger,
  createStdioGuard,
  installStreamGuard
} from '../src/main/stdio-guard-core.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-stdio-epipe')
const UNIT_LOG_DIR = join(OUTPUT_DIR, 'unit-log')
const E2E_DIR = join(OUTPUT_DIR, 'e2e')
const E2E_LOG_DIR = join(E2E_DIR, 'stdio-log')
const ELECTRON_BIN = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe')
const APP_ENTRY = join(process.cwd(), 'out', 'main', 'index.js')
const ENUM_WINDOWS = join(process.cwd(), 'scripts', 'tools', 'enum-windows.ps1')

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

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function epipe(message = 'EPIPE: broken pipe, write'): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = 'EPIPE'
  return error
}

/* ------------------------------ 第一层：纯 node ------------------------------ */

/** 每次 write 都同步抛 EPIPE 的假 stream（模拟 SyncWriteStream 直接写 fd）。 */
interface SyncThrowStream extends EventEmitter {
  destroyed: boolean
  writableEnded: boolean
  write: (...args: unknown[]) => boolean
  attempts: () => number
}

function syncThrowStream(): SyncThrowStream {
  const stream = new EventEmitter() as SyncThrowStream
  let attempts = 0
  stream.destroyed = false
  stream.writableEnded = false
  stream.write = () => {
    attempts += 1
    throw epipe()
  }
  stream.attempts = () => attempts
  return stream
}

/** 把写入交给底层回调的 stream；回调带 EPIPE 时由 stream 自己 emit 'error'。 */
function asyncErrorStream(): { stream: Writable; attempts: () => number } {
  let attempts = 0
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      attempts += 1
      callback(epipe())
    }
  })
  return { stream, attempts: () => attempts }
}

async function runUnitChecks(): Promise<void> {
  rmSync(UNIT_LOG_DIR, { recursive: true, force: true })
  mkdirSync(UNIT_LOG_DIR, { recursive: true })
  const logFile = join(UNIT_LOG_DIR, 'main-stdio.log')
  const logger = createDiagnosticsLogger(() => UNIT_LOG_DIR)

  // 1) 同步抛 EPIPE：guard 必须吞掉，之后不再真的写，日志出现 unusable (EPIPE。
  const syncStream = syncThrowStream()
  const syncGuard = createStdioGuard()
  installStreamGuard({
    name: 'stdout',
    stream: syncStream,
    guard: syncGuard,
    record: logger.record
  })
  let syncThrew = false
  try {
    syncStream.write('first\n')
  } catch {
    syncThrew = true
  }
  const afterBreak = syncStream.attempts()
  syncStream.write('second\n')
  syncStream.write('third\n')
  logger.flush()
  record(
    'unit-sync-epipe-not-thrown-to-process',
    !syncThrew && syncGuard.broken,
    `threw=${syncThrew} broken=${syncGuard.broken}`
  )
  record(
    'unit-sync-epipe-drops-later-writes',
    syncStream.attempts() === afterBreak,
    `attemptsAtBreak=${afterBreak} attemptsNow=${syncStream.attempts()}`
  )
  record(
    'unit-sync-epipe-logged',
    readText(logFile).includes('stdout unusable (EPIPE'),
    readText(logFile).trim() || '<empty log>'
  )

  // 2) 异步 emit EPIPE：没有 'error' 监听器时这里就是 uncaughtException。
  const { stream: asyncStream, attempts: asyncAttempts } = asyncErrorStream()
  const asyncGuard = createStdioGuard()
  installStreamGuard({
    name: 'stderr',
    stream: asyncStream,
    guard: asyncGuard,
    record: logger.record
  })
  asyncStream.write('boom\n')
  const attemptsBeforeSecond = asyncAttempts()
  asyncStream.write('second\n')
  asyncStream.write('third\n')

  // 等 'error' 事件被投递（异步）。
  {
    const deadline = Date.now() + 5_000
    while (!asyncGuard.broken && Date.now() < deadline) await sleep(20)
    logger.flush()
    const log = readText(logFile)
    record(
      'unit-async-epipe-survives-and-marks-broken',
      asyncGuard.broken,
      `broken=${asyncGuard.broken} code=${'EPIPE'} brokenCodesHasEpipe=${BROKEN_CODES.has('EPIPE')}`
    )
    record(
      'unit-async-epipe-drops-later-writes',
      asyncAttempts() === attemptsBeforeSecond,
      `attemptsBeforeSecondWrite=${attemptsBeforeSecond} attemptsNow=${asyncAttempts()}`
    )
    record(
      'unit-async-epipe-logged',
      log.includes('stderr unusable (EPIPE'),
      log.trim() || '<empty log>'
    )

    // 3) 连续非断流失败：达到 CONSECUTIVE_FAILURE_LIMIT 次后降级，不再每次写日志。
    const failing = syncThrowStream()
    failing.write = () => {
      const error = new Error('EACCES: permission denied, write') as NodeJS.ErrnoException
      error.code = 'EACCES'
      throw error
    }
    const failingGuard = createStdioGuard()
    installStreamGuard({
      name: 'stderr',
      stream: failing,
      guard: failingGuard,
      record: logger.record
    })
    const failuresBeforeLimit: boolean[] = []
    for (let index = 1; index <= CONSECUTIVE_FAILURE_LIMIT + 2; index += 1) {
      failing.write('x\n')
      failuresBeforeLimit.push(failingGuard.broken)
    }
    logger.flush()
    const afterLog = readText(logFile)
    record(
      'unit-repeated-failures-degrade-broken',
      failuresBeforeLimit[CONSECUTIVE_FAILURE_LIMIT - 2] === false &&
        failuresBeforeLimit[CONSECUTIVE_FAILURE_LIMIT - 1] === true,
      `limit=${CONSECUTIVE_FAILURE_LIMIT} brokenAfterEachWrite=${failuresBeforeLimit.join(',')}`
    )
    record(
      'unit-windows-host-error-codes-covered',
      ['EIO', 'EBADF', 'ENXIO'].every((code) => BROKEN_CODES.has(code)),
      `codes=${[...BROKEN_CODES].join(',')}`
    )
    record(
      'unit-repeated-failure-logged-once',
      afterLog.split('\n').filter((line) => line.includes('unusable (repeated write failures')).length === 1,
      afterLog.split('\n').filter((line) => line.includes('repeated write failures')).join(' | ')
    )
  }
}

/* ------------------------------ 第二层：端到端 ------------------------------ */

function isAlive(child: ChildProcess | null): boolean {
  return child !== null && child.exitCode === null && child.signalCode === null
}

function killTree(child: ChildProcess): void {
  if (!isAlive(child) || child.pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  child.kill('SIGKILL')
}

function launchElectron(userDataDir: string, logDir: string): {
  child: ChildProcess
  stdoutText: () => string
} {
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.NODE_OPTIONS
  env.RAYA_DB_PATH = join(userDataDir, 'raya.db')
  env.RAYA_WORKSPACE_DIR = join(userDataDir, 'workspaces')
  env.RAYA_APPS_DIR = join(userDataDir, 'apps')
  env.RAYA_STDIO_LOG_DIR = logDir

  const child = spawn(ELECTRON_BIN, ['.', `--user-data-dir=${userDataDir}`], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  let stdout = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += String(chunk)
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stdout += String(chunk)
  })
  return { child, stdoutText: () => stdout }
}

/** 枚举进程窗口，返回属于该 pid 的 #32770 对话框行。 */
function dialogWindowsFor(pid: number): { rows: string[]; raw: string } {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ENUM_WINDOWS],
    { encoding: 'utf8', timeout: 60_000 }
  )
  const raw = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const rows = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith('DIALOG'))
    .filter((line) => new RegExp(` pid=${pid} `).test(line))
  return { rows, raw }
}

async function runE2EChecks(): Promise<void> {
  if (!existsSync(APP_ENTRY)) {
    record('e2e-app-built', false, `缺少 ${APP_ENTRY}：先跑 npm run build`)
    return
  }
  if (!existsSync(ELECTRON_BIN)) {
    record('e2e-electron-present', false, `缺少 ${ELECTRON_BIN}`)
    return
  }
  if (!existsSync(ENUM_WINDOWS)) {
    record('e2e-window-enumerator-present', false, `缺少 ${ENUM_WINDOWS}`)
    return
  }

  rmSync(E2E_DIR, { recursive: true, force: true })
  mkdirSync(E2E_DIR, { recursive: true })
  const userDataDir = join(E2E_DIR, 'userdata')
  const appLogPath = join(E2E_DIR, 'app.log')
  writeFileSync(appLogPath, '')
  const guardLog = join(E2E_LOG_DIR, 'main-stdio.log')

  let child: ChildProcess | null = null
  try {
    const launched = launchElectron(userDataDir, E2E_LOG_DIR)
    child = launched.child
    const pid = child.pid ?? -1

    const readyDeadline = Date.now() + 120_000
    while (!launched.stdoutText().includes('window shown') && Date.now() < readyDeadline) {
      if (!isAlive(child)) break
      await sleep(250)
    }
    writeFileSync(appLogPath, launched.stdoutText())
    const shown = launched.stdoutText().includes('window shown')
    record('e2e-window-shown', shown, `pid=${pid} log=${appLogPath}`)
    if (!shown) return

    // 关键动作：只关读端，父进程（本脚本）继续活着。
    child.stdout?.destroy()
    child.stderr?.destroy()
    console.log('[e2e] pipe read ends closed at', new Date().toISOString())

    // 断开后继续制造主进程输出：第二个实例 → 现有实例 console.log + runtime 日志转发。
    const second = spawnSync(ELECTRON_BIN, ['.', `--user-data-dir=${userDataDir}`], {
      cwd: process.cwd(),
      env: { ...process.env, RAYA_STDIO_LOG_DIR: E2E_LOG_DIR },
      stdio: 'ignore',
      timeout: 60_000,
      windowsHide: true
    })
    record(
      'e2e-second-instance-triggered-output',
      second.status !== null && second.status === 0,
      `secondInstanceExit=${second.status}`
    )

    const guardDeadline = Date.now() + 30_000
    while (!readText(guardLog).includes('unusable (EPIPE') && Date.now() < guardDeadline) {
      await sleep(250)
    }
    const guardText = readText(guardLog)
    record(
      'e2e-guard-logged-epipe',
      guardText.includes('unusable (EPIPE'),
      guardText.trim() || '<no guard log>'
    )

    await sleep(3_000)
    record(
      'e2e-child-survives-broken-pipe',
      isAlive(child),
      `alive=${isAlive(child)} exitCode=${child.exitCode} signal=${child.signalCode}`
    )

    const dialogs = dialogWindowsFor(pid)
    record(
      'e2e-no-main-process-error-dialog',
      dialogs.rows.length === 0,
      dialogs.rows.length === 0 ? 'no #32770 window' : dialogs.rows.join(' | ')
    )
    writeFileSync(join(E2E_DIR, 'windows.txt'), dialogs.raw)
  } finally {
    if (child) killTree(child)
    await sleep(1_500)
  }
}

await runUnitChecks()
await runE2EChecks()

const passed = checks.filter((check) => check.ok).length
const failed = checks.length - passed
mkdirSync(OUTPUT_DIR, { recursive: true })
writeFileSync(
  join(OUTPUT_DIR, 'verification.json'),
  JSON.stringify({ checks, guardLog: join(E2E_LOG_DIR, 'main-stdio.log') }, null, 2),
  'utf8'
)
console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
if (failed > 0) process.exitCode = 1