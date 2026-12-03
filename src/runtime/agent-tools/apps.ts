/**
 * 应用域工具：读应用清单、开通 / 取消应用。
 *
 * 两条边界必须一直分开：
 * - 读：read_apps 只看清单与目录扫描结果，不改任何数据；
 * - 写：manage_app_access 只整理参数并提交 ProposalService，确认卡片与真正写入
 *   仍是同一条提案路径。
 *
 * 应用本身是普通 CLI 程序：登记由目录扫描自动完成，运行直接在 shell 里按命令名调用，
 * 所以这里既没有登记工具，也没有自测运行器。
 */
import type { OrganizationRepository } from '../../persistence'
import { canDeleteApp, isSystemApp, type AppRecord } from '../../shared/apps'
import type { ProposalService } from '../organization/proposals'
import type { CustomAppService, ScannedApp } from '../apps/custom'
import { LookupError, resolveAppRef, resolveBot } from './support'
import { proposalOutcomeResult, textResult, toolFailure, type ToolResult } from './result'
import { actionParam, requiredText, textParam } from './params'

export interface AppToolOptions {
  repo: OrganizationRepository
  proposals: ProposalService
  /** 当前会话 id：确认卡片会落在发起的那个会话里。 */
  conversationId: string
  /** 应用目录服务；缺失时只能给出登记表里的信息。 */
  customApps?: CustomAppService
}

export const READ_APPS_TOOL_NAME = 'read_apps'
export const MANAGE_APP_ACCESS_TOOL_NAME = 'manage_app_access'

const READ_ACTIONS = ['list', 'show'] as const
const ACCESS_ACTIONS = ['grant', 'revoke'] as const

/* -------------------------------- 应用清单读取 -------------------------------- */

interface AppListEntry {
  id: string
  command: string
  name: string
  description: string
  kind: AppRecord['kind']
  version: string
  isSystem: boolean
  canDelete: boolean
  activeGrantCount: number
  usage?: string
}

function listAppEntries(repo: OrganizationRepository, customApps?: CustomAppService): AppListEntry[] {
  const registrations = repo.listAppRegistrations()
  return repo.listApps().map((app) => {
    const entry: AppListEntry = {
      id: app.id,
      command: app.command,
      name: app.name,
      description: app.description,
      kind: app.kind,
      version: app.version,
      isSystem: isSystemApp(app.kind),
      canDelete: canDeleteApp(app.kind),
      activeGrantCount: registrations.filter(
        (item) => item.appId === app.id && item.status === 'active'
      ).length
    }
    const usage = customApps?.lookup(app.id)?.manifest.usage
    if (usage) entry.usage = usage
    return entry
  })
}

function describeScanned(app: ScannedApp): Record<string, unknown> {
  return {
    appId: app.appId,
    source: app.source,
    directory: app.appDir,
    command: app.manifest.command,
    entry: app.manifest.entry,
    runtime: app.manifest.runtime,
    usage: app.manifest.usage ?? null
  }
}

async function describeAppDetail(
  options: AppToolOptions,
  ref: string
): Promise<Record<string, unknown>> {
  let registered: AppRecord | null = null
  try {
    registered = resolveAppRef(options.repo, ref)
  } catch {
    registered = null
  }
  if (registered) {
    const scanned = options.customApps?.lookup(registered.id) ?? null
    return {
      app: registered,
      isSystem: isSystemApp(registered.kind),
      canDelete: canDeleteApp(registered.kind),
      registrationCount: options.repo.listAppRegistrations(registered.id).length,
      scanned: scanned ? describeScanned(scanned) : null
    }
  }
  const scanned = options.customApps?.lookup(ref)
  if (scanned) {
    return {
      app: null,
      isSystem: false,
      canDelete: true,
      registrationCount: 0,
      scanned: describeScanned(scanned)
    }
  }
  const problem = options.customApps?.getProblems().find((item) => item.appId === ref)
  if (problem) {
    throw new LookupError('not_found', `应用「${ref}」没有登记：${problem.message}`)
  }
  throw new LookupError('not_found', `找不到应用「${ref}」。`)
}

