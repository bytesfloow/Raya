/**
 * 待确认变更服务。
 *
 * Main bot 的写工具不会直接改库：工具先构造一个 Proposal，把变更内容推给界面，
 * 然后等待用户确认 / 拒绝；得到结果后才由本服务调用仓库层真正写入 SQLite，
 * 并把结果返回给模型。
 */
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { MAIN_CONVERSATION_ID, chiefConversationId, isTaskConversationId, organizationIdFromConversation } from '../../shared/chat'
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
  ProposalChange,
  ProposalPayload,
  ProposalView,
  SystemNotice,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../../shared/organization'
import type { OrganizationRepository, ProposalRecord } from '../../persistence'
import type { GrantAppInput, RevokeAppInput } from '../../shared/apps'
import type { ModelSettingsInput } from '../../shared/model-settings'
import type { ModelSettingsService } from '../settings/model-settings'

export type { ProposalPayload } from '../../shared/organization'

/** 界面纸面确认框使用的提案会话标识；不出现在 Main bot 对话时间线里。 */
export const UI_PROPOSAL_CONVERSATION_ID = '__ui_confirm__'

/**
 * 冲突提示必须指向用户真能操作的地方：确认卡片只出现在发起它的那条会话窗口里，
 * 所以文案只点名那条会话（系统管家 / 团队 Chief / 发起变更的会话），
 * 不再提「确认面板」或侧栏入口——界面上没有这样的全局入口。
 */
function proposalEntryHint(conversationId?: string): string {
  if (
    !conversationId ||
    conversationId === MAIN_CONVERSATION_ID ||
    conversationId === UI_PROPOSAL_CONVERSATION_ID
  ) {
    return '入口：回到系统管家的对话，在时间线末尾的确认卡片上确认或取消它。'
  }
  if (conversationId.startsWith('chief:')) {
    return '入口：回到对应团队的 Chief 对话，在时间线末尾的确认卡片上确认或取消它。'
  }
  return '入口：回到发起这次变更的会话，在时间线末尾的确认卡片上确认或取消它。'
}

/**
 * 每条会话最多一张待确认卡片：本会话已有 pending 时，新提案立即失败；
 * 别的会话各有一张，互不占用槽位。
 * code 是稳定错误码（会出现在工具结果的 details.error 里），文案给人看。
 */
export class ProposalConflictError extends Error {
  readonly code = 'proposal_pending_conflict'

  constructor(
    readonly pending: { id: string; title: string; conversationId?: string } | null
  ) {
    super(
      pending
        ? `本会话已有待确认变更「${pending.title}」（${pending.id}），请先确认或取消它，再发起新的变更。其他会话的变更不受影响，可以并行推进。${proposalEntryHint(pending.conversationId)}`
        : `本会话已有待确认变更，请先确认或取消它，再发起新的变更。${proposalEntryHint()}`
    )
    this.name = 'ProposalConflictError'
  }
}

export interface AppliedProposal {
  affectedOrganizationIds: string[]
  notices: SystemNotice[]
}

export interface ProposalOutcome {
  status: 'applied' | 'rejected' | 'failed' | 'cancelled'
  message: string
  proposal: ProposalView
  isError: boolean
}

interface PendingProposal {
  view: ProposalView
  payload: ProposalPayload
  resolve: ((outcome: ProposalOutcome) => void) | null
  settled: boolean
  restored: boolean
  detachAbort: (() => void) | null
}

