/**
 * 设置页工具包列表 / 删除的后端服务。
 *
 * 删除是服务层硬约束：
 * - 内置工具包随安装包提供，永远拒绝；
 * - 用户工具包把目录移入 userRoot/.trash，再让目录扫描移除登记（连同开通关系）。
 */
import { canDeleteApp, isSystemApp } from '../../shared/apps'
import type {
  AppAdminView,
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
    organizationName: organization?.name ?? (bot?.isMain ? '系统' : null)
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
