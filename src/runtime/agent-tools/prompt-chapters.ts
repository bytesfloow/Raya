/**
 * 幕僚长维护自身与本团队成员系统提示词章节的工具。
 *
 * 只能操作「职责」与自定义章节；内置章节只读。系统管家与成员不装配此工具。
 */
import type { BotRecord } from '../../shared/organization'
import type { AgentIdentity, AgentServices } from './support'
import { LookupError } from './support'
import { ToolArgumentError, textResult, toolFailure, type ToolResult } from './result'
import { actionParam, requiredText, textParam } from './params'
import { agentRoleForBot } from './support'

export interface PromptChapterToolOptions {
  identity: AgentIdentity
  services: AgentServices
}

const ACTIONS = ['list', 'add', 'update', 'delete', 'history'] as const

function assertChief(identity: AgentIdentity): void {
  if (identity.role !== 'chief') {
    throw new LookupError('forbidden', '只有团队幕僚长可以维护系统提示词章节。')
  }
  if (!identity.organizationId) {
    throw new LookupError('forbidden', '幕僚长缺少所属团队，无法维护提示词章节。')
  }
}

function resolveTargetBot(services: AgentServices, identity: AgentIdentity, memberRef?: string): BotRecord {
  const organization = services.repo.getOrganization(identity.organizationId!)
  if (!organization) throw new LookupError('not_found', '所属团队不存在。')

  if (!memberRef || !memberRef.trim()) {
    const self = organization.bots.find((bot) => bot.id === identity.botId)
    if (!self) throw new LookupError('not_found', '找不到幕僚长自己的 bot 记录。')
    return self
  }

  const text = memberRef.trim()
  const matches = organization.bots.filter((bot) => bot.id === text || bot.name === text)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    throw new ToolArgumentError(
      `成员「${text}」不唯一，请改用 bot id：${matches.map((bot) => bot.id).join('、')}。`
    )
  }
  throw new LookupError(
    'not_found',
    `「${text}」不是本团队成员；只能维护自己或本团队成员的提示词章节。`
  )
}

function actorOf(identity: AgentIdentity) {
  return { botId: identity.botId, name: identity.botName }
}

function markRefresh(services: AgentServices, botId: string): void {
  services.promptRefresh?.markBot(botId)
}

function managePromptChaptersTool(options: PromptChapterToolOptions): unknown {
  const { identity, services } = options

  return {
    name: 'manage_prompt_chapters',
    label: '维护提示词章节',
    description:
      '以章节为单位查询、添加、修改或删除系统提示词。只能操作自己或本团队成员；' +
      '可改「职责」与自定义章节，不能改身份（名称 / 简介）或内置章节（Raya 介绍、角色定位、团队介绍、技能目录、团队组织规则）。' +
      'action=list：查看当前章节；action=add：新增自定义章节（必填 title，可选 body）；' +
      'action=update：改职责或自定义章节（chapter 传「职责」或章节标题 / id；可改 title、body）；' +
      'action=delete：删除职责内容或自定义章节；action=history：查看修改记录。' +
      '修改后不会立刻生效，要等该对话下一次收到对方发来的新消息才换成新提示词。',
    exposure: 'direct',
    annotations: { readOnlyHint: false, openWorldHint: false },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ACTIONS],
          description: 'list / add / update / delete / history。'
        },
        member: {
          type: 'string',
          description: '目标成员 id 或名称；省略表示维护自己的提示词。'
        },
        chapter: {
          type: 'string',
          description: 'update / delete：章节标题或 id；职责章节传「职责」。'
        },
        title: {
          type: 'string',
          description: 'add 必填；update 可选：新的章节标题（职责不能改名）。'
        },
        body: {
          type: 'string',
          description: 'add / update：章节正文。'
        },
        limit: {
          type: 'number',
          description: 'history 可选：返回最近多少条记录，默认 20。'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let targetName: string | null = textParam(params, 'member') ?? identity.botName
      try {
        assertChief(identity)
        const action = actionParam(params, ACTIONS)
        const bot = resolveTargetBot(services, identity, textParam(params, 'member'))
        targetName = bot.name
        const actor = actorOf(identity)

        if (action === 'list') {
          const chapters = services.repo.listPromptChapterViews(bot.id)
          return textResult(
            JSON.stringify(
              {
                botId: bot.id,
                name: bot.name,
                role: agentRoleForBot(bot),
                identity: { name: bot.name, brief: bot.title },
                chapters
              },
              null,
              2
            ),
            { botId: bot.id, chapterCount: chapters.length }
          )
        }

        if (action === 'history') {
          const rawLimit = params.limit
          const limit =
            typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 20
          const revisions = services.repo.listPromptChapterRevisions(bot.id, limit)
          return textResult(
            JSON.stringify({ botId: bot.id, name: bot.name, revisions }, null, 2),
            { botId: bot.id, revisionCount: revisions.length }
          )
        }

        if (action === 'add') {
          const title = requiredText(params, 'title', '章节标题')
          const body = textParam(params, 'body') ?? ''
          const result = services.repo.addCustomPromptChapter(bot.id, { title, body }, actor)
          markRefresh(services, result.bot.id)
          return textResult(
            JSON.stringify(
              {
                status: 'ok',
                message: `已为「${result.bot.name}」添加章节「${result.chapter.title}」。下次该对话收到新消息时生效。`,
                chapter: result.chapter
              },
              null,
              2
            ),
            { botId: result.bot.id, chapterId: result.chapter.id }
          )
        }

        if (action === 'update') {
          const chapter = requiredText(params, 'chapter', '章节')
          const title = textParam(params, 'title')
          const body = textParam(params, 'body')
          if (title === undefined && body === undefined) {
            throw new ToolArgumentError('update 至少提供 title 或 body 之一。')
          }
          const result = services.repo.updateCustomPromptChapter(
            bot.id,
            {
              chapterIdOrTitle: chapter,
              ...(title !== undefined ? { title } : {}),
              ...(body !== undefined ? { body } : {})
            },
            actor
          )
          markRefresh(services, result.bot.id)
          return textResult(
            JSON.stringify(
              {
                status: 'ok',
                message: `已更新「${result.bot.name}」的章节「${result.chapter.title}」。下次该对话收到新消息时生效。`,
                chapter: result.chapter
              },
              null,
              2
            ),
            { botId: result.bot.id, chapterId: result.chapter.id }
          )
        }

        // delete
        const chapter = requiredText(params, 'chapter', '章节')
        const updated = services.repo.deleteCustomPromptChapter(bot.id, chapter, actor)
        markRefresh(services, updated.id)
        return textResult(
          JSON.stringify(
            {
              status: 'ok',
              message: `已删除「${updated.name}」的章节「${chapter}」。下次该对话收到新消息时生效。`,
              botId: updated.id
            },
            null,
            2
          ),
          { botId: updated.id }
        )
      } catch (error) {
        return toolFailure('维护提示词章节', targetName, error)
      }
    }
  }
}

export function createPromptChapterTools(options: PromptChapterToolOptions): unknown[] {
  return [managePromptChaptersTool(options)]
}
