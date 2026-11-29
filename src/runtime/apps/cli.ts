/**
 * 受约束 CLI 的通用骨架：命令树、stable flags、JSON 输出与退出码。
 *
 * 这里不做任何业务写入；命令 handler 只调用现有服务。
 * 帮助只按当前身份可见的命令生成，不读取任何密钥。
 */
import type { RayaBotRole, RayaCliFailure, RayaCliResult, RayaCliServices } from './types'
import type { RayaCliIdentity } from './types'

export const CLI_EXIT = {
  ok: 0,
  internal: 1,
  usage: 2,
  forbidden: 3,
  notRegistered: 4,
  notApplied: 5,
  notFound: 6
} as const

export interface RayaCliContext {
  identity: RayaCliIdentity
  services: RayaCliServices
  signal?: AbortSignal
}

export interface CliOptionSpec {
  name: string
  value: 'string' | 'array' | 'boolean'
  description: string
  placeholder?: string
  required?: boolean
}

export interface CliCommand {
  path: string[]
  summary: string
  usage: string
  description?: string
  roles: RayaBotRole[]
  options?: CliOptionSpec[]
  run(context: RayaCliContext, args: ParsedArgs): Promise<unknown>
}

export interface CliAppDefinition {
  command: string
  description: string
  /** 一级 / 二级分组说明，用于 -h。 */
  groupDescriptions: Record<string, string>
  commands: CliCommand[]
}

export type CliOptionValue = string | string[] | boolean
export type ParsedArgs = Record<string, CliOptionValue>

export class RayaCliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: number = CLI_EXIT.usage
  ) {
    super(message)
    this.name = 'RayaCliError'
  }
}

interface CommandNode {
  segment: string
  path: string[]
  command?: CliCommand
  children: Map<string, CommandNode>
}

function buildTree(app: CliAppDefinition): CommandNode {
  const root: CommandNode = { segment: '', path: [], children: new Map() }
  for (const command of app.commands) {
    let node = root
    command.path.forEach((segment, index) => {
      let child = node.children.get(segment)
      if (!child) {
        child = {
          segment,
          path: command.path.slice(0, index + 1),
          children: new Map()
        }
        node.children.set(segment, child)
      }
      node = child
    })
    node.command = command
  }
  return root
}

function walkPath(root: CommandNode, tokens: string[]): { node: CommandNode; consumed: number } {
  let node = root
  let consumed = 0
  while (consumed < tokens.length && !tokens[consumed].startsWith('-')) {
    const child = node.children.get(tokens[consumed])
    if (!child) break
    node = child
    consumed += 1
  }
  return { node, consumed }
}

function helpRequested(tokens: string[]): boolean {
  return tokens.some((token) => token === '-h' || token === '--help')
}

function tokensBeforeHelp(tokens: string[]): string[] {
  const index = tokens.findIndex((token) => token === '-h' || token === '--help')
  if (index === -1) return tokens
  return tokens.slice(0, index).filter((token) => !token.startsWith('-'))
}

function formatOption(spec: CliOptionSpec): string {
  const value =
    spec.value === 'boolean' ? '' : ` <${spec.placeholder ?? spec.name}>`
  return `--${spec.name}${value}`
}

function commandHelpPayload(command: CliCommand, visibleRoles: RayaBotRole[]): Record<string, unknown> {
  return {
    kind: 'help',
    usage: command.usage,
    description: command.description ?? command.summary,
    commands: [],
    options: [
      ...(command.options ?? []).map((option) => ({
        flag: formatOption(option),
        description: option.description,
        required: option.required === true
      })),
      { flag: '-h, --help', description: '显示这份帮助，不执行命令。', required: false }
    ],
    roles: command.roles.filter((role) => visibleRoles.includes(role))
  }
}

