/**
 * 工具包短目录。
 *
 * 系统提示词只注入「当前 bot 已开通工具包」的最短目录：命令名、一句话用途与用法。
 * 工具包本身是普通 CLI 程序，调用走 shell；这里只负责让模型知道有哪些命令可用。
 */
import type { AppCatalogEntry, AppRecord } from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'
import type { CustomAppService } from './custom'

function toCatalogEntry(app: AppRecord, customApps?: CustomAppService | null): AppCatalogEntry {
  const entry: AppCatalogEntry = {
    id: app.id,
    command: app.command,
    name: app.name,
    description: app.description,
    kind: app.kind
  }
  const usage = customApps?.lookup(app.id)?.manifest.usage
  if (usage) entry.usage = usage
  return entry
}

export class AppCatalogService {
  constructor(
    private readonly repo: OrganizationRepository,
    private readonly customApps?: CustomAppService | null
  ) {}

  listForBot(botId: string): AppCatalogEntry[] {
    return this.repo
      .listEnabledAppsForBot(botId)
      .map((app) => toCatalogEntry(app, this.customApps))
  }
}

/** 生成系统提示词中的短目录：命令、用途与用法。 */
export function renderAppCatalog(apps: AppCatalogEntry[]): string {
  if (apps.length === 0) return '- 当前 bot 没有开通任何工具包。'
  return apps
    .map((app) => {
      const description = app.description.replace(/[。.]\s*$/, '')
      const usage = app.usage?.trim()
      return `- ${app.command}：${description}。${usage ? `用法：\`${usage}\`` : '用法见工具包的 --help。'}`
    })
    .join('\n')
}
