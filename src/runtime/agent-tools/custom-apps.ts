/**
 * 已开通的自定义应用 → 常驻工具。
 *
 * 会话装配时，把「当前 bot 已开通、且 kind=custom」的应用逐个变成工具：
 * - 参数 schema 来自应用自己的 app.json（parameters）；
 * - argv 由 buildArgsFromParameters 按声明顺序生成；
 * - 执行仍走受控运行器，工具层不碰文件系统、不解析应用输出。
 *
 * 官方 raya 不出应用工具：它的能力已经拆成各角色的常驻工具。
 * 单个应用清单坏掉 / 目录不存在时只跳过它，不让整个会话装配失败。
 */
import type { OrganizationRepository } from '../../persistence'
import type { CustomAppManifest } from '../../shared/apps'
import {
  buildArgsFromParameters,
  type CustomAppService,
  type ValidatedCustomApp
} from '../apps/custom'
import { LookupError } from './support'
import {
  ToolArgumentError,
  argumentErrorResult,
  textResult,
  toolErrorResult,
  type ToolResult
} from './result'

/** 与受控运行器一致的 argv 上限。 */
const MAX_ARGV_ITEMS = 63
/** 单个 bot 的应用工具超过这个数时只告警、不截断：它是上下文预算的早期信号。 */
const TOOL_COUNT_WARN_THRESHOLD = 20

export interface CustomAppToolsOptions {
  botId: string
  repo: OrganizationRepository
  /** 受控应用目录服务；缺失时无法读取清单，本轮不出应用工具。 */
  customApps?: CustomAppService
}

/** command 字符集已限定为 [a-z0-9-]，因此 `-` → `_` 的映射没有歧义。 */
export function customAppToolName(command: string): string {
  return `app_${command.replace(/-/g, '_')}`
}

/**
 * 清单里声明的参数 → 工具的输入 schema。
 * 没有声明 parameters 时回退为 `{ args: string[] }`，参数原样传给应用。
 */
function inputSchema(manifest: CustomAppManifest): Record<string, unknown> {
  const parameters = manifest.parameters
  if (!parameters) {
    return {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_ARGV_ITEMS,
          description: '直接传给应用的参数列表，例如 ["--ping"]；不做任何改写。'
        }
      },
      additionalProperties: false
    }
  }

  const properties: Record<string, unknown> = {}
  for (const [name, property] of Object.entries(parameters.properties)) {
    properties[name] = {
      type: property.type,
      description: property.description,
      ...(property.enum ? { enum: [...property.enum] } : {}),
      ...(property.items ? { items: { type: property.items.type } } : {})
    }
  }
  return {
    type: 'object',
    properties,
    ...(parameters.required ? { required: [...parameters.required] } : {}),
    additionalProperties: false
  }
}

function toolDescription(manifest: CustomAppManifest): string {
  const purpose = manifest.description.replace(/[。.]\s*$/, '')
  const head = `自定义应用「${manifest.name}」：${purpose}。`
  if (manifest.parameters) {
    return (
      `${head}它由受控目录中的外部程序实现，参数来自该应用自己的清单声明；` +
      `调用会按声明顺序把参数拼成 argv 启动应用，返回 exitCode、stdout、stderr、timedOut 与 truncated。` +
      `应用自身返回非 0 退出码是运行结果，不是工具故障。`
    )
  }
  return (
    `${head}它由受控目录中的外部程序实现，没有声明参数；args 里的字符串会原样传给应用。` +
    `调用返回 exitCode、stdout、stderr、timedOut 与 truncated。` +
    `应用自身返回非 0 退出码是运行结果，不是工具故障。`
  )
}

/** 没有 parameters 的应用：模型给的 args 原样透传。 */
function rawArgs(params: Record<string, unknown>): string[] {
  const raw = params.args
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new ToolArgumentError('args 必须是字符串数组，例如 ["--ping"]。')
  }
  if (raw.length > MAX_ARGV_ITEMS) {
    throw new ToolArgumentError(`args 最多 ${MAX_ARGV_ITEMS} 项。`)
  }
  return raw.map((item) => {
    if (typeof item !== 'string') {
      throw new ToolArgumentError('args 的每一项都必须是字符串。')
    }
    return item
  })
}

