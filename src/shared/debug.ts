/**
 * 会话调试信息。
 *
 * 快照在每轮会话开始时生成，只保留该轮实际生效的系统提示词、工具与工具包。
 * 这里只放可结构化克隆的普通对象：不包含 SDK 类型、函数实现或密钥。
 */
import type { AppCatalogEntry } from './apps'

/** 工具的结构化定义；parameters / outputSchema 是 JSON Schema。 */
export interface DebugToolDefinition {
  name: string
  /** 面向界面的中文名；没有时与 name 相同。 */
  label: string
  description: string
  parameters: Record<string, unknown>
  annotations?: Record<string, unknown>
  promptGuidelines?: string[]
  outputSchema?: Record<string, unknown>
}

/** 一个会话最后一轮实际使用的系统提示词与激活工具。 */
export interface ChatDebugSnapshot {
  conversationId: string
  /** 快照生成时间（ISO 8601）。 */
  capturedAt: string
  /** 该轮使用的模型标识；无法解析时为空。 */
  model: string | null
  /** 该轮实际生效的完整系统提示词。 */
  systemPrompt: string
  /** 该轮实际声明给模型的工具；只包含激活工具。 */
  tools: DebugToolDefinition[]
  /**
   * 该轮当前 agent 已启用的工具包；与系统提示词里的工具包目录一致。
   * 早期快照没有这个字段；读取方可以回退到当前 bot 的工具包目录。
   */
  apps?: AppCatalogEntry[]
}