function groupHelpPayload(
  app: CliAppDefinition,
  node: CommandNode,
  role: RayaBotRole
): Record<string, unknown> {
  const commands: Array<{ name: string; summary: string; usage: string }> = []
  for (const [segment, child] of node.children) {
    if (child.command) {
      if (!child.command.roles.includes(role)) continue
      commands.push({
        name: segment,
        summary: child.command.summary,
        usage: child.command.usage
      })
      continue
    }
    const hasVisibleChild = hasVisibleDescendant(child, role)
    if (!hasVisibleChild) continue
    const key = child.path.join(' ')
    commands.push({
      name: segment,
      summary: app.groupDescriptions[key] ?? app.groupDescriptions[segment] ?? '命令分组。',
      usage: `${app.command} ${key} <command>`
    })
  }
  return {
    kind: 'help',
    usage: `${app.command}${node.path.length > 0 ? ` ${node.path.join(' ')}` : ''} <command> [options]`,
    description:
      app.groupDescriptions[node.path.join(' ')] ??
      app.groupDescriptions[node.segment] ??
      app.description,
    commands,
    options: [{ flag: '-h, --help', description: '显示这份帮助，不执行命令。', required: false }],
    roles: [role]
  }
}

function hasVisibleDescendant(node: CommandNode, role: RayaBotRole): boolean {
  if (node.command && node.command.roles.includes(role)) return true
  for (const child of node.children.values()) {
    if (hasVisibleDescendant(child, role)) return true
  }
  return false
}

function helpPayload(
  app: CliAppDefinition,
  root: CommandNode,
  tokens: string[],
  role: RayaBotRole
): Record<string, unknown> {
  const path = tokensBeforeHelp(tokens)
  const { node, consumed } = walkPath(root, path)
  if (consumed < path.length) {
    throw new RayaCliError('unknown_command', `未知命令：${path.join(' ')}`, CLI_EXIT.usage)
  }
  if (node.command) {
    if (!node.command.roles.includes(role)) {
      throw new RayaCliError(
        'forbidden',
        `当前 bot 角色（${role}）无权使用「${app.command} ${node.command.path.join(' ')}」。`,
        CLI_EXIT.forbidden
      )
    }
    return commandHelpPayload(node.command, [role])
  }
  if (node !== root && !hasVisibleDescendant(node, role)) {
    throw new RayaCliError(
      'forbidden',
      `当前 bot 角色（${role}）没有可用的「${app.command} ${node.path.join(' ')}」子命令。`,
      CLI_EXIT.forbidden
    )
  }
  return groupHelpPayload(app, node, role)
}

function resolveCommand(
  app: CliAppDefinition,
  root: CommandNode,
  tokens: string[],
  role: RayaBotRole
): { command: CliCommand; args: string[] } {
  const { node, consumed } = walkPath(root, tokens)
  if (!node.command) {
    const remainder = tokens.slice(consumed)
    const attempted = [...node.path, ...remainder.filter((token) => !token.startsWith('-'))]
    throw new RayaCliError(
      'unknown_command',
      attempted.length > 0
        ? `未知命令：${app.command} ${attempted.join(' ')}`
        : `请提供子命令。运行 ${app.command} -h 查看可用命令。`,
      CLI_EXIT.usage
    )
  }
  if (!node.command.roles.includes(role)) {
    throw new RayaCliError(
      'forbidden',
      `当前 bot 角色（${role}）无权执行「${app.command} ${node.command.path.join(' ')}」。没有修改任何数据。`,
      CLI_EXIT.forbidden
    )
  }
  const args = tokens.slice(consumed)
  if (args.some((token) => token === '-h' || token === '--help')) {
    return { command: node.command, args: ['--help'] }
  }
  return { command: node.command, args }
}

