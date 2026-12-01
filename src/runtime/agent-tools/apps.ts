/**
 * 应用域工具：读应用清单、开通 / 取消应用、提交绑定与自测。
 *
 * 三条边界必须一直分开：
 * - 读：read_apps 只看清单与受控目录清单，不改任何数据；
 * - 写：manage_app_access / manage_app 只整理参数并提交 ProposalService，
 *   确认卡片与真正写入仍是同一条提案路径；
 * - 跑：test_app 是唯一会把用户代码交给子进程的工具，只在受控目录里执行。
 */
import type { OrganizationRepository } from '../../persistence'
import {
  CUSTOM_APP_ENTRY_PREFIX,
  OFFICIAL_RAYA_APP_ID,
  type AppRecord
} from '../../shared/apps'
import type { ProposalService } from '../organization/proposals'
import { CustomAppError, type CustomAppService } from '../apps/custom'
import { LookupError, resolveAppRef, resolveBot } from './support'
import {
  ToolArgumentError,
  proposalOutcomeResult,
  textResult,
  toolFailure,
  type ProposalOutcome,
  type ToolResult
} from './result'

export interface AppToolOptions {
  repo: OrganizationRepository
  proposals: ProposalService
  /** 当前会话 id：确认卡片会落在发起的那个会话里。 */
  conversationId: string
  /** 受控应用目录服务；缺失时 show / manage_app / test_app 会返回可读错误。 */
  customApps?: CustomAppService
}

export const READ_APPS_TOOL_NAME = 'read_apps'
export const MANAGE_APP_ACCESS_TOOL_NAME = 'manage_app_access'
export const MANAGE_APP_TOOL_NAME = 'manage_app'
export const TEST_APP_TOOL_NAME = 'test_app'

/** 装配顺序同时也是 toolNamesForRole 的顺序。 */
export const MAIN_APP_TOOL_NAMES = [
  READ_APPS_TOOL_NAME,
  MANAGE_APP_ACCESS_TOOL_NAME
] as const

export const APP_DEV_APP_TOOL_NAMES = [
  READ_APPS_TOOL_NAME,
  MANAGE_APP_TOOL_NAME,
  TEST_APP_TOOL_NAME
] as const

const READ_ACTIONS = ['list', 'show'] as const
const ACCESS_ACTIONS = ['grant', 'revoke'] as const
const BIND_ACTIONS = ['create', 'update'] as const
const MAX_TEST_ARGS = 63

/* --------------------------------- 参数读取 --------------------------------- */

function actionParam(
  params: Record<string, unknown>,
  allowed: readonly string[]
): string {
  const raw = params.action
  if (typeof raw !== 'string' || !allowed.includes(raw)) {
    throw new ToolArgumentError(`action 必须是 ${allowed.join(' / ')} 之一。`)
  }
  return raw
}

function textParam(params: Record<string, unknown>, key: string): string | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new ToolArgumentError(`${key} 必须是字符串。`)
  const text = raw.trim()
  return text || undefined
}

function requiredText(
  params: Record<string, unknown>,
  key: string,
  label: string
): string {
  const text = textParam(params, key)
  if (!text) throw new ToolArgumentError(`缺少必填参数 ${key}（${label}）。`)
  return text
}

/** 自定义应用的运行参数：字符串数组，不做逗号切分，也不接受 JSON 字符串。 */
function argsParam(params: Record<string, unknown>): string[] {
  const raw = params.args
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new ToolArgumentError('args 必须是字符串数组，例如 ["--city","上海"]。')
  }
  if (raw.length > MAX_TEST_ARGS) {
    throw new ToolArgumentError(`args 最多 ${MAX_TEST_ARGS} 项。`)
  }
  return raw.map((item) => {
    if (typeof item !== 'string') {
      throw new ToolArgumentError('args 的每一项都必须是字符串。')
    }
    return item
  })
}

