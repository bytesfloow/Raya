/**
 * 系统提示词的结构化类型。
 *
 * 存储的单位是 section，不是最终字符串：每个 section 有稳定 id、来源、标题和
 * 渲染函数。运行时按注册表顺序拼成最终提示词，并保留每段的字数，供调试面板
 * 与快照测试定位问题。
 *
 * 章节约定：
 * - 身份（名称 / 简介）不算可编辑章节，但仍作为 section 注入；
 * - 内置章节 source=platform|role|context，不可改删；
 * - 默认章节「职责」与自定义章节 source=custom，可由幕僚长维护。
 */
import type { BotRecord, OrganizationView, SessionRecord } from '../../shared/organization'
import type { SkillPromptEntry } from '../../shared/skills'

export type PromptSectionSource = 'platform' | 'role' | 'context' | 'custom'

export interface PromptSectionInfo {
  id: string
  title: string
  source: PromptSectionSource
  chars: number
}

export interface BuiltPrompt {
  text: string
  version: string
  sections: PromptSectionInfo[]
}

export interface PromptSection<Context> {
  id: string
  title: string
  source: PromptSectionSource
  render: (context: Context) => string
}

export interface PromptSpec<Context> {
  version: string
  sections: Array<PromptSection<Context>>
}

export interface BasePromptContext {
  skills: SkillPromptEntry[]
}

export interface MainPromptContext extends BasePromptContext {
  mainBot: BotRecord
}

export interface ChiefPromptContext extends BasePromptContext {
  organization: OrganizationView
  chief: BotRecord
}

export interface SessionPromptContext extends BasePromptContext {
  organization: OrganizationView
  member: BotRecord
  session: SessionRecord
  chiefName: string
}

export function composePrompt<Context>(
  spec: PromptSpec<Context>,
  context: Context
): BuiltPrompt {
  const sections: PromptSectionInfo[] = []
  const parts: string[] = []
  for (const section of spec.sections) {
    const text = section.render(context).trim()
    if (!text) continue
    parts.push(text)
    sections.push({
      id: section.id,
      title: section.title,
      source: section.source,
      chars: text.length
    })
  }
  return {
    text: parts.join('\n\n'),
    version: spec.version,
    sections
  }
}
