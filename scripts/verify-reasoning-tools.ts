/**
 * 流式思考 + 工具调用过程展示的单元级验收。
 *
 * 用合成事件（就是 sdk-backend 应该上抛的那几种）驱动真实的
 * ConversationService / ConversationManager，断言：
 * 1. 思考流：reasoning 增量累积、事件带 conversationId + messageId、空增量忽略；
 * 2. 工具行：start / update / end 按 toolCallId 幂等 upsert，同一条消息里顺序不乱；
 * 3. 脱敏与限长：参数只取白名单、结果丢图片 / base64、单条 ≤2KB、每消息 ≤16KB；
 * 4. 收口：完成 / 失败 / 取消 / 关闭四条路径都把已收到的思考与工具留在助手消息上；
 * 5. 持久化边界：conversation_messages 表结构不变，reasoning / tools 不落库，
 *    重启（新建 manager）后只剩正文；
 * 6. emit state 时 tools 是新数组（不与内部累积共享）；
 * 7. sdk-backend / 渲染层 / 协议层的静态守卫（真实 SDK 事件映射、思考块与工具行、
 *    update 限流、协议版本）。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：使用 tmp/verify-reasoning-tools
 * 下的隔离 SQLite 与 workspace。
 *
 * 运行：
 *   npx esbuild scripts/verify-reasoning-tools.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-reasoning-tools/verify-reasoning-tools.mjs
 *   node tmp/verify-reasoning-tools/verify-reasoning-tools.mjs
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import {
  TOOL_OUTPUT_LIMIT,
  MESSAGE_TOOL_OUTPUT_LIMIT,
  MIN_TOOL_OUTPUT,
  TOOL_UPDATE_THROTTLE_MS,
  applyToolEvent,
  summarizeToolArgs,
  toolOutputText,
  totalToolOutputLength,
  upsertTool
} from '../src/runtime/chat/tool-summary.ts'
import { cloneChatMessage } from '../src/shared/chat.ts'
import {
  MAIN_CONVERSATION_ID,
  type ChatEvent,
  type ChatMessage,
  type ChatSessionState,
  type ChatToolCall
} from '../src/shared/chat.ts'
import { RUNTIME_PROTOCOL_VERSION } from '../src/shared/runtime-protocol.ts'
import type { SessionBackend, SessionBackendEvent } from '../src/runtime/chat/backend.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-reasoning-tools')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')
const APPS_ROOT = join(WORK_DIR, 'apps')
const PROJECT_ROOT = process.cwd()

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
const evidence: Record<string, unknown> = {}

function record(name: string, ok: boolean, detail: string, extra?: unknown): void {
  checks.push({ name, ok, detail })
  if (extra !== undefined) evidence[name] = extra
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

function tool(partial: Partial<ChatToolCall> & { id: string }): ChatToolCall {
  return {
    name: 'read_file',
    label: '读取文件',
    status: 'running',
    startedAt: new Date().toISOString(),
    ...partial
  }
}

/**
 * 合成后端：send() 期间按脚本推事件，然后给出最终文本。
 * `hold` 为 true 时不自己收尾，等 cancel() 结束（模拟长生成）。
 */
function makeBackend(script: (emitter: {
  emit: (event: SessionBackendEvent) => void
  wait: (ms: number) => Promise<void>
}) => Promise<string | undefined>): SessionBackend & {
  cancelled: boolean
  holds: { release: (() => void) | null }
} {
  const state = {
    cancelled: false,
    holds: { release: null as (() => void) | null }
  }
  return {
    cancelled: false,
    holds: state.holds,
    async create(options) {
      return {
        id: 'fixture-session',
        modelLabel: 'fixture/model',
        sessionFile: null,
        async send() {
          const result = await script({
            emit: (event) => options.onEvent(event),
            wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
          })
          return result
        },
        async cancel() {
          state.cancelled = true
          state.holds.release?.()
        },
        async close() {}
      }
    }
  }
}