function requireCustomApps(options: AppToolOptions): CustomAppService {
  if (!options.customApps) {
    throw new ToolArgumentError('当前运行时没有注入受控应用目录服务，无法读写应用目录。')
  }
  return options.customApps
}

/* -------------------------------- 应用清单读取 -------------------------------- */

interface AppListEntry {
  id: string
  command: string
  name: string
  description: string
  kind: AppRecord['kind']
  status: AppRecord['status']
  entry: string
  version: string
  isSystem: boolean
  canDelete: boolean
  activeGrantCount: number
}

function listAppEntries(repo: OrganizationRepository): AppListEntry[] {
  const registrations = repo.listAppRegistrations()
  return repo.listApps().map((app) => ({
    id: app.id,
    command: app.command,
    name: app.name,
    description: app.description,
    kind: app.kind,
    status: app.status,
    entry: app.entry,
    version: app.version,
    isSystem: app.kind === 'official',
    canDelete: app.kind !== 'official',
    activeGrantCount: registrations.filter(
      (item) => item.appId === app.id && item.status === 'active'
    ).length
  }))
}

function resolveAppRefLoose(repo: OrganizationRepository, ref: string): AppRecord | null {
  try {
    return resolveAppRef(repo, ref)
  } catch {
    return null
  }
}

async function describeAppDetail(
  repo: OrganizationRepository,
  customApps: CustomAppService,
  ref: string
): Promise<Record<string, unknown>> {
  const registered = resolveAppRefLoose(repo, ref)
  if (registered) {
    let manifest: unknown = null
    let controlled = false
    if (registered.kind === 'custom') {
      try {
        const validated = await customApps.validate(registered.id)
        manifest = validated.manifest
        controlled = true
      } catch {
        controlled = false
      }
    }
    return {
      app: registered,
      isSystem: registered.kind === 'official',
      canDelete: registered.kind !== 'official',
      registrationCount: repo.listAppRegistrations(registered.id).length,
      controlled,
      manifest
    }
  }

  // 应用开发 bot 可能还在开发尚未登记的应用；允许按 id 或 command 查看受控目录清单。
  try {
    const validated = await customApps.validate(ref)
    return {
      app: null,
      isSystem: false,
      canDelete: false,
      registrationCount: 0,
      controlled: true,
      manifest: validated.manifest
    }
  } catch {
    try {
      const byCommand = await customApps.findByCommand(ref)
      if (byCommand) {
        return {
          app: null,
          isSystem: false,
          canDelete: false,
          registrationCount: 0,
          controlled: true,
          manifest: byCommand.manifest
        }
      }
    } catch {
      // 继续按 not_found 处理。
    }
    throw new LookupError('not_found', `找不到应用「${ref}」。`)
  }
}

/* ------------------------------ 绑定提案与自测 ------------------------------ */

async function readBindingInput(customApps: CustomAppService, appId: string) {
  try {
    return await customApps.buildBindingInput(appId)
  } catch (error) {
    if (error instanceof CustomAppError) {
      if (error.code === 'command_conflict') throw new ToolArgumentError(error.message)
      throw new LookupError('not_found', error.message)
    }
    throw error
  }
}

/** 提交绑定提案；拒绝 / 取消 / 失败都不抛错，由结果层表达为用户决策。 */
async function proposeAppBinding(
  customApps: CustomAppService,
  proposals: ProposalService,
  kind: 'create_app' | 'update_app',
  appId: string,
  signal?: AbortSignal,
  conversationId?: string
): Promise<ProposalOutcome> {
  const input = await readBindingInput(customApps, appId)
  const outcome = await proposals.propose({ kind, input }, signal, conversationId)
  return {
    status: outcome.status,
    proposalId: outcome.proposal.id,
    message: outcome.message,
    changesApplied: outcome.status === 'applied'
  }
}

