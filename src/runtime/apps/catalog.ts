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

/**
 * 生成系统提示词中的短目录；不在目录里写任何子命令或完整 help。
 * helpTool 为空表示该角色没有 CLI 通道（chief / worker），只列应用，不写帮助入口。
 */
export function renderAppCatalog(
  apps: AppCatalogEntry[],
  options: { helpTool?: string | null } = {}
): string {
  if (apps.length === 0) return '- 当前 bot 没有开通任何应用。'
  const helpTool = options.helpTool === undefined ? 'run_raya_cli' : options.helpTool
  return apps
    .map((app) => {
      const summary = app.description.replace(/[。.]\s*$/, '')
      return helpTool
        ? `- ${app.command}：${summary}。查看帮助：运行 ${helpTool}，argv 为 ${JSON.stringify(app.helpArgv)}。`
        : `- ${app.command}：${summary}。`
    })
    .join('\n')
}