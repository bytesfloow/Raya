/**
 * 内置工具授权视图。
 *
 * 工具目录由运行时维护；界面只读这里的 DTO，不直接依赖工具实现。
 * 授权模型：
 * - 每个工具声明 defaultRoles（默认按角色授权）和 allowedRoles（哪些角色可以使用）；
 * - 用户对单个 bot 的调整存成 override，只保存与默认不同的项；
 * - 新增工具只要登记目录，就会自动套用默认策略，不需要给历史 bot 补数据。
 */

export type ToolRole = 'system' | 'chief' | 'worker'

export type ToolCategory = 'common' | 'role' | 'system' | 'uncommon'

export type ToolExposure = 'direct' | 'deferred'

/** 工具目录项：同时驱动运行时装配与设置页展示。 */
export interface ToolCatalogEntry {
  id: string
  label: string
  summary: string
  category: ToolCategory
  exposure: ToolExposure
  /** 默认授权给哪些角色；空数组表示默认不授权给任何 bot。 */
  defaultRoles: ToolRole[]
  /** 允许使用 / 被授权给哪些角色；不在此列表里的 bot 不应看到这个工具。 */
  allowedRoles: ToolRole[]
}

/** 设置页里的 bot 视图。 */
export interface ToolAuthorizationBot {
  id: string
  name: string
  initials: string
  role: ToolRole
  organizationId: string | null
  /** 系统管家为「系统」，未分配成员为「未分配」，其余是团队名。 */
  organizationName: string
}

/** 一个 bot 对一个工具的最终状态。 */
export interface ToolGrantView {
  botId: string
  toolId: string
  /** 最终是否授权。 */
  granted: boolean
  /** 该 bot 的角色默认是否授权。 */
  defaultGranted: boolean
  /** 用户是否显式改过；true 时 granted 可能和 defaultGranted 相反。 */
  overridden: boolean
}

export interface ToolAuthorizationView {
  tools: ToolCatalogEntry[]
  bots: ToolAuthorizationBot[]
  /** 只为「角色允许的工具 × bot」生成；界面不需要再自行推导权限。 */
  grants: ToolGrantView[]
}