/**
 * 自测：只读受控目录、只通过受控运行器执行；不写任何注册关系。
 * 未登记的应用也可以按 app id 或 command 自测。
 */
async function runAppSelfTest(
  repo: OrganizationRepository,
  customApps: CustomAppService,
  ref: string,
  args: string[],
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  let validated
  try {
    const registered = resolveAppRefLoose(repo, ref)
    if (registered?.kind === 'custom') {
      if (registered.entry !== `${CUSTOM_APP_ENTRY_PREFIX}${registered.id}`) {
        throw new LookupError('not_found', '该自定义应用入口未指向受控目录，不能自测。')
      }
      validated = await customApps.validate(registered.id)
    } else if (registered?.kind === 'official') {
      throw new LookupError('forbidden', '官方 raya 不能通过自定义应用自测运行器执行。')
    } else {
      try {
        validated = await customApps.validate(ref)
      } catch (error) {
        const byCommand = await customApps.findByCommand(ref)
        if (!byCommand) throw error
        validated = byCommand
      }
    }
  } catch (error) {
    if (error instanceof LookupError) throw error
    if (error instanceof CustomAppError) {
      throw new LookupError('not_found', error.message)
    }
    throw error
  }
  if (validated.appId === OFFICIAL_RAYA_APP_ID) {
    throw new LookupError('forbidden', '不能把官方应用当作自定义应用自测。')
  }
  const result = await customApps.run(validated, args, { signal })
  return {
    appId: validated.appId,
    command: validated.manifest.command,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    truncated: result.truncated,
    stdout: result.stdout,
    stderr: result.stderr
  }
}

/* ---------------------------------- 工具实现 ---------------------------------- */

function readAppsTool(options: AppToolOptions): unknown {
  return {
    name: READ_APPS_TOOL_NAME,
    label: '读取应用清单',
    description:
      '只读。action=list 返回全部应用的 id、command、名称、一句话用途、是否系统内置、能否删除与当前开通数；' +
      'action=show 需要 app（应用 id、command 或名称），返回该应用自身的登记信息，' +
      '自定义应用还会给出受控目录是否完整（controlled）与解析后的 app.json 清单（manifest）。' +
      '它不会创建、修改、开通或运行任何应用：改登记关系用 manage_app_access，' +
      '提交自定义应用绑定用 manage_app（仅应用开发 bot），自测自定义应用用 test_app（仅应用开发 bot）。',
    promptSnippet: '列出全部应用，或查看单个应用与受控目录清单。',
    exposure: 'direct',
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
          return textResult(JSON.stringify({ apps: listAppEntries(options.repo) }, null, 2), {
            action,
            count: options.repo.listApps().length
          })
        }
        const ref = requiredText(params, 'app', '应用 id、command 或名称')
        const detail = await describeAppDetail(options.repo, requireCustomApps(options), ref)
        return textResult(JSON.stringify(detail, null, 2), { action, app: ref })
      } catch (error) {
        return toolFailure('读取应用', app ?? null, error)
      }
    }
  }
}

