/**
 * 按角色装配常驻工具：电脑操作工具 + 组织管理工具（main）+ 应用 / 模型工具 + 任务工具（chief / worker），
 * 外加当前 bot 已开通的每个自定义应用生成的直连工具。
 */
import { createComputerTools } from './tools'
import { createOrganizationTools } from '../agent-tools/organization'
import {
  createAppDevAppTools,
  createManageAppAccessTool,
  createReadAppsTool
} from '../agent-tools/apps'
import { createReadModelsTool } from '../agent-tools/models'
import { createTaskTools } from '../agent-tools/tasks'
import { createCustomAppTools } from '../agent-tools/custom-apps'
import type { AgentRole, AgentIdentity, AgentServices, TaskGateway } from '../agent-tools/support'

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

export async function createToolsForRole(options: RayaToolsetOptions): Promise<unknown[]> {
  const { role, workspaceDir, access, services, identity } = options
  const appOptions = {
    repo: services.repo,
    proposals: services.proposals,
    conversationId: identity.conversationId,
    customApps: services.customApps
  }
  // 工具列表是会话创建时的一次性快照：开通关系变化后由会话重建拿到新列表。
  const customAppTools = await createCustomAppTools({
    botId: identity.botId,
    repo: services.repo,
    customApps: services.customApps
  })

  switch (role) {
    case 'main':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createOrganizationTools({ repo: services.repo, proposals: services.proposals }),
        createReadAppsTool(appOptions),
        createManageAppAccessTool(appOptions),
        createReadModelsTool({ modelSettings: services.modelSettings }),
        ...customAppTools
      ]
    case 'chief':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...customAppTools
      ]
    case 'worker':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...customAppTools
      ]
    case 'app_dev':
      return [
        ...createComputerTools({ workspaceDir, access }),
        createReadAppsTool(appOptions),
        ...createAppDevAppTools(appOptions),
        ...customAppTools
      ]
  }
}
