/**
 * 多会话管理：Main bot + 每个组织一个 Chief 会话。
 *
 * conversationId 约定：
 * - `main`
 * - `chief:<organizationId>`
 *
 * 各会话拥有独立的工作目录、系统提示词、PI AgentSession 与消息状态。
 * Chief 的组织成员 / 配置变化后，会释放旧会话，下次发送时用新提示词重建。
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatEvent, ChatSessionState } from '../../shared/chat'
import {
  MAIN_CONVERSATION_ID,
  chiefConversationId,
  organizationIdFromConversation
} from '../../shared/chat'
import type { OrganizationRepository } from '../../persistence'
import type { ProposalPayload } from '../organization/proposals'
import type { SessionBackend } from './backend'
import { buildChiefSystemPrompt } from './prompts'
import { ConversationService } from './service'
import { MAIN_BOT_SYSTEM_PROMPT } from '../main-bot/prompt'
import { MAIN_BOT_TOOL_NAMES, createMainBotTools } from '../main-bot/tools'
import type { ProposalService } from '../organization/proposals'

interface ConversationManagerOptions {
  repo: OrganizationRepository
  proposals: ProposalService
  backend: SessionBackend
  workspaceRoot: string
  emitChat: (event: ChatEvent) => void
}

export class ConversationManager {
  private readonly repo: OrganizationRepository
  private readonly proposals: ProposalService
  private readonly backend: SessionBackend
  private readonly workspaceRoot: string
  private readonly emitChat: (event: ChatEvent) => void
  private readonly services = new Map<string, ConversationService>()
  private readonly creating = new Map<string, Promise<ConversationService>>()
  private readonly mainTools: unknown[]

  constructor(options: ConversationManagerOptions) {
    this.repo = options.repo
    this.proposals = options.proposals
    this.backend = options.backend
    this.workspaceRoot = options.workspaceRoot
    this.emitChat = options.emitChat
    this.mainTools = createMainBotTools({ repo: this.repo, proposals: this.proposals })
  }

  async getState(conversationId: string): Promise<ChatSessionState> {
    const service = await this.getService(conversationId)
    return service.getState()
  }

  async send(conversationId: string, text: string): Promise<ChatSessionState> {
    const service = await this.getService(conversationId)
    await service.startSend(text)
    return service.getState()
  }

  async cancel(conversationId: string): Promise<ChatSessionState> {
    const service = await this.getService(conversationId)
    await service.cancel()
    return service.getState()
  }

  async newConversation(conversationId: string): Promise<ChatSessionState> {
    const service = await this.getService(conversationId)
    await service.newConversation()
    return service.getState()
  }

  /** 预热 Main bot 会话；失败时把错误写在会话状态里，不阻塞 runtime 启动。 */
  async warmupMainBot(): Promise<void> {
    const service = await this.getService(MAIN_CONVERSATION_ID)
    await service.ensureSession().catch((error: unknown) => {
      console.error('[raya:chat] main bot warmup failed', error)
    })
  }

  /** 组织 Chief 配置 / 成员变化后重置对应会话。 */
  async resetOrganizationChief(organizationId: string, reason: string): Promise<void> {
    const conversationId = chiefConversationId(organizationId)
    const service = this.services.get(conversationId)
    if (!service) return

    const organization = this.repo.getOrganization(organizationId)
    const chief = organization?.bots.find((bot) => bot.isChief)
    if (!organization || !chief) {
      console.warn(`[raya:chat] cannot reset chief session, organization missing id=${organizationId}`)
      return
    }

    await service.resetForConfigChange(buildChiefSystemPrompt(organization, chief), reason)
    console.log(
      `[raya:chat] chief session reset organization=${organizationId} reason=${reason}`
    )
  }

  handleProposalApplied(payload: ProposalPayload, affectedOrganizationIds: string[]): void {
    const reason =
      payload.kind === 'update_organization'
        ? '组织配置已更新，Chief 会话已重置。'
        : '组织成员或 bot 配置已更新，Chief 会话已重置。'
    for (const organizationId of affectedOrganizationIds) {
      void this.resetOrganizationChief(organizationId, reason).catch((error: unknown) => {
        console.error(
          `[raya:chat] reset chief session failed organization=${organizationId}`,
          error
        )
      })
    }
  }

  /** 取消生成时释放该会话关联的待确认变更。 */
  cancelPendingFor(conversationId: string): void {
    if (conversationId === MAIN_CONVERSATION_ID) {
      this.proposals.cancelAll('用户取消了 Main bot 的生成，变更未生效。')
    }
  }

  async closeAll(): Promise<void> {
    const services = Array.from(this.services.values())
    this.services.clear()
    await Promise.all(
      services.map((service) =>
        service.close().catch((error: unknown) => {
          console.error('[raya:chat] close conversation failed', error)
        })
      )
    )
  }

  private async getService(conversationId: string): Promise<ConversationService> {
    const existing = this.services.get(conversationId)
    if (existing) return existing

    const creating = this.creating.get(conversationId)
    if (creating) return creating

    const promise = this.createService(conversationId)
    this.creating.set(conversationId, promise)
    try {
      const service = await promise
      this.services.set(conversationId, service)
      return service
    } finally {
      this.creating.delete(conversationId)
    }
  }

  private async createService(conversationId: string): Promise<ConversationService> {
    if (conversationId === MAIN_CONVERSATION_ID) {
      const mainBot = this.repo.getSnapshotBase().mainBot
      const workspaceDir = join(this.workspaceRoot, 'main-bot')
      await mkdir(workspaceDir, { recursive: true })
      const service = new ConversationService({
        conversationId,
        kind: 'main',
        subjectName: mainBot.name,
        subjectTitle: mainBot.title,
        organizationId: null,
        workspaceDir,
        systemPrompt: MAIN_BOT_SYSTEM_PROMPT,
        backend: this.backend,
        emit: this.emitChat,
        customTools: this.mainTools,
        toolNames: [...MAIN_BOT_TOOL_NAMES],
        onCancel: () => this.cancelPendingFor(conversationId)
      })
      console.log(`[raya:chat] main bot service created workspace=${workspaceDir}`)
      return service
    }

    const organizationId = organizationIdFromConversation(conversationId)
    if (!organizationId) {
      throw new Error('无法识别的会话标识。')
    }
    const organization = this.repo.getOrganization(organizationId)
    if (!organization) throw new Error('该会话所属的组织不存在。')
    const chief = organization.bots.find((bot) => bot.isChief)
    if (!chief) throw new Error('该组织没有 Chief，无法建立 Chief 会话。')

    const workspaceDir = join(this.workspaceRoot, 'orgs', organization.id, 'chief')
    await mkdir(workspaceDir, { recursive: true })
    const service = new ConversationService({
      conversationId,
      kind: 'chief',
      subjectName: chief.name,
      subjectTitle: chief.title,
      organizationId: organization.id,
      workspaceDir,
      systemPrompt: buildChiefSystemPrompt(organization, chief),
      backend: this.backend,
      emit: this.emitChat,
      onCancel: () => this.cancelPendingFor(conversationId)
    })
    console.log(
      `[raya:chat] chief service created organization=${organization.id} chief=${chief.id} workspace=${workspaceDir}`
    )
    return service
  }
}