function manageAppAccessTool(options: AppToolOptions): unknown {
  return {
    name: MANAGE_APP_ACCESS_TOOL_NAME,
    label: '开通或取消应用',
    description:
      '按 bot 开通（action=grant）或取消（action=revoke）一个应用，必填 app 与 bot。' +
      '注册关系逐个 bot 授予，不按角色自动共享。写操作先出确认卡片，用户确认后才写入，返回 status；' +
      'status="applied" 之前没有生效，status="rejected" 是用户拒绝而不是故障。' +
      '它只改开通关系，不新建应用、不改应用清单；提交自定义应用绑定用 manage_app（仅应用开发 bot）。',
    promptSnippet: '给指定 bot 开通或取消应用；结果带 status。',
    exposure: 'direct',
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

function manageAppTool(options: AppToolOptions): unknown {
  return {
    name: MANAGE_APP_TOOL_NAME,
    label: '提交应用绑定',
    description:
      '把受控目录里的自定义应用登记进 Raya。action=create 首次登记，action=update 按目录里当前的 app.json 更新登记信息；' +
      'app 是受控目录下的 appId（小写字母、数字、短横线）。' +
      '工具会读取 {受控目录}/{appId}/app.json，并把 id、command、名称、一句话用途、入口与新建 / 更新一起放进确认卡片；' +
      '只有 status="applied" 才是登记成功，目录在确认前变化会让本次提交安全失败。' +
      '它不写应用文件，也不会给任何 bot 开通应用：开通关系用 manage_app_access，自测用 test_app。',
    promptSnippet: '按受控目录清单新建或更新应用登记；结果带 status。',
    exposure: 'direct',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...BIND_ACTIONS],
          description: 'create 首次登记、update 更新已登记应用。'
        },
        app: {
          type: 'string',
          description: '必填：受控目录下的 appId，例如 weather-cli。'
        }
      },
      required: ['action', 'app'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      let app: string | undefined
      try {
        const action = actionParam(params, BIND_ACTIONS)
        app = textParam(params, 'app')
        const appId = requiredText(params, 'app', '受控目录下的 appId')
        const outcome = await proposeAppBinding(
          requireCustomApps(options),
          options.proposals,
          action === 'create' ? 'create_app' : 'update_app',
          appId,
          signal,
          options.conversationId
        )
        return proposalOutcomeResult(outcome)
      } catch (error) {
        return toolFailure('提交应用绑定', app ?? null, error)
      }
    }
  }
}

function testAppTool(options: AppToolOptions): unknown {
  return {
    name: TEST_APP_TOOL_NAME,
    label: '自测自定义应用',
    description:
      '在受控目录里用 Node 子进程运行自定义应用的入口脚本，返回 exitCode、timedOut、truncated、stdout 与 stderr。' +
      'app 是应用 id 或 command，未登记的应用也可以自测；args 是传给应用的字符串数组。' +
      '官方应用不能自测，入口不是 custom:{appId} 的已登记自定义应用会被拒绝。' +
      '子进程 cwd 是应用目录，环境变量只保留最小白名单，不继承数据库路径与模型密钥；执行有超时，输出超限会被截断。' +
      '自测不写任何登记关系：登记用 manage_app，给其他 bot 开通用 manage_app_access。' +
      '自定义应用自己返回非 0 退出码是运行结果，不是工具故障。',
    promptSnippet: '在受控目录里运行自定义应用，拿 stdout / stderr / exitCode。',
    exposure: 'direct',
    annotations: { openWorldHint: true },
    parameters: {
      type: 'object',
      properties: {
        app: { type: 'string', description: '必填：应用 id 或 command。' },
        args: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_TEST_ARGS,
          description: '可选：传给应用的参数，例如 ["--city","上海"]。'
        }
      },
      required: ['app'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      let app: string | undefined
      try {
        app = textParam(params, 'app')
        const ref = requiredText(params, 'app', '应用 id 或 command')
        const result = await runAppSelfTest(
          options.repo,
          requireCustomApps(options),
          ref,
          argsParam(params),
          signal
        )
        return textResult(JSON.stringify(result, null, 2), {
          action: 'test',
          app: ref,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          truncated: result.truncated
        })
      } catch (error) {
        return toolFailure('自测应用', app ?? null, error)
      }
    }
  }
}

/** read_apps 由 main 与 app_dev 共用，两个角色的参数与输出完全一致。 */
export function createReadAppsTool(options: AppToolOptions): unknown {
  return readAppsTool(options)
}

export function createManageAppAccessTool(options: AppToolOptions): unknown {
  return manageAppAccessTool(options)
}

/** 应用开发 bot 的提交与自测两个工具。 */
export function createAppDevAppTools(options: AppToolOptions): unknown[] {
  return [manageAppTool(options), testAppTool(options)]
}
