/**
 * 模型调用应用 CLI 的唯一入口。
 *
 * 工具只接受 argv 数组；当前 bot / 团队 / 会话身份由运行时闭包注入。
 * 返回结构化 JSON（stdout / stderr / exitCode），不把 argv 写进日志。
 */
import type { RayaCliIdentity, RayaCliServices } from './types'
import { runRayaCli } from './run'
import { CLI_EXIT } from './cli'
import { assertCommandStaysInWorkspace, WorkspaceAccessError } from '../workspace/paths'

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, unknown>
  isError?: boolean
}

export interface RunRayaCliToolOptions {
  workspaceDir: string
}

export const RUN_RAYA_CLI_TOOL_NAME = 'run_raya_cli'

export function createRunRayaCliTool(
  services: RayaCliServices,
  identity: RayaCliIdentity,
  options?: RunRayaCliToolOptions
): unknown {
  return {
    name: RUN_RAYA_CLI_TOOL_NAME,
    label: '执行 Raya 应用命令',
    description:
      '调用当前 bot 已开通应用的非交互 CLI。只能传 argv 数组，例如 ["raya","-h"] 或 ["raya","task","list"]。' +
      '当前 bot / 团队 / 会话身份由运行时注入，不能在 argv 里伪造。' +
      '未登记的命令、未开通的应用、越权子命令会被拒绝；输出为结构化 JSON，并带明确退出码。' +
      '完整用法先执行该应用的 -h / --help 查询，不要猜测子命令。',
    promptSnippet: '通过受约束 CLI 调用当前 bot 已开通的应用；先执行 -h 查看帮助。',
    promptGuidelines: [
      '只使用系统提示词「应用短目录」里列出的命令；未开通的应用不要调用。',
      'argv 必须是字符串数组，不要拼成一整条命令字符串。',
      '需要完整用法时先调用 argv: ["<应用命令>","-h"]。',
      '不要在 argv 里传 --as / --role / --bot-id 等身份参数，运行时身份不可伪造。'
    ],
    exposure: 'direct',
    parameters: {
      type: 'object',
      properties: {
        argv: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 64,
          description: '完整 argv 数组，第一个元素是应用命令，例如 ["raya","task","list"]。'
        }
      },
      required: ['argv'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      const argv = params.argv as string[]
      if (options && Array.isArray(argv) && argv.every((arg) => typeof arg === 'string')) {
        try {
          await assertCommandStaysInWorkspace(options.workspaceDir, argv.join(' '))
        } catch (error) {
          if (error instanceof WorkspaceAccessError) {
            return {
              content: [
                {
                  type: 'text',
                  text: `命令被拒绝：${argv.join(' ')}\n原因：${error.message}`
                }
              ],
              details: { ok: false, exitCode: CLI_EXIT.forbidden, error: error.code },
              isError: true
            }
          }
          throw error
        }
      }
      const result = await runRayaCli({
        argv,
        identity,
        services,
        signal
      })
      const parseJson = (text: string): unknown => {
        const trimmed = text.trim()
        if (!trimmed) return null
        try {
          return JSON.parse(trimmed) as unknown
        } catch {
          return { raw: trimmed }
        }
      }
      const payload = {
        exitCode: result.exitCode,
        ok: result.exitCode === 0,
        stdout: parseJson(result.stdout),
        stderr: parseJson(result.stderr)
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        details: { ok: payload.ok, exitCode: result.exitCode },
        // 用户拒绝 / 未应用属于有效决策，不算工具错误；协议与权限错误才算错误。
        isError: ![0, 5].includes(result.exitCode)
      }
    }
  }
}