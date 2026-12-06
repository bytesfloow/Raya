/**
 * 按角色装配常驻工具：电脑工具 + shell + 角色专属工具。
 *
 * 职责边界：
 * - 所有角色都能用 shell：工具包就是普通 CLI 程序，按命令名直接调用；
 * - 系统管家是单体：只管文件与命令，系统级操作走 `raya` CLI，不派发任务；
 * - 团队 Chief 派发任务、收口汇报；worker 汇报与查看自己的任务；

 */
import { createComputerTools } from './tools'
import { createShellTool } from './shell'
import { createTaskTools } from '../agent-tools/tasks'
import type { AgentRole, AgentIdentity, AgentServices, TaskGateway } from '../agent-tools/support'
import { vaultClient } from '../vault/client'
import { wrapToolsWithVaultRedaction } from '../vault/redaction'

export interface RayaToolsetOptions {
  role: AgentRole
  workspaceDir: string
  access: 'readwrite' | 'readonly'
  services: AgentServices
  identity: AgentIdentity
  /** 当前 bot 是否被授权发现 `vault` 工具包；只影响提示，不构成调用隔离。 */
  vaultToolkit: boolean
}

function requireTaskGateway(services: AgentServices): TaskGateway {
  if (!services.tasks) {
    throw new Error('装配任务工具需要注入任务服务；当前运行时没有任务服务。')
  }
  return services.tasks
}

function createShell(
  services: AgentServices,
  workspaceDir: string,
  identity: AgentIdentity,
  vaultToolkit: boolean
): unknown {
  if (!services.appBinDir) {
    throw new Error('装配 shell 工具需要工具包命令目录；当前运行时没有注入。')
  }
  return createShellTool({
    workspaceDir,
    binDir: services.appBinDir,
    beforeRun: services.syncApps,
    // RPC 管道按会话身份注入；方法级权限由运行时校验（provider.list 只给系统管家，
    // vault.request 只给系统管家 / Chief，vault.list 允许所有角色）。
    rpcPipe: services.rpcPipe,
    rpcToken: services.rpcTokenFor?.(identity),
    vaultToolkit,
    vaultRequestAllowed: identity.role === 'system' || identity.role === 'chief',
    vaultResolve: (names) => vaultClient.resolve(identity, names)
  })
}

export async function createToolsForRole(options: RayaToolsetOptions): Promise<unknown[]> {
  const { role, workspaceDir, access, services, identity, vaultToolkit } = options
  const computerTools = createComputerTools({
    workspaceDir,
    access,
    protectedPaths: services.protectedPaths,
    readOnlyPaths: services.readOnlyPaths
  })
  const shell = createShell(services, workspaceDir, identity, vaultToolkit)
  let tools: unknown[] = []
  switch (role) {
    case 'system':
      tools = [...computerTools, shell]
      break
    case 'chief':
      tools = [
        ...computerTools,
        shell,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
      break
    case 'worker':
      tools = [
        ...computerTools,
        shell,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
      break
  }
  // 所有工具结果在交给模型 / 界面 / 会话文件前统一过一遍密钥打码。
  return wrapToolsWithVaultRedaction(tools)
}
