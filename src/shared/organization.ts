/**
 * 组织与 bot 的共享数据模型。
 *
 * 设计约束（本轮必须保持）：
 * - Main bot 是系统级 bot，不属于任何组织；
 * - 每个组织有且仅有一个 Chief；
 * - 一个 bot 在同一时间最多属于一个组织；
 * - 派发关系只存在于同一组织内部，不能跨组织。
 */

export interface BotRecord {
  id: string
  name: string
  /** 头像缩写。 */
  initials: string
  title: string
  responsibilities: string
  /** 所属组织；Main bot 与未分配 bot 为 null。 */
  organizationId: string | null
  isChief: boolean
  isMain: boolean
  /** ISO 8601。 */
  createdAt: string
  updatedAt: string
}

export interface OrganizationRecord {
  id: string
  name: string
  description: string
  isDefault: boolean
  createdAt: string
  updatedAt: string
}

export interface DispatchEdgeRecord {
  id: string
  organizationId: string
  fromBotId: string
  toBotId: string
  createdAt: string
}

export interface OrganizationView extends OrganizationRecord {
  /** 该组织内的全部 bot（含 Chief）。 */
  bots: BotRecord[]
  edges: DispatchEdgeRecord[]
}

export type ProposalKind =
  | 'create_bot'
  | 'update_bot'
  | 'delete_bot'
  | 'create_organization'
  | 'update_organization'

export type ProposalStatus = 'pending' | 'applied' | 'rejected' | 'failed' | 'cancelled'

export interface ProposalChange {
  label: string
  /** 变更前；新建类变更为空。 */
  before?: string | null
  after: string
}

export interface ProposalView {
  id: string
  kind: ProposalKind
  /** 确认面板标题，例如「创建 Bot：数据管家」。 */
  title: string
  /** 一句话说明会改什么。 */
  summary: string
  changes: ProposalChange[]
  warnings: string[]
  status: ProposalStatus
  createdAt: string
  resolvedAt: string | null
  /** 确认 / 拒绝后的结果说明。 */
  resultText: string | null
}

export interface StorageInfo {
  driver: 'node:sqlite'
  status: 'ready' | 'error'
  databasePath: string
  message: string
}

export interface OrganizationSnapshot {
  mainBot: BotRecord
  organizations: OrganizationView[]
  /** 不属于任何组织的普通 bot（Main bot 除外）。 */
  unassignedBots: BotRecord[]
  currentOrganizationId: string | null
  /** 当前等待用户确认的变更。 */
  pendingProposals: ProposalView[]
  /** 最近已确认 / 拒绝 / 失败的变更，最新在前。 */
  recentProposals: ProposalView[]
  storage: StorageInfo
  /** 数据版本，便于界面判断是否需要重新拉取。 */
  revision: number
  updatedAt: string
}

export interface NewBotDraft {
  name: string
  title?: string
  responsibilities: string
}

export interface CreateBotInput {
  name: string
  title?: string
  responsibilities: string
  /** 省略表示当前组织；显式 null 表示创建一个未分配 bot。 */
  organizationId?: string | null
}

export interface UpdateBotInput {
  botId: string
  name?: string
  title?: string
  responsibilities?: string
  /**
   * 仅支持「未分配 → 某组织」或「某组织 → 未分配」。
   * 跨组织移动本轮不实现，仓库层会拒绝。
   */
  organizationId?: string | null
}

export interface DeleteBotInput {
  botId: string
  reason?: string
}

export interface BotRef {
  /** bot id 或组织内唯一的名称。 */
  ref: string
}

export interface CreateOrganizationInput {
  name: string
  description?: string
  /** 指定已有 bot 作为 Chief；与 newChief 二选一。 */
  existingChiefBotId?: string
  /** 新建一个 bot 作为 Chief；与 existingChiefBotId 二选一。 */
  newChief?: NewBotDraft
  /** 新建的普通成员。 */
  newMembers?: NewBotDraft[]
  /** 已有但未分配组织的普通 bot id。 */
  existingMemberBotIds?: string[]
  /** 派发关系；from / to 可以是 bot id，也可以是本组织内唯一的名称。 */
  dispatchEdges?: Array<{ from: string; to: string }>
}

export interface UpdateOrganizationInput {
  organizationId: string
  name?: string
  description?: string
  /** 必须是当前组织成员。 */
  chiefBotId?: string
  /** 把未分配 bot 纳入组织。 */
  addMemberBotIds?: string[]
  /** 把普通成员移出组织（Chief 不能直接移出）。 */
  removeMemberBotIds?: string[]
  addDispatchEdges?: Array<{ from: string; to: string }>
  removeDispatchEdges?: Array<{ from: string; to: string }>
}
