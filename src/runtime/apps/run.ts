/**
 * run_raya_cli 的实际执行器。
 *
 * 约束：
 * - 只接受 argv 数组，不拼接命令字符串，也不经过 shell；
 * - 命令名必须对应「当前 bot 已登记且 active」的应用；
 * - 官方 raya 的入口固定为 builtin:raya；
 * - 自定义应用只从受控 appsRoot/{appId} 目录执行，入口不能逃出目录；
 * - 「应用开发」bot 可以在没有开通给任何其他 bot 的情况下自测受控目录中的 CLI；
 * - 身份由调用方注入，argv 里出现身份覆盖参数会被拒绝。
 */
import { CLI_EXIT, RayaCliError, jsonResult, runCliApp } from './cli'
import type { CliAppDefinition } from './cli'
import type { RayaCliIdentity, RayaCliInvocation, RayaCliResult, RayaCliServices } from './types'
import { createOfficialRayaApp } from './official/raya'
import {
  CUSTOM_APP_ENTRY_PREFIX,
  OFFICIAL_RAYA_APP_ID,
  OFFICIAL_RAYA_ENTRY,
  type AppRecord
} from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'
import { CustomAppError, type CustomAppService, type ValidatedCustomApp } from './custom'

const IDENTITY_OVERRIDE_FLAGS = new Set([
  '--as',
  '--role',
  '--identity',
  '--bot-id',
  '--session-id',
  '--conversation-id',
  '--actor',
  '--actor-bot'
])

type AppFactory = (repo: OrganizationRepository, command: string) => CliAppDefinition

/** 预留：以后登记内嵌 handler 时使用；受控目录应用走 CustomAppService，不在这里执行任意路径。 */
const CUSTOM_APP_HANDLERS = new Map<string, AppFactory>()

export function registerCustomAppEntry(entry: string, factory: AppFactory): void {
  CUSTOM_APP_HANDLERS.set(entry, factory)
}

function failure(command: string, error: RayaCliError): RayaCliResult {
  return jsonResult(command, error.exitCode, {
    error: { code: error.code, message: error.message }
  })
}

function validateArgv(argv: unknown): string[] {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new RayaCliError('usage', 'argv 必须是非空字符串数组。', CLI_EXIT.usage)
  }
  if (argv.length > 64) {
    throw new RayaCliError('usage', 'argv 过长，最多 64 个元素。', CLI_EXIT.usage)
  }
  let total = 0
  const values = argv.map((value) => {
    if (typeof value !== 'string') {
      throw new RayaCliError('usage', 'argv 的每个元素都必须是字符串。', CLI_EXIT.usage)
    }
    total += value.length
    return value
  })
  if (total > 32 * 1024) {
    throw new RayaCliError('usage', 'argv 总长度超过 32 KB，已拒绝执行。', CLI_EXIT.usage)
  }
  const command = values[0].trim()
  if (!command || /[\\/]/.test(command) || command.includes('..')) {
    throw new RayaCliError(
      'not_registered',
      '命令名必须是已登记的应用命令，不能是路径。',
      CLI_EXIT.notRegistered
    )
  }
  values[0] = command
  return values
}

function assertNoIdentityOverride(argv: string[]): void {
  for (const token of argv.slice(1)) {
    const name = token.split('=', 1)[0]
    if (IDENTITY_OVERRIDE_FLAGS.has(name)) {
      throw new RayaCliError(
        'identity_override',
        `不允许通过 ${name} 修改当前 bot / 团队 / 会话身份；身份由运行时注入。`,
        CLI_EXIT.forbidden
      )
    }
  }
}

function parseStdout(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return null
  }
}

function customAppFailure(command: string, run: { exitCode: number; stderr: string; timedOut: boolean }): RayaCliResult {
  const detail = run.timedOut
    ? '自定义应用执行超时，已终止。'
    : run.stderr.trim()
      ? `自定义应用执行失败：${run.stderr.trim().slice(0, 2000)}`
      : `自定义应用执行失败（退出码 ${run.exitCode}）。`
  return jsonResult(command, CLI_EXIT.internal, {
    error: { code: run.timedOut ? 'timeout' : 'app_failed', message: detail }
  })
}

async function runCustomApp(
  command: string,
  app: ValidatedCustomApp,
  customApps: CustomAppService,
  identity: RayaCliIdentity,
  argv: string[],
  signal?: AbortSignal
): Promise<RayaCliResult> {
  if (app.manifest.command !== command) {
    throw new RayaCliError(
      'not_registered',
      '应用清单的 command 与实际调用命令不一致，已拒绝执行。',
      CLI_EXIT.notRegistered
    )
  }
  console.log(
    `[raya:apps] run custom app id=${app.appId} command=${command} role=${identity.role} selftest=${identity.role === 'app_dev'}`
  )
  const result = await customApps.run(app, argv.slice(1), { signal })
  if (result.exitCode !== 0) return customAppFailure(command, result)
  const parsed = parseStdout(result.stdout)
  return jsonResult(command, CLI_EXIT.ok, {
    data:
      parsed !== null
        ? parsed
        : {
            stdout: result.stdout,
            stderr: result.stderr,
            truncated: result.truncated
          }
  })
}

