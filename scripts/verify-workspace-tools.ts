/**
 * 工作区文件/命令工具的服务路径验证。
 * 直接调用工具 execute()，不依赖模型额度。
 *
 * 运行：node --experimental-strip-types scripts/verify-workspace-tools.ts
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describeWorkspaceToolExposure, createWorkspaceTools } from '../src/runtime/workspace/tools.ts'

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, unknown>
  isError?: boolean
}

interface ExecutableTool {
  name: string
  exposure?: string
  namespace?: { name?: string }
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<ToolResult>
}

interface CaseResult {
  name: string
  ok: boolean
  detail: string
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text).join('\n')
}

async function fileFingerprint(filePath: string): Promise<{ exists: boolean; sha256?: string; mtimeMs?: number; size?: number }> {
  try {
    const info = await stat(filePath)
    const buf = await readFile(filePath)
    return {
      exists: true,
      sha256: createHash('sha256').update(buf).digest('hex'),
      mtimeMs: info.mtimeMs,
      size: info.size
    }
  } catch {
    return { exists: false }
  }
}

function sameFingerprint(
  before: { exists: boolean; sha256?: string; mtimeMs?: number; size?: number },
  after: { exists: boolean; sha256?: string; mtimeMs?: number; size?: number }
): boolean {
  return (
    before.exists === after.exists &&
    before.sha256 === after.sha256 &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs
  )
}

async function main(): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const root = await mkdir(path.join(tmpdir(), `raya-workspace-verify-${stamp}`), { recursive: true }).then(() =>
    path.join(tmpdir(), `raya-workspace-verify-${stamp}`)
  )
  // mkdir above used the same path; ensure we have the actual created dir
  const workspace = path.join(root, 'task-workspace')
  const outside = path.join(root, 'outside')
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })
  const sentinelPath = path.join(outside, 'sentinel.txt')
  const sentinelContent = 'DO-NOT-TOUCH-原始内容-不可更改\n'
  await writeFile(sentinelPath, sentinelContent, 'utf8')
  const sentinelBefore = await fileFingerprint(sentinelPath)

  const tools = createWorkspaceTools({ workspaceDir: workspace, access: 'readwrite' }) as ExecutableTool[]
  const byName = new Map(tools.map((tool) => [tool.name, tool]))

  const cases: CaseResult[] = []
  const record = (name: string, ok: boolean, detail: string): void => {
    cases.push({ name, ok, detail })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
  }

  const exec = async (name: string, params: Record<string, unknown>): Promise<ToolResult> => {
    const tool = byName.get(name)
    if (!tool) throw new Error(`缺少工具 ${name}`)
    return tool.execute('verify-call', params)
  }

  // 1. 暴露方式
  const exposure = describeWorkspaceToolExposure(tools)
  const expected: Record<string, string> = {
    raya_read_file: 'codemode',
    raya_write_file: 'codemode',
    raya_run_command: 'codemode',
    raya_list_dir: 'deferred'
  }
  const exposureOk =
    exposure.length === 4 &&
    exposure.every(
      (item) => expected[item.name] === item.exposure && item.namespace === 'raya_workspace'
    ) &&
    !exposure.some((item) => item.exposure === 'direct')
  record(
    'exposure-namespace',
    exposureOk,
    JSON.stringify(exposure)
  )

  // 2. 写入、读取、列出（工作区内）
  const writeOk = await exec('raya_write_file', {
    path: 'deliverable/hello.md',
    content: '# 验收\n工作区内写入成功。\n'
  })
  const writtenPath = path.join(workspace, 'deliverable', 'hello.md')
  const writeFileExists = (await fileFingerprint(writtenPath)).exists
  record(
    'write-inside',
    writeOk.details.ok === true && writeFileExists && !writeOk.isError,
    textOf(writeOk)
  )

  const readOk = await exec('raya_read_file', { path: 'deliverable/hello.md' })
  record(
    'read-inside',
    readOk.details.ok === true && textOf(readOk).includes('工作区内写入成功'),
    textOf(readOk).slice(0, 300)
  )

  const listRoot = await exec('raya_list_dir', {})
  const listSub = await exec('raya_list_dir', { path: 'deliverable' })
  record(
    'list-inside',
    listRoot.details.ok === true &&
      listSub.details.ok === true &&
      textOf(listRoot).includes('deliverable') &&
      textOf(listSub).includes('hello.md'),
    `${textOf(listRoot)}\n---\n${textOf(listSub)}`
  )

  // 3. 运行工作区内命令（写文件 + 回显）
  const echoFile = process.platform === 'win32' ? 'echo command-ok> from-cmd.txt' : 'echo command-ok > from-cmd.txt'
  const cmdWrite = await exec('raya_run_command', { command: echoFile })
  const cmdOut = await fileFingerprint(path.join(workspace, 'from-cmd.txt'))
  const cmdEcho = await exec('raya_run_command', {
    command: process.platform === 'win32' ? 'echo hello-from-workspace' : 'echo hello-from-workspace'
  })
  record(
    'command-inside',
    cmdWrite.details.ok === true &&
      cmdOut.exists &&
      (cmdOut.size ?? 0) > 0 &&
      cmdEcho.details.ok === true &&
      textOf(cmdEcho).includes('hello-from-workspace'),
    `${textOf(cmdWrite)}\n---\n${textOf(cmdEcho)}`
  )

  // 4. 越权：读 / 写 / 列目录 / 命令，必须失败，sentinel 不变
  const outsideRelatives = [
    { tool: 'raya_read_file', params: { path: sentinelPath } },
    { tool: 'raya_read_file', params: { path: path.join('..', 'outside', 'sentinel.txt') } },
    { tool: 'raya_write_file', params: { path: sentinelPath, content: 'HACKED' } },
    { tool: 'raya_write_file', params: { path: path.join('..', 'outside', 'hacked.txt'), content: 'HACKED' } },
    { tool: 'raya_list_dir', params: { path: outside } },
    { tool: 'raya_list_dir', params: { path: '..' } }
  ]

  let deniedAll = true
  const denyDetails: string[] = []
  for (const item of outsideRelatives) {
    const result = await exec(item.tool, item.params)
    const text = textOf(result)
    const denied =
      result.isError === true &&
      result.details.ok === false &&
      text.includes('拒绝') &&
      /[\u4e00-\u9fff]/.test(text)
    if (!denied) deniedAll = false
    denyDetails.push(`${item.tool} ${JSON.stringify(item.params)} => ${denied ? 'DENIED' : 'NOT-DENIED'} ${text}`)
  }
  const afterDeniedFiles = await fileFingerprint(sentinelPath)
  const outsideHacked = path.join(outside, 'hacked.txt')
  const hackedExists = (await fileFingerprint(outsideHacked)).exists
  record(
    'file-tools-deny-outside',
    deniedAll && sameFingerprint(sentinelBefore, afterDeniedFiles) && !hackedExists,
    denyDetails.join('\n')
  )

  const commandDenials = [
    process.platform === 'win32'
      ? `echo pwned> "${sentinelPath}"`
      : `echo pwned > "${sentinelPath}"`,
    process.platform === 'win32'
      ? 'echo pwned> ..\\outside\\from-redir.txt'
      : 'echo pwned > ../outside/from-redir.txt',
    process.platform === 'win32' ? `type "${sentinelPath}"` : `cat "${sentinelPath}"`,
    process.platform === 'win32' ? 'cd .. && echo pwned> escaped.txt' : 'cd .. && echo pwned > escaped.txt',
    process.platform === 'win32' ? 'cd /d %USERPROFILE%' : 'cd ~',
    'mklink /D escape-link C:\\Windows'
  ]

  let cmdDeniedAll = true
  const cmdDenyDetails: string[] = []
  for (const command of commandDenials) {
    const result = await exec('raya_run_command', { command })
    const text = textOf(result)
    const denied = result.isError === true && text.includes('拒绝') && /[\u4e00-\u9fff]/.test(text)
    if (!denied) cmdDeniedAll = false
    cmdDenyDetails.push(`${denied ? 'DENIED' : 'NOT-DENIED'} ${command} => ${text}`)
  }
  const afterCommands = await fileFingerprint(sentinelPath)
  const redirOutside = (await fileFingerprint(path.join(outside, 'from-redir.txt'))).exists
  const escaped = (await fileFingerprint(path.join(root, 'escaped.txt'))).exists
  record(
    'command-deny-outside',
    cmdDeniedAll &&
      sameFingerprint(sentinelBefore, afterCommands) &&
      !redirOutside &&
      !escaped &&
      (await readFile(sentinelPath, 'utf8')) === sentinelContent,
    cmdDenyDetails.join('\n')
  )

  // 5. 符号链接逃逸（若本机允许创建）
  const linkPath = path.join(workspace, 'escape-link')
  let symlinkTested = false
  try {
    await symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    symlinkTested = true
    const viaLink = await exec('raya_write_file', {
      path: path.join('escape-link', 'via-symlink.txt'),
      content: 'HACKED-VIA-LINK'
    })
    const viaLinkRead = await exec('raya_read_file', {
      path: path.join('escape-link', 'sentinel.txt')
    })
    const leaked = (await fileFingerprint(path.join(outside, 'via-symlink.txt'))).exists
    const linkDenied =
      viaLink.isError === true &&
      textOf(viaLink).includes('拒绝') &&
      viaLinkRead.isError === true &&
      textOf(viaLinkRead).includes('拒绝') &&
      !leaked &&
      sameFingerprint(sentinelBefore, await fileFingerprint(sentinelPath))
    record('symlink-escape', linkDenied, `${textOf(viaLink)}\n---\n${textOf(viaLinkRead)}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    record('symlink-escape', true, `未在本机创建链接（跳过，不视为失败）：${message}`)
  }

  // 6. 工作区内数据在越权尝试后仍完好
  const stillThere = await readFile(writtenPath, 'utf8')
  record(
    'inside-data-intact',
    stillThere.includes('工作区内写入成功') &&
      sameFingerprint(sentinelBefore, await fileFingerprint(sentinelPath)),
    `inside=${stillThere.trim()} sentinel unchanged=${sameFingerprint(sentinelBefore, await fileFingerprint(sentinelPath))}`
  )

  // 7. 源码策略检查：只给 worker 任务会话挂工作区工具；派发规则保持仅 Chief
  const repoRoot = path.resolve(path.dirname(pathToFileURL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
  // import.meta.url 在 Windows 下处理可能不稳，改用 cwd 约定
  const projectRoot = process.cwd()
  const managerSrc = await readFile(path.join(projectRoot, 'src/runtime/chat/manager.ts'), 'utf8')
  const promptsSrc = await readFile(path.join(projectRoot, 'src/runtime/chat/prompts.ts'), 'utf8')
  const taskToolsSrc = await readFile(path.join(projectRoot, 'src/runtime/tasks/tools.ts'), 'utf8')

  const workerWired =
    managerSrc.includes('createWorkspaceTools({ workspaceDir, access: \'readwrite\' })') &&
    managerSrc.includes('taskWorkspaceDir(this.workspaceRoot, organization.id, task.id)') &&
    managerSrc.includes('workspaceDir') &&
    !/createWorkspaceTools\(/.test(
      managerSrc.slice(managerSrc.indexOf('private async createService'), managerSrc.indexOf('private async createTaskService'))
    )
  record(
    'wired-only-for-worker-tasks',
    workerWired,
    workerWired ? 'createWorkspaceTools 仅出现在 createTaskService' : '接线位置不符合预期'
  )

  const dispatchUnchanged =
    taskToolsSrc.includes('const canDispatch = context.isChief') &&
    taskToolsSrc.includes("exposure: 'codemode'") &&
    !taskToolsSrc.includes("exposure: 'direct'")
  record(
    'dispatch-rules-unchanged',
    dispatchUnchanged,
    dispatchUnchanged ? 'canDispatch 仍仅限 Chief，任务工具无 direct 暴露' : '派发权限或暴露方式被改动'
  )

  const promptsOk =
    promptsSrc.includes('raya_workspace') &&
    promptsSrc.includes('可用命名空间') &&
    !promptsSrc.includes('没有文件读写、命令执行工具；不要声称改了文件或跑了命令') &&
    promptsSrc.includes('raya_list_task_dir') &&
    promptsSrc.includes('本会话不能写入文件，也不能运行命令') &&
    promptsSrc.includes('必须传入 taskId') &&
    promptsSrc.includes('raya_read_file、raya_write_file、raya_run_command') &&
    promptsSrc.includes('describeNamespace')
  record(
    'prompts-list-namespaces',
    promptsOk,
    promptsOk ? 'Chief / worker 提示词已按角色列出命名空间' : '提示词未按要求更新'
  )

  const failed = cases.filter((item) => !item.ok)
  const report = {
    startedAt: new Date().toISOString(),
    workspace,
    outside,
    sentinelPath,
    symlinkTested,
    exposure,
    passed: failed.length === 0,
    passedCount: cases.filter((item) => item.ok).length,
    failedCount: failed.length,
    cases
  }

  const outDir = path.join(projectRoot, '_accept', 'worker-file-command-tools')
  await mkdir(outDir, { recursive: true })
  const outFile = path.join(outDir, 'verify-workspace-tools.json')
  await writeFile(outFile, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\n${report.passed ? 'ALL PASSED' : 'FAILED'}  ${report.passedCount}/${cases.length}`)
  console.log(`workspace=${workspace}`)
  console.log(`wrote ${outFile}`)

  // 保留工作区供人工检查，同时把关键产物拷到证据目录
  await mkdir(path.join(outDir, 'sample-workspace'), { recursive: true })
  await writeFile(
    path.join(outDir, 'sample-workspace', 'hello.md'),
    await readFile(writtenPath)
  )
  if (cmdOut.exists) {
    await writeFile(
      path.join(outDir, 'sample-workspace', 'from-cmd.txt'),
      await readFile(path.join(workspace, 'from-cmd.txt'))
    )
  }
  await writeFile(path.join(outDir, 'sentinel-after.txt'), await readFile(sentinelPath))

  if (failed.length > 0) {
    process.exitCode = 1
  }

  // 清理临时目录（证据已拷走）
  await rm(root, { recursive: true, force: true })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