export function parseOptions(command: CliCommand, args: string[]): ParsedArgs {
  const specs = new Map<string, CliOptionSpec>()
  for (const spec of command.options ?? []) specs.set(spec.name, spec)
  const parsed: ParsedArgs = {}
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (!token.startsWith('--')) {
      throw new RayaCliError(
        'usage',
        `无法识别的位置参数「${token}」。所有参数都必须使用 --name 形式；运行 ${command.usage.replace('[options]', '-h')} 查看帮助。`,
        CLI_EXIT.usage
      )
    }
    const body = token.slice(2)
    const equalIndex = body.indexOf('=')
    const name = equalIndex === -1 ? body : body.slice(0, equalIndex)
    const inlineValue = equalIndex === -1 ? undefined : body.slice(equalIndex + 1)
    const spec = specs.get(name)
    if (!spec) {
      throw new RayaCliError(
        'unknown_option',
        `命令「${command.path.join(' ')}」不支持选项 --${name}。`,
        CLI_EXIT.usage
      )
    }
    if (spec.value === 'boolean') {
      if (inlineValue === undefined) {
        parsed[name] = true
        index += 1
      } else if (inlineValue === 'true' || inlineValue === 'false') {
        parsed[name] = inlineValue === 'true'
        index += 1
      } else {
        throw new RayaCliError('usage', `--${name} 只接受 true / false。`, CLI_EXIT.usage)
      }
      continue
    }
    const value = inlineValue ?? args[index + 1]
    if (value === undefined || (inlineValue === undefined && value.startsWith('--'))) {
      throw new RayaCliError('usage', `--${name} 需要一个值。`, CLI_EXIT.usage)
    }
    if (spec.value === 'array') {
      const existing = parsed[name]
      const list = Array.isArray(existing) ? existing : []
      list.push(...value.split(',').map((item) => item.trim()).filter(Boolean))
      parsed[name] = list
    } else {
      parsed[name] = value
    }
    index += inlineValue === undefined ? 2 : 1
  }

  for (const spec of command.options ?? []) {
    if (!spec.required) continue
    const value = parsed[spec.name]
    if (value === undefined || (Array.isArray(value) && value.length === 0)) {
      throw new RayaCliError('usage', `缺少必填选项 --${spec.name}。`, CLI_EXIT.usage)
    }
  }
  return parsed
}

export function requireTextArg(
  args: ParsedArgs,
  name: string,
  label = name
): string {
  const value = args[name]
  if (typeof value !== 'string' || !value.trim()) {
    throw new RayaCliError('usage', `缺少必填选项 --${name}（${label}）。`, CLI_EXIT.usage)
  }
  return value
}

export function optionalTextArg(args: ParsedArgs, name: string): string | undefined {
  const value = args[name]
  return typeof value === 'string' ? value : undefined
}

export function requireArrayArg(args: ParsedArgs, name: string): string[] {
  const value = args[name]
  if (!Array.isArray(value) || value.length === 0) {
    throw new RayaCliError('usage', `缺少必填选项 --${name}。`, CLI_EXIT.usage)
  }
  return value
}

export function optionalArrayArg(args: ParsedArgs, name: string): string[] | undefined {
  const value = args[name]
  return Array.isArray(value) && value.length > 0 ? value : undefined
}

export function parseJsonArg(args: ParsedArgs, name: string): unknown {
  const raw = requireTextArg(args, name)
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new RayaCliError('usage', `--${name} 必须是合法 JSON。`, CLI_EXIT.usage)
  }
}

export function jsonResult(
  command: string,
  exitCode: number,
  payload: { data: unknown } | { error: { code: string; message: string } }
): RayaCliResult {
  if ('error' in payload) {
    const failure: RayaCliFailure = {
      ok: false,
      command,
      exitCode,
      error: payload.error
    }
    return { exitCode, stdout: '', stderr: `${JSON.stringify(failure, null, 2)}\n` }
  }
  return {
    exitCode: 0,
    stdout: `${JSON.stringify(
      { ok: true, command, exitCode: 0, data: payload.data },
      null,
      2
    )}\n`,
    stderr: ''
  }
}

export async function runCliApp(
  app: CliAppDefinition,
  context: RayaCliContext,
  args: string[]
): Promise<unknown> {
  const root = buildTree(app)
  const role = context.identity.role
  if (args.length === 0) {
    throw new RayaCliError(
      'usage',
      `请提供子命令。运行 ${app.command} -h 查看当前 bot 可用的命令。`,
      CLI_EXIT.usage
    )
  }
  if (helpRequested(args)) {
    return helpPayload(app, root, args, role)
  }
  const { command, args: commandArgs } = resolveCommand(app, root, args, role)
  const parsed = parseOptions(command, commandArgs)
  return command.run(context, parsed)
}

/** 从 tool 调用栈里带出的可选信号；CLI 不读取 stdin，也不做交互。 */
export function ensureNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new RayaCliError('cancelled', '命令已取消，数据未修改。', CLI_EXIT.notApplied)
  }
}