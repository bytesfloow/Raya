import { app } from 'electron'
import {
  createDiagnosticsLogger,
  createStdioGuard,
  installStreamGuard,
  writeThrough,
  type StdioGuard,
  type StdioName
} from './stdio-guard-core'

/**
 * 主进程 stdout / stderr 守卫（Electron 侧接线）。
 *
 * 调试启动方式是 `Start-Process npm.cmd run dev -RedirectStandardOutput logs/devX.out.log
 * -RedirectStandardError logs/devX.err.log`：主进程的 stdout / stderr 因此是指向父进程
 * 管道的 Socket。父进程（npm.cmd / cmd）退出或读取端被回收后，管道对端消失，
 * 下一次写入会以 `EPIPE: broken pipe, write` 的 'error' 事件冒出来；没有任何监听器时
 * 它就成了 uncaughtException，弹出 Electron 的
 * 「A JavaScript error occurred in the main process」对话框。
 *
 * 这里只处理「输出通道已经没有读者」这一种情况：
 *   - 监听 stdout / stderr 的 'error'：断流类错误静默降级（标记为不可写，之后不再写）；
 *   - 其它流错误写入本地诊断日志（logs/main-stdio.log），不抛出；
 *   - 包装 write：断流后不再产生新的 EPIPE，console.* 也一并受益。
 *
 * 故意不注册 process.on('uncaughtException')：真实崩溃仍然照常暴露。
 *
 * 日志目录：守卫必须在第一行日志之前装上（那时 app 还没 ready，`--user-data-dir`
 * 也还没生效），所以目录在真正落盘时才解析，并且只用 ready 之后的
 * `app.getPath('logs')`；ready 之前的行先缓冲，ready 后一次性 flush。
 * `RAYA_STDIO_LOG_DIR` 仍然优先，供脚本层回归注入隔离目录。
 */

const guards: Record<StdioName, StdioGuard> = {
  stdout: createStdioGuard(),
  stderr: createStdioGuard()
}

let installed = false

function resolveLogDir(): string | null {
  const override = process.env.RAYA_STDIO_LOG_DIR
  if (override) return override
  // ready 之前 app.getPath 会落到错误的 userData（--user-data-dir 还没生效），宁可不写。
  if (!app.isReady()) return null
  try {
    return app.getPath('logs')
  } catch {
    return null
  }
}

const diagnostics = createDiagnosticsLogger(resolveLogDir)
const record = (message: string): void => diagnostics.record(message)

/** 在 app 入口尽早调用一次；重复调用无副作用。 */
export function installStdioGuard(): void {
  if (installed) return
  installed = true
  installStreamGuard({ name: 'stdout', stream: process.stdout, guard: guards.stdout, record })
  installStreamGuard({ name: 'stderr', stream: process.stderr, guard: guards.stderr, record })
  // ready 之后目录才可解析：把之前缓冲的诊断落盘。
  void app.whenReady().then(() => diagnostics.flush())
}

/** 把子进程输出转发到 stdout；输出通道断开后静默丢弃。 */
export function writeStdout(text: string): void {
  writeThrough(guards.stdout, process.stdout, text)
}

/** 把子进程输出转发到 stderr；输出通道断开后静默丢弃。 */
export function writeStderr(text: string): void {
  writeThrough(guards.stderr, process.stderr, text)
}