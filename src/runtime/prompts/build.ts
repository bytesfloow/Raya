/**
 * 系统提示词注册表。
 *
 * 所有角色都通过同一个 composePrompt 渲染：平台规则、角色规则、岗位模板、
 * 运行上下文和成员补充指令按固定顺序组合。新增提示词时优先新增 section，
 * 不要在别处再拼一整段 template literal。
 *
 * 修改任何 section 的文案、顺序或共享规则时，同步递增对应 spec 的版本号；
 * 调试快照会把它写进 promptVersion，方便定位行为变化。
 */
import type { BuiltPrompt, ChiefPromptContext, MainPromptContext, SessionPromptContext } from './types'
import { composePrompt } from './types'
import { chiefPromptSpec } from './sections/chief'
import { systemPromptSpec } from './sections/system'
import { sessionPromptSpec } from './sections/worker'

export const PROMPT_REGISTRY_VERSION = 'raya-prompts@1'

export function buildMainBotPrompt(context: MainPromptContext): BuiltPrompt {
  return composePrompt(systemPromptSpec, context)
}

export function buildChiefPrompt(context: ChiefPromptContext): BuiltPrompt {
  return composePrompt(chiefPromptSpec, context)
}

export function buildSessionPrompt(context: SessionPromptContext): BuiltPrompt {
  return composePrompt(sessionPromptSpec, context)
}
