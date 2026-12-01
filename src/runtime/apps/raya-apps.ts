/**
 * 官方 raya 中与自定义应用开发相关的只读 / 提交 / 自测命令实现。
 *
 * - create_app / update_app 只构造 ProposalService 载荷，真正登记仍由确认卡片决定；
 * - app test 只在受控目录中运行，不写 app_registrations；
 * - 不提供 grant / revoke / delete，这些能力按角色裁剪。
 */
import {
  CUSTOM_APP_ENTRY_PREFIX,
  OFFICIAL_RAYA_APP_ID,
  type AppRecord
} from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'
import { RayaCliError, CLI_EXIT } from './cli'
import { CustomAppError, type CustomAppService } from './custom'
import type { ProposalService } from '../organization/proposals'
import { resolveAppRef, type ProposalCommandResult } from './official/raya-admin'

export interface AppListEntry {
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

export function listAppsForCli(repo: OrganizationRepository): AppListEntry[] {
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

export async function describeAppForCli(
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
    throw new RayaCliError('not_found', `找不到应用「${ref}」。`, CLI_EXIT.notFound)
  }
}

function resolveAppRefLoose(repo: OrganizationRepository, ref: string): AppRecord | null {
  try {
    return resolveAppRef(repo, ref)
  } catch {
    return null
  }
}

/**
 * 提交绑定提案并返回 ProposalOutcome：拒绝 / 取消 / 失败都不抛错，
 * 由调用方决定是当 CLI 错误还是当「用户拒绝」这样的正常结果处理。
 */
export async function proposeAppBinding(
  customApps: CustomAppService,
  proposals: ProposalService,
  kind: 'create_app' | 'update_app',
  appId: string,
  signal?: AbortSignal,
  conversationId?: string
): Promise<ProposalCommandResult> {
  const input = await readBindingInput(customApps, appId)
  const outcome = await proposals.propose({ kind, input }, signal, conversationId)
  return {
    status: outcome.status,
    proposalId: outcome.proposal.id,
    message: outcome.message,
    changesApplied: outcome.status === 'applied'
  }
}

function requireApplied(outcome: ProposalCommandResult): ProposalCommandResult {
  if (outcome.status !== 'applied') {
    throw new RayaCliError(
      outcome.status === 'rejected' ? 'rejected' : outcome.status,
      outcome.message,
      CLI_EXIT.notApplied
    )
  }
  return outcome
}

export async function proposeCreateApp(
  customApps: CustomAppService,
  proposals: ProposalService,
  appId: string,
  signal?: AbortSignal,
  conversationId?: string
): Promise<ProposalCommandResult> {
  return requireApplied(
    await proposeAppBinding(customApps, proposals, 'create_app', appId, signal, conversationId)
  )
}

export async function proposeUpdateApp(
  customApps: CustomAppService,
  proposals: ProposalService,
  appId: string,
  signal?: AbortSignal,
  conversationId?: string
): Promise<ProposalCommandResult> {
  return requireApplied(
    await proposeAppBinding(customApps, proposals, 'update_app', appId, signal, conversationId)
  )
}

async function readBindingInput(customApps: CustomAppService, appId: string) {
  try {
    return await customApps.buildBindingInput(appId)
  } catch (error) {
    if (error instanceof CustomAppError) {
      throw new RayaCliError(
        error.code === 'command_conflict' ? 'usage' : 'not_found',
        error.message,
        error.code === 'command_conflict' ? CLI_EXIT.usage : CLI_EXIT.notFound
      )
    }
    throw error
  }
}

/**
 * 应用开发 bot 自测：只读受控目录、只通过受控运行器执行；不写任何注册关系。
 * 未登记的应用也可以按 app id 或 command 自测。
 */
export async function runAppSelfTest(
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
        throw new RayaCliError(
          'not_registered',
          '该自定义应用入口未指向受控目录，不能自测。',
          CLI_EXIT.notRegistered
        )
      }
      validated = await customApps.validate(registered.id)
    } else if (registered?.kind === 'official') {
      throw new RayaCliError(
        'forbidden',
        '官方 raya 不能通过自定义应用自测运行器执行。',
        CLI_EXIT.forbidden
      )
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
    if (error instanceof RayaCliError) throw error
    if (error instanceof CustomAppError) {
      throw new RayaCliError('not_found', error.message, CLI_EXIT.notFound)
    }
    throw error
  }
  if (validated.appId === OFFICIAL_RAYA_APP_ID) {
    throw new RayaCliError('forbidden', '不能把官方应用当作自定义应用自测。', CLI_EXIT.forbidden)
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
