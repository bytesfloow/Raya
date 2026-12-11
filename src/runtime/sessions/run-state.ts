/**
 * 成员会话的运行状态判定。
 *
 * 会话「这一轮跑到哪了」没有持久化字段，唯一可靠的痕迹是消息表：
 * 幕僚长下发的任务说明 / 追加要求是 user 消息，成员只在回合结算时写入 assistant 消息。
 * 所以「尾部有一条 user 消息，后面没有任何 assistant 回复」= 这一轮从未结算
 * （应用重启、进程被强杀、崩溃），正是幕僚长看到的「没回话」。
 *
 * 这里只做判定，不改数据；补提示与通知由 ConversationManager 负责。
 */
import type { ChatMessage, ChatSessionState } from '../../shared/chat'
import type { SessionStatus } from '../../shared/organization'

/** 中断提示的固定前缀：同一轮只补一次，重启后靠它去重。 */
export const SESSION_ABORTED_NOTICE_ID_PREFIX = 'system-aborted-'

export const SESSION_ABORTED_NOTICE_TEXT =
  '本轮执行被中断：成员没有结算这一轮（应用重启或进程异常退出）。产物可能已经落盘，请先核实产物，再决定重新下发要求或关闭会话。'

/** 会话此刻是否还在忙：正在生成、正在取消或还没建好。 */
export function isBusyPhase(phase: ChatSessionState['phase'] | undefined): boolean {
  return phase === 'streaming' || phase === 'cancelling' || phase === 'starting'
}

/** running 正在跑；done 这一轮已结算；aborted 上一轮没结算；idle 还没开始。 */
export type SessionRunState = 'idle' | 'running' | 'done' | 'aborted'

export interface SessionRunProbe {
  /** 最近一条幕僚长消息（任务说明 / 追加要求）。 */
  lastUser: ChatMessage | null
  /** 最近一条成员回复。 */
  lastAssistant: ChatMessage | null
  /** 幕僚长发过、但后面没有任何回复的那一条；为 null 表示这一轮已收口。 */
  danglingUser: ChatMessage | null
  /** 这一轮已经补过中断提示（据此避免重启后重复通知）。 */
  reconciled: boolean
  /** 这一轮看起来被中断了：没有回复，或回复停在未完成状态。 */
  orphaned: boolean
  /** 这一轮开始的时间：最近一条幕僚长消息的时间。 */
  startedAt: string | null
}

export function probeSessionRun(messages: ChatMessage[]): SessionRunProbe {
  let lastUserIndex = -1
  let lastAssistantIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    if (lastUserIndex < 0 && message.role === 'user') lastUserIndex = index
    if (lastAssistantIndex < 0 && message.role === 'assistant') lastAssistantIndex = index
    if (lastUserIndex >= 0 && lastAssistantIndex >= 0) break
  }

  const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] ?? null : null
  const lastAssistant =
    lastAssistantIndex >= 0 ? messages[lastAssistantIndex] ?? null : null
  const tail = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages.slice()
  const replyAfterUser = lastAssistantIndex > lastUserIndex ? lastAssistant : null
  const danglingUser = lastUser && !replyAfterUser ? lastUser : null
  const reconciled = tail.some(
    (message) =>
      message.role === 'system' &&
      message.id.startsWith(SESSION_ABORTED_NOTICE_ID_PREFIX)
  )
  const stalled =
    replyAfterUser !== null &&
    (replyAfterUser.status === 'cancelled' || replyAfterUser.status === 'streaming')

  return {
    lastUser,
    lastAssistant,
    danglingUser,
    reconciled,
    orphaned: danglingUser !== null || stalled,
    startedAt: lastUser?.createdAt ?? null
  }
}

/**
 * 运行态：失败会话直接算 aborted；进程还在生成就是 running；
 * 没有活着的过程但这一轮没结算，同样是 aborted。
 */
export function sessionRunState(input: {
  phase: ChatSessionState['phase'] | undefined
  sessionStatus: SessionStatus
  probe: SessionRunProbe
}): SessionRunState {
  if (input.sessionStatus === 'failed') return 'aborted'
  if (isBusyPhase(input.phase)) return 'running'
  if (input.probe.orphaned) return 'aborted'
  if (input.probe.lastAssistant) return 'done'
  return 'idle'
}

/**
 * 中断提示的 id 从被中断的那一轮推导，重复补不会产生第二条；
 * 已有同 id 的消息时返回 null。
 */
export function abortedNoticeFor(probe: SessionRunProbe): ChatMessage | null {
  if (!probe.orphaned || probe.reconciled) return null
  const anchor = probe.danglingUser?.id ?? probe.lastAssistant?.id
  if (!anchor) return null
  return {
    id: `${SESSION_ABORTED_NOTICE_ID_PREFIX}${anchor}`,
    role: 'system',
    text: SESSION_ABORTED_NOTICE_TEXT,
    status: 'complete',
    createdAt: new Date().toISOString()
  }
}
