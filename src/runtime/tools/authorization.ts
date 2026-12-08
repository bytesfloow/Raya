/**
 * 工具授权：角色默认 + bot 级覆盖。
 *
 * 计算规则只有一条：
 *   effective = 覆盖记录 ?? 工具目录对当前角色的默认授权
 *
 * 因此新增工具、新增 bot 都不需要补数据；用户只对“想改默认”的项产生覆盖。
 */
import type { BotRecord } from '../../shared/organization'
import type {
  ToolAuthorizationBot,
  ToolAuthorizationView,
  ToolCatalogEntry,
  ToolGrantView,
  ToolRole
} from '../../shared/tools'
import type { OrganizationRepository } from '../../persistence'
import { agentRoleForBot } from '../agent-tools/support'
import { TOOL_CATALOG, allowedForRole, defaultGranted } from './catalog'

function grantKey(botId: string, toolId: string): string {
  return `${botId}\u0000${toolId}`
}

function botsForView(repo: OrganizationRepository): ToolAuthorizationBot[] {
  const base = repo.getSnapshotBase()
  const bots = new Map<string, ToolAuthorizationBot>()

  const add = (bot: BotRecord, organizationName: string): void => {
    if (bots.has(bot.id)) return
    bots.set(bot.id, {
      id: bot.id,
      name: bot.name,
      initials: bot.initials,
      role: agentRoleForBot(bot),
      organizationId: bot.organizationId,
      organizationName
    })
  }

  add(base.mainBot, '系统')
  for (const bot of base.unassignedBots) add(bot, '未分配')
  for (const organization of base.organizations) {
    for (const bot of organization.bots) add(bot, organization.name)
  }

  return Array.from(bots.values())
}

export class ToolAuthorizationService {
  private readonly repo: OrganizationRepository
  /** 允许测试注入扩展目录；生产默认使用内置目录。 */
  private readonly catalog: readonly ToolCatalogEntry[]
  private readonly byId: Map<string, ToolCatalogEntry>

  constructor(repo: OrganizationRepository, catalog: readonly ToolCatalogEntry[] = TOOL_CATALOG) {
    this.repo = repo
    this.catalog = catalog
    this.byId = new Map(catalog.map((tool) => [tool.id, tool]))
    if (this.byId.size !== catalog.length) throw new Error('工具目录存在重复 id。')
  }

  /** 清理目录里已删除工具的旧覆盖；启动时调用一次即可。 */
  initialize(): number {
    return this.repo.pruneToolGrants(this.catalog.map((tool) => tool.id))
  }

  /**
   * 当前会话最终应该注册哪些工具。
   * 不在 allowedRoles 里的工具即使有覆盖也不会生效。
   */
  effectiveGrantedToolIds(botId: string, role: ToolRole): Set<string> {
    const overrides = this.overridesForBot(botId)
    const granted = new Set<string>()
    for (const tool of this.catalog) {
      if (!allowedForRole(tool, role)) continue
      const override = overrides.get(tool.id)
      const effective = override ?? defaultGranted(tool, role)
      if (effective) granted.add(tool.id)
    }
    return granted
  }

  /** 某个角色可以配置的工具清单；系统管家用它给成员设置工具。 */
  allowedTools(role: ToolRole): ToolCatalogEntry[] {
    return this.catalog.filter((tool) => allowedForRole(tool, role))
  }

  /**
   * 校验一组工具 id 是否都能授权给该角色。
   * 空数组合法，表示明确关闭该成员的全部工具。
   */
  validateSelection(role: ToolRole, toolIds: readonly string[]): void {
    const seen = new Set<string>()
    for (const toolId of toolIds) {
      if (seen.has(toolId)) continue
      seen.add(toolId)
      const tool = this.byId.get(toolId)
      if (!tool) throw new Error(`工具不存在或已被移除：${toolId}。`)
      if (!allowedForRole(tool, role)) {
        throw new Error(`「${tool.label}」不能授权给这个角色。`)
      }
    }
  }

  /**
   * 用一组工具 id 精确替换某个 bot 的工具授权。
   *
   * 只对角色允许的工具写覆盖：与默认一致的项删除覆盖，保持「默认 + 覆盖」
   * 的既有模型；空数组表示把该角色允许的工具全部关闭。
   */
  setBotToolGrants(botId: string, toolIds: readonly string[]): void {
    const bot = this.repo.getBot(botId)
    if (!bot) throw new Error('该 bot 不存在，可能已被删除。')
    const role = agentRoleForBot(bot)
    this.validateSelection(role, toolIds)
    const target = new Set(toolIds)
    for (const tool of this.catalog) {
      if (!allowedForRole(tool, role)) continue
      const desired = target.has(tool.id)
      const fallback = defaultGranted(tool, role)
      this.repo.setToolGrant(tool.id, botId, desired === fallback ? null : desired)
    }
  }

  /** 设置页视图：按 bot 展开所有角色允许的工具及最终状态。 */
  getView(): ToolAuthorizationView {
    const grants = this.repo.listToolGrants()
    const overrides = new Map(grants.map((grant) => [grantKey(grant.botId, grant.toolId), grant]))

    const bots = botsForView(this.repo)
    const views: ToolGrantView[] = []
    for (const bot of bots) {
      for (const tool of this.catalog) {
        if (!allowedForRole(tool, bot.role)) continue
        const defaultForRole = defaultGranted(tool, bot.role)
        const override = overrides.get(grantKey(bot.id, tool.id))
        views.push({
          botId: bot.id,
          toolId: tool.id,
          granted: override ? override.granted : defaultForRole,
          defaultGranted: defaultForRole,
          overridden: Boolean(override)
        })
      }
    }

    return {
      tools: this.catalog.map((tool) => ({ ...tool })),
      bots,
      grants: views
    }
  }

  /**
   * 写入 bot 级覆盖。传回默认值时删除覆盖，让未来默认策略变化仍能生效。
   * 校验 bot 存在、工具存在、且角色允许；不允许把系统工具塞给不兼容角色。
   */
  setGrant(botId: string, toolId: string, granted: boolean): ToolAuthorizationView {
    const bot = this.repo.getBot(botId)
    if (!bot) throw new Error('该 bot 不存在，可能已被删除。')

    const role = agentRoleForBot(bot)
    const tool = this.byId.get(toolId)
    if (!tool) throw new Error('该工具不存在，可能已被移除。')
    if (!allowedForRole(tool, role)) {
      throw new Error(`「${tool.label}」不能授权给这个 bot。`)
    }

    const defaultForRole = defaultGranted(tool, role)
    this.repo.setToolGrant(toolId, botId, granted === defaultForRole ? null : granted)
    return this.getView()
  }

  private overridesForBot(botId: string): Map<string, boolean> {
    const overrides = new Map<string, boolean>()
    for (const grant of this.repo.listToolGrants()) {
      if (grant.botId !== botId) continue
      overrides.set(grant.toolId, grant.granted)
    }
    return overrides
  }
}

