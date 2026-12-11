/**
 * 提示词章节生效时机回归：成员正在生成时，幕僚长改了成员的章节并给成员发消息，
 * 这条消息会排队（或插话），等当前这一轮结束后才送达。
 * 断言：排队 / 插话消息送达时，成员底层会话用的是新提示词；
 * 当前这一轮本身不被重建（同一轮内仍是旧提示词）。
 *
 * 用可控的假后端驱动：send 挂起直到测试放行，从而真实走 manager → service 的排队、
 * 回合结束、排空队列路径；记录每次创建底层会话时传入的系统提示词和每次 send 的文本。
 *
 * 运行：
 *   npx esbuild scripts/verify-prompt-refresh-queue.ts --bundle --platform=node \
 *     --format=esm --external:@earendil-works/pi-coding-agent \
 *     --outfile=tmp/verify-prompt-refresh-queue.mjs
 *   node tmp/verify-prompt-refresh-queue.mjs
 */
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createSessionStoreService } from '../src/runtime/sessions/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { ToolAuthorizationService } from '../src/runtime/tools/authorization.ts'
import { chiefConversationId } from '../src/shared/chat.ts'
import { toolNameOf } from '../src/runtime/tools/catalog.ts'
import type { SessionBackend, SessionCreateOptions } from '../src/runtime/chat/backend.ts'

const BASE = resolve(process.cwd(), 'tmp/verify-prompt-refresh-queue')
const DB_PATH = join(BASE, 'raya.db')
const DATA_DIR = join(BASE, 'data')
const WORKING_DIR = join(BASE, 'working')

let passed = 0
let failed = 0
function ok(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1
    console.log('PASS ' + name + (detail ? ' · ' + detail : ''))
  } else {
    failed += 1
    console.error('FAIL ' + name + (detail ? ' · ' + detail : ''))
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await sleep(10)
  }
  return check()
}

interface HandleRecord {
  prompt: string
  sends: string[]
  closed: boolean
  release: (() => void) | null
}

