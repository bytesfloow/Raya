/**
 * 按角色装配常驻工具：电脑工具 + shell + 角色专属工具。
 *
 * 职责边界：
 * - 所有角色都能用文件工具与 shell；shell 只负责执行 PowerShell 命令；
 * - 系统管家是单体：只管文件、命令与系统管理工具，不参与团队会话；
 * - 团队幕僚长与成员开会话、发消息、关闭会话；成员没有会话工具，也不汇报；
 * - 系统管理 / 保险库工具由 createSystemTools 按角色装配，写操作默认延迟加载。
 */
import { createComputerTools } from './tools'
import { createShellTool } from './shell'
import { createOrganizationTools } from '../agent-tools/organization'
import { createPromptChapterTools } from '../agent-tools/prompt-chapters'
import { createSessionTools } from '../agent-tools/sessions'
import { createSystemTools } from '../system-tools'
import type { AgentRole, AgentIdentity, AgentServices, SessionGateway } from '../agent-tools/support'
import { vaultClient } from '../vault/client'
import { wrapToolsWithVaultRedaction } from '../vault/redaction'
import {
  TOOL_CATALOG,
  allowedForRole,
  defaultGranted,
  toolNameOf,
  toolPolicy
} from '../tools/catalog'

export interface RayaToolsetOptions {
  role: AgentRole
  /** 全局工作目录：文件工具的相对路径基准，也是 shell 的 cwd。 */
  workingDir: string
  access: 'readwrite' | 'readonly'
  services: AgentServices
  identity: AgentIdentity
  /** 已由 ToolAuthorizationService 计算好的最终授权；缺省时按角色默认。 */
  grantedToolIds?: ReadonlySet<string>
}

function requireSessionGateway(services: AgentServices): SessionGateway {
  if (!services.sessions) {
    throw new Error('装配会话工具需要注入会话服务；当前运行时没有会话服务。')
  }
  return services.sessions
}

function createShell(workingDir: string, identity: AgentIdentity): unknown {
  return createShellTool({
    workingDir,
    // 保险库引用按身份由主进程校验后注入环境变量。
    vaultResolve: (names) => vaultClient.resolve(identity, names)
  })
}

/**
 * 按目录与最终授权过滤已经装配好的工具。
 *
 * 没有登记目录的工具一律拒绝：新增工具必须显式声明默认角色与允许角色，
 * 避免“忘了加策略”变成对所有 bot 开放。缺少 grantedToolIds 时按角色默认。
 */
export function filterAuthorizedTools(
  tools: unknown[],
  role: AgentRole,
  grantedToolIds?: ReadonlySet<string>
): unknown[] {
  const defaults = new Set(
    TOOL_CATALOG.filter((tool) => defaultGranted(tool, role)).map((tool) => tool.id)
  )
  const granted = grantedToolIds ?? defaults
  const filtered: unknown[] = []

  for (const tool of tools) {
    const name = toolNameOf(tool)
    if (!name) continue
    const policy = toolPolicy(name)
    if (!policy) {
      console.warn(`[raya:tools] 工具未登记授权策略，已跳过 name=${name}`)
      continue
    }
    if (!allowedForRole(policy, role)) continue
    if (!granted.has(name)) continue
    filtered.push(tool)
  }
  return filtered
}

export async function createToolsForRole(options: RayaToolsetOptions): Promise<unknown[]> {
  const { role, workingDir, access, services, identity, grantedToolIds } = options
  const computerTools = createComputerTools({
    workingDir,
    access,
    protectedPaths: services.protectedPaths,
    readOnlyPaths: services.readOnlyPaths
  })
  const shell = createShell(workingDir, identity)
  const systemTools = createSystemTools({ identity, services })
  let tools: unknown[] = []
  switch (role) {
    case 'system':
      tools = [
        ...computerTools,
        shell,
        ...createOrganizationTools({ identity, services }),
        ...systemTools
      ]
      break
    case 'chief':
      tools = [
        ...computerTools,
        shell,
        ...createSessionTools({ identity, gateway: requireSessionGateway(services) }),
        ...createPromptChapterTools({ identity, services }),
        ...systemTools
      ]
      break
    case 'worker':
      // 团队成员只干活：文件工具 + shell，没有会话工具，也没有汇报工具。
      tools = [...computerTools, shell, ...systemTools]
      break
  }
  // 先按工具授权裁剪，再统一做密钥打码：未授权工具不应出现在会话或调试快照里。
  return wrapToolsWithVaultRedaction(filterAuthorizedTools(tools, role, grantedToolIds))
}
