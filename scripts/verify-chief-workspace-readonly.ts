/**
 * Chief 只读工作区：可见范围、路径隔离、工具暴露的服务路径验证。
 * 不改生产数据库；在临时目录中构造团队 / 任务 / 文件后直接调用工具与权限函数。
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { TaskRecord } from '../src/shared/organization'
import { isTaskVisibleToChief } from '../src/runtime/workspace/access'
import { createChiefWorkspaceTools, chiefWorkspaceToolNames } from '../src/runtime/workspace/chief-tools'
import { createWorkspaceTools, describeWorkspaceToolExposure, workspaceToolNames } from '../src/runtime/workspace/tools'
import { listWorkspaceDirectory, readWorkspaceTextFile } from '../src/runtime/workspace/io'
import { resolveWorkspacePath } from '../src/runtime/workspace/paths'
import type { WorkspaceFileResult, WorkspaceListResult } from '../src/shared/workspace'

interface CaseResult {
  name: string
  ok: boolean
  detail: string
}

type Tool = {
  name: string
  exposure?: string
  namespace?: { name?: string }
  execute: (id: string, params: Record<string, unknown>) => Promise<{
    content: Array<{ type: 'text'; text: string }>
    details: Record<string, unknown>
    isError?: boolean
  }>
}

function nowIso(): string {
  return new Date().toISOString()
}

function task(partial: Partial<TaskRecord> & Pick<TaskRecord, 'id' | 'organizationId' | 'dispatcherKind'>): TaskRecord {
  return {
    parentTaskId: null,
    dispatcherBotId: partial.dispatcherKind === 'bot' ? 'chief-1' : null,
    dispatcherName: partial.dispatcherKind === 'bot' ? 'Chief' : '用户',
    executorBotId: 'worker-1',
    executorName: '开发',
    title: partial.title ?? partial.id,
    instructions: '验收用',
    status: 'working',
    conversationId: `task:${partial.id}`,
    sessionFile: null,
    archiveId: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    reportedAt: null,
    archivedAt: null,
    ...partial
  }
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((item) => item.text).join('\n')
}

async function main(): Promise<void> {
  const cases: CaseResult[] = []
  const root = await mkdtemp(path.join(tmpdir(), 'raya-chief-ws-'))
  const orgA = 'org-a'
  const orgB = 'org-b'
  const chiefId = 'chief-1'
  const chiefTaskId = 'task-chief-visible'
  const userTaskId = 'task-user-direct'
  const otherOrgTaskId = 'task-other-org'
  const reportedTaskId = 'task-reported-to-chief'

  const workspaceRoot = path.join(root, 'workspaces')
  const chiefDir = path.join(workspaceRoot, 'orgs', orgA, 'tasks', chiefTaskId)
  const userDir = path.join(workspaceRoot, 'orgs', orgA, 'tasks', userTaskId)
  const otherDir = path.join(workspaceRoot, 'orgs', orgB, 'tasks', otherOrgTaskId)
  const reportedDir = path.join(workspaceRoot, 'orgs', orgA, 'tasks', reportedTaskId)
  const outside = path.join(root, 'outside.txt')

  await mkdir(path.join(chiefDir, 'notes'), { recursive: true })
  await mkdir(userDir, { recursive: true })
  await mkdir(otherDir, { recursive: true })
  await mkdir(reportedDir, { recursive: true })
  await writeFile(path.join(chiefDir, '交付说明.md'), '# 交付说明\n\nChief 可见任务的正文。\n', 'utf8')
  await writeFile(path.join(chiefDir, 'notes', 'todo.txt'), '第一项\n第二项\n', 'utf8')
  await writeFile(path.join(userDir, 'secret.md'), '用户直达任务机密。\n', 'utf8')
  await writeFile(path.join(otherDir, 'other.md'), '其他团队的文件。\n', 'utf8')
  await writeFile(path.join(reportedDir, 'escalated.md'), '已汇报到 Chief 窗口。\n', 'utf8')
  await writeFile(outside, '工作区外哨兵，不得被读取或修改。\n', 'utf8')
  const sentinelBefore = {
    text: await readFile(outside, 'utf8'),
    hash: createHash('sha256').update(await readFile(outside)).digest('hex')
  }

  const tasks = new Map<string, TaskRecord>([
    [
      chiefTaskId,
      task({
        id: chiefTaskId,
        organizationId: orgA,
        dispatcherKind: 'bot',
        dispatcherBotId: chiefId,
        title: 'Chief 派发验收任务'
      })
    ],
    [
      userTaskId,
      task({
        id: userTaskId,
        organizationId: orgA,
        dispatcherKind: 'user',
        dispatcherBotId: null,
        title: '用户直达持久化验证'
      })
    ],
    [
      otherOrgTaskId,
      task({
        id: otherOrgTaskId,
        organizationId: orgB,
        dispatcherKind: 'bot',
        dispatcherBotId: 'chief-b',
        title: '其他团队任务'
      })
    ],
    [
      reportedTaskId,
      task({
        id: reportedTaskId,
        organizationId: orgA,
        dispatcherKind: 'user',
        dispatcherBotId: null,
        title: '之后汇报给 Chief 的任务'
      })
    ]
  ])
  const reportedToChief = new Set<string>([reportedTaskId])

  const gateway = {
    async listDir(taskId: string, dirPath?: string): Promise<WorkspaceListResult> {
      const current = tasks.get(taskId)
      if (!current) throw new Error('要查看的任务不存在。')
      if (current.organizationId !== orgA) throw new Error('不能查看其他团队的任务工作区。')
      if (
        !isTaskVisibleToChief({
          task: current,
          organizationId: orgA,
          chiefBotId: chiefId,
          reportedToChiefTaskIds: reportedToChief
        })
      ) {
        throw new Error(
          '这个任务工作区对当前 Chief 不可见。只能查看由你派发的任务，以及之后汇报到本窗口的任务。'
        )
      }
      const workspaceDir = path.join(workspaceRoot, 'orgs', current.organizationId, 'tasks', current.id)
      const listing = await listWorkspaceDirectory(workspaceDir, dirPath)
      return {
        taskId: current.id,
        taskTitle: current.title,
        path: listing.path,
        count: listing.count,
        truncated: listing.truncated,
        missing: Boolean(listing.missing),
        entries: listing.entries
      }
    },
    async readFile(
      taskId: string,
      filePath: string,
      options?: { offset?: number; limit?: number }
    ): Promise<WorkspaceFileResult> {
      const current = tasks.get(taskId)
      if (!current) throw new Error('要查看的任务不存在。')
      if (current.organizationId !== orgA) throw new Error('不能查看其他团队的任务工作区。')
      if (
        !isTaskVisibleToChief({
          task: current,
          organizationId: orgA,
          chiefBotId: chiefId,
          reportedToChiefTaskIds: reportedToChief
        })
      ) {
        throw new Error(
          '这个任务工作区对当前 Chief 不可见。只能查看由你派发的任务，以及之后汇报到本窗口的任务。'
        )
      }
      const workspaceDir = path.join(workspaceRoot, 'orgs', current.organizationId, 'tasks', current.id)
      const file = await readWorkspaceTextFile(workspaceDir, filePath, options)
      return { taskId: current.id, taskTitle: current.title, ...file }
    }
  }

  const chiefTools = createChiefWorkspaceTools(gateway) as Tool[]
  const byName = new Map(chiefTools.map((tool) => [tool.name, tool]))
  const workerTools = createWorkspaceTools({ workspaceDir: chiefDir, access: 'readwrite' }) as Tool[]

  const record = (name: string, ok: boolean, detail: string): void => {
    cases.push({ name, ok, detail })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`)
  }

  record(
    'chief-tools-only-readonly',
    chiefWorkspaceToolNames(chiefTools).sort().join(',') === 'raya_list_task_dir,raya_read_task_file' &&
      chiefTools.every((tool) => tool.exposure === 'codemode' && tool.namespace?.name === 'raya_workspace') &&
      !chiefWorkspaceToolNames(chiefTools).some((name) =>
        ['raya_write_file', 'raya_run_command', 'raya_read_file', 'raya_list_dir'].includes(name)
      ),
    `Chief 工具：${chiefWorkspaceToolNames(chiefTools).join(', ')}`
  )

  const workerExposure = describeWorkspaceToolExposure(workerTools)
  record(
    'worker-tools-unchanged',
    workspaceToolNames(workerTools).sort().join(',') ===
      'raya_list_dir,raya_read_file,raya_run_command,raya_write_file' &&
      workerExposure.find((item) => item.name === 'raya_read_file')?.exposure === 'codemode' &&
      workerExposure.find((item) => item.name === 'raya_write_file')?.exposure === 'codemode' &&
      workerExposure.find((item) => item.name === 'raya_run_command')?.exposure === 'codemode' &&
      workerExposure.find((item) => item.name === 'raya_list_dir')?.exposure === 'deferred',
    workerExposure.map((item) => `${item.name}:${item.exposure}`).join(', ')
  )

  const listed = await byName.get('raya_list_task_dir')!.execute('t1', { taskId: chiefTaskId })
  record(
    'chief-list-visible-task',
    listed.isError !== true &&
      listed.details.ok === true &&
      Array.isArray(listed.details.entries) &&
      (listed.details.entries as Array<{ name: string }>).some((entry) => entry.name === '交付说明.md'),
    textOf(listed).split('\n')[0] ?? ''
  )

  const readFileResult = await byName.get('raya_read_task_file')!.execute('t2', {
    taskId: chiefTaskId,
    path: '交付说明.md'
  })
  record(
    'chief-read-visible-file',
    readFileResult.isError !== true &&
      String(readFileResult.details.content ?? textOf(readFileResult)).includes('Chief 可见任务的正文'),
    textOf(readFileResult).split('\n')[0] ?? ''
  )

  const listedNotes = await byName.get('raya_list_task_dir')!.execute('t3', {
    taskId: chiefTaskId,
    path: 'notes'
  })
  record(
    'chief-list-subdir',
    listedNotes.isError !== true &&
      (listedNotes.details.entries as Array<{ name: string }> | undefined)?.some((entry) => entry.name === 'todo.txt') ===
        true,
    textOf(listedNotes).split('\n')[0] ?? ''
  )

  const reported = await byName.get('raya_read_task_file')!.execute('t4', {
    taskId: reportedTaskId,
    path: 'escalated.md'
  })
  record(
    'chief-read-reported-task',
    reported.isError !== true && textOf(reported).includes('已汇报到 Chief 窗口'),
    textOf(reported).split('\n')[0] ?? ''
  )

  const hidden = await byName.get('raya_read_task_file')!.execute('t5', {
    taskId: userTaskId,
    path: 'secret.md'
  })
  record(
    'deny-user-direct-unreported',
    hidden.isError === true && textOf(hidden).includes('不可见') && !(textOf(hidden).includes('用户直达任务机密')),
    textOf(hidden)
  )

  const hiddenList = await byName.get('raya_list_task_dir')!.execute('t6', { taskId: userTaskId })
  record(
    'deny-list-user-direct',
    hiddenList.isError === true && textOf(hiddenList).includes('不可见'),
    textOf(hiddenList)
  )

  const crossOrg = await byName.get('raya_read_task_file')!.execute('t7', {
    taskId: otherOrgTaskId,
    path: 'other.md'
  })
  record(
    'deny-cross-org',
    crossOrg.isError === true &&
      (textOf(crossOrg).includes('其他团队') || textOf(crossOrg).includes('不可见')) &&
      !textOf(crossOrg).includes('其他团队的文件'),
    textOf(crossOrg)
  )

  const missing = await byName.get('raya_read_task_file')!.execute('t8', {
    taskId: 'task-does-not-exist',
    path: 'a.md'
  })
  record('deny-missing-task', missing.isError === true && textOf(missing).includes('不存在'), textOf(missing))

  const escapeAbs = await byName.get('raya_read_task_file')!.execute('t9', {
    taskId: chiefTaskId,
    path: outside
  })
  record(
    'deny-escape-absolute',
    escapeAbs.isError === true && textOf(escapeAbs).includes('拒绝'),
    textOf(escapeAbs)
  )

  const escapeDotdot = await byName.get('raya_read_task_file')!.execute('t10', {
    taskId: chiefTaskId,
    path: path.join('..', '..', '..', '..', 'outside.txt')
  })
  record(
    'deny-escape-dotdot',
    escapeDotdot.isError === true && textOf(escapeDotdot).includes('拒绝'),
    textOf(escapeDotdot)
  )

  const crossTask = await byName.get('raya_read_task_file')!.execute('t11', {
    taskId: chiefTaskId,
    path: path.join('..', userTaskId, 'secret.md')
  })
  record(
    'deny-cross-task-path',
    crossTask.isError === true &&
      textOf(crossTask).includes('拒绝') &&
      !textOf(crossTask).includes('用户直达任务机密'),
    textOf(crossTask)
  )

  const writeNames = workspaceToolNames(chiefTools)
  record(
    'write-and-command-not-registered',
    !writeNames.includes('raya_write_file') && !writeNames.includes('raya_run_command'),
    `registered=${writeNames.join(',')}`
  )

  const sentinelAfter = {
    text: await readFile(outside, 'utf8'),
    hash: createHash('sha256').update(await readFile(outside)).digest('hex')
  }
  record(
    'outside-sentinel-unchanged',
    sentinelBefore.hash === sentinelAfter.hash && sentinelBefore.text === sentinelAfter.text,
    sentinelAfter.hash
  )

  record(
    'visibility-helper',
    isTaskVisibleToChief({
      task: tasks.get(chiefTaskId)!,
      organizationId: orgA,
      chiefBotId: chiefId
    }) &&
      !isTaskVisibleToChief({
        task: tasks.get(userTaskId)!,
        organizationId: orgA,
        chiefBotId: chiefId
      }) &&
      isTaskVisibleToChief({
        task: tasks.get(reportedTaskId)!,
        organizationId: orgA,
        chiefBotId: chiefId,
        reportedToChiefTaskIds: reportedToChief
      }) &&
      !isTaskVisibleToChief({
        task: tasks.get(otherOrgTaskId)!,
        organizationId: orgA,
        chiefBotId: chiefId
      }),
    'dispatched=true, user-direct=false, reported=true, other-org=false'
  )

  let resolveDenied = false
  try {
    await resolveWorkspacePath(chiefDir, outside)
  } catch (error) {
    resolveDenied = error instanceof Error && error.message.includes('拒绝')
  }
  record('path-resolve-rejects-outside', resolveDenied, 'absolute outside path')

  const passed = cases.filter((item) => item.ok).length
  const failed = cases.filter((item) => !item.ok)
  const result = {
    passed,
    failed: failed.length,
    total: cases.length,
    cases,
    tempRoot: root,
    sentinelHash: sentinelAfter.hash
  }

  const out = process.argv[2]
  if (out) {
    await mkdir(path.dirname(out), { recursive: true })
    await writeFile(out, JSON.stringify(result, null, 2), 'utf8')
  }

  await rm(root, { recursive: true, force: true }).catch(() => undefined)

  if (failed.length > 0) {
    console.error(`FAILED ${failed.length}/${cases.length}`)
    process.exitCode = 1
  } else {
    console.log(`ALL PASSED ${passed}/${cases.length}`)
  }
}

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isDirect) {
  void main().catch((error: unknown) => {
    console.error(error)
    process.exit(1)
  })
}
