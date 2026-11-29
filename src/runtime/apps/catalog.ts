/**
 * 应用短目录。
 *
 * 系统提示词只注入「当前 bot 已开通应用」的最短目录：名字、一句话用途、如何看帮助。
 * 完整命令列表由模型按需用 run_raya_cli 执行 `-h` 获取，避免每次请求都带完整 help。
 */
import type { AppCatalogEntry, AppRecord } from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'

function toCatalogEntry(app: AppRecord): AppCatalogEntry {
  return {
    id: app.id,
    command: app.command,
    name: app.name,
    description: app.description,
    kind: app.kind,
    helpArgv: [app.command, '-h']
  }
}

export class AppCatalogService {
  constructor(private readonly repo: OrganizationRepository) {}

  listForBot(botId: string): AppCatalogEntry[] {
    return this.repo.listEnabledAppsForBot(botId).map(toCatalogEntry)
  }
}

/** 生成系统提示词中的短目录；不在目录里写任何子命令或完整 help。 */
export function renderAppCatalog(apps: AppCatalogEntry[]): string {
  if (apps.length === 0) return '- 当前 bot 没有开通任何应用。'
  return apps
    .map(
      (app) =>
        `- ${app.command}：${app.description.replace(/[。.]\s*$/, '')}。查看帮助：运行 run_raya_cli，argv 为 ${JSON.stringify(app.helpArgv)}。`
    )
    .join('\n')
}