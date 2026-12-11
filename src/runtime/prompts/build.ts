/**
 * 系统提示词注册表。
 *
 * 固定章节来自各角色的 PromptSpec；自定义章节按 bot.customChapters 动态追加。
 * 修改任何 section 的文案、顺序或共享规则时，同步递增对应 spec 的版本号。
 */
import type {
  BuiltPrompt,
  ChiefPromptContext,
  MainPromptContext,
  PromptSectionInfo,
  SessionPromptContext
} from './types'
import { composePrompt } from './types'
import { chiefPromptSpec } from './sections/chief'
import { systemPromptSpec } from './sections/system'
import { sessionPromptSpec } from './sections/worker'
import { expandCustomChapterSections } from './sections/shared'
import type { BotRecord } from '../../shared/organization'

export const PROMPT_REGISTRY_VERSION = 'raya-prompts@2'

function withCustomChapters(
  base: BuiltPrompt,
  bot: BotRecord
): BuiltPrompt {
  const extras = expandCustomChapterSections(bot.customChapters)
  if (extras.length === 0) return base
  const sections: PromptSectionInfo[] = [
    ...base.sections,
    ...extras.map((item) => ({
      id: item.id,
      title: item.title,
      source: item.source,
      chars: item.text.length
    }))
  ]
  const text = [base.text, ...extras.map((item) => item.text)].filter(Boolean).join('\n\n')
  return { text, version: base.version, sections }
}

export function buildMainBotPrompt(context: MainPromptContext): BuiltPrompt {
  return withCustomChapters(composePrompt(systemPromptSpec, context), context.mainBot)
}

export function buildChiefPrompt(context: ChiefPromptContext): BuiltPrompt {
  return withCustomChapters(composePrompt(chiefPromptSpec, context), context.chief)
}

export function buildSessionPrompt(context: SessionPromptContext): BuiltPrompt {
  return withCustomChapters(composePrompt(sessionPromptSpec, context), context.member)
}
