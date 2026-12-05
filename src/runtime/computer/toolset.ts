/**
 * 按角色装配常驻工具：电脑工具 + shell + 角色专属工具。
 *
 * 职责边界：
 * - 所有角色都能用 shell：应用就是普通 CLI 程序，按命令名直接调用；
 * - 系统管家是单体：只管文件与命令，系统级变更走系统 CLI（raya-*），不派发任务；
 * - 团队 Chief 派发任务、收口汇报；worker 汇报与查看自己的任务；

 */
import { createComputerTools } from './tools'
import { createShellTool } from './shell'
import { createTaskTools } from '../agent-tools/tasks'
import type { AgentRole, AgentIdentity, AgentServices, TaskGateway } from '../agent-tools/support'
import { firstCommandWord } from '../bridge/attribution'
import { BRIDGE_ENV } from '../bridge/protocol'
import { canApply, canQuery, type BridgeCaller } from '../bridge/registry'
import { createBridgeHost } from '../bridge/server'
import { vaultClient } from '../vault/client'
import { wrapToolsWithVaultRedaction } from '../vault/redaction'
import { createReadVaultTool } from '../vault/tool'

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

function createShell(
  services: AgentServices,
  workspaceDir: string,
  identity: AgentIdentity
): unknown {
  if (!services.appBinDir) {
    throw new Error('装配 shell 工具需要应用命令目录；当前运行时没有注入。')
  }
  return createShellTool({
    workspaceDir,
    binDir: services.appBinDir,
    beforeRun: services.syncApps,
    bridgeEnv: {
      [BRIDGE_ENV.botId]: identity.botId,
      [BRIDGE_ENV.conversationId]: identity.conversationId,
      [BRIDGE_ENV.role]: identity.role,
      [BRIDGE_ENV.workspaceDir]: workspaceDir
    },
    vaultResolve: (names) => vaultClient.resolve(identity, names),
    bridge: (linkDir, command) => {
      const caller = resolveCaller(services, identity, command)
      // 两边都没权限时不必起桥，省掉每 100ms 的轮询。
      if (!canQuery(caller) && !canApply(caller)) return null
      return createBridgeHost({
        linkDir,
        caller,
        ctx: {
          identity,
          repo: services.repo,
          actions: services.actions,
          modelSettings: services.modelSettings
        }
      })
    }
  })
}

/**
 * 调用方身份：会话角色来自运行时注入，应用则由命令名反查。
 * 复合命令（管道 / 分号 / 重定向）不猜测归属，按「无应用」处理。
 */
function resolveCaller(
  services: AgentServices,
  identity: AgentIdentity,
  command: string
): BridgeCaller {
  const word = firstCommandWord(command)
  if (!word) return { role: identity.role, app: null }
  const scanned = services.customApps?.lookup(word) ?? null
  if (!scanned) return { role: identity.role, app: null }
  return {
    role: identity.role,
    app: {
      id: scanned.appId,
      command: scanned.manifest.command,
      kind: services.repo.getApp(scanned.appId)?.kind ?? 'custom'
    }
  }
}

export async function createToolsForRole(options: RayaToolsetOptions): Promise<unknown[]> {
  const { role, workspaceDir, access, services, identity } = options
  const computerTools = createComputerTools({
    workspaceDir,
    access,
    protectedPaths: services.protectedPaths,
    readOnlyPaths: services.readOnlyPaths
  })
  const shell = createShell(services, workspaceDir, identity)
  const readVault = createReadVaultTool(identity)
  let tools: unknown[] = []
  switch (role) {
    case 'system':
      tools = [...computerTools, shell, readVault]
      break
    case 'chief':
      tools = [
        ...computerTools,
        shell,
        readVault,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
      break
    case 'worker':
      tools = [
        ...computerTools,
        shell,
        readVault,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
      break
  }
  // 所有工具结果在交给模型 / 界面 / 会话文件前统一过一遍密钥打码。
  return wrapToolsWithVaultRedaction(tools)
}