function buildTool(options: CustomAppToolsOptions, validated: ValidatedCustomApp): unknown {
  const { manifest } = validated
  const name = customAppToolName(manifest.command)

  return {
    name,
    label: `运行「${manifest.name}」`,
    description: toolDescription(manifest),
    promptSnippet: `${manifest.name}：${manifest.description}`,
    exposure: 'direct',
    annotations: { openWorldHint: true },
    parameters: inputSchema(manifest),
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      const target = manifest.name
      try {
        const customApps = options.customApps
        if (!customApps) {
          return toolErrorResult(
            `运行应用「${target}」`,
            target,
            new LookupError('not_found', '当前运行时没有注入受控应用目录服务，无法运行自定义应用。')
          )
        }

        // 防幽灵工具：会话装配后才被取消开通的应用，不能继续执行。
        const stillGranted = options.repo
          .listEnabledAppsForBot(options.botId)
          .some((app) => app.id === validated.appId && app.kind === 'custom')
        if (!stillGranted) {
          return toolErrorResult(
            `运行应用「${target}」`,
            target,
            new LookupError('not_found', '该应用已不再开通给当前 bot。')
          )
        }

        // 入口与清单以执行前的重新校验为准：目录被改坏时给出可读错误。
        const current = await customApps.validate(validated.appId)

        let argv: string[]
        try {
          argv = current.manifest.parameters
            ? buildArgsFromParameters(current.manifest, params)
            : rawArgs(params)
        } catch (error) {
          if (error instanceof ToolArgumentError) return argumentErrorResult(error.message)
          return toolErrorResult(`运行应用「${target}」`, target, error)
        }

        const result = await customApps.run(current, argv, { signal })
        const output = JSON.stringify(
          {
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            timedOut: result.timedOut,
            truncated: result.truncated
          },
          null,
          2
        )
        // 超时与取消是运行环境故障；应用自身的非 0 退出码只是运行结果。
        if (result.timedOut || signal?.aborted) {
          return {
            content: [{ type: 'text', text: output }],
            details: {
              ok: false,
              error: result.timedOut ? 'timed_out' : 'cancelled',
              app: current.appId,
              exitCode: result.exitCode
            },
            isError: true
          }
        }
        return textResult(output, {
          action: 'run',
          app: current.appId,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          truncated: result.truncated
        })
      } catch (error) {
        return toolErrorResult(`运行应用「${target}」`, target, error)
      }
    }
  }
}

export async function createCustomAppTools(
  options: CustomAppToolsOptions
): Promise<unknown[]> {
  const enabled = options.repo
    .listEnabledAppsForBot(options.botId)
    .filter((app) => app.kind === 'custom')
  if (enabled.length === 0) return []

  const customApps = options.customApps
  if (!customApps) {
    console.warn(
      `[raya:apps] bot=${options.botId} 有 ${enabled.length} 个已开通自定义应用，但运行时没有注入受控应用服务，本轮不生成应用工具。`
    )
    return []
  }

  const tools: unknown[] = []
  for (const app of enabled) {
    try {
      const validated = await customApps.validate(app.id)
      tools.push(buildTool(options, validated))
    } catch (error) {
      console.warn(
        `[raya:apps] 跳过自定义应用 app=${app.id} bot=${options.botId}：${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  if (tools.length > TOOL_COUNT_WARN_THRESHOLD) {
    console.warn(
      `[raya:apps] bot=${options.botId} 已开通 ${tools.length} 个自定义应用，每个都是常驻工具，会持续占用上下文预算；` +
        '建议只保留当前需要的应用，或把多步能力合并成带 action 参数的单个应用。'
    )
  }
  return tools
}