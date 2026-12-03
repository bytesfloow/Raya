/**
 * 按角色装配常驻工具：电脑工具 + shell + 角色专属工具。
 *
 * 职责边界：
 * - 所有角色都能用 shell：应用就是普通 CLI 程序，按命令名直接调用；
 * - 系统管家是单体：只管文件与命令，系统级变更走系统 CLI（raya-*），不派发任务；
 * - 团队 Chief 派发任务、收口汇报；worker 汇报与查看自己的任务；
 * - 「应用开发」只写应用，并带 read_apps 自查登记问题。
 */
import { createComputerTools } from './tools'
import { createShellTool } from './shell'
import { createReadAppsTool } from '../agent-tools/apps'
import { createTaskTools } from '../agent-tools/tasks'
import type { AgentRole, AgentIdentity, AgentServices, TaskGateway } from '../agent-tools/support'
import { firstCommandWord } from '../bridge/attribution'
import { BRIDGE_ENV } from '../bridge/protocol'
import { canPropose, canQuery, type BridgeCaller } from '../bridge/registry'
import { createBridgeHost } from '../bridge/server'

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
    bridge: (linkDir, command, signal) => {
      const caller = resolveCaller(services, identity, command)
      // 两边都没权限时不必起桥，省掉每 100ms 的轮询。
      if (!canQuery(caller) && !canPropose(caller)) return null
      return createBridgeHost({
        linkDir,
        signal,
        caller,
        ctx: {
          identity,
          repo: services.repo,
          proposals: services.proposals,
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
  const computerTools = createComputerTools({ workspaceDir, access })
  const shell = createShell(services, workspaceDir, identity)
  switch (role) {
    case 'system':
      return [...computerTools, shell]
    case 'chief':
      return [
        ...computerTools,
        shell,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
    case 'worker':
      return [
        ...computerTools,
        shell,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
    case 'app_dev':
      return [
        ...computerTools,
        shell,
        createReadAppsTool({
          repo: services.repo,
          proposals: services.proposals,
          conversationId: identity.conversationId,
          customApps: services.customApps
        })
      ]
  }
}