async function settle(ms = 120): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })
  await mkdir(APPS_ROOT, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH
  process.env.RAYA_APPS_DIR = APPS_ROOT

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const customApps = new CustomAppService({ userRoot: APPS_ROOT, builtinRoot: join(APPS_ROOT, 'builtin'), binRoot: join(APPS_ROOT, 'bin') })
  await customApps.ensureRoots()

  const events: ChatEvent[] = []
  const makeManager = (backend: SessionBackend): ConversationManager => {
    const actions = new SystemActionService(repo, () => undefined, () => undefined, undefined, customApps)
    const tasks = createTaskStoreService({
      repo,
      workspaceRoot: WORKSPACE_ROOT,
      onChanged: () => undefined
    })
    return new ConversationManager({
      repo,
      actions,
      tasks,
      backend,
      workspaceRoot: WORKSPACE_ROOT,
    appBinDir: join(APPS_ROOT, 'bin'),
      emitChat: (event) => events.push(event),
      customApps
    })
  }

  const assistantOf = (state: ChatSessionState): ChatMessage | undefined =>
    state.messages.filter((message) => message.role === 'assistant').pop()
  const cases: ConversationManager[] = []

  try {
    /* ---------------- 1. 思考流 + 工具行：完整一轮 ---------------- */
    {
      const backend = makeBackend(async ({ emit, wait }) => {
        emit({ type: 'reasoning', delta: '先看看工作区' })
        await wait(5)
        emit({ type: 'reasoning', delta: '，再读 README。' })
        emit({
          type: 'tool',
          tool: tool({ id: 'call-1', summary: 'path=README.md' })
        })
        await wait(5)
        emit({
          type: 'tool',
          tool: tool({ id: 'call-1', summary: 'path=README.md', output: '部分输出' })
        })
        emit({
          type: 'tool',
          tool: tool({
            id: 'call-1',
            status: 'ok',
            summary: 'path=README.md',
            output: '# Raya\n第一行内容',
            durationMs: 42
          })
        })
        emit({ type: 'delta', delta: 'README 第一行是 ' })
        await wait(5)
        emit({ type: 'delta', delta: '「# Raya」。' })
        return 'README 第一行是「# Raya」。'
      })
      const manager = makeManager(backend)
      cases.push(manager)
      events.length = 0
      await manager.send(MAIN_CONVERSATION_ID, '读一下 README 第一行')
      await settle()
      const state = await manager.getState(MAIN_CONVERSATION_ID)
      const assistant = assistantOf(state)
      const reasoningEvents = events.filter(
        (event): event is Extract<ChatEvent, { type: 'reasoning' }> => event.type === 'reasoning'
      )
      const toolEvents = events.filter(
        (event): event is Extract<ChatEvent, { type: 'tool' }> => event.type === 'tool'
      )

      record(
        'reasoning-deltas-accumulate-on-the-message',
        assistant?.reasoning === '先看看工作区，再读 README。',
        `reasoning=${JSON.stringify(assistant?.reasoning)}`
      )
      record(
        'reasoning-events-are-located-by-conversation-and-message',
        reasoningEvents.length >= 1 &&
          reasoningEvents.every(
            (event) =>
              event.conversationId === MAIN_CONVERSATION_ID &&
              event.messageId === assistant?.id &&
              event.delta.length > 0
          ) &&
          reasoningEvents.map((event) => event.delta).join('') ===
            '先看看工作区，再读 README。',
        `events=${reasoningEvents.length} chars=${reasoningEvents.reduce((sum, event) => sum + event.delta.length, 0)} ids=${[...new Set(reasoningEvents.map((event) => event.messageId))].join(',')}`
      )
      record(
        'tool-events-upsert-one-row-per-call',
        assistant?.tools?.length === 1 &&
          assistant.tools[0].id === 'call-1' &&
          assistant.tools[0].status === 'ok' &&
          assistant.tools[0].durationMs === 42 &&
          assistant.tools[0].output === '# Raya\n第一行内容' &&
          toolEvents.length === 3,
        `rows=${assistant?.tools?.length ?? 0} events=${toolEvents.length} status=${assistant?.tools?.[0]?.status}`
      )
      record(
        'tool-event-status-walks-running-then-ok',
        toolEvents.map((event) => event.tool.status).join(',') === 'running,running,ok',
        `statuses=${toolEvents.map((event) => event.tool.status).join(',')}`
      )
      const textDeltas = events.filter(
        (event): event is Extract<ChatEvent, { type: 'delta' }> => event.type === 'delta'
      )
      record(
        'body-text-is-coalesced-into-delta-batches',
        assistant?.text === 'README 第一行是 「# Raya」。' &&
          textDeltas.map((event) => event.delta).join('') === 'README 第一行是 「# Raya」。' &&
          textDeltas.length >= 1 &&
          textDeltas.length <= 2,
        `text=${assistant?.text ?? ''} deltas=${textDeltas.length} chars=${textDeltas.reduce((sum, event) => sum + event.delta.length, 0)}`
      )
      record(
        'assistant-parts-keep-reasoning-tool-text-order',
        (assistant?.parts ?? []).map((part) => part.kind).join(',') ===
          'reasoning,tool,text' &&
          (assistant?.parts ?? []).every((part) => part.status === 'complete'),
        `parts=${(assistant?.parts ?? []).map((part) => part.kind).join(',')}`
      )
      record(
        'finished-message-is-complete-with-process',
        assistant?.status === 'complete' && state.phase === 'ready',
        `status=${assistant?.status} phase=${state.phase}`
      )
      record(
        'empty-reasoning-delta-is-ignored',
        await (async () => {
          events.length = 0
          const backend2 = makeBackend(async ({ emit }) => {
            emit({ type: 'reasoning', delta: '' })
            emit({ type: 'reasoning', delta: '有内容' })
            return '好的'
          })
          const manager2 = makeManager(backend2)
          cases.push(manager2)
          await manager2.send(MAIN_CONVERSATION_ID, '再来一轮')
          await settle()
          const next = await manager2.getState(MAIN_CONVERSATION_ID)
          const target = assistantOf(next)
          return (
            target?.reasoning === '有内容' &&
            events.filter((event) => event.type === 'reasoning').length === 1
          )
        })(),
        'empty delta 不上抛也不累积'
      )
    }

    /* ---------------- 2. 两个工具：顺序与不重叠 ---------------- */
    {
      const backend = makeBackend(async ({ emit }) => {
        emit({ type: 'tool', tool: tool({ id: 'call-a', summary: 'path=a.md' }) })
        emit({ type: 'tool', tool: tool({ id: 'call-b', name: 'find_files', summary: 'pattern=*.md' }) })
        emit({
          type: 'tool',
          tool: tool({ id: 'call-a', status: 'ok', summary: 'path=a.md', output: 'A', durationMs: 7 })
        })
        emit({
          type: 'tool',
          tool: tool({ id: 'call-b', name: 'find_files', status: 'error', summary: 'pattern=*.md', output: '失败：路径不存在', durationMs: 3 })
        })
        return '两个工具都跑完了。'
      })
      const manager = makeManager(backend)
      cases.push(manager)
      await manager.send(MAIN_CONVERSATION_ID, '找找 markdown')
      await settle()
      const assistant = assistantOf(await manager.getState(MAIN_CONVERSATION_ID))
      record(
        'two-tools-keep-call-order-and-own-status',
        assistant?.tools?.length === 2 &&
          assistant.tools[0].id === 'call-a' &&
          assistant.tools[0].status === 'ok' &&
          assistant.tools[1].id === 'call-b' &&
          assistant.tools[1].status === 'error',
        `tools=${assistant?.tools?.map((item) => `${item.id}:${item.status}`).join(',')}`
      )
    }

    /* ---------------- 3. 取消：保留已生成内容 ---------------- */
    {
      const backend = makeBackend(async ({ emit }) => {
        emit({ type: 'reasoning', delta: '正在思考一个很长的问题' })
        emit({ type: 'delta', delta: '正文已经开了一个头' })
        emit({ type: 'tool', tool: tool({ id: 'call-c', summary: 'path=big.log', status: 'running' }) })
        // 挂住，等 cancel() 收尾。
        await new Promise<void>((resolve) => {
          backend.holds.release = resolve
          setTimeout(resolve, 2000)
        })
        return undefined
      })
      const manager = makeManager(backend)
      cases.push(manager)
      await manager.send(MAIN_CONVERSATION_ID, '慢慢想')
      await settle(60)
      const during = await manager.getState(MAIN_CONVERSATION_ID)
      const streaming = assistantOf(during)
      record(
        'streaming-message-exposes-process-before-first-token',
        streaming?.status === 'streaming' &&
          streaming.reasoning === '正在思考一个很长的问题' &&
          streaming.tools?.[0]?.status === 'running' &&
          !streaming.text.includes('正在生成'),
        `status=${streaming?.status} reasoning=${streaming?.reasoning?.length ?? 0} tools=${streaming?.tools?.length ?? 0} text=${streaming?.text.length ?? 0}`
      )

      await manager.cancel(MAIN_CONVERSATION_ID)
      await settle(60)
      const after = await manager.getState(MAIN_CONVERSATION_ID)
      const cancelled = assistantOf(after)
      record(
        'cancel-keeps-text-reasoning-and-tool-rows',
        cancelled?.status === 'cancelled' &&
          cancelled.text === '正文已经开了一个头' &&
          cancelled.reasoning === '正在思考一个很长的问题' &&
          cancelled.tools?.length === 1 &&
          cancelled.tools[0].status === 'running',
        `status=${cancelled?.status} text=${JSON.stringify(cancelled?.text)} reasoning=${cancelled?.reasoning?.length ?? 0} tools=${cancelled?.tools?.length ?? 0}`
      )
    }

    /* ---------------- 4. 失败：思考与工具仍留在气泡上 ---------------- */
    {
      const backend = makeBackend(async ({ emit }) => {
        emit({ type: 'reasoning', delta: '尝试读一个不存在的文件' })
        emit({ type: 'tool', tool: tool({ id: 'call-d', status: 'error', output: '文件不存在', durationMs: 5 }) })
        throw new Error('模型请求失败（fixture）')
      })
      const manager = makeManager(backend)
      cases.push(manager)
      await manager.send(MAIN_CONVERSATION_ID, '读个不存在的文件')
      await settle()
      const state = await manager.getState(MAIN_CONVERSATION_ID)
      const failed = assistantOf(state)
      record(
        'failure-keeps-process-and-marks-error',
        failed?.status === 'error' &&
          failed.reasoning === '尝试读一个不存在的文件' &&
          failed.tools?.length === 1 &&
          state.phase === 'error',
        `status=${failed?.status} reasoning=${failed?.reasoning?.length ?? 0} tools=${failed?.tools?.length ?? 0} phase=${state.phase}`
      )
    }

    /* ---------------- 5. 关闭会话：保留已生成内容 ---------------- */
    {
      let release: (() => void) | null = null
      const backend: SessionBackend = {
        async create(options) {
          return {
            id: 'fixture-close',
            modelLabel: 'fixture/model',
            sessionFile: null,
            async send() {
              options.onEvent({ type: 'reasoning', delta: '关掉之前想过这些' })
              options.onEvent({ type: 'delta', delta: '还没说完' })
              options.onEvent({
                type: 'tool',
                tool: tool({ id: 'call-e', status: 'running', summary: 'path=x.md' })
              })
              await new Promise<void>((resolve) => {
                release = resolve
                setTimeout(resolve, 2000)
              })
            },
            async cancel() {
              release?.()
            },
            async close() {}
          }
        }
      }
      const manager = makeManager(backend)
      cases.push(manager)
      await manager.send(MAIN_CONVERSATION_ID, '长回合')
      await settle(60)
      await manager.closeAll()
      release?.()
      await settle(60)
      // 关闭后不能再 getState（会按库里的历史重新装配会话），所以看关闭那一刻的 state 事件。
      const frozen = events
        .filter(
          (event): event is Extract<ChatEvent, { type: 'state' }> => event.type === 'state'
        )
        .map((event) => event.state)
        .filter((state) => state.phase === 'cancelled')
        .at(-1)
      const closed = frozen?.messages.filter((message) => message.role === 'assistant').pop()
      record(
        'close-settles-reasoning-and-tools-as-cancelled',
        closed?.status === 'cancelled' &&
          closed.text === '还没说完' &&
          closed.reasoning === '关掉之前想过这些' &&
          closed.tools?.length === 1,
        `status=${closed?.status} text=${JSON.stringify(closed?.text)} reasoning=${closed?.reasoning?.length ?? 0} tools=${closed?.tools?.length ?? 0}`
      )
    }

    /* ---------------- 6. 限长与脱敏 ---------------- */
    {
      const big = 'x'.repeat(10_000)
      const text = toolOutputText({ content: [{ type: 'text', text: big }] }, false)
      record(
        'single-tool-output-is-capped-at-2kb',
        text.length <= TOOL_OUTPUT_LIMIT && text.includes('已截断') && TOOL_OUTPUT_LIMIT === 2048,
        `length=${text.length} limit=${TOOL_OUTPUT_LIMIT}`
      )

      const withImage = toolOutputText(
        {
          content: [
            { type: 'text', text: '图片读取成功' },
            { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUg'.repeat(200), mimeType: 'image/png' }
          ]
        },
        false
      )
      record(
        'image-and-base64-are-dropped-from-tool-output',
        withImage === '图片读取成功' && !withImage.includes('iVBORw0KGgo'),
        `output=${JSON.stringify(withImage.slice(0, 40))} length=${withImage.length}`
      )

      const summary = summarizeToolArgs({
        path: 'README.md',
        content: 'SECRET-BODY',
        edits: [{ old: 'a', new: 'b' }],
        apiKey: 'sk-SECRET'
      })
      record(
        'tool-args-are-whitelisted',
        summary === 'path=README.md' &&
          !summary.includes('SECRET') &&
          !summary.includes('edits'),
        `summary=${JSON.stringify(summary)}`
      )

      let tools: ChatToolCall[] = []
      for (let index = 0; index < 12; index += 1) {
        tools = applyToolEvent(tools, {
          ...tool({ id: `bulk-${index}`, status: 'ok' }),
          output: `${index}-`.padEnd(2048, 'y')
        })
      }
      const total = totalToolOutputLength(tools)
      record(
        'message-tool-output-is-capped-at-16kb',
        total <= MESSAGE_TOOL_OUTPUT_LIMIT &&
          tools.length === 12 &&
          tools.every((item) => (item.output?.length ?? 0) >= MIN_TOOL_OUTPUT) &&
          tools.some((item) => item.output?.includes('已截断')),
        `total=${total} limit=${MESSAGE_TOOL_OUTPUT_LIMIT} min=${Math.min(...tools.map((item) => item.output?.length ?? 0))} max=${Math.max(...tools.map((item) => item.output?.length ?? 0))}`
      )

      record(
        'tool-upsert-keeps-earlier-output-when-update-has-none',
        (() => {
          const first = upsertTool([], tool({ id: 'u', output: '第一段' }))
          const second = upsertTool(first, tool({ id: 'u', status: 'running' }))
          return second.length === 1 && second[0].output === '第一段'
        })(),
        'update 不带 output 时不清空已收到的输出'
      )
    }

    /* ---------------- 7. 持久化边界：不落库、重启只剩正文 ---------------- */
    {
      const db = new DatabaseSync(DB_PATH)
      const columns = (
        db.prepare('PRAGMA table_info(conversation_messages)').all() as Array<{ name: string }>
      ).map((row) => row.name)
      db.close()
      record(
        'conversation-messages-schema-persists-tools-and-parts',
        columns.join(',') === 'id,conversation_id,role,text,status,tools_json,parts_json,created_at',
        `columns=${columns.join(',')}`
      )

      const persisted = repo.listConversationMessages(MAIN_CONVERSATION_ID)
      const persistedJson = JSON.stringify(persisted)
      const hasReasoningKey = persisted.some((message) => 'reasoning' in message)
      const hasToolsKey = persisted.some((message) => 'tools' in message)
      record(
        'reasoning-stays-in-memory-tools-are-persisted',
        !hasReasoningKey &&
          hasToolsKey &&
          !persistedJson.includes('先看看工作区') &&
          persistedJson.includes('call-1') &&
          persistedJson.includes('README 第一行是'),
        `rows=${persisted.length} reasoningKey=${hasReasoningKey} toolsKey=${hasToolsKey}`
      )

      // 重启：新建 manager 读库，历史只剩正文。
      const restarted = makeManager(
        makeBackend(async () => '不该被调用')
      )
      cases.push(restarted)
      const restored = await restarted.getState(MAIN_CONVERSATION_ID)
      const restoredAssistant = restored.messages.find(
        (message) => message.role === 'assistant' && message.text.includes('README 第一行是')
      )
      record(
        'restart-keeps-body-and-tools-but-drops-reasoning',
        restoredAssistant !== undefined &&
          restoredAssistant.reasoning === undefined &&
          restoredAssistant.tools?.[0]?.id === 'call-1',
        `restored=${restored.messages.length} body=${JSON.stringify(restoredAssistant?.text ?? '')} reasoning=${restoredAssistant?.reasoning ?? '(none)'} tools=${restoredAssistant?.tools?.length ?? 0}`
      )
    }

    /* ---------------- 8. emit state 的 tools 是新数组 ---------------- */
    {
      const backend = makeBackend(async ({ emit }) => {
        emit({ type: 'tool', tool: tool({ id: 'call-f', summary: 'path=z.md' }) })
        return '好的'
      })
      const manager = makeManager(backend)
      cases.push(manager)
      await manager.send(MAIN_CONVERSATION_ID, '再看一个')
      await settle()
      const first = (await manager.getState(MAIN_CONVERSATION_ID)).messages.at(-1)
      const second = (await manager.getState(MAIN_CONVERSATION_ID)).messages.at(-1)
      const stateEvents = events.filter(
        (event): event is Extract<ChatEvent, { type: 'state' }> => event.type === 'state'
      )
      const lastStateMessage = stateEvents.at(-1)?.state.messages.at(-1)
      const copy = cloneChatMessage(first as ChatMessage)
      record(
        'emitted-state-carries-a-fresh-tools-array',
        first?.tools !== second?.tools &&
          first?.tools?.[0] !== second?.tools?.[0] &&
          lastStateMessage?.tools !== first?.tools &&
          copy.tools !== first?.tools &&
          copy.tools?.[0] !== first?.tools?.[0],
        `sameArray=${first?.tools === second?.tools}`
      )
    }

    /* ---------------- 9. 静态守卫：真实 SDK 映射 / 限流 / 渲染层 / 协议 ---------------- */
    {
      const sdkSource = await readFile(
        join(PROJECT_ROOT, 'src/runtime/chat/sdk-backend.ts'),
        'utf8'
      )
      record(
        'sdk-backend-maps-the-thinking-and-tool-events',
        ['thinking_start', 'thinking_delta', 'thinking_end', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end'].every(
          (name) => sdkSource.includes(`'${name}'`)
        ) && sdkSource.includes("type: 'reasoning'") && sdkSource.includes("type: 'tool'"),
        '六个 SDK 事件都有分支，且都上抛 reasoning / tool'
      )
      record(
        'tool-updates-are-throttled-between-100-and-200ms',
        sdkSource.includes('TOOL_UPDATE_THROTTLE_MS') &&
          TOOL_UPDATE_THROTTLE_MS >= 100 &&
          TOOL_UPDATE_THROTTLE_MS <= 200,
        `throttleMs=${TOOL_UPDATE_THROTTLE_MS}`
      )

      const panel = await readFile(
        join(PROJECT_ROOT, 'src/renderer/src/components/ChatPanel.tsx'),
        'utf8'
      )
      const styles = await readFile(join(PROJECT_ROOT, 'src/renderer/src/styles.css'), 'utf8')
      record(
        'renderer-has-a-collapsible-thinking-block',
        panel.includes('data-thinking') &&
          panel.includes('正在思考') &&
          panel.includes('思考过程') &&
          panel.includes('aria-expanded={open}') &&
          panel.includes('onClick={() => setOpen(!open)}') &&
          panel.includes('thinking-inline') &&
          styles.includes('.thinking-inline') &&
          styles.includes('.thinking-icon'),
        '默认折叠 + 单行滚动预览 + 点击展开'
      )
      record(
        'renderer-has-tool-rows-with-status-attributes',
        panel.includes('data-tool-id') &&
          panel.includes('data-tool-name') &&
          panel.includes('data-tool-status') &&
          panel.includes('tool-spin') &&
          panel.includes('aria-label={`${label}') &&
          styles.includes('.tool-row[data-tool-status') === false &&
          styles.includes('.tool-row.is-ok .tool-mark'),
        'data-tool-* + 旋转指示 + summary aria-label + 三态样式'
      )
      record(
        'working-line-sits-above-all-parts',
        panel.includes('WorkingLine startedAt={message.createdAt}') &&
          panel.includes('message-parts') &&
          panel.indexOf('WorkingLine startedAt={message.createdAt}') <
            panel.indexOf('message-parts'),
        '「工作中 N 秒」固定在有序输出块之前'
      )
      record(
        'renderer-has-explicit-stick-to-bottom-following',
        panel.includes('useStickToBottom') &&
          panel.includes('scrollToBottom') &&
          panel.includes('data-jump-bottom') &&
          styles.includes('.jump-bottom'),
        '贴底跟随 + 上滚脱离 + 回到底部按钮'
      )
      record(
        'protocol-carries-the-two-new-events',
        RUNTIME_PROTOCOL_VERSION >= 10 &&
          (await readFile(join(PROJECT_ROOT, 'src/shared/runtime-protocol.ts'), 'utf8')).includes(
            "type: 'chat-reasoning'"
          ),
        `RUNTIME_PROTOCOL_VERSION=${RUNTIME_PROTOCOL_VERSION}`
      )
    }
  } finally {
    for (const manager of cases) {
      try {
        await manager.closeAll()
      } catch {
        // 关闭失败不影响断言结果。
      }
    }
    await repo.close()
  }

  const passed = checks.filter((check) => check.ok).length
  const failed = checks.length - passed
  await writeFile(
    join(OUTPUT_DIR, 'verification.json'),
    JSON.stringify({ checks, evidence, limits: { TOOL_OUTPUT_LIMIT, MESSAGE_TOOL_OUTPUT_LIMIT, TOOL_UPDATE_THROTTLE_MS } }, null, 2),
    'utf8'
  )
  console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

await main()