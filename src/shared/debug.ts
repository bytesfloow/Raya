/**
 * 会话调试信息。
 *
 * 快照在每轮会话开始时生成，只保留该轮实际生效的系统提示词与工具定义。
 * 这里只放可结构化克隆的普通对象：不包含 SDK 类型、函数实现或密钥。
 */

/** 工具的结构化定义；parameters / outputSchema 是 JSON Schema。 */
export interface DebugToolDefinition {
  name: string
  /** 面向界面的中文名；没有时与 name 相同。 */
  label: string
  description: string
  parameters: Record<string, unknown>
  /** direct 直接声明；deferred 由 tool_search 按需加载。 */
  exposure?: 'direct' | 'deferred'
  /** 该轮是否已激活（deferred 工具搜索命中前为 false）。 */
  active?: boolean
  annotations?: Record<string, unknown>
  promptGuidelines?: string[]
  outputSchema?: Record<string, unknown>
}

/** 系统提示词中一个 section 的来源与体量；用于调试面板定位内容。 */
export interface ChatDebugPromptSection {
  id: string
  title: string
  source: 'platform' | 'role' | 'profile' | 'context' | 'custom'
  chars: number
}

/** 一个会话最后一轮实际使用的系统提示词与工具。 */
export interface ChatDebugSnapshot {
  conversationId: string
  /** 快照生成时间（ISO 8601）。 */
  capturedAt: string
  /** 该轮使用的模型标识；无法解析时为空。 */
  model: string | null
  /** 该轮实际生效的完整系统提示词。 */
  systemPrompt: string
  /** 提示词注册表版本；旧快照可能没有。 */
  promptVersion?: string
  /** 系统提示词的分段来源；旧快照可能没有。 */
  promptSections?: ChatDebugPromptSection[]
  /** 当前注册的工具；active 标记是否已声明给模型。 */
  tools: DebugToolDefinition[]
}