async function scenario(interrupt: boolean): Promise<void> {
  const tag = interrupt ? 'interrupt' : 'queued'
  const dir = join(BASE, tag)
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'data'), { recursive: true })
  await mkdir(join(dir, 'working'), { recursive: true })
  const dbPath = join(dir, 'raya.db')

  const repo = createOrganizationRepository(dbPath)
  await repo.open()
  const organization = repo.createOrganization({
    name: '研发组',
    newChief: { name: '研发主管', title: '团队 Chief', responsibilities: '统筹研发' },
    newMembers: [{ name: '开发工程师', title: '前端', responsibilities: '写前端' }]
  })
  const chief = organization.bots.find((bot) => bot.isChief)!
  const member = organization.bots.find((bot) => !bot.isChief)!

  const handles: HandleRecord[] = []
  let chiefTools: unknown[] = []
  const backend: SessionBackend = {
    async create(options: SessionCreateOptions) {
      const record: HandleRecord = {
        prompt: options.systemPrompt,
        sends: [],
        closed: false,
        release: null
      }
      handles.push(record)
      const isMember = options.systemPrompt.includes('开发工程师') && !options.systemPrompt.includes('Raya')
      if (!isMember && options.customTools?.some((tool) => toolNameOf(tool) === 'manage_prompt_chapters')) {
        chiefTools = options.customTools
      }
      return {
        id: 'fixture-' + handles.length,
        modelLabel: 'fixture/model',
        sessionFile: null,
        debugInfo: () => ({ systemPrompt: record.prompt, tools: [], model: 'fixture/model' }),
        async send(text: string) {
          record.sends.push(text)
          if (!isMember) return '收到'
          // 成员的生成挂起，直到测试放行或被取消。
          await new Promise<void>((resolve) => {
            record.release = resolve
          })
          record.release = null
          return '成员回复'
        },
        async cancel() {
          record.release?.()
        },
        async close() {
          record.closed = true
          record.release?.()
        }
      }
    }
  }

  const toolAuthorization = new ToolAuthorizationService(repo)
  toolAuthorization.initialize()
  const store = createSessionStoreService({ repo, dataDir: join(dir, 'data'), onChanged: () => undefined })
  const manager = new ConversationManager({
    repo,
    actions: new SystemActionService(repo, () => undefined, () => undefined, undefined, { toolAuthorization }),
    backend,
    sessions: store,
    dataDir: join(dir, 'data'),
    workingDirectory: join(dir, 'working'),
    emitChat: () => undefined,
    toolAuthorization
  })

  const context = {
    conversationId: chiefConversationId(organization.id),
    organizationId: organization.id,
    botId: chief.id,
    isChief: true
  }

  try {
    // 让幕僚长会话建起来，拿到它真实装配的工具（含 promptRefresh 登记）。
    await manager.send(context.conversationId, '你好')
    await waitFor(() => chiefTools.length > 0)
    const manage = chiefTools.find((tool) => toolNameOf(tool) === 'manage_prompt_chapters') as
      | { execute: (id: string, params: unknown) => Promise<{ content?: Array<{ text?: string }>; isError?: boolean }> }
      | undefined
    ok(tag + ':chief-tool-available', Boolean(manage))
    if (!manage) return

    const opened = await manager.openSession(context, {
      member: '开发工程师',
      title: '任务一',
      instructions: '第一条任务'
    })
    const memberHandle = () => handles.filter((h) => h.prompt.includes('开发工程师') && !h.prompt.includes('Raya'))
    await waitFor(() => memberHandle().some((h) => h.sends.length > 0))
    const first = memberHandle()[0]
    ok(tag + ':member-generating-with-old-prompt', Boolean(first?.release) && !first.prompt.includes('新职责标记'), first?.prompt.slice(0, 40))

    // 成员正在生成时，幕僚长修改成员职责章节。
    const updated = await manage.execute('u1', {
      action: 'update',
      member: '开发工程师',
      chapter: '职责',
      body: '新职责标记：负责前端与联调'
    })
    ok(tag + ':chapter-updated', updated.isError !== true, updated.content?.[0]?.text ?? '')

    const sent = await manager.sendMessage(context, {
      sessionId: opened.session.id,
      message: '第二条消息',
      interrupt: interrupt
    })
    if (!interrupt) {
      ok(tag + ':message-queued-while-busy', sent.queued === true, JSON.stringify(sent.queued))
      // 当前这一轮还没结束：不应重建成员底层会话。
      ok(tag + ':same-turn-not-reloaded', memberHandle().length === 1, 'memberHandles=' + memberHandle().length)
      first.release?.()
    } else {
      ok(tag + ':interrupt-accepted', sent.interrupted === true, JSON.stringify(sent))
    }

    const delivered = await waitFor(() => memberHandle().some((h) => h.sends.some((t) => t.includes('第二条消息'))))
    const delivering = memberHandle().find((h) => h.sends.some((t) => t.includes('第二条消息')))
    ok(
      tag + ':queued-message-delivered',
      delivered && Boolean(delivering),
      'memberHandles=' + memberHandle().length + ' sends=' + JSON.stringify(memberHandle().map((h) => h.sends))
    )
    ok(
      tag + ':queued-message-uses-new-prompt',
      Boolean(delivering?.prompt.includes('新职责标记')),
      delivering ? delivering.prompt.slice(-120).replace(/\n/g, ' | ') : 'not delivered'
    )
    // 放行成员这一轮，收尾。
    for (const h of memberHandle()) h.release?.()
    await sleep(50)
  } finally {
    await manager.closeAll().catch(() => undefined)
    await repo.close()
  }
}

await rm(BASE, { recursive: true, force: true })
await mkdir(BASE, { recursive: true })
void DB_PATH
void DATA_DIR
void WORKING_DIR
await scenario(false).catch((error) => {
  failed += 1
  console.error('FAIL queued unexpected-error ·', error)
})
await scenario(true).catch((error) => {
  failed += 1
  console.error('FAIL interrupt unexpected-error ·', error)
})
console.log('\n' + passed + ' passed, ' + failed + ' failed')
if (failed > 0) process.exitCode = 1
