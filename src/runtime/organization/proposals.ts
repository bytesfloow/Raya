/**
 * 待确认变更服务。
 *
 * Main bot 的写工具不会直接改库：工具先构造一个 Proposal，把变更内容推给界面，
 * 然后等待用户确认 / 拒绝；得到结果后才由本服务调用仓库层真正写入 SQLite，
 * 并把结果返回给模型。
 */
import { randomUUID } from 'node:crypto'
import type {
  BotRecord,
  CreateBotInput,
  CreateOrganizationInput,
  DeleteBotInput,
  NewBotDraft,
  ProposalChange,
  ProposalKind,
  ProposalView,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../../shared/organization'
import type { OrganizationRepository } from '../../persistence'

export type ProposalPayload =
  | { kind: 'create_bot'; input: CreateBotInput }
  | { kind: 'update_bot'; input: UpdateBotInput }
  | { kind: 'delete_bot'; input: DeleteBotInput }
  | { kind: 'create_organization'; input: CreateOrganizationInput }
  | { kind: 'update_organization'; input: UpdateOrganizationInput }

export interface ProposalOutcome {
  status: 'applied' | 'rejected' | 'failed' | 'cancelled'
  message: string
  proposal: ProposalView
  isError: boolean
}

interface PendingProposal {
  view: ProposalView
  payload: ProposalPayload
  resolve: (outcome: ProposalOutcome) => void
  settled: boolean
  detachAbort: (() => void) | null
}

interface Preview {
  title: string
  summary: string
  changes: ProposalChange[]
  warnings: string[]
}

interface BotRefLike {
  id: string
  name: string
}

const KIND_LABEL: Record<ProposalKind, string> = {
  create_bot: '创建 Bot',
  update_bot: '修改 Bot',
  delete_bot: '删除 Bot',
  create_organization: '创建组织',
  update_organization: '修改组织'
}

const MAX_RECENT = 8

function cloneProposal(view: ProposalView): ProposalView {
  return {
    ...view,
    changes: view.changes.map((change) => ({ ...change })),
    warnings: [...view.warnings]
  }
}

function requireText(value: string | undefined, label: string): string {
  const text = (value ?? '').trim()
  if (!text) throw new Error(`${label}不能为空。`)
  return text
}

function normalizeDraft(draft: NewBotDraft, label: string): NewBotDraft {
  return {
    name: requireText(draft.name, `${label}名称`),
    title: draft.title?.trim() || undefined,
    responsibilities: requireText(draft.responsibilities, `${label}职责说明`)
  }
}

function resolveRef(
  ref: string,
  byId: Map<string, BotRefLike>,
  byName: Map<string, BotRefLike>,
  context: string
): BotRefLike {
  const trimmed = (ref ?? '').trim()
  if (!trimmed) throw new Error(`${context}中的 bot 引用不能为空。`)
  const bot = byId.get(trimmed) ?? byName.get(trimmed)
  if (!bot) throw new Error(`${context}引用的 bot「${trimmed}」不在目标组织内。`)
  return bot
}

function formatEdges(
  edges: Array<{ from: string; to: string }>,
  byId: Map<string, BotRefLike>,
  byName: Map<string, BotRefLike>,
  context: string
): string[] {
  return edges.map((edge) => {
    const from = resolveRef(edge.from, byId, byName, context)
    const to = resolveRef(edge.to, byId, byName, context)
    if (from.id === to.id) throw new Error('派发关系的起点和终点不能是同一个 bot。')
    return `${from.name} → ${to.name}`
  })
}

function pushChange(
  changes: ProposalChange[],
  label: string,
  before: string | null | undefined,
  after: string
): void {
  if (before !== undefined && before === after) return
  changes.push({ label, before: before ?? null, after })
}

export class ProposalService {
  private readonly pending = new Map<string, PendingProposal>()
  private readonly recent: ProposalView[] = []

  constructor(
    private readonly repo: OrganizationRepository,
    private readonly emitSnapshot: () => void,
    private readonly onApplied: (payload: ProposalPayload, affectedOrganizationIds: string[]) => void
  ) {}

  getPendingViews(): ProposalView[] {
    return Array.from(this.pending.values()).map((entry) => cloneProposal(entry.view))
  }

  getRecentViews(): ProposalView[] {
    return this.recent.map(cloneProposal)
  }

  hasPending(): boolean {
    return this.pending.size > 0
  }

  async propose(payload: ProposalPayload, signal?: AbortSignal): Promise<ProposalOutcome> {
    if (this.pending.size > 0) {
      throw new Error('已有待确认的变更，请先在确认面板处理它，再发起新的变更。')
    }

    const preview = this.buildPreview(payload)
    const view: ProposalView = {
      id: `proposal-${randomUUID()}`,
      kind: payload.kind,
      title: preview.title,
      summary: preview.summary,
      changes: preview.changes,
      warnings: preview.warnings,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resultText: null
    }

    const outcome = new Promise<ProposalOutcome>((resolve) => {
      const entry: PendingProposal = {
        view,
        payload,
        resolve,
        settled: false,
        detachAbort: null
      }

      this.pending.set(view.id, entry)
      this.emitSnapshot()
      console.log(
        `[raya:org] proposal pending id=${view.id} kind=${view.kind} title=${view.title}`
      )

      if (signal) {
        const onAbort = (): void => {
          this.cancelOne(entry, '生成已取消，变更未生效。')
        }
        signal.addEventListener('abort', onAbort, { once: true })
        entry.detachAbort = () => signal.removeEventListener('abort', onAbort)
        if (signal.aborted) onAbort()
      }
    })

    return outcome
  }

  async confirm(proposalId: string): Promise<ProposalView> {
    const entry = this.pending.get(proposalId)
    if (!entry) throw new Error('该变更不存在，或已经被处理。')

    entry.detachAbort?.()
    entry.detachAbort = null
    this.pending.delete(proposalId)
    const view = entry.view
    view.resolvedAt = new Date().toISOString()

    try {
      const applied = this.applyPayload(entry.payload)
      const resultText = applied.text
      view.status = 'applied'
      view.resultText = resultText
      this.recent.unshift(view)
      this.trimRecent()
      this.emitSnapshot()
      console.log(`[raya:org] proposal applied id=${view.id} kind=${view.kind}: ${resultText}`)
      try {
        this.onApplied(entry.payload, applied.affectedOrganizationIds)
      } catch (error) {
        console.error('[raya:org] onApplied failed', error)
      }
      this.settle(entry, {
        status: 'applied',
        message: resultText,
        proposal: cloneProposal(view),
        isError: false
      })
      return cloneProposal(view)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      view.status = 'failed'
      view.resultText = `执行失败：${detail}`
      this.recent.unshift(view)
      this.trimRecent()
      this.emitSnapshot()
      console.error(`[raya:org] proposal failed id=${view.id}: ${detail}`)
      this.settle(entry, {
        status: 'failed',
        message: `执行失败：${detail}。数据没有发生变化。`,
        proposal: cloneProposal(view),
        isError: true
      })
      return cloneProposal(view)
    }
  }

  async reject(proposalId: string): Promise<ProposalView> {
    const entry = this.pending.get(proposalId)
    if (!entry) throw new Error('该变更不存在，或已经被处理。')
    entry.detachAbort?.()
    entry.detachAbort = null
    this.pending.delete(proposalId)
    const view = entry.view
    view.status = 'rejected'
    view.resolvedAt = new Date().toISOString()
    view.resultText = '用户拒绝，变更未生效。'
    this.recent.unshift(view)
    this.trimRecent()
    this.emitSnapshot()
    console.log(`[raya:org] proposal rejected id=${view.id} kind=${view.kind}`)
    this.settle(entry, {
      status: 'rejected',
      message: view.resultText,
      proposal: cloneProposal(view),
      isError: false
    })
    return cloneProposal(view)
  }

  /** 用户取消生成 / 关闭应用时，把所有待确认变更收口为已取消。 */
  cancelAll(reason: string): void {
    if (this.pending.size === 0) return
    const entries = Array.from(this.pending.values())
    this.pending.clear()
    for (const entry of entries) {
      this.cancelOne(entry, reason, false)
    }
    this.emitSnapshot()
  }

  private cancelOne(entry: PendingProposal, reason: string, emit = true): void {
    if (entry.settled || entry.view.status !== 'pending') return
    const stillPending = this.pending.get(entry.view.id) === entry
    if (stillPending) this.pending.delete(entry.view.id)
    entry.view.status = 'cancelled'
    entry.view.resolvedAt = new Date().toISOString()
    entry.view.resultText = reason
    this.recent.unshift(entry.view)
    this.trimRecent()
    entry.detachAbort?.()
    entry.detachAbort = null
    this.settle(entry, {
      status: 'cancelled',
      message: reason,
      proposal: cloneProposal(entry.view),
      isError: true
    })
    if (emit) this.emitSnapshot()
    console.log(`[raya:org] proposal cancelled id=${entry.view.id}: ${reason}`)
  }

  private settle(entry: PendingProposal, outcome: ProposalOutcome): void {
    if (entry.settled) return
    entry.settled = true
    entry.resolve(outcome)
  }

  private trimRecent(): void {
    if (this.recent.length > MAX_RECENT) {
      this.recent.length = MAX_RECENT
    }
  }

  private buildPreview(payload: ProposalPayload): Preview {
    switch (payload.kind) {
      case 'create_bot':
        return this.previewCreateBot(payload.input)
      case 'update_bot':
        return this.previewUpdateBot(payload.input)
      case 'delete_bot':
        return this.previewDeleteBot(payload.input)
      case 'create_organization':
        return this.previewCreateOrganization(payload.input)
      case 'update_organization':
        return this.previewUpdateOrganization(payload.input)
    }
  }

  private previewCreateBot(input: CreateBotInput): Preview {
    const name = requireText(input.name, 'bot 名称')
    const organizationId =
      input.organizationId === undefined ? this.repo.getCurrentOrganizationId() : input.organizationId
    const organization = organizationId ? this.repo.getOrganization(organizationId) : null
    if (organizationId && !organization) throw new Error('指定的组织不存在。')
    if (organization && organization.bots.some((bot) => bot.name === name)) {
      throw new Error(`组织内已存在同名 bot：「${name}」。`)
    }

    const changes: ProposalChange[] = [
      { label: 'Bot 名称', before: null, after: name },
      {
        label: '职位',
        before: null,
        after: (input.title ?? '').trim() || '成员'
      },
      {
        label: '职责说明',
        before: null,
        after: requireText(input.responsibilities, '职责说明')
      },
      {
        label: '所属组织',
        before: null,
        after: organization ? organization.name : '未分配'
      }
    ]

    return {
      title: `创建 Bot：${name}`,
      summary: organization
        ? `在「${organization.name}」中创建一个新 bot。`
        : '创建一个不属于任何组织的 bot（后续可用作新组织的 Chief 或成员）。',
      changes,
      warnings: [
        '确认后会写入本地 SQLite；bot 会立即出现在列表中。',
        '本阶段不创建该 bot 的执行会话，也不会派发任务。'
      ]
    }
  }

  private previewUpdateBot(input: UpdateBotInput): Preview {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要修改的 bot 不存在。')
    if (bot.isMain) throw new Error('Main bot 是系统内置角色，不能通过组织管理工具修改。')

    const nextName = input.name === undefined ? bot.name : requireText(input.name, 'bot 名称')
    const nextTitle =
      input.title === undefined ? bot.title : input.title.trim() || '成员'
    const nextResponsibilities =
      input.responsibilities === undefined
        ? bot.responsibilities
        : requireText(input.responsibilities, '职责说明')

    let nextOrganizationId = bot.organizationId
    const changes: ProposalChange[] = []
    pushChange(changes, 'Bot 名称', bot.name, nextName)
    pushChange(changes, '职位', bot.title, nextTitle)
    pushChange(changes, '职责说明', bot.responsibilities, nextResponsibilities)

    if (input.organizationId !== undefined && input.organizationId !== bot.organizationId) {
      if (bot.isChief) {
        throw new Error('Chief 不能直接更换所属组织，请先通过「修改组织」调整 Chief。')
      }
      if (input.organizationId === null) {
        nextOrganizationId = null
        pushChange(changes, '所属组织', this.organizationName(bot.organizationId), '未分配')
      } else {
        if (bot.organizationId !== null) {
          throw new Error(
            `「${bot.name}」已属于其他组织。本阶段不支持跨组织移动 bot，请先在原组织中移除。`
          )
        }
        const target = this.repo.getOrganization(input.organizationId)
        if (!target) throw new Error('目标组织不存在。')
        if (target.bots.some((item) => item.name === nextName)) {
          throw new Error(`目标组织内已存在同名 bot：「${nextName}」。`)
        }
        nextOrganizationId = target.id
        pushChange(changes, '所属组织', '未分配', target.name)
      }
    }

    if (changes.length === 0) throw new Error('没有检测到需要修改的内容。')

    if (nextOrganizationId && nextName !== bot.name) {
      const target = this.repo.getOrganization(nextOrganizationId)
      if (target?.bots.some((item) => item.id !== bot.id && item.name === nextName)) {
        throw new Error(`组织内已存在同名 bot：「${nextName}」。`)
      }
    }

    const warnings: string[] = ['确认后才会写入本地 SQLite，拒绝不会修改任何数据。']
    if (bot.isChief && (nextName !== bot.name || nextResponsibilities !== bot.responsibilities)) {
      warnings.push('这是组织 Chief；确认后该组织 Chief 的现有会话会重置，下次进入时使用新配置。')
    }

    return {
      title: `修改 Bot：${bot.name}`,
      summary: `更新「${bot.name}」的资料。`,
      changes,
      warnings
    }
  }

  private previewDeleteBot(input: DeleteBotInput): Preview {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要删除的 bot 不存在。')
    if (bot.isMain) throw new Error('不能删除 Main bot。')
    if (bot.isChief) {
      throw new Error(
        `「${bot.name}」是所属组织的 Chief，不能直接删除。请先修改该组织的 Chief，再删除这个 bot。`
      )
    }

    let edgeCount = 0
    let organizationName = '未分配'
    if (bot.organizationId) {
      const organization = this.repo.getOrganization(bot.organizationId)
      if (organization) {
        organizationName = organization.name
        edgeCount = organization.edges.filter(
          (edge) => edge.fromBotId === bot.id || edge.toBotId === bot.id
        ).length
      }
    }

    return {
      title: `删除 Bot：${bot.name}`,
      summary: `从「${organizationName}」删除 bot「${bot.name}」。`,
      changes: [
        { label: '删除 Bot', before: `${bot.name}（${bot.title}）`, after: '删除' },
        { label: '所属组织', before: organizationName, after: '—' },
        {
          label: '关联派发关系',
          before: `${edgeCount} 条`,
          after: '一并删除'
        }
      ],
      warnings: [
        '删除后不可恢复；该 bot 的派发关系会一并删除。',
        input.reason ? `Main bot 给出的原因：${input.reason}` : 'Main bot 未提供删除原因。'
      ]
    }
  }

  private previewCreateOrganization(input: CreateOrganizationInput): Preview {
    const name = requireText(input.name, '组织名称')
    const existing = this.repo.listOrganizations().find((org) => org.name === name)
    if (existing) throw new Error(`已存在同名组织：「${name}」。`)

    const hasExistingChief = Boolean(input.existingChiefBotId)
    const hasNewChief = Boolean(input.newChief)
    if (hasExistingChief === hasNewChief) {
      throw new Error('创建组织时必须且只能指定一种 Chief：已有 bot 或新建 bot。')
    }

    const byId = new Map<string, BotRefLike>()
    const byName = new Map<string, BotRefLike>()
    const addCandidate = (bot: BotRefLike): void => {
      byId.set(bot.id, bot)
      byName.set(bot.name, bot)
    }

    let chiefLabel: string
    if (input.existingChiefBotId) {
      const chief = this.repo.getBot(input.existingChiefBotId)
      if (!chief) throw new Error('指定的 Chief bot 不存在。')
      if (chief.isMain) throw new Error('Main bot 不能作为组织 Chief。')
      if (chief.organizationId !== null) {
        throw new Error(
          `「${chief.name}」已属于其他组织。本阶段不支持跨组织移动 bot，请先把它从原组织移除。`
        )
      }
      addCandidate(chief)
      chiefLabel = `${chief.name}（已有未分配 bot）`
    } else {
      const draft = normalizeDraft(input.newChief!, 'Chief ')
      addCandidate({ id: 'new:chief', name: draft.name })
      chiefLabel = `${draft.name}（新建）`
    }

    const memberLabels: string[] = []
    const memberNames = new Set<string>([chiefLabel.replace(/（.*?）$/, '')])
    for (const rawDraft of input.newMembers ?? []) {
      const draft = normalizeDraft(rawDraft, '成员')
      if (memberNames.has(draft.name)) throw new Error(`组织内 bot 名称重复：「${draft.name}」。`)
      memberNames.add(draft.name)
      addCandidate({ id: `new:member:${draft.name}`, name: draft.name })
      memberLabels.push(`${draft.name}（新建）`)
    }

    for (const memberId of Array.from(new Set(input.existingMemberBotIds ?? []))) {
      const member = this.repo.getBot(memberId)
      if (!member) throw new Error('指定的成员 bot 不存在。')
      if (member.isMain) throw new Error('Main bot 不能作为组织成员。')
      if (member.organizationId !== null) {
        throw new Error(
          `「${member.name}」已属于其他组织。本阶段不支持跨组织移动 bot，请先把它从原组织移除。`
        )
      }
      if (memberNames.has(member.name)) throw new Error(`组织内 bot 名称重复：「${member.name}」。`)
      memberNames.add(member.name)
      addCandidate(member)
      memberLabels.push(`${member.name}（已有未分配 bot）`)
    }

    const edgeLabels = formatEdges(input.dispatchEdges ?? [], byId, byName, '派发关系')

    return {
      title: `创建组织：${name}`,
      summary: `创建一个新组织，并指定 Chief、成员与派发关系。`,
      changes: [
        { label: '组织名称', before: null, after: name },
        {
          label: '组织说明',
          before: null,
          after: input.description?.trim() || '（未填写）'
        },
        { label: 'Chief', before: null, after: chiefLabel },
        {
          label: '其他成员',
          before: null,
          after: memberLabels.length > 0 ? memberLabels.join('、') : '（仅 Chief）'
        },
        {
          label: '派发关系',
          before: null,
          after:
            edgeLabels.length > 0
              ? edgeLabels.join('；')
              : '未设置（Chief 仍可按规则向任意成员派发）'
        }
      ],
      warnings: [
        '确认后会创建组织并写入本地 SQLite，所有新 bot 会同时落库。',
        '组织之间不能互相派发；派发关系只在本组织内生效。',
        '一个 bot 同一时间只能属于一个组织。'
      ]
    }
  }

  private previewUpdateOrganization(input: UpdateOrganizationInput): Preview {
    const organization = this.repo.getOrganization(input.organizationId)
    if (!organization) throw new Error('要修改的组织不存在。')

    const currentChief = organization.bots.find((bot) => bot.isChief)
    if (!currentChief) throw new Error('组织缺少 Chief，数据不完整。')

    const nextName =
      input.name === undefined ? organization.name : requireText(input.name, '组织名称')
    const nextDescription =
      input.description === undefined ? organization.description : input.description.trim()
    if (nextName !== organization.name) {
      const duplicate = this.repo
        .listOrganizations()
        .some((org) => org.id !== organization.id && org.name === nextName)
      if (duplicate) throw new Error(`已存在同名组织：「${nextName}」。`)
    }

    let nextChief = currentChief
    if (input.chiefBotId !== undefined && input.chiefBotId !== currentChief.id) {
      const candidate = organization.bots.find((bot) => bot.id === input.chiefBotId)
      if (!candidate) throw new Error('新的 Chief 必须是当前组织的成员。')
      nextChief = candidate
    }

    const addMembers = Array.from(new Set(input.addMemberBotIds ?? [])).map((id) => {
      const bot = this.repo.getBot(id)
      if (!bot) throw new Error('要加入组织的 bot 不存在。')
      if (bot.isMain) throw new Error('Main bot 不能加入组织。')
      if (bot.organizationId !== null) {
        throw new Error(`「${bot.name}」已属于其他组织，本阶段不支持从其他组织移入。`)
      }
      return bot
    })

    const removeMembers = Array.from(new Set(input.removeMemberBotIds ?? [])).map((id) => {
      const bot = organization.bots.find((item) => item.id === id)
      if (!bot) throw new Error('要移出组织的 bot 不属于这个组织。')
      if (bot.id === nextChief.id) throw new Error('不能把 Chief 移出组织，请先更换 Chief。')
      return bot
    })

    const finalBots = new Map<string, BotRecord>()
    const removedIds = new Set(removeMembers.map((bot) => bot.id))
    const finalNames = new Set<string>()
    for (const bot of organization.bots) {
      if (removedIds.has(bot.id)) continue
      if (finalNames.has(bot.name)) {
        throw new Error(`组织内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
      finalBots.set(bot.id, bot)
    }
    for (const bot of addMembers) {
      if (finalNames.has(bot.name)) {
        throw new Error(`组织内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
      finalBots.set(bot.id, bot)
    }
    if (!removedIds.has(currentChief.id)) {
      finalBots.set(currentChief.id, { ...currentChief, isChief: false })
    }
    finalBots.set(nextChief.id, { ...nextChief, isChief: true })

    const finalById = new Map<string, BotRefLike>(
      Array.from(finalBots.values()).map((bot) => [bot.id, { id: bot.id, name: bot.name }])
    )
    const finalByName = new Map<string, BotRefLike>(
      Array.from(finalBots.values()).map((bot) => [bot.name, { id: bot.id, name: bot.name }])
    )

    const addEdgeLabels = formatEdges(
      input.addDispatchEdges ?? [],
      finalById,
      finalByName,
      '新增派发关系'
    )
    for (const edge of input.addDispatchEdges ?? []) {
      const from = resolveRef(edge.from, finalById, finalByName, '新增派发关系')
      const to = resolveRef(edge.to, finalById, finalByName, '新增派发关系')
      if (
        organization.edges.some(
          (item) => item.fromBotId === from.id && item.toBotId === to.id
        )
      ) {
        throw new Error(`派发关系「${from.name} → ${to.name}」已经存在。`)
      }
    }

    const removeEdgeLabels = formatEdges(
      input.removeDispatchEdges ?? [],
      finalById,
      finalByName,
      '删除派发关系'
    )
    for (const edge of input.removeDispatchEdges ?? []) {
      const from = resolveRef(edge.from, finalById, finalByName, '删除派发关系')
      const to = resolveRef(edge.to, finalById, finalByName, '删除派发关系')
      const exists = organization.edges.some(
        (item) => item.fromBotId === from.id && item.toBotId === to.id
      )
      if (!exists) throw new Error(`要删除的派发关系「${from.name} → ${to.name}」不存在。`)
    }

    const changes: ProposalChange[] = []
    pushChange(changes, '组织名称', organization.name, nextName)
    pushChange(changes, '组织说明', organization.description, nextDescription || '（空）')
    if (nextChief.id !== currentChief.id) {
      changes.push({
        label: 'Chief',
        before: currentChief.name,
        after: nextChief.name
      })
    }
    if (addMembers.length > 0) {
      changes.push({
        label: '新增成员',
        before: null,
        after: addMembers.map((bot) => bot.name).join('、')
      })
    }
    if (removeMembers.length > 0) {
      changes.push({
        label: '移出成员',
        before: removeMembers.map((bot) => bot.name).join('、'),
        after: '未分配'
      })
    }
    if (addEdgeLabels.length > 0) {
      changes.push({ label: '新增派发关系', before: null, after: addEdgeLabels.join('；') })
    }
    if (removeEdgeLabels.length > 0) {
      changes.push({ label: '删除派发关系', before: removeEdgeLabels.join('；'), after: '—' })
    }

    if (changes.length === 0) throw new Error('没有检测到需要修改的内容。')

    const warnings: string[] = ['确认后才会写入本地 SQLite，拒绝不会修改任何数据。']
    if (nextChief.id !== currentChief.id) {
      warnings.push('更换 Chief 后，该组织 Chief 的现有会话会重置；旧 Chief 会作为普通成员保留。')
    }
    if (removeMembers.length > 0) {
      warnings.push('移出成员会同时删除该 bot 相关的派发关系。')
    }

    return {
      title: `修改组织：${organization.name}`,
      summary: `调整「${organization.name}」的配置。`,
      changes,
      warnings
    }
  }

  private organizationName(organizationId: string | null): string {
    if (!organizationId) return '未分配'
    return this.repo.getOrganization(organizationId)?.name ?? '未知组织'
  }

  private applyPayload(payload: ProposalPayload): {
    text: string
    affectedOrganizationIds: string[]
  } {
    switch (payload.kind) {
      case 'create_bot': {
        const bot = this.repo.createBot(payload.input)
        return {
          text: `已创建 bot「${bot.name}」（${bot.title}），所属组织：${this.organizationName(bot.organizationId)}。`,
          affectedOrganizationIds: bot.organizationId ? [bot.organizationId] : []
        }
      }
      case 'update_bot': {
        const before = this.repo.getBot(payload.input.botId)
        const bot = this.repo.updateBot(payload.input)
        const affected = [before?.organizationId ?? null, bot.organizationId].filter(
          (id): id is string => Boolean(id)
        )
        return {
          text: `已更新 bot「${bot.name}」：${bot.title}；所属组织：${this.organizationName(bot.organizationId)}。`,
          affectedOrganizationIds: Array.from(new Set(affected))
        }
      }
      case 'delete_bot': {
        const bot = this.repo.getBot(payload.input.botId)
        const name = bot?.name ?? payload.input.botId
        this.repo.deleteBot(payload.input)
        return {
          text: `已删除 bot「${name}」。`,
          affectedOrganizationIds: bot?.organizationId ? [bot.organizationId] : []
        }
      }
      case 'create_organization': {
        const organization = this.repo.createOrganization(payload.input)
        const chief = organization.bots.find((bot) => bot.isChief)
        return {
          text: `已创建组织「${organization.name}」，Chief：${chief?.name ?? '未识别'}，成员 ${organization.bots.length} 个，派发关系 ${organization.edges.length} 条。`,
          affectedOrganizationIds: []
        }
      }
      case 'update_organization': {
        const organization = this.repo.updateOrganization(payload.input)
        const chief = organization.bots.find((bot) => bot.isChief)
        return {
          text: `已更新组织「${organization.name}」，Chief：${chief?.name ?? '未识别'}，成员 ${organization.bots.length} 个，派发关系 ${organization.edges.length} 条。`,
          affectedOrganizationIds: [organization.id]
        }
      }
    }
  }
}

export function proposalKindLabel(kind: ProposalKind): string {
  return KIND_LABEL[kind]
}
