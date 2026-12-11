/**
 * 幕僚长的会话域工具：查看成员状态、开启会话、发送消息、关闭会话。
 *
 * 协作方式：
 * - 每次开启会话都是全新上下文，一个任务对应一条会话；
 * - 返工或多轮对话用「发送消息」继续，不要为同一任务反复开新会话；
 * - 成员每轮结束会自动通知幕僚长并触发一次生成；
 * - 任务完成后必须关闭会话，关闭即自动归档上下文。
 *
 * 权限与写入路径仍然只有 ConversationManager / SessionStoreService 一条。
 */
import type { SessionRecord } from '../../shared/organization'
import type { AgentIdentity, SessionGateway } from './support'
import type { SessionToolContext } from '../sessions/context'
import { ToolArgumentError, textResult, toolFailure, type ToolResult } from './result'
import { booleanParam, requiredText, textParam } from './params'

export interface SessionToolOptions {
  identity: AgentIdentity
  gateway: SessionGateway
}

function contextFor(identity: AgentIdentity): SessionToolContext {
  if (!identity.organizationId) {
    throw new ToolArgumentError('当前会话没有团队身份，会话工具不可用。')
  }
  return {
    conversationId: identity.conversationId,
    organizationId: identity.organizationId,
    botId: identity.botId,
    isChief: identity.role === 'chief',
    currentSessionId: identity.sessionId
  }
}

function assertChief(identity: AgentIdentity): void {
  if (identity.role !== 'chief') {
    throw new ToolArgumentError('只有团队幕僚长可以使用会话工具。')
  }
}

function sessionSummary(session: SessionRecord) {
  return {
    sessionId: session.id,
    title: session.title,
    member: session.memberName,
    status: session.status,
    rounds: session.rounds,
    conversationId: session.conversationId
  }
}

function memberStatusTool(identity: AgentIdentity, gateway: SessionGateway): unknown {
  return {
    name: 'member_status',
    label: '查看成员状态',
    description:
      '查看本团队指定成员当前是否忙碌、每条未关闭会话进行了几轮、最近动态摘要，以及这些会话的任务标题。' +
      '同一成员可能同时有多条会话，这里逐条列出。',
    parameters: {
      type: 'object',
      properties: {
        member: { type: 'string', description: '目标成员的 id 或团队内唯一名称。' }
      },
      required: ['member'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      let member: string | null = null
      try {
        assertChief(identity)
        member = requiredText(params, 'member', '目标成员')
        const status = await gateway.memberStatus(contextFor(identity), { member })
        return textResult(JSON.stringify(status, null, 2), {
          memberId: status.memberId,
          busy: status.busy,
          openSessions: status.sessions.length
        })
      } catch (error) {
        return toolFailure('查看成员状态', member, error)
      }
    }
  }
}

function openSessionTool(identity: AgentIdentity, gateway: SessionGateway): unknown {
  return {
    name: 'open_session',
    label: '开启会话',
    description:
      '与本团队指定成员开启一条全新上下文的会话并下发任务，立即返回 sessionId。' +
      '一个任务对应一条会话：不要在同一条会话里塞多个不相关的任务。' +
      '成员完成这一轮后会自动通知你（成员名称、任务标题、会话 ID、回复全文），不需要你轮询。' +
      '任务完成后必须用 close_session 关闭会话。',
    parameters: {
      type: 'object',
      properties: {
        member: { type: 'string', description: '目标成员的 id 或团队内唯一名称。不能是自己。' },
        title: { type: 'string', description: '任务标题，短句即可。' },
        instructions: {
          type: 'string',
          description: '任务说明：目标、交付物、验收标准。不能为空。'
        }
      },
      required: ['member', 'title', 'instructions'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      let member: string | null = null
      try {
        assertChief(identity)
        member = requiredText(params, 'member', '目标成员')
        const session = await gateway.openSession(contextFor(identity), {
          member,
          title: requiredText(params, 'title', '任务标题'),
          instructions: requiredText(params, 'instructions', '任务说明')
        })
        return textResult(
          JSON.stringify(
            { ...sessionSummary(session), opened: true, note: '成员完成这一轮后会自动通知你。' },
            null,
            2
          ),
          { sessionId: session.id, conversationId: session.conversationId }
        )
      } catch (error) {
        return toolFailure('开启会话', member, error)
      }
    }
  }
}

function sendMessageTool(identity: AgentIdentity, gateway: SessionGateway): unknown {
  return {
    name: 'send_message',
    label: '发送消息',
    description:
      '向一条已开启的会话继续发送消息，用于返工、补充要求或多轮对话。' +
      '成员完成这一轮后会自动通知你。默认是排队：成员正在生成时，消息先可见，等它这一轮结束后再送达。' +
      '如果这条消息比成员手上的活更紧急，可以传 interrupt=true 插话：成员当前这一轮会被打断（已生成的部分保留，这一轮不计入轮次），你的消息立刻作为新的一轮发出去。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '目标会话的 sessionId。' },
        message: { type: 'string', description: '要发给成员的消息正文。不能为空。' },
        interrupt: {
          type: 'boolean',
          description: '为 true 时打断成员当前这一轮并立刻发送（插话）；默认 false，成员忙时排队。'
        }
      },
      required: ['session', 'message'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      let sessionId: string | null = null
      try {
        assertChief(identity)
        sessionId = requiredText(params, 'session', '会话 id')
        const result = await gateway.sendMessage(contextFor(identity), {
          sessionId,
          message: requiredText(params, 'message', '消息正文'),
          interrupt: booleanParam(params, 'interrupt')
        })
        return textResult(
          JSON.stringify(
            {
              ...sessionSummary(result.session),
              queued: result.queued,
              interrupted: result.interrupted
            },
            null,
            2
          ),
          { sessionId: result.session.id, queued: result.queued, interrupted: result.interrupted }
        )
      } catch (error) {
        return toolFailure('发送消息', sessionId, error)
      }
    }
  }
}

function closeSessionTool(identity: AgentIdentity, gateway: SessionGateway): unknown {
  return {
    name: 'close_session',
    label: '关闭会话',
    description:
      '关闭一条已完成的会话并自动归档它的上下文。任务完成后必须调用，否则成员下次开会话时上下文不干净。' +
      '关闭后该会话不能再发消息；归档正文只供用户查看，你不需要读它。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '要关闭的会话 sessionId。' },
        note: { type: 'string', description: '可选的关闭备注，会写进归档。' }
      },
      required: ['session'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      let sessionId: string | null = null
      try {
        assertChief(identity)
        sessionId = requiredText(params, 'session', '会话 id')
        const result = await gateway.closeSession(contextFor(identity), {
          sessionId,
          note: textParam(params, 'note')
        })
        return textResult(
          JSON.stringify(
            {
              ...sessionSummary(result.session),
              closed: true,
              archiveId: result.archive.id,
              archiveFile: result.archive.filePath
            },
            null,
            2
          ),
          { sessionId: result.session.id, archiveId: result.archive.id }
        )
      } catch (error) {
        return toolFailure('关闭会话', sessionId, error)
      }
    }
  }
}

export function createSessionTools(options: SessionToolOptions): unknown[] {
  const { identity, gateway } = options
  if (identity.role !== 'chief') return []
  return [
    memberStatusTool(identity, gateway),
    openSessionTool(identity, gateway),
    sendMessageTool(identity, gateway),
    closeSessionTool(identity, gateway)
  ]
}
