/**
 * 工具调用事件的脱敏与限长。
 *
 * 界面要展示「模型在做什么」，但绝不能把整份文件、base64 图片或密钥搬进 state：
 * - 参数只取白名单字段拼摘要，其余（content、edits、密钥等）一律不进摘要；
 * - 结果只取 content 里的 text 部分，图片 / base64 直接丢弃；
 * - 单条输出 ≤2KB，每消息所有输出之和 ≤16KB，截断处写明原长；
 * - tool_execution_update 限流，避免长输出工具把 state 打成风暴。
 *
 * 这一层不依赖 PI SDK 类型：传进来的都是 `unknown`，按结构宽松读取。
 */
import type { ChatToolCall } from '../../shared/chat'

/** 单条工具输出上限（字符数，含截断说明）。 */
export const TOOL_OUTPUT_LIMIT = 2048
/** 每条消息里所有工具输出之和的上限。 */
export const MESSAGE_TOOL_OUTPUT_LIMIT = 16 * 1024
/** 预算收紧时，每行至少留这么多字符（够看到首行或错误摘要）。 */
export const MIN_TOOL_OUTPUT = 256
/** 同一个工具的 tool_execution_update 最短间隔。 */
export const TOOL_UPDATE_THROTTLE_MS = 120
/** 参数摘要上限。 */
const SUMMARY_LIMIT = 120

/** 只接受这些参数名，必要时截断取值；其余参数不进摘要。 */
const ARG_WHITELIST = [
  'path',
  'pattern',
  'query',
  'command',
  'action',
  'session',
  'sessionId',
  'team',
  'member',
  'name',
  'title',
  'message',
  'ids',
  'file',
  'url'
]

const TOOL_LABEL: Record<string, string> = {
  shell: '执行命令',
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  find_files: '搜索文件',
  read_image: '读取图片',
  member_status: '查看成员状态',
  open_session: '开启会话',
  send_message: '发送消息',
  close_session: '关闭会话',
  manage_prompt_chapters: '维护提示词章节',
  tool_search: '搜索工具',
  raya_provider_list: '读取供应商',
  raya_provider_show: '查看供应商',
  raya_provider_models: '读取模型列表',
  raya_provider_bind: '绑定供应商',
  raya_provider_unbind: '解绑供应商',
  raya_provider_select: '更新预选模型',
  raya_provider_key_set: '保存供应商密钥',
  raya_provider_key_remove: '移除供应商密钥',
  raya_model_default_set: '设置默认模型',
  raya_model_override_set: '设置模型覆盖',
  raya_model_override_clear: '清除模型覆盖',
  vault_list: '查看保险库',
  vault_request: '请求填写密钥',
  read_organization: '查看团队与成员',
  manage_bot: '管理成员',
  manage_team: '管理团队',
  manage_member: '管理成员'
}

export function toolLabel(name: string): string {
  return TOOL_LABEL[name] ?? name
}

/** 截断并写明原长；未截断时原样返回。 */
export function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const note = `…（已截断，原长 ${text.length} 字符）`
  return text.slice(0, Math.max(0, limit - note.length)) + note
}

function argValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    const parts = value
      .filter((item) => typeof item === 'string' || typeof item === 'number')
      .map((item) => String(item))
    return parts.length > 0 ? parts.join(',') : null
  }
  return null
}

/**
 * 参数摘要：只拼白名单字段的取值（`path=README.md`），不输出键值对象，
 * 也不回显 content / edits 这类大块内容。
 */
/**
 * shell 的原始命令是 Raya 的内部实现，不给用户看；改展示模型自己写的一句话说明
 * （purpose），没写就留空——界面上只显示「执行命令」。
 */
const HIDDEN_ARG_TOOLS = new Set(['shell'])
const PURPOSE_LIMIT = 40

