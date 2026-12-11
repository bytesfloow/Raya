/**
 * 思考级别设置回归：全局值、按 bot 覆盖、校验与跨重启持久化。
 *
 * 不启动 Electron，不写本机 PI 配置；只用临时数据库验证设置层。
 *
 * 运行：
 *   npx esbuild scripts/verify-thinking-level.ts --bundle --platform=node --format=esm \\
 *     --outfile=tmp/verify-thinking-level/verify-thinking-level.mjs
 *   node tmp/verify-thinking-level/verify-thinking-level.mjs
 */
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { requireModelOperation } from '../src/main/ipc-validation.ts'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ModelSettingsService } from '../src/runtime/settings/model-settings.ts'
import { MODEL_THINKING_LEVELS } from '../src/shared/model-settings.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-thinking-level')
const DB_PATH = join(OUTPUT_DIR, 'raya.db')

const checks: Array<{ name: string; ok: boolean; detail: string }> = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

async function main(): Promise<void> {
  await rm(OUTPUT_DIR, { recursive: true, force: true })
  await mkdir(OUTPUT_DIR, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const organization = repo.createOrganization({
    name: '研发中心',
    newChief: { name: '研发主管', responsibilities: '统筹' },
    newMembers: [{ name: '产品经理', responsibilities: '需求' }]
  })
  const chief = organization.bots.find((bot) => bot.isChief)
  const member = organization.bots.find((bot) => !bot.isChief)
  const main = repo.getSnapshotBase().mainBot
  if (!chief || !member) throw new Error('fixture 团队没建起来')

  try {
    const service = await ModelSettingsService.create(repo, DB_PATH)
    const initial = service.getView()
    record(
      'default-is-inherit',
      initial.thinkingLevel === null && Object.keys(initial.thinkingOverrides).length === 0,
      `level=${initial.thinkingLevel} overrides=${JSON.stringify(initial.thinkingOverrides)}`
    )
    record(
      'levels-match-sdk',
      MODEL_THINKING_LEVELS.join(',') === 'off,minimal,low,medium,high,xhigh,max',
      MODEL_THINKING_LEVELS.join(',')
    )

    const globalNote = await service.applyOperation({ kind: 'set_thinking_level', level: 'high' })
    const afterGlobal = service.getView()
    record(
      'global-level-applies-to-every-bot',
      afterGlobal.thinkingLevel === 'high' &&
        service.resolveThinkingLevel(main.id) === 'high' &&
        service.resolveThinkingLevel(chief.id) === 'high',
      `view=${afterGlobal.thinkingLevel} main=${service.resolveThinkingLevel(main.id)} note=${globalNote}`
    )

    await service.applyOperation({ kind: 'set_thinking_override', botId: chief.id, level: 'off' })
    record(
      'bot-override-wins',
      service.resolveThinkingLevel(chief.id) === 'off' &&
        service.resolveThinkingLevel(member.id) === 'high',
      `chief=${service.resolveThinkingLevel(chief.id)} member=${service.resolveThinkingLevel(member.id)}`
    )

    await service.applyOperation({ kind: 'set_thinking_override', botId: chief.id, level: null })
    record(
      'clear-override-falls-back-to-global',
      service.resolveThinkingLevel(chief.id) === 'high' &&
        service.getView().thinkingOverrides[chief.id] === undefined,
      `chief=${service.resolveThinkingLevel(chief.id)}`
    )

    // 模拟重启：同一数据库新建服务，设置必须还在。
    const reopened = await ModelSettingsService.create(repo, DB_PATH)
    record(
      'survives-restart',
      reopened.getView().thinkingLevel === 'high' &&
        reopened.resolveThinkingLevel(main.id) === 'high',
      `level=${reopened.getView().thinkingLevel}`
    )

    let rejected = false
    try {
      await reopened.applyOperation({ kind: 'set_thinking_level', level: 'bogus' as never })
    } catch (error) {
      rejected = error instanceof Error && error.message.includes('未知的思考级别')
    }
    record('invalid-level-is-rejected', rejected, `rejected=${rejected}`)

    // IPC 边界曾经把这两个新操作当成「不支持」直接拒绝，界面选完就回到原样。
    const ipcOp = requireModelOperation({ kind: 'set_thinking_level', level: 'high' })
    record(
      'ipc-accepts-thinking-ops',
      ipcOp.kind === 'set_thinking_level',
      `kind=${ipcOp.kind}`
    )
    let ipcNeedsBot = false
    try {
      requireModelOperation({ kind: 'set_thinking_override', level: 'high' })
    } catch {
      ipcNeedsBot = true
    }
    record('ipc-requires-bot-for-override', ipcNeedsBot, `rejected=${ipcNeedsBot}`)

    await reopened.applyOperation({ kind: 'set_thinking_level', level: null })
    record(
      'clear-global-restores-inherit',
      reopened.getView().thinkingLevel === null &&
        reopened.resolveThinkingLevel(main.id) === null,
      `level=${reopened.getView().thinkingLevel}`
    )
  } finally {
    await repo.close()
  }

  const failed = checks.filter((check) => !check.ok)
  console.log(`\\n${checks.length - failed.length}/${checks.length} passed`)
  if (failed.length > 0) process.exitCode = 1
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
