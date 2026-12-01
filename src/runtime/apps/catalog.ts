/**
 * 应用短目录。
 *
 * 系统提示词只注入「当前 bot 已开通应用」的最短目录：命令名与一句话用途。
 * 完整能力由各自的常驻工具提供（read_apps / manage_app / test_app / manage_app_access），
 * 所以目录里不写任何子命令或帮助入口。
 */
import type { AppCatalogEntry, AppRecord } from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'

function toCatalogEntry(app: AppRecord): AppCatalogEntry {
  return {
    id: app.id,
    command: app.command,
    name: app.name,
    description: app.description,
    kind: app.kind
  }
}

export class AppCatalogService {
  constructor(private readonly repo: OrganizationRepository) {}

  listForBot(botId: string): AppCatalogEntry[] {
    return this.repo.listEnabledAppsForBot(botId).map(toCatalogEntry)
  }
}

/** 生成系统提示词中的短目录：只列应用与用途。 */
export function renderAppCatalog(apps: AppCatalogEntry[]): string {
  if (apps.length === 0) return '- 当前 bot 没有开通任何应用。'
  return apps
    .map((app) => `- ${app.command}：${app.description.replace(/[。.]\s*$/, '')}。`)
    .join('\n')
}