function assertCustomRegistered(
  app: AppRecord,
  identity: RayaCliIdentity,
  repo: OrganizationRepository
): void {
  if (identity.role === 'app_dev') {
    // 系统「应用开发」bot 的自测不依赖 app_registrations；只允许受控目录中的应用。
    return
  }
  const enabled = repo
    .listEnabledAppsForBot(identity.botId)
    .some((item) => item.id === app.id)
  if (!enabled) {
    throw new RayaCliError(
      'not_registered',
      `当前 bot 没有开通应用「${app.name}」（${app.command}），已拒绝执行。`,
      CLI_EXIT.notRegistered
    )
  }
}

export async function runRayaCli(invocation: RayaCliInvocation): Promise<RayaCliResult> {
  let command = 'raya'
  try {
    const argv = validateArgv(invocation.argv)
    assertNoIdentityOverride(argv)
    command = argv[0]
    const { repo } = invocation.services

    const app = repo.getAppByCommand(command)
    if (app && app.status !== 'active') {
      throw new RayaCliError(
        'not_registered',
        `应用「${app.name}」（${command}）已停用，已拒绝执行。`,
        CLI_EXIT.notRegistered
      )
    }

    if (app?.kind === 'official') {
      const enabled = repo
        .listEnabledAppsForBot(invocation.identity.botId)
        .some((item) => item.id === app.id)
      if (!enabled) {
        throw new RayaCliError(
          'not_registered',
          `当前 bot 没有开通官方应用「${app.name}」（${app.command}），已拒绝执行。`,
          CLI_EXIT.notRegistered
        )
      }
      if (app.id !== OFFICIAL_RAYA_APP_ID || app.entry !== OFFICIAL_RAYA_ENTRY) {
        throw new RayaCliError(
          'not_registered',
          '官方应用入口未登记，已拒绝执行。',
          CLI_EXIT.notRegistered
        )
      }
      const appDefinition = createOfficialRayaApp(repo)
      if (appDefinition.command !== command) {
        throw new RayaCliError(
          'not_registered',
          '应用命令与入口定义不一致，已拒绝执行。',
          CLI_EXIT.notRegistered
        )
      }
      const data = await runCliApp(
        appDefinition,
        {
          identity: invocation.identity,
          services: invocation.services as RayaCliServices,
          signal: invocation.signal
        },
        argv.slice(1)
      )
      return jsonResult(command, CLI_EXIT.ok, { data })
    }

    if (app?.kind === 'custom') {
      assertCustomRegistered(app, invocation.identity, repo)
      const customApps = invocation.services.customApps
      if (!customApps) {
        throw new RayaCliError(
          'not_registered',
          '受控应用运行器尚未初始化，已拒绝执行。',
          CLI_EXIT.notRegistered
        )
      }
      if (app.entry !== `${CUSTOM_APP_ENTRY_PREFIX}${app.id}`) {
        throw new RayaCliError(
          'not_registered',
          '自定义应用入口未指向受控目录，已拒绝执行。',
          CLI_EXIT.notRegistered
        )
      }
      try {
        const validated = await customApps.validate(app.id)
        return await runCustomApp(
          command,
          validated,
          customApps,
          invocation.identity,
          argv,
          invocation.signal
        )
      } catch (error) {
        if (error instanceof CustomAppError) {
          throw new RayaCliError(
            'not_registered',
            `受控应用目录不可执行：${error.message}`,
            CLI_EXIT.notRegistered
          )
        }
        throw error
      }
    }

    // 尚未登记到 apps 表：只有「应用开发」bot 可在受控目录中自测。
    if (invocation.identity.role === 'app_dev' && invocation.services.customApps) {
      try {
        const validated = await invocation.services.customApps.findByCommand(command)
        if (validated) {
          return await runCustomApp(
            command,
            validated,
            invocation.services.customApps,
            invocation.identity,
            argv,
            invocation.signal
          )
        }
      } catch (error) {
        if (error instanceof CustomAppError) {
          throw new RayaCliError(
            error.code === 'command_conflict' ? 'usage' : 'not_registered',
            error.message,
            error.code === 'command_conflict' ? CLI_EXIT.usage : CLI_EXIT.notRegistered
          )
        }
        throw error
      }
    }

    throw new RayaCliError(
      'not_registered',
      `命令「${command}」不是当前可用的应用命令。`,
      CLI_EXIT.notRegistered
    )
  } catch (error) {
    if (error instanceof RayaCliError) return failure(command, error)
    const detail = error instanceof Error ? error.message : String(error)
    return failure(
      command,
      new RayaCliError('internal', `执行命令时发生内部错误：${detail}`, CLI_EXIT.internal)
    )
  }
}