/* ---------------------------------- 工具实现 ---------------------------------- */

export function createReadAppsTool(options: AppToolOptions): unknown {
  return {
    name: READ_APPS_TOOL_NAME,
    label: '读取应用清单',
    description:
      '只读。action=list 返回全部应用的 id、command、名称、一句话用途、用法、是否内置、能否删除与通知数；' +
      'action=show 需要 app（应用 id、command 或名称），返回登记信息与目录扫描结果（目录、入口、runtime）。' +
      '应用是普通 CLI 程序，直接用命令名在 shell 里调用；它不会创建、修改、开通或运行任何应用，' +
      '开通关系用 manage_app_access，删除在设置页完成。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...READ_ACTIONS],
          description: 'list 列全部应用、show 看单个应用。'
        },
        app: {
          type: 'string',
          description: 'show 必填：应用 id、command 或名称。'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let app: string | undefined
      try {
        const action = actionParam(params, READ_ACTIONS)
        app = textParam(params, 'app')
        if (action === 'list') {
          const apps = listAppEntries(options.repo, options.customApps)
          const problems = options.customApps?.getProblems() ?? []
          return textResult(JSON.stringify({ apps, problems }, null, 2), {
            action,
            count: apps.length
          })
        }
        const ref = requiredText(params, 'app', '应用 id、command 或名称')
        const detail = await describeAppDetail(options, ref)
        return textResult(JSON.stringify(detail, null, 2), { action, app: ref })
      } catch (error) {
        return toolFailure('读取应用', app ?? null, error)
      }
    }
  }
}

export function createManageAppAccessTool(options: AppToolOptions): unknown {
  return {
    name: MANAGE_APP_ACCESS_TOOL_NAME,
    label: '开通或取消应用',
    description:
      '按 bot 开通（action=grant）或取消（action=revoke）一个应用，必填 app 与 bot。' +
      '开通只决定这个 bot 的系统提示词里能否看到该应用与用法；应用命令在 shell 里对所有 bot 可用，' +
      '所以取消开通不等于禁止执行。写操作先出确认卡片，用户确认后才写入，返回 status；' +
      'status="applied" 之前没有生效，status="rejected" 是用户拒绝而不是故障。' +
      '每条会话最多一张待确认卡片：本会话已有待确认时本次调用立即失败并返回旧卡标题。',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ACCESS_ACTIONS],
          description: 'grant 开通、revoke 取消。'
        },
        app: { type: 'string', description: '必填：应用 id、command 或名称。' },
        bot: { type: 'string', description: '必填：目标 bot 的 id 或名称。' }
      },
      required: ['action', 'app', 'bot'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      let target: string | null = null
      try {
        const action = actionParam(params, ACCESS_ACTIONS)
        target = textParam(params, 'app') ?? textParam(params, 'bot') ?? null
        const app = resolveAppRef(options.repo, requiredText(params, 'app', '应用 id、command 或名称'))
        const bot = resolveBot(options.repo, requiredText(params, 'bot', 'bot id 或名称'))
        const outcome =
          action === 'grant'
            ? await options.proposals.propose(
                {
                  kind: 'grant_app',
                  input: { appId: app.id, botId: bot.id, grantedBy: 'raya-tool' }
                },
                signal,
                options.conversationId
              )
            : await options.proposals.propose(
                {
                  kind: 'revoke_app',
                  input: { appId: app.id, botId: bot.id, revokedBy: 'raya-tool' }
                },
                signal,
                options.conversationId
              )
        return proposalOutcomeResult({
          status: outcome.status,
          proposalId: outcome.proposal.id,
          message: outcome.message,
          changesApplied: outcome.status === 'applied'
        })
      } catch (error) {
        return toolFailure('管理应用开通关系', target, error)
      }
    }
  }
}