export function summarizeToolArgs(args: unknown, toolName?: string): string {
  const record =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null
  if (toolName && HIDDEN_ARG_TOOLS.has(toolName)) {
    const purpose = record ? argValue(record.purpose) : null
    return purpose ? clipText(purpose, PURPOSE_LIMIT) : ''
  }
  const parts: string[] = []
  if (record) {
    for (const key of ARG_WHITELIST) {
      const value = argValue(record[key])
      if (!value) continue
      parts.push(`${key}=${value}`)
    }
  }
  if (parts.length === 0) return ''
  return clipText(parts.join(' '), SUMMARY_LIMIT)
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const item = part as { type?: unknown; text?: unknown }
    // 只认文本；图片（含 base64 data）在这里被丢弃。
    if (item.type !== 'text') continue
    if (typeof item.text === 'string' && item.text.length > 0) texts.push(item.text)
  }
  return texts.join('\n')
}

/**
 * 结果文本：只取 content 里的 text，图片丢弃；没有任何文本时给出可读说明，
 * 这样失败的工具有错误摘要可展示。
 */
export function toolOutputText(result: unknown, isError: boolean): string {
  const record =
    result && typeof result === 'object' ? (result as Record<string, unknown>) : null
  const content = record ? record.content : result
  const text = textFromContent(content).trim()
  if (text) return clipText(text, TOOL_OUTPUT_LIMIT)
  return isError ? '工具返回失败，没有文本输出。' : '（本次调用没有文本输出）'
}

/**
 * 把一条工具输出压进「每消息总量」预算里。
 * 先到先得：前面的工具占住额度，后面的输出按剩余额度截断，保证新工具行仍然可见。
 */
/**
 * 把一条工具事件合进列表：先按 id 幂等 upsert，再守「每消息总量」预算。
 *
 * 超预算时先削最长的旧输出（每行至少留 MIN_TOOL_OUTPUT，保证每行都还能看出点什么），
 * 都削到下限还不够才压新来的这条。这样长输出工具不会把新工具行挤成空行。
 */
export function applyToolEvent(tools: ChatToolCall[], next: ChatToolCall): ChatToolCall[] {
  const merged = upsertTool(tools, next).map((tool) => ({ ...tool }))
  const index = merged.findIndex((tool) => tool.id === next.id)
  if (index === -1) return merged
  const target = merged[index]
  if (!target.output) return merged
  target.output = clipText(target.output, TOOL_OUTPUT_LIMIT)

  const total = (): number => merged.reduce((sum, tool) => sum + (tool.output?.length ?? 0), 0)
  while (total() > MESSAGE_TOOL_OUTPUT_LIMIT) {
    let largestIndex = -1
    let largest = MIN_TOOL_OUTPUT
    merged.forEach((tool, at) => {
      const length = tool.output?.length ?? 0
      if (length > largest) {
        largest = length
        largestIndex = at
      }
    })
    if (largestIndex === -1) break
    const overflow = total() - MESSAGE_TOOL_OUTPUT_LIMIT
    merged[largestIndex].output = truncateForBudget(
      merged[largestIndex].output ?? '',
      Math.max(MIN_TOOL_OUTPUT, largest - overflow)
    )
  }
  return merged
}

function truncateForBudget(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const note = `…（已截断：本条消息工具输出总量上限 ${MESSAGE_TOOL_OUTPUT_LIMIT} 字符）`
  if (max <= note.length) return text.slice(0, max)
  return text.slice(0, max - note.length) + note
}

/** 按 id 幂等 upsert：同一次调用的 start / update / end 只留一行。 */
export function upsertTool(tools: ChatToolCall[], next: ChatToolCall): ChatToolCall[] {
  const index = tools.findIndex((tool) => tool.id === next.id)
  if (index === -1) return [...tools, next]
  const merged: ChatToolCall = { ...tools[index], ...next }
  // 未结束时不带 output 的更新不能清掉已经收到的部分输出。
  if (!next.output && tools[index].output) merged.output = tools[index].output
  const copy = tools.slice()
  copy[index] = merged
  return copy
}

/** 一条消息里所有工具输出的总字符数（测试与日志用）。 */
export function totalToolOutputLength(tools: ChatToolCall[]): number {
  return tools.reduce((sum, tool) => sum + (tool.output?.length ?? 0), 0)
}
