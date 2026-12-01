/**
 * 设置页应用列表 / 删除的后端服务。
 *
 * 删除是服务层硬约束：
 * - 官方 raya 永远拒绝；
 * - 自定义应用先清空全部开通关系，再移除登记；
 * - 应用目录移入受控 appsRoot/.trash，运行器只解析 appsRoot/{appId}，因此不会再执行。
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
 * 设置页应用列表。官方 raya 永远排在最上面；自定义应用按最近一次有效开通时间倒序，
 * 没有开通记录时按应用创建时间倒序，保证顺序稳定。列表接口不额外改写删除语义。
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
    const aOfficial = a.view.kind === 'official' ? 0 : 1
    const bOfficial = b.view.kind === 'official' ? 0 : 1
    if (aOfficial !== bOfficial) return aOfficial - bOfficial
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
  if (!app) throw new Error('要删除的应用不存在。')
  if (app.kind === 'official') {
    throw new Error('官方 raya 是系统内置应用，不能删除。')
  }
  const registrations = repo.listAppRegistrations(app.id)
  // 仓库层会在同一事务内清空 app_registrations 并删除 apps 行，并再次拒绝官方应用。
  repo.deleteApp(app.id)
  let filesMoved = false
  if (customApps) {
    try {
      await customApps.moveToTrash(app.id)
      filesMoved = true
    } catch (error) {
      // 登记已经移除，运行器不会再解析该目录；文件清理失败不恢复应用。
      console.error(`[raya:apps] move app directory to trash failed app=${app.id}`, error)
    }
  }
  return {
    appId: app.id,
    name: app.name,
    removedRegistrations: registrations.length,
    filesMoved
  }
}