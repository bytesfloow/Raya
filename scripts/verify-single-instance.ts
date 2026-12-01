/**
 * BUG-STAB-1 回归：同一 user-data-dir 只能起一个实例，不同 user-data-dir 仍可并行。
 *
 * 这是唯一需要真正拉起 Electron 的验收脚本，因为单实例锁是 Electron 进程级能力。
 * 为了不碰仓库的 out/ 构建产物（可能正被别的任务占用），这里用 esbuild 把
 * src/main、src/preload、src/runtime 现场打包到 tmp/，再配一个极简 renderer 桩页面。
 *
 * 运行：
 *   npx esbuild scripts/verify-single-instance.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-single-instance/verify-single-instance.mjs
 *   node tmp/verify-single-instance/verify-single-instance.mjs
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-single-instance')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const APP_DIR = join(WORK_DIR, 'app')
const ELECTRON_BIN = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe')
const ESBUILD_BIN = join(
  process.cwd(),
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'
)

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

function runEsbuild(entry: string, outfile: string): void {
  const result = spawnSync(
    ESBUILD_BIN,
    [
      entry,
      '--bundle',
      '--platform=node',
      '--format=cjs',
      '--external:electron',
      `--outfile=${outfile}`
    ],
    { cwd: process.cwd(), stdio: 'pipe', shell: process.platform === 'win32', encoding: 'utf8' }
  )
  if (result.status !== 0) {
    throw new Error(`esbuild 打包 ${entry} 失败：${result.stderr ?? result.stdout ?? 'unknown'}`)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

function logText(logPath: string): string {
  try {
    return readFileSync(logPath, 'utf8')
  } catch {
    return ''
  }
}

interface Instance {
  child: ChildProcess
  name: string
  logPath: string
}

function launch(name: string, userDataDir: string): Instance {
  mkdirSync(userDataDir, { recursive: true })
  const logPath = join(WORK_DIR, `${name}.log`)
  writeFileSync(logPath, '')
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.NODE_OPTIONS
  env.RAYA_DB_PATH = join(userDataDir, 'raya.db')
  env.RAYA_WORKSPACE_DIR = join(userDataDir, 'workspaces')
  env.RAYA_APPS_DIR = join(userDataDir, 'apps')

  const child = spawn(
    ELECTRON_BIN,
    [
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--disable-gpu-shader-disk-cache',
      join(APP_DIR, 'main', 'index.js')
    ],
    { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  )
  const append = (chunk: Buffer): void => {
    writeFileSync(logPath, logText(logPath) + String(chunk))
  }
  child.stdout?.on('data', append)
  child.stderr?.on('data', append)
  return { child, name, logPath }
}

async function waitForLog(instance: Instance, needle: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (logText(instance.logPath).includes(needle)) return true
    if (!isAlive(instance.child)) return logText(instance.logPath).includes(needle)
    await sleep(150)
  }
  return false
}

async function waitForExit(instance: Instance, timeoutMs: number): Promise<number | null> {  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(instance.child)) return instance.child.exitCode ?? 0
    await sleep(150)
  }
  return null
}

function kill(instance: Instance): void {  if (!isAlive(instance.child) || instance.child.pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(instance.child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  instance.child.kill('SIGKILL')
}

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await sleep(150)
  }
  return existsSync(path)
}

async function main(): Promise<void> {
  rmSync(WORK_DIR, { recursive: true, force: true })
  mkdirSync(join(APP_DIR, 'main'), { recursive: true })
  mkdirSync(join(APP_DIR, 'preload'), { recursive: true })
  mkdirSync(join(APP_DIR, 'renderer'), { recursive: true })
  mkdirSync(OUTPUT_DIR, { recursive: true })

  runEsbuild('src/main/index.ts', join(APP_DIR, 'main', 'index.js'))
  runEsbuild('src/preload/index.ts', join(APP_DIR, 'preload', 'index.js'))
  runEsbuild('src/runtime/index.ts', join(APP_DIR, 'main', 'runtime.js'))
  writeFileSync(
    join(APP_DIR, 'renderer', 'index.html'),
    '<!doctype html><html><head><meta charset="utf-8"><title>Raya</title></head>' +
      '<body><div id="probe" data-probe="single-instance"></div></body></html>\n'
  )
  record(
    'bundles-built',
    existsSync(ELECTRON_BIN) &&
      existsSync(join(APP_DIR, 'main', 'index.js')) &&
      existsSync(join(APP_DIR, 'preload', 'index.js')) &&
      existsSync(join(APP_DIR, 'main', 'runtime.js')),
    `electron=${existsSync(ELECTRON_BIN)} app=${APP_DIR}`
  )

  const dirA = join(WORK_DIR, 'userdata-a')
  const dirB = join(WORK_DIR, 'userdata-b')
  // 必须串行：两个实例同时抢锁时先到者不确定，只有“已有实例在跑”才能验证拒绝路径。
  const first = launch('first-same-dir', dirA)
  const instances: Instance[] = [first]

  try {
    const firstShown = await waitForLog(first, 'window shown', 60_000)
    record('first-instance-starts', firstShown && isAlive(first.child), `log=${first.logPath}`)

    const second = launch('second-same-dir', dirA)
    instances.push(second)
    const secondExit = await waitForExit(second, 60_000)
    record(
      'second-instance-on-same-user-data-dir-exits',
      secondExit !== null && isAlive(first.child),
      `exitCode=${secondExit === null ? 'still-running' : String(secondExit)} ` +
        `firstAlive=${isAlive(first.child)} log=${second.logPath}`
    )
    const focused = await waitForLog(first, 'second instance rejected', 10_000)
    record(
      'existing-window-gets-second-instance-event',
      focused,
      `firstLogHasEvent=${focused} tail=${logText(first.logPath).split('\n').slice(-3).join(' | ')}`
    )

    const parallel = launch('parallel-other-dir', dirB)
    instances.push(parallel)
    const parallelShown = await waitForLog(parallel, 'window shown', 60_000)
    record(
      'different-user-data-dir-starts-in-parallel',
      parallelShown && isAlive(parallel.child) && isAlive(first.child),
      `parallelAlive=${isAlive(parallel.child)} firstAlive=${isAlive(first.child)} log=${parallel.logPath}`
    )
    record(
      'parallel-instance-has-its-own-database',
      await waitForFile(join(dirA, 'raya.db'), 20_000) && (await waitForFile(join(dirB, 'raya.db'), 20_000)),
      `dbA=${existsSync(join(dirA, 'raya.db'))} dbB=${existsSync(join(dirB, 'raya.db'))}`
    )
  } finally {
    for (const instance of instances) kill(instance)
    await sleep(500)
  }

  const passed = checks.filter((check) => check.ok).length
  const failed = checks.length - passed
  writeFileSync(
    join(OUTPUT_DIR, 'verification.json'),
    JSON.stringify(
      { checks, logs: instances.map((instance) => ({ name: instance.name, path: instance.logPath })) },
      null,
      2
    ),
    'utf8'
  )
  console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

await main()