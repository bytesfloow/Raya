/**
 * 设置页工具包列表 / 删除 / 授权对象的后端服务。
 *
 * 服务层硬约束：
 * - 内置工具包随安装包提供，永远拒绝删除；`raya` 固定只给系统管家，
 *   `vault` 例外，允许用户按 bot 配置发现范围；
 * - 用户工具包把目录移入 userRoot/.trash，再让目录扫描移除登记（连同开通关系）；
 * - 授权对象一次性替换，只返回实际变化的 bot，供上层按需重建会话。
 */
import { canDeleteApp, canEditAppGrants, isSystemApp } from '../../shared/apps'
import type {
  AppAdminView,
  AppGrantsResult,
  AppGrantView,
  AppRegistrationRecord,
  DeleteAppResult
} from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'
import { CustomAppService } from './custom'

interface AppRegistrationSummary {
  active: AppRegistrationRecord[]
  revoked: number
  latestGrantedAt: string
}

function summarizeRegistration(
  registration: AppRegistrationRecord,
  byApp: Map<string, AppRegistrationSummary>
): void {
  const current = byApp.get(registration.appId) ?? {
    active: [],
    revoked: 0,
    latestGrantedAt: ''
  }
  if (registration.status === 'active') {
    current.active.push(registration)
    if (registration.grantedAt > current.latestGrantedAt) {
      current.latestGrantedAt = registration.grantedAt
    }
  } else {
    current.revoked += 1
  }
  byApp.set(registration.appId, current)
}

function toGrantView(
  repo: OrganizationRepository,
  registration: AppRegistrationRecord
): AppGrantView {
  const bot = repo.getBot(registration.botId)
  const organization = bot?.organizationId
    ? repo.getOrganization(bot.organizationId)
    : null
  return {
    botId: registration.botId,
    botName: bot?.name ?? registration.botId,
    organizationId: organization?.id ?? null,
    organizationName: organization?.name ?? (bot?.isMain ? '系统' : '未分配')
  }
}

/**
 * 设置页工具包列表。内置工具包永远排在最上面；自定义工具包按最近一次有效开通时间倒序，
 * 没有开通记录时按工具包创建时间倒序，保证顺序稳定。
 */
export function listAppAdminViews(repo: OrganizationRepository): AppAdminView[] {
  const registrations = repo.listAppRegistrations()
  const byApp = new Map<string, AppRegistrationSummary>()
  for (const registration of registrations) summarizeRegistration(registration, byApp)

  const views = repo.listApps().map((app) => {
    const summary = byApp.get(app.id) ?? { active: [], revoked: 0, latestGrantedAt: '' }
    const activeGrants = summary.active
      .map((registration) => toGrantView(repo, registration))
      .sort((a, b) => {
        const org = (a.organizationName ?? '').localeCompare(b.organizationName ?? '', 'zh-CN')
        if (org !== 0) return org
        return a.botName.localeCompare(b.botName, 'zh-CN')
      })
    return {
      view: {
        ...app,
        isSystem: isSystemApp(app.kind),
        canDelete: canDeleteApp(app.kind),
        canEditGrants: canEditAppGrants(app.id, app.kind),
        activeGrantCount: summary.active.length,
        revocationCount: summary.revoked,
        activeGrants
      },
      latestGrantedAt: summary.latestGrantedAt
    }
  })

  views.sort((a, b) => {
    const aBuiltin = a.view.kind === 'builtin' ? 0 : 1
    const bBuiltin = b.view.kind === 'builtin' ? 0 : 1
    if (aBuiltin !== bBuiltin) return aBuiltin - bBuiltin
    if (a.latestGrantedAt !== b.latestGrantedAt) {
      return b.latestGrantedAt.localeCompare(a.latestGrantedAt)
    }
    if (a.view.createdAt !== b.view.createdAt) {
      return b.view.createdAt.localeCompare(a.view.createdAt)
    }
    return a.view.command.localeCompare(b.view.command, 'zh-CN')
  })

  return views.map((item) => item.view)
}

const MAX_APP_GRANT_BOTS = 500

/**
 * 设置页一次性替换工具包的授权对象。
 *
 * 内置工具包固定对系统管家可用，不做可编辑授权；自定义工具包可以授权给
 * 系统管家、未分配 bot 或任意团队成员。授权只决定系统提示词里的工具包目录，
 * 不改变 shell 命令入口的可执行范围。
 */
export function setAppGrants(
  repo: OrganizationRepository,
  appId: string,
  botIds: Iterable<string>
): AppGrantsResult {
  const app = repo.getApp((appId ?? '').trim())
  if (!app) throw new Error('要设置授权的工具包不存在。')
  if (app.kind === 'builtin' && !canEditAppGrants(app.id, app.kind)) {
    throw new Error('这个内置工具包固定对系统管家可用，不能修改授权对象。')
  }
  if (app.status !== 'active') throw new Error('工具包已停用，不能修改授权对象。')

  const next = new Set<string>()
  for (const raw of botIds) {
    if (typeof raw !== 'string') throw new Error('授权对象无效。')
    const botId = raw.trim()
    if (!botId || next.has(botId)) continue
    if (!repo.getBot(botId)) throw new Error(`要授权给的 bot 不存在：${botId}`)
    next.add(botId)
  }
  if (next.size > MAX_APP_GRANT_BOTS) {
    throw new Error(`一次最多授权给 ${MAX_APP_GRANT_BOTS} 个 bot。`)
  }

  const { added, removed } = repo.setAppGrants(app.id, next)
  return {
    apps: listAppAdminViews(repo),
    affectedBotIds: [...added, ...removed]
  }
}

export async function deleteCustomApp(
  repo: OrganizationRepository,
  customApps: CustomAppService | null,
  appId: string
): Promise<DeleteAppResult> {
  const app = repo.getApp(appId)
  if (!app) throw new Error('要删除的工具包不存在。')
  if (app.kind === 'builtin') {
    throw new Error('内置工具包随安装包提供，不能在设置页删除。')
  }
  const registrations = repo.listAppRegistrations(app.id)
  let filesMoved = false
  if (customApps) {
    // 目录即事实：移入回收目录后，重新扫描会把登记与开通关系一并清掉。
    filesMoved = await customApps.moveToTrash(app.id)
    await customApps.sync(repo)
  }
  if (repo.getApp(app.id)) repo.deleteApp(app.id)
  return {
    appId: app.id,
    name: app.name,
    removedRegistrations: registrations.length,
    filesMoved
  }
}