/** 稳定序列化：键顺序不同但语义相同的载荷要命中同一个幂等键。 */
function stablePayloadKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stablePayloadKey).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stablePayloadKey(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * 同一任务的同一变更此前被待确认卡片拦下：旧卡处理完、同一任务再次投递时不再自动出卡。
 * code 是稳定错误码，会出现在工具结果的 details.error 里。
 *
 * 用户拒绝（rejected）不在此列：拒绝后用户可以明确要求重做，属于新的用户决策。
 */
export class ProposalAttemptBlockedError extends Error {
  readonly code = 'proposal_attempt_blocked'

  constructor(readonly previous: { id: string; title: string }) {
    super(
      `本次任务提交的变更此前已被待确认卡片「${previous.title}」（${previous.id}）拦下，不再自动出卡。请先回到发起该变更的会话处理那张卡片；如需重做，请由用户重新发起任务。`
    )
    this.name = 'ProposalAttemptBlockedError'
  }
}

/** 同一任务的同一变更已经生效过：不重复出卡，也不重复执行。 */
export class ProposalAlreadyAppliedError extends Error {
  readonly code = 'proposal_already_applied'

  constructor(readonly proposalId: string) {
    super(`本次任务的同一变更已经生效（${proposalId}），不会重复出卡或重复执行。`)
    this.name = 'ProposalAlreadyAppliedError'
  }
}

const PROPOSAL_KINDS = new Set<ProposalPayload['kind']>([
  'create_bot',
  'update_bot',
  'delete_bot',
  'create_organization',
  'update_organization',
  'move_member',
  'copy_member',
  'delete_member',
  'copy_organization',
  'delete_organization',
  'model_settings',
  'grant_app',
  'revoke_app'
])

interface Preview {
  title: string
  summary: string
  changes: ProposalChange[]
  warnings: string[]
  /** 不可逆变更的二次确认短语；只有删除团队需要。 */
  confirmText?: string
}

/** 落盘前载荷里是否带过密钥：密钥本身不写盘，但要知道「这条卡重启后已经不能用」。 */
function payloadCarriedSecret(payload: ProposalPayload): boolean {
  if (payload.kind !== 'model_settings') return false
  const input = payload.input
  if (input.apiKeys && Object.values(input.apiKeys).some((key) => Boolean(key && key.trim()))) {
    return true
  }
  return Boolean(
    input.operations?.some(
      (op) =>
        (op.kind === 'bind_provider' || op.kind === 'save_key') &&
        Boolean(op.apiKey && op.apiKey.trim())
    )
  )
}

/** 提案 JSON 落盘前的密钥清洗：只保留布尔状态需要的字段，不写任何明文。 */
function stripModelSettingKeys(input: ModelSettingsInput): ModelSettingsInput {
  const safe: ModelSettingsInput = { ...input, apiKeys: undefined }
  if (input.operations) {
    safe.operations = input.operations.map((op) => {
      if (op.kind === 'bind_provider') return { ...op, apiKey: undefined }
      if (op.kind === 'save_key') return { ...op, apiKey: undefined }
      return op
    })
  }
  return safe
}

function cloneProposal(view: ProposalView): ProposalView {
  return {
    ...view,
    changes: view.changes.map((change) => ({ ...change })),
    warnings: [...view.warnings]
  }
}

function parsePayload(json: string): ProposalPayload | null {
  try {
    const value = JSON.parse(json) as { kind?: unknown; input?: unknown }
    if (!value || typeof value !== 'object') return null
    if (typeof value.kind !== 'string' || !PROPOSAL_KINDS.has(value.kind as ProposalPayload['kind'])) {
      return null
    }
    if (!value.input || typeof value.input !== 'object') return null
    return value as ProposalPayload
  } catch {
    return null
  }
}

function viewFromRecord(record: ProposalRecord): ProposalView {
  return {
    id: record.id,
    conversationId: record.conversationId,
    kind: record.kind,
    title: record.title,
    summary: record.summary,
    changes: record.changes.map((change) => ({ ...change })),
    warnings: [...record.warnings],
    confirmText: record.confirmText ?? null,
    status: record.status,
    createdAt: record.createdAt,
    resolvedAt: record.resolvedAt,
    resultText: record.resultText,
    retryable: false
  }
}

function requireText(value: string | undefined, label: string): string {
  const text = (value ?? '').trim()
  if (!text) throw new Error(`${label}不能为空。`)
  return text
}

/**
 * 系统管家是内置 bot：结构性变更一律拒绝。
 * 与仓库层保持同一套语义，确认卡片不会先被建出来再失败。
 */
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
  /** 每条展示会话最多一张待确认卡；不同会话可同时各有一张。 */
  private readonly pending = new Map<string, PendingProposal>()
  private readonly recent: ProposalView[] = []
  /**
   * 可重试的失败提案载荷（同 id 重试，不新建卡片）。只在内存：
   * model_settings 的密钥在落盘时已被剔除，重启后不再列入可重试。
   */
  private readonly retryable = new Map<string, ProposalPayload>()
  /**
   * 被待确认卡片拦下过的任务会话。用来打断
   * 「被 pending 拦下 → 旧卡处理 → 同一任务再次投递 → 又出一张卡」的幽灵链：
   * 该任务不再自动出卡，重做必须由用户重新发起（新任务会话）。
   */
  private readonly blockedTasks = new Map<string, { id: string; title: string }>()
  /** 任务会话 + 变更载荷的幂等键：同一任务同一变更只成功出卡一次。 */
  private readonly appliedChanges = new Map<string, string>()
  /** 原始会话 id → 展示会话 id；任务会话的归属在运行期不会变，算一次即可。 */
  private readonly presentedIds = new Map<string, string>()
  /** 应用正在退出：待确认卡留在库里等重启恢复，不能在关闭会话的 abort 里静默取消。 */
  private shuttingDown = false

  constructor(
    private readonly repo: OrganizationRepository,
    private readonly emitSnapshot: () => void,
    private readonly onApplied: (
      payload: ProposalPayload,
      applied: AppliedProposal
    ) => void | Promise<void>,
    private readonly modelSettings?: ModelSettingsService,
    /** 需要真正清理磁盘时用：删除团队后连带删除它的工作区目录。 */
    private readonly options?: { workspaceRoot?: string }
  ) {
    this.restoreFromStore()
  }

  getPendingViews(): ProposalView[] {
    return Array.from(this.pending.values()).map((entry) =>
      cloneProposal(this.presented(entry.view))
    )
  }

  getRecentViews(): ProposalView[] {
    return this.recent.map((view) => cloneProposal(this.presented(view)))
  }

  /**
   * 提案卡片的展示会话必须是用户能打开并操作的会话（NEW-A）。
   * 委派任务（task:*）里发起的组织 / 应用 / 模型变更，卡片挂回派发者的用户会话
   * （系统管家 / 团队 Chief），不再只存在于没有界面入口的后台任务会话里。
   * 只改展示与冲突提示用的会话 id；SQLite 里仍保存原始任务会话，用于重启后的幂等重建。
   */
  private presented(view: ProposalView): ProposalView {
    const conversationId = this.presentedConversationId(view.conversationId)
    return conversationId === view.conversationId ? view : { ...view, conversationId }
  }

  private presentedConversationId(conversationId: string): string {
    if (!isTaskConversationId(conversationId)) return conversationId
    const cached = this.presentedIds.get(conversationId)
    if (cached !== undefined) return cached
    const resolved = this.resolvePresentedConversationId(conversationId, 0)
    this.presentedIds.set(conversationId, resolved)
    return resolved
  }

  private resolvePresentedConversationId(conversationId: string, depth: number): string {
    if (!isTaskConversationId(conversationId) || depth > 8) return conversationId
    const task = this.repo.getTaskByConversation(conversationId)
    if (!task) return conversationId
    if (task.dispatcherKind === 'user') {
      // 用户自己开的直达会话在侧栏有入口；执行者已被删除时会话不可进入，退回 Main。
      const organization = this.repo.getOrganization(task.organizationId)
      const openable = organization?.bots.some((bot) => bot.id === task.executorBotId)
      return openable ? conversationId : MAIN_CONVERSATION_ID
    }
    const dispatcher = task.dispatcherBotId ? this.repo.getBot(task.dispatcherBotId) : null
    if (dispatcher?.isMain) return MAIN_CONVERSATION_ID
    const organization = this.repo.getOrganization(task.organizationId)
    const chief = organization?.bots.find((bot) => bot.isChief)
    if (chief && chief.id === task.dispatcherBotId) {
      return chiefConversationId(task.organizationId)
    }
    if (task.parentTaskId) {
      const parent = this.repo.getTask(task.parentTaskId)
      if (parent) return this.resolvePresentedConversationId(parent.conversationId, depth + 1)
    }
    // 派发者不是用户能直接对话的角色：退化为 Main，至少保证有一个可达的确认入口。
    return MAIN_CONVERSATION_ID
  }

  /** 应用退出前调用：之后由会话关闭引起的 abort 不再把待确认卡写成「已取消」。 */
  beginShutdown(): void {
    this.shuttingDown = true
  }

  hasPending(): boolean {
    return this.pending.size > 0
  }

  /**
   * 这条会话（按展示归属）是否还有待确认变更。
   * 审批门禁用它按会话加锁：只有「卡片就挂在这个窗口里」的会话被锁，
   * 别的会话即使有待确认变更也照常可发。
   */
  hasPendingIn(conversationId: string): boolean {
    return this.pendingInConversation(conversationId) !== null
  }

  async propose(
    payload: ProposalPayload,
    signal?: AbortSignal,
    conversationId: string = MAIN_CONVERSATION_ID
  ): Promise<ProposalOutcome> {
    const entry = this.createPending(payload, conversationId)
    return new Promise<ProposalOutcome>((resolve) => {
      entry.resolve = resolve
      if (signal) {
        const onAbort = (): void => {
          // 退出应用会先关会话、再等关闭结束：这时把卡片写成「已取消」等于静默丢弃它。
          if (this.shuttingDown) {
            this.detachForRestart(entry)
            return
          }
          this.cancelOne(entry, '生成已取消，变更未生效。')
        }
        signal.addEventListener('abort', onAbort, { once: true })
        entry.detachAbort = () => signal.removeEventListener('abort', onAbort)
        if (signal.aborted) onAbort()
      }
    })
  }

  /**
   * 界面纸面确认框入口：做同样的校验、生成同样的待确认变更，
   * 但不等待确认结果；确认 / 取消仍走 confirm / reject。
   */
  proposeFromUi(payload: ProposalPayload): ProposalView {
    return cloneProposal(this.createPending(payload, UI_PROPOSAL_CONVERSATION_ID).view)
  }

  private changeKey(conversationId: string, payload: ProposalPayload): string {
    // 幂等键只在内存里用；模型设置载荷先剔除密钥，避免明文进堆上的长字符串。
    const safePayload: ProposalPayload =
      payload.kind === 'model_settings'
        ? { ...payload, input: stripModelSettingKeys(payload.input) }
        : payload
    return `${conversationId}\u0000${stablePayloadKey(safePayload)}`
  }

  /** 只有在任务会话里才做幂等：界面纸面确认与 Main 对话仍可重新发起。 */
  private rememberBlocked(
    conversationId: string,
    pending: { id: string; title: string }
  ): void {
    if (!isTaskConversationId(conversationId)) return
    if (!this.blockedTasks.has(conversationId)) {
      this.blockedTasks.set(conversationId, { id: pending.id, title: pending.title })
    }
  }

  private rememberApplied(
    conversationId: string,
    payload: ProposalPayload,
    proposalId: string
  ): void {
    if (!isTaskConversationId(conversationId)) return
    this.appliedChanges.set(this.changeKey(conversationId, payload), proposalId)
  }

  private assertTaskAttemptAllowed(conversationId: string, payload: ProposalPayload): void {
    if (!isTaskConversationId(conversationId)) return
    const blocked = this.blockedTasks.get(conversationId)
    if (blocked) throw new ProposalAttemptBlockedError(blocked)
    const applied = this.appliedChanges.get(this.changeKey(conversationId, payload))
    if (applied) throw new ProposalAlreadyAppliedError(applied)
  }

  /**
   * 槽位按「展示会话」算：同一窗口里最多一张卡。
   * 委派任务里的提案展示在派发者的用户会话里，因此与那条会话自己的卡片共用槽位，
   * 不会出现同一个窗口叠两张卡；不同窗口互不影响。
   */
  private pendingInConversation(presentedConversationId: string): PendingProposal | null {
    for (const entry of this.pending.values()) {
      if (this.presentedConversationId(entry.view.conversationId) === presentedConversationId) {
        return entry
      }
    }
    return null
  }

  private createPending(payload: ProposalPayload, conversationId: string): PendingProposal {
    this.assertTaskAttemptAllowed(conversationId, payload)
    const slot = this.presentedConversationId(conversationId)
    const existing = this.pendingInConversation(slot)
    if (existing) {
      console.warn(
        `[raya:org] propose rejected: conversation already pending conversation=${slot} id=${existing.view.id} title=${existing.view.title} incoming kind=${payload.kind}`
      )
      // 该任务被 pending 拦下：槽位释放后重新投递也不再自动出卡。
      this.rememberBlocked(conversationId, {
        id: existing.view.id,
        title: existing.view.title
      })
      // 不排队、不延迟重试：立即以结构化错误返回本会话 pending 的标题，调用方据此提示去处理。
      throw new ProposalConflictError({
        id: existing.view.id,
        title: existing.view.title,
        conversationId: slot
      })
    }

    const preview = this.buildPreview(payload)
    const view: ProposalView = {
      id: `proposal-${randomUUID()}`,
      conversationId,
      kind: payload.kind,
      title: preview.title,
      summary: preview.summary,
      changes: preview.changes,
      warnings: preview.warnings,
      confirmText: preview.confirmText ?? null,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resultText: null,
      retryable: false
    }
    const entry: PendingProposal = {
      view,
      payload,
      resolve: null,
      settled: false,
      restored: false,
      detachAbort: null
    }
    this.persist(entry.view, entry.payload)
    this.pending.set(view.id, entry)
    this.emitSnapshot()
    console.log(
      `[raya:org] proposal pending id=${view.id} kind=${view.kind} title=${view.title}`
    )
    return entry
  }

  /**
   * 只把待确认卡从内存里放下，不改库里的 status：重启后仍能作为待确认恢复，
   * 用户还能确认 / 取消（NEW-A：pending 不得在关闭路径上静默消失）。
   */
  private detachForRestart(entry: PendingProposal): void {
    if (entry.settled || entry.view.status !== 'pending') return
    this.pending.delete(entry.view.id)
    entry.detachAbort?.()
    entry.detachAbort = null
    this.settle(entry, {
      status: 'cancelled',
      message: '应用已退出，变更仍待确认。',
      proposal: cloneProposal(entry.view),
      isError: true
    })
    console.log(`[raya:org] proposal kept for restart id=${entry.view.id}`)
  }

  /**
   * 确认一张待确认卡片。
   *
   * - 失败卡（可重试）不会直接执行：先重新校验并刷新卡片内容、回到待确认，
   *   让用户看过最新影响面后再点一次「确认」。数据变化过也不会在用户没看到新内容时被应用。
   * - 带二次确认短语的不可逆变更（删除团队）必须原样传入短语才执行。
   */
  async confirm(proposalId: string, confirmText?: string): Promise<ProposalView> {
    let entry = this.pending.get(proposalId)
    if (!entry) {
      const revived = this.reviveFailed(proposalId)
      if (!revived) throw new Error('该变更不存在，或已经被处理。')
      return cloneProposal(revived.view)
    }

    const required = entry.view.confirmText
    if (required && (confirmText ?? '').trim() !== required) {
      throw new Error(`这是不可恢复的操作：请原样输入「${required}」后再确认。`)
    }

    entry.detachAbort?.()
    entry.detachAbort = null
    this.pending.delete(proposalId)
    const view = entry.view
    view.resolvedAt = new Date().toISOString()

    try {
      // 确认时重新校验当前状态；过期或目标已不在则安全失败，绝不悄悄生效。
      this.buildPreview(entry.payload)
      const applied = await this.applyPayload(entry.payload)
      const resultText = applied.text
      view.status = 'applied'
      view.resultText = resultText
      view.retryable = false
      this.retryable.delete(view.id)
      this.rememberApplied(entry.view.conversationId, entry.payload, view.id)
      this.persistSafely(view, entry.payload)
      this.recent.unshift(view)
      this.emitSnapshot()
      console.log(`[raya:org] proposal applied id=${view.id} kind=${view.kind}: ${resultText}`)
      try {
        await this.onApplied(entry.payload, applied)
      } catch (error) {
        // 变更本身已经落库，但后续动作（会话重建 / 通知）失败：必须让用户看见，
        // 否则卡片显示「已确认」而实际状态可能没跟上。
        const detail = error instanceof Error ? error.message : String(error)
        console.error('[raya:org] onApplied failed', error)
        view.resultText = `${resultText}（变更已生效，但后续处理失败：${detail}）`
        this.persistSafely(view, entry.payload)
        this.emitSnapshot()
      }
      this.settle(entry, {
        status: 'applied',
        message: view.resultText ?? resultText,
        proposal: cloneProposal(view),
        isError: false
      })
      return cloneProposal(view)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      view.status = 'failed'
      view.resultText = `执行失败：${detail}`
      // 失败卡不丢弃载荷：同一个 proposalId 可以再次 confirm，重新校验后执行。
      view.retryable = true
      this.retryable.set(view.id, entry.payload)
      this.persistSafely(view, entry.payload)
      this.recent.unshift(view)
      this.emitSnapshot()
      console.error(`[raya:org] proposal failed id=${view.id}: ${detail}`)
      this.settle(entry, {
        status: 'failed',
        message: `执行失败：${detail}${detail.endsWith('。') ? '' : '。'}数据没有发生变化。`,
        proposal: cloneProposal(view),
        isError: true
      })
      return cloneProposal(view)
    }
  }

  /**
   * 失败卡重试：同一个 proposalId 重新进入待确认并重新校验 / 执行，不新建提案。
   * 校验失败（例如任务仍未归档）会原地报出原因，卡片保持 failed 且仍可再试。
   */
  private reviveFailed(proposalId: string): PendingProposal | null {
    const payload = this.retryable.get(proposalId)
    const view = this.recent.find((item) => item.id === proposalId)
    if (!payload || !view || view.status !== 'failed') return null
    const existing = this.pendingInConversation(this.presentedConversationId(view.conversationId))
    if (existing) {
      throw new ProposalConflictError({
        id: existing.view.id,
        title: existing.view.title,
        conversationId: this.presentedConversationId(existing.view.conversationId)
      })
    }
    // 重新校验当前数据；失败时保持 failed 状态，异常由调用方展示。
    const preview = this.buildPreview(payload)
    view.title = preview.title
    view.summary = preview.summary
    view.changes = preview.changes
    view.warnings = preview.warnings
    view.confirmText = preview.confirmText ?? null
    view.status = 'pending'
    view.resolvedAt = null
    view.resultText = null
    view.retryable = false
    const entry: PendingProposal = {
      view,
      payload,
      resolve: null,
      settled: false,
      restored: true,
      detachAbort: null
    }
    this.persist(view, payload)
    this.pending.set(view.id, entry)
    this.emitSnapshot()
    console.log(`[raya:org] proposal retry id=${view.id} kind=${view.kind} title=${view.title}`)
    return entry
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
    view.retryable = false
    this.retryable.delete(proposalId)
    this.persistSafely(view, entry.payload)
    this.recent.unshift(view)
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

  /**
   * 界面提案的兜底回滚：主进程没收到 propose / confirm 的应答（典型是超时）时，
   * 那条待确认提案已经落库却不会出现在任何卡片里，会把后续所有变更堵死。
   * 只处理界面纸面确认框发起的提案，Main bot 的卡片一律不动。
   */
  cancelUiPending(proposalId: string, reason: string): boolean {
    const entry = this.pending.get(proposalId)
    if (!entry || entry.view.conversationId !== UI_PROPOSAL_CONVERSATION_ID) return false
    this.cancelOne(entry, reason)
    return true
  }

  /**
   * 用户取消生成 / 关闭应用时，只把这条会话的待确认变更收口为已取消。
   * 每条会话各有一张卡，别的会话的卡不能被这次取消顺手清掉。
   * 任务会话只清它自己发起的卡；用户会话（系统管家 / Chief）同时清展示在这里的委派卡——
   * 那些卡的显示位置就是这里，界面上的「停止生成」应当把这张卡也一并释放。
   */
  cancelForConversation(conversationId: string, reason: string): void {
    const byOrigin = isTaskConversationId(conversationId)
    const entries = Array.from(this.pending.values()).filter(
      (entry) =>
        entry.view.conversationId === conversationId ||
        (!byOrigin && this.presentedConversationId(entry.view.conversationId) === conversationId)
    )
    if (entries.length === 0) return
    for (const entry of entries) this.cancelOne(entry, reason, false)
    this.emitSnapshot()
  }

  /** 关闭应用等全局收口：把所有会话的待确认变更一并取消。 */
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
    // 重启后恢复的待确认卡没有命令在等（settled=true），但用户仍然可以取消它：
    // 「停止生成」必须能释放这张卡，否则只能手动点确认 / 取消。
    if (entry.view.status !== 'pending') return
    const stillPending = this.pending.get(entry.view.id) === entry
    if (stillPending) this.pending.delete(entry.view.id)
    entry.view.status = 'cancelled'
    entry.view.resolvedAt = new Date().toISOString()
    entry.view.resultText = reason
    entry.view.retryable = false
    this.retryable.delete(entry.view.id)
    this.persistSafely(entry.view, entry.payload)
    this.recent.unshift(entry.view)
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

  /**
   * 「新对话」或配置重置清掉该会话消息时，同步清除该会话全部确认卡片
   * （含待确认与历史卡），避免重启后幽灵卡片出现。
   */
  clearForConversation(conversationId: string): void {
    // 展示在系统管家的卡片可能原始归属在任务会话里：两边都算该会话的卡片。
    const belongs = (view: ProposalView): boolean =>
      view.conversationId === conversationId ||
      this.presentedConversationId(view.conversationId) === conversationId
    const clearedConversations = new Set<string>([conversationId])
    const pending = Array.from(this.pending.values()).filter((entry) => belongs(entry.view))
    for (const entry of pending) {
      clearedConversations.add(entry.view.conversationId)
      if (entry.settled || entry.view.status !== 'pending') {
        this.pending.delete(entry.view.id)
        continue
      }
      entry.detachAbort?.()
      entry.detachAbort = null
      this.pending.delete(entry.view.id)
      entry.view.status = 'cancelled'
      entry.view.resolvedAt = new Date().toISOString()
      entry.view.resultText = '会话已重新开始，未处理的变更已清除。'
      this.settle(entry, {
        status: 'cancelled',
        message: entry.view.resultText,
        proposal: cloneProposal(entry.view),
        isError: true
      })
    }
    const kept: ProposalView[] = []
    for (const view of this.recent) {
      if (!belongs(view)) {
        kept.push(view)
        continue
      }
      this.retryable.delete(view.id)
      clearedConversations.add(view.conversationId)
    }
    this.recent.length = 0
    this.recent.push(...kept)
    for (const id of clearedConversations) this.repo.clearProposals(id)
    this.emitSnapshot()
    console.log(`[raya:org] proposals cleared conversation=${conversationId}`)
  }

  private settle(entry: PendingProposal, outcome: ProposalOutcome): void {
    if (entry.settled) return
    entry.settled = true
    entry.resolve?.(outcome)
  }

  private persist(view: ProposalView, payload: ProposalPayload): void {
    // 模型设置里的密钥只在内存中随载荷流转，写盘前必须剔除（含操作载荷里的 apiKey）。
    const safePayload: ProposalPayload =
      payload.kind === 'model_settings'
        ? { ...payload, input: stripModelSettingKeys(payload.input) }
        : payload
    this.repo.upsertProposal({
      id: view.id,
      conversationId: view.conversationId,
      kind: view.kind,
      title: view.title,
      summary: view.summary,
      changes: view.changes,
      warnings: view.warnings,
      payloadJson: JSON.stringify(safePayload),
      status: view.status,
      createdAt: view.createdAt,
      resolvedAt: view.resolvedAt,
      resultText: view.resultText,
      confirmText: view.confirmText ?? null,
      hasSecret: payloadCarriedSecret(payload)
    })
  }

  private persistSafely(view: ProposalView, payload: ProposalPayload): void {
    try {
      this.persist(view, payload)
    } catch (error) {
      console.error(`[raya:org] persist proposal failed id=${view.id}`, error)
    }
  }

  /**
   * 从 SQLite 恢复确认卡片。只重建 UI / 待确认状态，绝不自动 apply。
   */
  private restoreFromStore(): void {
    let records: ProposalRecord[] = []
    try {
      records = this.repo.listProposals()
    } catch (error) {
      console.error('[raya:org] list proposals for restore failed', error)
      return
    }

    const settled: ProposalView[] = []
    for (const record of records) {
      if (this.isOrphanConversation(record.conversationId)) {
        // 任务 / 团队已经不在了：这张卡永远不会再有入口，清掉避免留孤儿行。
        try {
          this.repo.deleteProposal(record.id)
          console.log(
            `[raya:org] dropped orphan proposal id=${record.id} conversation=${record.conversationId}`
          )
        } catch (error) {
          console.error(`[raya:org] drop orphan proposal failed id=${record.id}`, error)
        }
        continue
      }
      const view = viewFromRecord(record)
      // 重启后仍要拦住「同一任务重复投递同一变更」：已生效的尝试从库里重建。
      if (record.status === 'applied') {
        const payload = parsePayload(record.payloadJson)
        if (payload) this.rememberApplied(record.conversationId, payload, record.id)
      }
      if (record.status !== 'pending') {
        // 失败卡可以重试：只在内存里恢复可重试载荷；模型设置的密钥已在落盘时剔除，
        // 重启后不再列入可重试，避免用残缺载荷重新执行。
        if (record.status === 'failed' && record.kind !== 'model_settings') {
          const payload = parsePayload(record.payloadJson)
          if (payload) {
            view.retryable = true
            this.retryable.set(view.id, payload)
          }
        }
        settled.push(view)
        continue
      }

      const payload = parsePayload(record.payloadJson)
      if (!payload) {
        view.status = 'failed'
        view.resolvedAt = view.resolvedAt ?? new Date().toISOString()
        view.resultText = '恢复失败：变更数据已损坏，未执行任何修改。'
        try {
          this.repo.upsertProposal({
            ...record,
            status: view.status,
            resolvedAt: view.resolvedAt,
            resultText: view.resultText
          })
        } catch (error) {
          console.error(`[raya:org] mark corrupt proposal failed id=${view.id}`, error)
        }
        settled.push(view)
        console.error(`[raya:org] skipped corrupt pending proposal id=${view.id}`)
        continue
      }

      if (record.hasSecret) {
        // 密钥从不落盘：重启后这条卡已经无法按原样执行，继续确认会静默丢掉密钥。
        view.status = 'failed'
        view.resolvedAt = view.resolvedAt ?? new Date().toISOString()
        view.resultText = '应用重启后这次密钥变更已失效（密钥不会保存到磁盘），请重新发起。'
        view.retryable = false
        try {
          this.repo.upsertProposal({
            ...record,
            status: view.status,
            resolvedAt: view.resolvedAt,
            resultText: view.resultText
          })
        } catch (error) {
          console.error(`[raya:org] mark secret proposal failed id=${view.id}`, error)
        }
        settled.push(view)
        console.warn(`[raya:org] invalidated pending secret proposal id=${view.id}`)
        continue
      }

      this.pending.set(view.id, {
        view,
        payload,
        resolve: null,
        settled: true,
        restored: true,
        detachAbort: null
      })
      console.log(
        `[raya:org] restored pending proposal id=${view.id} kind=${view.kind} title=${view.title}`
      )
    }

    settled.sort((a, b) => {
      const ta = new Date(a.resolvedAt ?? a.createdAt).getTime()
      const tb = new Date(b.resolvedAt ?? b.createdAt).getTime()
      return tb - ta
    })
    this.recent.length = 0
    this.recent.push(...settled)
    console.log(
      `[raya:org] restored proposals pending=${this.pending.size} recent=${this.recent.length}`
    )
  }

  /**
   * 这条卡所属会话是否已经不存在（任务被删、团队被删）。
   * 系统管家会话与界面确认框不算孤儿：前者永远存在，后者由界面自己收口。
   */
  private isOrphanConversation(conversationId: string): boolean {
    if (isTaskConversationId(conversationId)) {
      return this.repo.getTaskByConversation(conversationId) === null
    }
    if (conversationId.startsWith('chief:')) {
      const organizationId = organizationIdFromConversation(conversationId)
      return !organizationId || this.repo.getOrganization(organizationId) === null
    }
    return false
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
      case 'move_member':
        return this.previewMoveMember(payload.input)
      case 'copy_member':
        return this.previewCopyMember(payload.input)
      case 'delete_member':
        return this.previewDeleteMember(payload.input)
      case 'copy_organization':
        return this.previewCopyOrganization(payload.input)
      case 'delete_organization':
        return this.previewDeleteOrganization(payload.input)
      case 'model_settings': {
        if (!this.modelSettings) throw new Error('模型设置服务尚未初始化。')
        return this.modelSettings.preview(payload.input)
      }
      case 'grant_app':
        return this.previewGrantApp(payload.input)
      case 'revoke_app':
        return this.previewRevokeApp(payload.input)
    }
  }

  private resolveAppRef(ref: string) {
    const text = (ref ?? '').trim()
    const app =
      this.repo.getApp(text) ??
      this.repo.getAppByCommand(text) ??
      this.repo.listApps().find((item) => item.name === text) ??
      null
    if (!app) throw new Error(`找不到应用「${text}」。`)
    return app
  }

  private resolveBotRef(ref: string) {
    const text = (ref ?? '').trim()
    const base = this.repo.getSnapshotBase()
    const bot =
      [
        base.mainBot,
        ...base.unassignedBots,
        ...base.organizations.flatMap((org) => org.bots)
      ].find((item) => item.id === text || item.name === text) ?? null
    if (!bot) throw new Error(`找不到 bot「${text}」。`)
    return bot
  }

  private previewGrantApp(input: GrantAppInput): Preview {
    const app = this.resolveAppRef(input.appId)
    const bot = this.resolveBotRef(input.botId)
    if (app.status !== 'active') throw new Error(`应用「${app.name}」已停用，不能开通。`)
    const registration = this.repo
      .listAppRegistrations(app.id)
      .find((item) => item.botId === bot.id)
    if (registration?.status === 'active') {
      throw new Error(`「${bot.name}」已经开通了应用「${app.name}」。`)
    }
    return {
      title: `开通应用：${app.name} → ${bot.name}`,
      summary: `给「${bot.name}」开通应用「${app.name}」（命令 ${app.command}）。`,
      changes: [
        { label: '应用', before: null, after: `${app.name}（${app.command}）` },
        { label: 'Bot', before: null, after: bot.name },
        { label: '状态', before: '未开通', after: '已开通' }
      ],
      warnings: [
        '确认后才会写入本地 SQLite；拒绝不会修改任何数据。',
        '开通只影响这个 bot 在系统提示词里能看到的应用与用法，不改变命令本身的可用性。'
      ]
    }
  }

  private previewRevokeApp(input: RevokeAppInput): Preview {
    const app = this.resolveAppRef(input.appId)
    const bot = this.resolveBotRef(input.botId)
    const registration = this.repo
      .listAppRegistrations(app.id)
      .find((item) => item.botId === bot.id)
    if (!registration || registration.status !== 'active') {
      throw new Error(`「${bot.name}」当前没有开通应用「${app.name}」。`)
    }
    return {
      title: `移除应用：${app.name} ← ${bot.name}`,
      summary: `取消「${bot.name}」对应用「${app.name}」（命令 ${app.command}）的注册。`,
      changes: [
        { label: '应用', before: `${app.name}（${app.command}）`, after: '移除注册' },
        { label: 'Bot', before: null, after: bot.name },
        { label: '状态', before: '已开通', after: '未开通' }
      ],
      warnings: [
        '确认后才会写入本地 SQLite；拒绝不会修改任何数据。',
        '取消后这个 bot 不再在系统提示词里看到该应用，但命令本身仍在 shell 里可用。'
      ]
    }
  }

  private previewCreateBot(input: CreateBotInput): Preview {
    const name = requireText(input.name, 'bot 名称')
    const organizationId =
      input.organizationId === undefined ? this.repo.getCurrentOrganizationId() : input.organizationId
    const organization = organizationId ? this.repo.getOrganization(organizationId) : null
    if (organizationId && !organization) throw new Error('指定的团队不存在。')
    if (organization) assertNotSystemTeam(organization, '接收新创建的普通成员')
    if (organization && organization.bots.some((bot) => bot.name === name)) {
      throw new Error(`团队内已存在同名 bot：「${name}」。`)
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
        label: '所属团队',
        before: null,
        after: organization ? organization.name : '未分配'
      }
    ]

    return {
      title: `创建 Bot：${name}`,
      summary: organization
        ? `在「${organization.name}」中创建一个新 bot。`
        : '创建一个不属于任何团队的 bot（后续可用作新团队的 Chief 或成员）。',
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
    assertNotSystemBuiltin(bot, '通过团队管理工具修改')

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
        throw new Error('Chief 不能直接更换所属团队，请先通过「修改团队」调整 Chief。')
      }
      if (input.organizationId === null) {
        nextOrganizationId = null
        pushChange(changes, '所属团队', this.organizationName(bot.organizationId), '未分配')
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
        pushChange(changes, '所属团队', '未分配', target.name)
      }
    }

    if (changes.length === 0) throw new Error('没有检测到需要修改的内容。')

    if (nextOrganizationId && nextName !== bot.name) {
      const target = this.repo.getOrganization(nextOrganizationId)
      if (target?.bots.some((item) => item.id !== bot.id && item.name === nextName)) {
        throw new Error(`团队内已存在同名 bot：「${nextName}」。`)
      }
    }

    const warnings: string[] = ['确认后才会写入本地 SQLite，拒绝不会修改任何数据。']
    if (bot.isChief && (nextName !== bot.name || nextResponsibilities !== bot.responsibilities)) {
      warnings.push('这是团队 Chief；确认后该团队 Chief 的现有会话会重置，下次进入时使用新配置。')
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
    assertNotSystemBuiltin(bot, '删除')
    if (bot.isChief) {
      throw new Error(
        `「${bot.name}」是所属团队的 Chief，不能直接删除。请先修改该团队的 Chief，再删除这个 bot。`
      )
    }
    // 与 UI 删除成员共用同一套守卫：有未归档任务时不出卡后的静默 applied。
    this.assertNoUnarchivedTasks(bot, '删除')

    const organizationName = this.organizationName(bot.organizationId)
    const isMember = bot.organizationId !== null
    return {
      title: isMember ? `删除成员：${bot.name}` : `删除 Bot：${bot.name}`,
      summary: isMember
        ? `从「${organizationName}」删除成员「${bot.name}」。`
        : `删除不属于任何团队的 bot「${bot.name}」。`,
      changes: [
        {
          label: isMember ? '删除成员' : '删除 Bot',
          before: `${bot.name}（${bot.title}）`,
          after: '删除'
        },
        { label: '所属团队', before: organizationName, after: '—' }
      ],
      warnings: [
        '删除后无法恢复。',
        '删除后，Chief 不能再把新任务派给这个成员；历史归档保留。',
        input.reason ? `Main bot 给出的原因：${input.reason}` : 'Main bot 未提供删除原因。'
      ]
    }
  }

  private previewCreateOrganization(input: CreateOrganizationInput): Preview {
    const name = requireText(input.name, '团队名称')
    const existing = this.repo.listOrganizations().find((org) => org.name === name)
    if (existing) throw new Error(`已存在同名团队：「${name}」。`)

    const hasExistingChief = Boolean(input.existingChiefBotId)
    const hasNewChief = Boolean(input.newChief)
    if (hasExistingChief === hasNewChief) {
      throw new Error('创建团队时必须且只能指定一种 Chief：已有 bot 或新建 bot。')
    }

    let chiefLabel: string
    if (input.existingChiefBotId) {
      const chief = this.repo.getBot(input.existingChiefBotId)
      if (!chief) throw new Error('指定的 Chief bot 不存在。')
      assertNotSystemBuiltin(chief, '作为团队 Chief')
      if (chief.organizationId !== null) {
        throw new Error(
          `「${chief.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先把它从原团队移除。`
        )
      }
      chiefLabel = `${chief.name}（已有未分配 bot）`
    } else {
      const draft = normalizeDraft(input.newChief!, 'Chief ')
      chiefLabel = `${draft.name}（新建）`
    }

    const memberLabels: string[] = []
    const memberNames = new Set<string>([chiefLabel.replace(/（.*?）$/, '')])
    for (const rawDraft of input.newMembers ?? []) {
      const draft = normalizeDraft(rawDraft, '成员')
      if (memberNames.has(draft.name)) throw new Error(`团队内 bot 名称重复：「${draft.name}」。`)
      memberNames.add(draft.name)
      memberLabels.push(`${draft.name}（新建）`)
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
      memberLabels.push(`${member.name}（已有未分配 bot）`)
    }

    return {
      title: `创建团队：${name}`,
      summary: `创建一个新团队，并指定 Chief 与成员。`,
      changes: [
        { label: '团队名称', before: null, after: name },
        {
          label: '团队说明',
          before: null,
          after: input.description?.trim() || '（未填写）'
        },
        { label: 'Chief', before: null, after: chiefLabel },
        {
          label: '其他成员',
          before: null,
          after: memberLabels.length > 0 ? memberLabels.join('、') : '（仅 Chief）'
        }
      ],
      warnings: [
        '确认后会创建团队并写入本地 SQLite，所有新 bot 会同时落库。',
        '团队之间不能互相派发。团队内只有 Chief 可以向其他成员派发。',
        '一个 bot 同一时间只能属于一个团队。'
      ]
    }
  }

  private previewUpdateOrganization(input: UpdateOrganizationInput): Preview {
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

    const finalBots = new Map<string, BotRecord>()
    const removedIds = new Set(removeMembers.map((bot) => bot.id))
    const finalNames = new Set<string>()
    for (const bot of organization.bots) {
      if (removedIds.has(bot.id)) continue
      if (finalNames.has(bot.name)) {
        throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
      finalBots.set(bot.id, bot)
    }
    for (const bot of addMembers) {
      if (finalNames.has(bot.name)) {
        throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
      finalBots.set(bot.id, bot)
    }
    if (!removedIds.has(currentChief.id)) {
      finalBots.set(currentChief.id, { ...currentChief, isChief: false })
    }
    finalBots.set(nextChief.id, { ...nextChief, isChief: true })

    const changes: ProposalChange[] = []
    pushChange(changes, '团队名称', organization.name, nextName)
    pushChange(changes, '团队说明', organization.description, nextDescription || '（空）')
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

    if (changes.length === 0) throw new Error('没有检测到需要修改的内容。')

    const warnings: string[] = ['确认后才会写入本地 SQLite，拒绝不会修改任何数据。']
    if (nextChief.id !== currentChief.id) {
      warnings.push('更换 Chief 后，该团队 Chief 的现有会话会重置；旧 Chief 会作为普通成员保留。')
    }

    return {
      title: `修改团队：${organization.name}`,
      summary: `调整「${organization.name}」的配置。`,
      changes,
      warnings
    }
  }

  private previewMoveMember(input: MoveMemberInput): Preview {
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

    return {
      title: `移动成员：${bot.name}`,
      summary: `将「${bot.name}」从「${from.name}」移至「${target.name}」。`,
      changes: [
        { label: '成员', before: null, after: bot.name },
        { label: '原团队', before: from.name, after: '—' },
        { label: '目标团队', before: null, after: target.name }
      ],
      warnings: [
        '历史归档留在原团队，目标团队只会多一名成员。',
        '确认后才会写入本地 SQLite，拒绝不会修改任何数据。'
      ]
    }
  }

  private previewCopyMember(input: CopyMemberInput): Preview {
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
      // 出卡前就拦下：否则用户会白确认一次，到执行时才失败。
      throw new Error(`「${target.name}」里已有同名成员「${name}」，请换一个名称再复制。`)
    }
    const warnings = [
      '会在目标团队生成一名新成员，不带走任务。',
      '只复制角色资料，不会复制会话或任务。'
    ]

    return {
      title: `复制成员：${bot.name}`,
      summary: `将「${bot.name}」复制到「${target.name}」。`,
      changes: [
        { label: '原成员', before: null, after: bot.name },
        { label: '新成员名称', before: null, after: name },
        { label: '目标团队', before: null, after: target.name }
      ],
      warnings
    }
  }

  private previewDeleteMember(input: DeleteMemberInput): Preview {
    const bot = this.repo.getBot(input.botId)
    if (!bot) throw new Error('要删除的成员不存在。')
    if (bot.isChief) {
      throw new Error(`「${bot.name}」是 Chief，不能单独删除；只能删除整个团队。`)
    }
    assertNotSystemBuiltin(bot, '删除')
    this.assertNoUnarchivedTasks(bot, '删除')
    const organizationName = this.organizationName(bot.organizationId)

    return {
      title: `删除成员：${bot.name}`,
      summary: `从「${organizationName}」删除成员「${bot.name}」。`,
      changes: [
        { label: '删除成员', before: `${bot.name}（${bot.title}）`, after: '删除' },
        { label: '所属团队', before: organizationName, after: '—' }
      ],
      warnings: [
        '删除后无法恢复。历史归档会保留，名册里不再出现该成员。',
        input.reason ? `Main bot 给出的原因：${input.reason}` : '确认后才会写入本地 SQLite，拒绝不会修改任何数据。'
      ]
    }
  }

  private previewCopyOrganization(input: CopyOrganizationInput): Preview {
    const source = this.repo.getOrganization(input.organizationId)
    if (!source) throw new Error('要复制的团队不存在。')
    assertNotSystemTeam(source, '复制')
    const name = requireText(input.name, '新团队名称')
    if (this.repo.listOrganizations().some((org) => org.name === name)) {
      throw new Error(`已存在同名团队：「${name}」。请换一个名称。`)
    }
    const chief = source.bots.find((bot) => bot.isChief)
    const members = source.bots.filter((bot) => !bot.isChief)
    return {
      title: `复制团队：${source.name}`,
      summary: `复制「${source.name}」的编制，新建团队「${name}」。`,
      changes: [
        { label: '新团队名称', before: null, after: name },
        { label: 'Chief', before: null, after: chief?.name ?? '未识别' },
        {
          label: '成员',
          before: null,
          after: members.length > 0 ? members.map((bot) => bot.name).join('、') : '（仅 Chief）'
        }
      ],
      warnings: ['会新建一个团队，并把 Chief 和全部成员复制成一套新班子。对话、任务和工作区不会带走。']
    }
  }

  private previewDeleteOrganization(input: DeleteOrganizationInput): Preview {
    const organization = this.repo.getOrganization(input.organizationId)
    if (!organization) throw new Error('要删除的团队不存在。')
    assertNotSystemTeam(organization, '删除')
    const names = organization.bots.map((bot) => bot.name).join('、')
    const tasks = this.repo.listTasks().filter((task) => task.organizationId === organization.id)
    const unarchived = tasks.filter((task) => task.status !== 'archived').length
    const warnings = [
      '删除后无法恢复：成员、对话、任务、归档和磁盘上的工作区文件都会被删除。',
      '若还想留下某个成员，请先移动或复制出去。'
    ]
    // 不拦截，但必须让用户看见「还有活着的任务会被一起抹掉」。
    if (unarchived > 0) {
      warnings.unshift(`还有 ${unarchived} 项未归档任务会被一并删除，确认前请先确认这些工作可以丢弃。`)
    }
    return {
      title: `删除团队：${organization.name}`,
      summary: `解散「${organization.name}」，成员、任务和工作区一起去掉。`,
      changes: [
        { label: '成员名单', before: null, after: names },
        {
          label: '任务',
          before: null,
          after: `${tasks.length} 项`
        },
        { label: '工作区', before: null, after: '一并移除' }
      ],
      warnings,
      // 不可恢复：界面上要求原样输入团队名才放开「确认」。
      confirmText: organization.name
    }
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

  /**
   * 每一次变更都要在系统管家的会话里留下一条结果通知：
   * 重启后遗留的卡片被确认时没有命令在等它，只有这条通知能让它知道结果。
   */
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

  /** bot / 团队消失后，把它的「单独模型设置」一并清掉，避免残留。 */
  private pruneModelOverrides(): void {
    try {
      this.modelSettings?.pruneOverrides()
    } catch (error) {
      console.error('[raya:org] prune model overrides failed', error)
    }
  }

  private async applyPayload(payload: ProposalPayload): Promise<AppliedProposal & { text: string }> {
    switch (payload.kind) {
      case 'create_bot': {
        const bot = this.repo.createBot(payload.input)
        const text = `已创建 bot「${bot.name}」（${bot.title}），所属团队：${this.organizationName(bot.organizationId)}。`
        return {
          text,
          affectedOrganizationIds: bot.organizationId ? [bot.organizationId] : [],
          notices: this.mainNotice(text)
        }
      }
      case 'update_bot': {
        const before = this.repo.getBot(payload.input.botId)
        const bot = this.repo.updateBot(payload.input)
        const affected = [before?.organizationId ?? null, bot.organizationId].filter(
          (id): id is string => Boolean(id)
        )
        const text = `已更新 bot「${bot.name}」：${bot.title}；所属团队：${this.organizationName(bot.organizationId)}。`
        return {
          text,
          affectedOrganizationIds: Array.from(new Set(affected)),
          notices: this.mainNotice(text)
        }
      }
      case 'delete_bot': {
        const bot = this.repo.getBot(payload.input.botId)
        const name = bot?.name ?? payload.input.botId
        const organizationId = bot?.organizationId ?? null
        const organizationName = this.organizationName(organizationId)
        this.repo.deleteBot(payload.input)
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
        const organization = this.repo.createOrganization(payload.input)
        const chief = organization.bots.find((bot) => bot.isChief)
        const text = `已创建团队「${organization.name}」，Chief：${chief?.name ?? '未识别'}，成员 ${organization.bots.length} 个。`
        return {
          text,
          affectedOrganizationIds: [],
          notices: this.mainNotice(text)
        }
      }
      case 'update_organization': {
        const organization = this.repo.updateOrganization(payload.input)
        const chief = organization.bots.find((bot) => bot.isChief)
        const text = `已更新团队「${organization.name}」，Chief：${chief?.name ?? '未识别'}，成员 ${organization.bots.length} 个。`
        return {
          text,
          affectedOrganizationIds: [organization.id],
          notices: this.mainNotice(text)
        }
      }
      case 'move_member': {
        const bot = this.repo.getBot(payload.input.botId)
        if (!bot || !bot.organizationId) throw new Error('要移动的成员已不存在。')
        const fromId = bot.organizationId
        const fromName = this.organizationName(fromId)
        const to = this.repo.getOrganization(payload.input.toOrganizationId)
        if (!to) throw new Error('目标团队已不存在。')
        const name = bot.name
        this.repo.moveMember(payload.input)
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
        const bot = this.repo.getBot(payload.input.botId)
        if (!bot) throw new Error('要复制的成员已不存在。')
        const created = this.repo.copyMember(payload.input)
        const text = `已将「${bot.name}」复制到「${this.organizationName(created.organizationId)}」，新成员名为「${created.name}」。`
        return {
          text,
          affectedOrganizationIds: created.organizationId ? [created.organizationId] : [],
          notices: this.mainNotice(text)
        }
      }
      case 'delete_member': {
        const bot = this.repo.getBot(payload.input.botId)
        if (!bot) throw new Error('要删除的成员已不存在。')
        const name = bot.name
        const organizationId = bot.organizationId
        const organizationName = this.organizationName(organizationId)
        this.repo.deleteMember(payload.input)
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
        const source = this.repo.getOrganization(payload.input.organizationId)
        if (!source) throw new Error('要复制的团队已不存在。')
        const created = this.repo.copyOrganization(payload.input)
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
        const organization = this.repo.getOrganization(payload.input.organizationId)
        if (!organization) throw new Error('要删除的团队已不存在。')
        const name = organization.name
        this.repo.deleteOrganization(payload.input)
        this.pruneModelOverrides()
        const cleanupError = await this.removeOrganizationFiles(payload.input.organizationId)
        const text = cleanupError
          ? `已删除团队「${name}」的成员、对话与任务记录；但磁盘上的工作区文件清理失败：${cleanupError}。请手动删除残留目录。`
          : `已删除团队「${name}」，成员、对话、任务、归档与磁盘上的工作区文件均已移除。`
        return {
          text,
          affectedOrganizationIds: [],
          notices: this.mainNotice(text)
        }
      }
      case 'model_settings': {
        if (!this.modelSettings) throw new Error('模型设置服务尚未初始化。')
        const text = await this.modelSettings.apply(payload.input)
        return { text, affectedOrganizationIds: [], notices: this.mainNotice(text) }
      }
      case 'grant_app': {
        const app = this.resolveAppRef(payload.input.appId)
        const bot = this.resolveBotRef(payload.input.botId)
        this.repo.grantApp(app.id, bot.id, 'proposal')
        const text = `已给「${bot.name}」开通应用「${app.name}」（${app.command}）。`
        return {
          text,
          affectedOrganizationIds: [],
          notices: this.mainNotice(text)
        }
      }
      case 'revoke_app': {
        const app = this.resolveAppRef(payload.input.appId)
        const bot = this.resolveBotRef(payload.input.botId)
        this.repo.revokeApp(app.id, bot.id, 'proposal')
        const text = `已取消「${bot.name}」对应用「${app.name}」（${app.command}）的注册。`
        return {
          text,
          affectedOrganizationIds: [],
          notices: this.mainNotice(text)
        }
      }
    }
  }
}
