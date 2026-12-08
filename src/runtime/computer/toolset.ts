/**
 * 按角色装配常驻工具：电脑工具 + shell + 角色专属工具。
 *
 * 职责边界：
 * - 所有角色都能用 shell；shell 只负责执行 PowerShell 命令；
 * - 系统管家是单体：只管文件、命令与系统管理工具，不派发任务；
 * - 团队 Chief 派发任务、收口汇报；worker 汇报与查看自己的任务；
 * - 系统管理 / 保险库工具由 createSystemTools 按角色装配，写操作默认延迟加载。
 */
import { createComputerTools } from './tools'
import { createShellTool } from './shell'
import { createTaskTools } from '../agent-tools/tasks'
import { createSystemTools } from '../system-tools'
import type { AgentRole, AgentIdentity, AgentServices, TaskGateway } from '../agent-tools/support'
import { vaultClient } from '../vault/client'
import { wrapToolsWithVaultRedaction } from '../vault/redaction'

export interface RayaToolsetOptions {
  role: AgentRole
  workspaceDir: string
  access: 'readwrite' | 'readonly'
  services: AgentServices
  identity: AgentIdentity
}

function requireTaskGateway(services: AgentServices): TaskGateway {
  if (!services.tasks) {
    throw new Error('装配任务工具需要注入任务服务；当前运行时没有任务服务。')
  }
  return services.tasks
}

function createShell(workspaceDir: string, identity: AgentIdentity): unknown {
  return createShellTool({
    workspaceDir,
    // 保险库引用按身份由主进程校验后注入环境变量。
    vaultResolve: (names) => vaultClient.resolve(identity, names)
  })
}

export async function createToolsForRole(options: RayaToolsetOptions): Promise<unknown[]> {
  const { role, workspaceDir, access, services, identity } = options
  const computerTools = createComputerTools({
    workspaceDir,
    access,
    protectedPaths: services.protectedPaths,
    readOnlyPaths: services.readOnlyPaths
  })
  const shell = createShell(workspaceDir, identity)
  const systemTools = createSystemTools({ identity, services })
  let tools: unknown[] = []
  switch (role) {
    case 'system':
      tools = [...computerTools, shell, ...systemTools]
      break
    case 'chief':
      tools = [
        ...computerTools,
        shell,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...systemTools
      ]
      break
    case 'worker':
      tools = [
        ...computerTools,
        shell,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...systemTools
      ]
      break
  }
  // 所有工具结果在交给模型 / 界面 / 会话文件前统一过一遍密钥打码。
  return wrapToolsWithVaultRedaction(tools)
}