/**
 * 系统变更服务。
 *
 * 系统管家通过系统命令发起变更；界面上的成员 / 团队管理也走同一条路径。
 * 每次调用先校验当前数据，再直接写入 SQLite 或模型设置，不存在待确认状态。
 */
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { MAIN_CONVERSATION_ID } from '../../shared/chat'
import type {
  BotRecord,
  CopyMemberInput,
  CopyOrganizationInput,
  CreateBotInput,
  CreateOrganizationInput,
  DeleteBotInput,
  DeleteMemberInput,
  DeleteOrganizationInput,
  MoveMemberInput,
  NewBotDraft,
  SystemAction,
  SystemNotice,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../../shared/organization'
import type {
  CreatePromptProfileInput,
  DeletePromptProfileInput,
  UpdatePromptProfileInput
} from '../../shared/prompts'
import type { OrganizationRepository } from '../../persistence'
import type { ModelSettingsService } from '../settings/model-settings'
import type { SkillService } from '../skills/service'
import type { ToolAuthorizationService } from '../tools/authorization'

export type { SystemAction } from '../../shared/organization'

export interface AppliedAction {
  affectedOrganizationIds: string[]
  /** 工具、技能、角色模板或补充指令变化后需要重建会话的 bot。 */
  affectedBotIds?: string[]
  notices: SystemNotice[]
}

export interface SystemActionOptions {
  /** 需要真正清理磁盘时用：删除团队后连带删除它的工作区目录。 */
  workspaceRoot?: string
  /** 成员工具授权；编辑成员工具集时使用。 */
  toolAuthorization?: ToolAuthorizationService
  /** 成员技能可见性；编辑成员技能时使用。 */
  skills?: SkillService
}

export interface ActionOutcome {
  status: 'applied'
  message: string
}

function requireText(value: string | undefined, label: string): string {
  const text = (value ?? '').trim()
  if (!text) throw new Error(`${label}不能为空。`)
  return text
}

/** 系统管家是内置 bot：结构性变更一律拒绝。 */
function assertNotSystemBuiltin(bot: BotRecord, action: string): void {
  if (bot.isMain) throw new Error(`「${bot.name}」是系统管家，不属于任何团队，不能${action}。`)
}

function assertNotSystemTeam(organization: { name: string; isSystem: boolean }, action: string): void {
  if (organization.isSystem) throw new Error(`「${organization.name}」是系统团队，不能${action}。`)
}

function normalizeDraft(draft: NewBotDraft, label: string): NewBotDraft {
  return {
    name: requireText(draft.name, `${label}名称`),
    title: draft.title?.trim() || undefined,
    responsibilities: requireText(draft.responsibilities, `${label}职责说明`)
  }
}

export class SystemActionService {
  constructor(
    private readonly repo: OrganizationRepository,
    private readonly emitSnapshot: () => void,
    private readonly onApplied: (
      action: SystemAction,
      applied: AppliedAction
    ) => void | Promise<void>,
    private readonly modelSettings?: ModelSettingsService,
    private readonly options?: SystemActionOptions
  ) {}

  /** 校验并立即执行一次系统变更；失败直接抛出可读错误。 */
  async execute(action: SystemAction): Promise<ActionOutcome> {
    await this.validate(action)
    const applied = await this.applyPayload(action)
    this.emitSnapshot()
    let message = applied.text
    try {
      await this.onApplied(action, applied)
    } catch (error) {
      // 变更本身已经落库，但后续动作（会话重建 / 通知）失败：必须让结果如实说明。
      const detail = error instanceof Error ? error.message : String(error)
      console.error('[raya:org] onApplied failed', error)
      message = `${message}（变更已生效，但后续处理失败：${detail}）`
    }
    console.log(`[raya:org] action applied kind=${action.kind}: ${message}`)
    return { status: 'applied', message }
  }

  private async validate(action: SystemAction): Promise<void> {
    switch (action.kind) {
      case 'create_bot':
        await this.validateCreateBot(action.input)
        return
      case 'update_bot':
        await this.validateUpdateBot(action.input)
        return
      case 'delete_bot':
        this.validateDeleteBot(action.input)
        return
      case 'create_organization':
        this.validateCreateOrganization(action.input)
        return
      case 'update_organization':
        this.validateUpdateOrganization(action.input)
        return
      case 'move_member':
        this.validateMoveMember(action.input)
        return
      case 'copy_member':
        this.validateCopyMember(action.input)
        return
      case 'delete_member':
        this.validateDeleteMember(action.input)
        return
      case 'copy_organization':
        this.validateCopyOrganization(action.input)
        return
      case 'delete_organization':
        this.validateDeleteOrganization(action.input)
        return
      case 'create_prompt_profile':
        this.validateCreatePromptProfile(action.input)
        return
      case 'update_prompt_profile':
        this.validateUpdatePromptProfile(action.input)
        return
      case 'delete_prompt_profile':
        this.validateDeletePromptProfile(action.input)
        return
      case 'model_settings':
        if (!this.modelSettings) throw new Error('模型设置服务尚未初始化。')
        return
    }
  }

  private async validateCreateBot(input: CreateBotInput): Promise<void> {
    const name = requireText(input.name, 'bot 名称')
    const organizationId =
      input.organizationId === undefined ? this.repo.getCurrentOrganizationId() : input.organizationId
    const organization = organizationId ? this.repo.getOrganization(organizationId) : null
    if (organizationId && !organization) throw new Error('指定的团队不存在。')
    if (organization) assertNotSystemTeam(organization, '接收新创建的普通成员')
    if (organization && organization.bots.some((bot) => bot.name === name)) {
      throw new Error(`团队内已存在同名 bot：「${name}」。`)
    }
    requireText(input.responsibilities, '职责说明')
    if (input.promptProfileId) {
      const profile = this.repo.getPromptProfile(input.promptProfileId)
      if (!profile) throw new Error('要分配的角色模板不存在。')
      if (profile.appliesTo !== 'any' && profile.appliesTo !== 'worker') {
        throw new Error(`角色模板「${profile.name}」不适用于普通成员。`)
      }
    }
    await this.validateBotResources('worker', input.toolIds, input.skillIds)
  }

  private async validateUpdateBot(input: UpdateBotInput): Promise<void> {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要修改的 bot 不存在。')
    assertNotSystemBuiltin(bot, '通过团队管理工具修改')
    const role = bot.isChief ? 'chief' : 'worker'
    await this.validateBotResources(role, input.toolIds, input.skillIds)

    const nextName = input.name === undefined ? bot.name : requireText(input.name, 'bot 名称')
    const nextTitle = input.title === undefined ? bot.title : input.title.trim() || '成员'
    const nextResponsibilities =
      input.responsibilities === undefined
        ? bot.responsibilities
        : requireText(input.responsibilities, '职责说明')
    const nextSystemPrompt =
      input.systemPrompt === undefined ? bot.systemPrompt : input.systemPrompt.trim()
    const nextPromptProfileId =
      input.promptProfileId === undefined ? bot.promptProfileId : input.promptProfileId

    let nextOrganizationId = bot.organizationId
    let changed =
      nextName !== bot.name ||
      nextTitle !== bot.title ||
      nextResponsibilities !== bot.responsibilities ||
      nextSystemPrompt !== bot.systemPrompt ||
      nextPromptProfileId !== bot.promptProfileId ||
      input.toolIds !== undefined ||
      input.skillIds !== undefined

    if (input.organizationId !== undefined && input.organizationId !== bot.organizationId) {
      if (bot.isChief) {
        throw new Error('Chief 不能直接更换所属团队，请先通过「修改团队」调整 Chief。')
      }
      if (input.organizationId === null) {
        nextOrganizationId = null
        changed = true
      } else {
        if (bot.organizationId !== null) {
          throw new Error(
            `「${bot.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先在原团队中移除。`
          )
        }
        const target = this.repo.getOrganization(input.organizationId)
        if (!target) throw new Error('目标团队不存在。')
        if (target.bots.some((item) => item.name === nextName)) {
          throw new Error(`目标团队内已存在同名 bot：「${nextName}」。`)
        }
        nextOrganizationId = target.id
        changed = true
      }
    }

    if (!changed) throw new Error('没有检测到需要修改的内容。')

    if (input.promptProfileId) {
      const profile = this.repo.getPromptProfile(input.promptProfileId)
      if (!profile) throw new Error('要分配的角色模板不存在。')
      if (profile.appliesTo !== 'any' && profile.appliesTo !== role) {
        throw new Error(
          `角色模板「${profile.name}」只适用于 ${profile.appliesTo === 'chief' ? 'Chief' : '成员'}，不能分配给当前角色。`
        )
      }
    }

    if (nextOrganizationId && nextName !== bot.name) {
      const target = this.repo.getOrganization(nextOrganizationId)
      if (target?.bots.some((item) => item.id !== bot.id && item.name === nextName)) {
        throw new Error(`团队内已存在同名 bot：「${nextName}」。`)
      }
    }
  }

  /** 工具 / 技能资源在落库前校验，避免 bot 已经创建或修改后才失败。 */
  private async validateBotResources(
    role: 'chief' | 'worker',
    toolIds: string[] | undefined,
    skillIds: string[] | undefined
  ): Promise<void> {
    if (toolIds !== undefined) {
      if (!this.options?.toolAuthorization) throw new Error('工具授权服务尚未初始化。')
      this.options.toolAuthorization.validateSelection(role, toolIds)
    }
    if (skillIds !== undefined) {
      if (!this.options?.skills) throw new Error('技能服务尚未初始化。')
      await this.options.skills.validateBotSelection(skillIds)
    }
  }

  private validateDeleteBot(input: DeleteBotInput): void {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要删除的 bot 不存在。')
    assertNotSystemBuiltin(bot, '删除')
    if (bot.isChief) {
      throw new Error(
        `「${bot.name}」是所属团队的 Chief，不能直接删除。请先修改该团队的 Chief，再删除这个 bot。`
      )
    }
    this.assertNoUnarchivedTasks(bot, '删除')
  }

  private validateCreateOrganization(input: CreateOrganizationInput): void {
    const name = requireText(input.name, '团队名称')
    const existing = this.repo.listOrganizations().find((org) => org.name === name)
    if (existing) throw new Error(`已存在同名团队：「${name}」。`)

    const hasExistingChief = Boolean(input.existingChiefBotId)
    const hasNewChief = Boolean(input.newChief)
    if (hasExistingChief === hasNewChief) {
      throw new Error('创建团队时必须且只能指定一种 Chief：已有 bot 或新建 bot。')
    }

    const memberNames = new Set<string>()
    if (input.existingChiefBotId) {
      const chief = this.repo.getBot(input.existingChiefBotId)
      if (!chief) throw new Error('指定的 Chief bot 不存在。')
      assertNotSystemBuiltin(chief, '作为团队 Chief')
      if (chief.organizationId !== null) {
        throw new Error(
          `「${chief.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先把它从原团队移除。`
        )
      }
      memberNames.add(chief.name)
    } else {
      const draft = normalizeDraft(input.newChief!, 'Chief ')
      memberNames.add(draft.name)
    }

    for (const rawDraft of input.newMembers ?? []) {
      const draft = normalizeDraft(rawDraft, '成员')
      if (memberNames.has(draft.name)) throw new Error(`团队内 bot 名称重复：「${draft.name}」。`)
      memberNames.add(draft.name)
    }

    for (const memberId of Array.from(new Set(input.existingMemberBotIds ?? []))) {
      const member = this.repo.getBot(memberId)
      if (!member) throw new Error('指定的成员 bot 不存在。')
      assertNotSystemBuiltin(member, '作为团队成员')
      if (member.organizationId !== null) {
        throw new Error(
          `「${member.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先把它从原团队移除。`
        )
      }
      if (memberNames.has(member.name)) throw new Error(`团队内 bot 名称重复：「${member.name}」。`)
      memberNames.add(member.name)
    }
  }

  private validateUpdateOrganization(input: UpdateOrganizationInput): void {
    const organization = this.repo.getOrganization(input.organizationId)
    if (!organization) throw new Error('要修改的团队不存在。')

    const currentChief = organization.bots.find((bot) => bot.isChief)
    if (!currentChief) throw new Error('团队缺少 Chief，数据不完整。')

    const nextName =
      input.name === undefined ? organization.name : requireText(input.name, '团队名称')
    const nextDescription =
      input.description === undefined ? organization.description : input.description.trim()
    if (nextName !== organization.name) {
      const duplicate = this.repo
        .listOrganizations()
        .some((org) => org.id !== organization.id && org.name === nextName)
      if (duplicate) throw new Error(`已存在同名团队：「${nextName}」。`)
    }

    let nextChief = currentChief
    let changed = nextName !== organization.name || nextDescription !== organization.description
    if (input.chiefBotId !== undefined && input.chiefBotId !== currentChief.id) {
      if (organization.isSystem) {
        throw new Error(`「${organization.name}」的内置 Chief 不能更换。`)
      }
      const candidate = organization.bots.find((bot) => bot.id === input.chiefBotId)
      if (!candidate) {
        const outsider = this.repo.getBot(input.chiefBotId)
        if (outsider) assertNotSystemBuiltin(outsider, '作为团队 Chief')
        throw new Error('新的 Chief 必须是当前团队的成员。')
      }
      assertNotSystemBuiltin(candidate, '作为团队 Chief')
      nextChief = candidate
      changed = true
    }

    if (organization.isSystem && (input.addMemberBotIds?.length ?? 0) > 0) {
      throw new Error(`「${organization.name}」是系统团队，成员固定，不能新增成员。`)
    }

    const addMembers = Array.from(new Set(input.addMemberBotIds ?? [])).map((id) => {
      const bot = this.repo.getBot(id)
      if (!bot) throw new Error('要加入团队的 bot 不存在。')
      assertNotSystemBuiltin(bot, '加入团队')
      if (bot.organizationId !== null) {
        throw new Error(`「${bot.name}」已属于其他团队，本阶段不支持从其他团队移入。`)
      }
      return bot
    })

    const removeMembers = Array.from(new Set(input.removeMemberBotIds ?? [])).map((id) => {
      const bot = organization.bots.find((item) => item.id === id)
      if (!bot) throw new Error('要移出团队的 bot 不属于这个团队。')
      if (bot.id === nextChief.id) throw new Error('不能把 Chief 移出团队，请先更换 Chief。')
      assertNotSystemBuiltin(bot, '移出团队')
      return bot
    })

    const removedIds = new Set(removeMembers.map((bot) => bot.id))
    const finalNames = new Set<string>()
    for (const bot of organization.bots) {
      if (removedIds.has(bot.id)) continue
      if (finalNames.has(bot.name)) {
        throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
    }
    for (const bot of addMembers) {
      if (finalNames.has(bot.name)) {
        throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
    }

    if (!changed && addMembers.length === 0 && removeMembers.length === 0) {
      throw new Error('没有检测到需要修改的内容。')
    }
  }

  private validateMoveMember(input: MoveMemberInput): void {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要移动的成员不存在。')
    if (bot.isChief) {
      throw new Error(`「${bot.name}」是 Chief，不能单独移动；只能复制或删除整个团队。`)
    }
    assertNotSystemBuiltin(bot, '移动')
    if (!bot.organizationId) throw new Error(`「${bot.name}」还没有所属团队，不能移动。`)
    if (bot.organizationId === input.toOrganizationId) throw new Error('目标团队不能是当前团队。')
    const from = this.repo.getOrganization(bot.organizationId)
    const target = this.repo.getOrganization(input.toOrganizationId)
    if (!from || !target) throw new Error('原团队或目标团队不存在。')
    assertNotSystemTeam(target, '作为成员移动的目标团队')
    this.assertNoUnarchivedTasks(bot, '移动')
    if (target.bots.some((item) => item.name === bot.name)) {
      throw new Error(`目标团队「${target.name}」已有同名成员「${bot.name}」，请先改名。`)
    }
  }

  private validateCopyMember(input: CopyMemberInput): void {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要复制的成员不存在。')
    if (bot.isChief) {
      throw new Error(`「${bot.name}」是 Chief，不能单独复制；只能复制整个团队。`)
    }
    assertNotSystemBuiltin(bot, '复制')
    const target = this.repo.getOrganization(input.toOrganizationId)
    if (!target) throw new Error('目标团队不存在。')
    assertNotSystemTeam(target, '作为成员复制的目标团队')
    const name = requireText(input.name, '新成员名称')
    if (target.bots.some((item) => item.name === name)) {
      throw new Error(`「${target.name}」里已有同名成员「${name}」，请换一个名称再复制。`)
    }
  }

  private validateDeleteMember(input: DeleteMemberInput): void {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要删除的成员不存在。')
    if (bot.isChief) {
      throw new Error(`「${bot.name}」是 Chief，不能单独删除；只能删除整个团队。`)
    }
    assertNotSystemBuiltin(bot, '删除')
    this.assertNoUnarchivedTasks(bot, '删除')
  }

  private validateCopyOrganization(input: CopyOrganizationInput): void {
    const source = this.repo.getOrganization(input.organizationId)
    if (!source) throw new Error('要复制的团队不存在。')
    assertNotSystemTeam(source, '复制')
    const name = requireText(input.name, '新团队名称')
    if (this.repo.listOrganizations().some((org) => org.name === name)) {
      throw new Error(`已存在同名团队：「${name}」。请换一个名称。`)
    }
  }

  private validateDeleteOrganization(input: DeleteOrganizationInput): void {
    const organization = this.repo.getOrganization(input.organizationId)
    if (!organization) throw new Error('要删除的团队不存在。')
    assertNotSystemTeam(organization, '删除')
  }

  private validateCreatePromptProfile(input: CreatePromptProfileInput): void {
    requireText(input.name, '角色模板名称')
    // 内容字段的结构与长度由持久化层统一校验，避免界面 / 系统管家两套规则。
  }

  private validateUpdatePromptProfile(input: UpdatePromptProfileInput): void {
    if (!this.repo.getPromptProfile(input.profileId)) throw new Error('要修改的角色模板不存在。')
    if (input.name !== undefined) requireText(input.name, '角色模板名称')
  }

  private validateDeletePromptProfile(input: DeletePromptProfileInput): void {
    if (!this.repo.getPromptProfile(input.profileId)) throw new Error('要删除的角色模板不存在。')
  }

  private botIdsUsingPromptProfile(profileId: string): string[] {
    const base = this.repo.getSnapshotBase()
    const bots = [...base.organizations.flatMap((organization) => organization.bots), ...base.unassignedBots]
    return bots.filter((bot) => bot.promptProfileId === profileId).map((bot) => bot.id)
  }

  private assertNoUnarchivedTasks(bot: BotRecord, action: string): void {
    const tasks = this.repo.listTasks().filter(
      (task) => task.executorBotId === bot.id && task.status !== 'archived'
    )
    if (tasks.length === 0) return
    const working = tasks.filter(
      (task) => task.status === 'dispatched' || task.status === 'working'
    ).length
    const reported = tasks.filter((task) => task.status === 'reported').length
    const failed = tasks.filter((task) => task.status === 'failed').length
    const parts = [
      working ? `${working} 项进行中` : '',
      reported ? `${reported} 项已汇报未归档` : '',
      failed ? `${failed} 项失败未归档` : ''
    ].filter(Boolean)
    throw new Error(
      `现在不能${action}「${bot.name}」：还有 ${tasks.length} 项未归档任务（${parts.join('，')}）。请先处理或归档这些任务，再${action}这位成员。`
    )
  }

  private organizationName(organizationId: string | null): string {
    if (!organizationId) return '未分配'
    return this.repo.getOrganization(organizationId)?.name ?? '未知团队'
  }

  /** 每一次变更都要在系统管家的会话里留下一条结果通知。 */
  private mainNotice(text: string): SystemNotice[] {
    return [{ conversationId: MAIN_CONVERSATION_ID, text }]
  }

  /** 删除团队后真正清掉磁盘上的工作区目录；失败时返回可读原因。 */
  private async removeOrganizationFiles(organizationId: string): Promise<string | null> {
    const root = this.options?.workspaceRoot
    if (!root) return null
    const directory = join(root, 'orgs', organizationId)
    try {
      await rm(directory, { recursive: true, force: true })
      return null
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[raya:org] remove organization files failed org=${organizationId}`, error)
      return detail
    }
  }

  /** 成员工具 / 技能配置在 bot 创建或资料更新之后落库。 */
  private async applyBotResources(
    botId: string,
    toolIds: string[] | undefined,
    skillIds: string[] | undefined
  ): Promise<void> {
    if (toolIds !== undefined) {
      if (!this.options?.toolAuthorization) throw new Error('工具授权服务尚未初始化。')
      this.options.toolAuthorization.setBotToolGrants(botId, toolIds)
    }
    if (skillIds !== undefined) {
      if (!this.options?.skills) throw new Error('技能服务尚未初始化。')
      await this.options.skills.setBotSkillVisibility(botId, skillIds)
    }
  }

  /** bot / 团队消失后，把它的「单独模型设置」一并清掉，避免残留。 */
  private pruneModelOverrides(): void {
    try {
      this.modelSettings?.pruneOverrides()
    } catch (error) {
      console.error('[raya:org] prune model overrides failed', error)
    }
  }

  private async applyPayload(action: SystemAction): Promise<AppliedAction & { text: string }> {
    switch (action.kind) {
      case 'create_bot': {
        const bot = this.repo.createBot(action.input)
        await this.applyBotResources(bot.id, action.input.toolIds, action.input.skillIds)
        const text = `已创建 bot「${bot.name}」（${bot.title}），所属团队：${this.organizationName(bot.organizationId)}。`
        return {
          text,
          affectedOrganizationIds: bot.organizationId ? [bot.organizationId] : [],
          affectedBotIds: [bot.id],
          notices: this.mainNotice(text)
        }
      }
      case 'update_bot': {
        const before = this.repo.getBot(action.input.botId)
        if (!before) throw new Error('要修改的 bot 已不存在。')
        const hasProfileInput =
          action.input.name !== undefined ||
          action.input.title !== undefined ||
          action.input.responsibilities !== undefined ||
          action.input.systemPrompt !== undefined ||
          action.input.promptProfileId !== undefined ||
          action.input.organizationId !== undefined
        let bot = before
        if (hasProfileInput) {
          try {
            bot = this.repo.updateBot(action.input)
          } catch (error) {
            // 只改工具 / 技能时 profile 可能与当前完全一致；资源仍然要落库。
            const unchanged =
              error instanceof Error && error.message === '没有检测到需要修改的内容。'
            const hasResources =
              action.input.toolIds !== undefined || action.input.skillIds !== undefined
            if (!unchanged || !hasResources) throw error
          }
        }
        await this.applyBotResources(bot.id, action.input.toolIds, action.input.skillIds)
        const affected = [before.organizationId ?? null, bot.organizationId].filter(
          (id): id is string => Boolean(id)
        )
        const text = `已更新 bot「${bot.name}」：${bot.title}；所属团队：${this.organizationName(bot.organizationId)}。`
        return {
          text,
          affectedOrganizationIds: Array.from(new Set(affected)),
          affectedBotIds: [bot.id],
          notices: this.mainNotice(text)
        }
      }
      case 'delete_bot': {
        const bot = this.repo.getBot(action.input.botId)
        const name = bot?.name ?? action.input.botId
        const organizationId = bot?.organizationId ?? null
        const organizationName = this.organizationName(organizationId)
        this.repo.deleteBot(action.input)
        this.pruneModelOverrides()
        const text = organizationId
          ? `已从「${organizationName}」删除成员 ${name}。`
          : `已删除 bot「${name}」。`
        return {
          text,
          affectedOrganizationIds: organizationId ? [organizationId] : [],
          notices: organizationId
            ? [
                {
                  conversationId: `chief:${organizationId}`,
                  text: `${name} 已从本团队删除。`
                },
                ...this.mainNotice(text)
              ]
            : this.mainNotice(text)
        }
      }
      case 'create_organization': {
        const organization = this.repo.createOrganization(action.input)
        const chief = organization.bots.find((bot) => bot.isChief)
        const text = `已创建团队「${organization.name}」，Chief：${chief?.name ?? '未识别'}，成员 ${organization.bots.length} 个。`
        return {
          text,
          affectedOrganizationIds: [],
          notices: this.mainNotice(text)
        }
      }
      case 'update_organization': {
        const before = this.repo.getOrganization(action.input.organizationId)
        const organization = this.repo.updateOrganization(action.input)
        const chief = organization.bots.find((bot) => bot.isChief)
        const affectedBotIds = new Set([
          ...(before?.bots ?? []).map((bot) => bot.id),
          ...organization.bots.map((bot) => bot.id)
        ])
        const text = `已更新团队「${organization.name}」，Chief：${chief?.name ?? '未识别'}，成员 ${organization.bots.length} 个。`
        return {
          text,
          affectedOrganizationIds: [organization.id],
          affectedBotIds: Array.from(affectedBotIds),
          notices: this.mainNotice(text)
        }
      }
      case 'move_member': {
        const bot = this.repo.getBot(action.input.botId)
        if (!bot || !bot.organizationId) throw new Error('要移动的成员已不存在。')
        const fromId = bot.organizationId
        const fromName = this.organizationName(fromId)
        const to = this.repo.getOrganization(action.input.toOrganizationId)
        if (!to) throw new Error('目标团队已不存在。')
        const name = bot.name
        this.repo.moveMember(action.input)
        return {
          text: `已将「${fromName}」的 ${name} 移至「${to.name}」。`,
          affectedOrganizationIds: [fromId, to.id],
          notices: [
            {
              conversationId: `chief:${fromId}`,
              text: `${name} 已从本团队移至「${to.name}」。`
            },
            {
              conversationId: `chief:${to.id}`,
              text: `${name} 已从「${fromName}」移入本团队。`
            },
            {
              conversationId: MAIN_CONVERSATION_ID,
              text: `已将「${fromName}」的 ${name} 移至「${to.name}」。`
            }
          ]
        }
      }
      case 'copy_member': {
        const bot = this.repo.getBot(action.input.botId)
        if (!bot) throw new Error('要复制的成员已不存在。')
        const created = this.repo.copyMember(action.input)
        const text = `已将「${bot.name}」复制到「${this.organizationName(created.organizationId)}」，新成员名为「${created.name}」。`
        return {
          text,
          affectedOrganizationIds: created.organizationId ? [created.organizationId] : [],
          notices: this.mainNotice(text)
        }
      }
      case 'delete_member': {
        const bot = this.repo.getBot(action.input.botId)
        if (!bot) throw new Error('要删除的成员已不存在。')
        const name = bot.name
        const organizationId = bot.organizationId
        const organizationName = this.organizationName(organizationId)
        this.repo.deleteMember(action.input)
        this.pruneModelOverrides()
        const text = organizationId
          ? `已从「${organizationName}」删除成员 ${name}。`
          : `已删除 bot「${name}」。`
        return {
          text,
          affectedOrganizationIds: organizationId ? [organizationId] : [],
          notices: organizationId
            ? [
                {
                  conversationId: `chief:${organizationId}`,
                  text: `${name} 已从本团队删除。`
                },
                ...this.mainNotice(text)
              ]
            : this.mainNotice(text)
        }
      }
      case 'copy_organization': {
        const source = this.repo.getOrganization(action.input.organizationId)
        if (!source) throw new Error('要复制的团队已不存在。')
        const created = this.repo.copyOrganization(action.input)
        return {
          text: `已复制团队「${source.name}」，新团队名为「${created.name}」。`,
          affectedOrganizationIds: [],
          notices: [
            {
              conversationId: MAIN_CONVERSATION_ID,
              text: `已复制团队「${source.name}」，新团队名为「${created.name}」。`
            }
          ]
        }
      }
      case 'delete_organization': {
        const organization = this.repo.getOrganization(action.input.organizationId)
        if (!organization) throw new Error('要删除的团队已不存在。')
        const name = organization.name
        this.repo.deleteOrganization(action.input)
        this.pruneModelOverrides()
        const cleanupError = await this.removeOrganizationFiles(action.input.organizationId)
        const text = cleanupError
          ? `已删除团队「${name}」的成员、对话与任务记录；但磁盘上的工作区文件清理失败：${cleanupError}。请手动删除残留目录。`
          : `已删除团队「${name}」，成员、对话、任务、归档与磁盘上的工作区文件均已移除。`
        return {
          text,
          affectedOrganizationIds: [],
          notices: this.mainNotice(text)
        }
      }
      case 'create_prompt_profile': {
        const profile = this.repo.createPromptProfile(action.input)
        const text = `已创建角色模板「${profile.name}」（适用：${profile.appliesTo === 'any' ? 'Chief 与成员' : profile.appliesTo === 'chief' ? 'Chief' : '成员'}）。`
        return {
          text,
          affectedOrganizationIds: [],
          notices: this.mainNotice(text)
        }
      }
      case 'update_prompt_profile': {
        const profile = this.repo.updatePromptProfile(action.input)
        const affectedBotIds = this.botIdsUsingPromptProfile(profile.id)
        const text = `已更新角色模板「${profile.name}」${affectedBotIds.length ? `，使用它的 ${affectedBotIds.length} 名成员会重建会话` : ''}。`
        return {
          text,
          affectedOrganizationIds: [],
          affectedBotIds,
          notices: this.mainNotice(text)
        }
      }
      case 'delete_prompt_profile': {
        const profile = this.repo.getPromptProfile(action.input.profileId)
        if (!profile) throw new Error('要删除的角色模板已不存在。')
        const affectedBotIds = this.botIdsUsingPromptProfile(profile.id)
        this.repo.deletePromptProfile(action.input)
        const text = affectedBotIds.length
          ? `已删除角色模板「${profile.name}」；${affectedBotIds.length} 名成员已回到无模板状态，并会重建会话。`
          : `已删除角色模板「${profile.name}」。`
        return {
          text,
          affectedOrganizationIds: [],
          affectedBotIds,
          notices: this.mainNotice(text)
        }
      }
      case 'model_settings': {
        if (!this.modelSettings) throw new Error('模型设置服务尚未初始化。')
        const text = await this.modelSettings.applyOperations(action.input.operations)
        return { text, affectedOrganizationIds: [], notices: this.mainNotice(text) }
      }
    }
  }
}
