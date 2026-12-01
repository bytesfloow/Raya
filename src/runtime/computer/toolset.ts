/**
 * 按角色装配常驻工具：电脑操作工具 + 组织管理工具（main）+ 应用 / 模型工具 + 任务工具（chief / worker）。
 */
import { COMPUTER_TOOL_NAMES, createComputerTools } from './tools'
import {
  ORGANIZATION_TOOL_NAMES,
  createOrganizationTools
} from '../agent-tools/organization'
import {
  APP_DEV_APP_TOOL_NAMES,
  MAIN_APP_TOOL_NAMES,
  createAppDevAppTools,
  createManageAppAccessTool,
  createReadAppsTool
} from '../agent-tools/apps'
import {
  MODEL_TOOL_NAMES,
  createReadModelsTool
} from '../agent-tools/models'
import { createTaskTools, taskToolNamesForRole } from '../agent-tools/tasks'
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

export function createToolsForRole(options: RayaToolsetOptions): unknown[] {
  const { role, workspaceDir, access, services, identity } = options
  const appOptions = {
    repo: services.repo,
    proposals: services.proposals,
    conversationId: identity.conversationId,
    customApps: services.customApps
  }

  switch (role) {
    case 'main':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createOrganizationTools({ repo: services.repo, proposals: services.proposals }),
        createReadAppsTool(appOptions),
        createManageAppAccessTool(appOptions),
        createReadModelsTool({ modelSettings: services.modelSettings })
      ]
    case 'chief':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
    case 'worker':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) })
      ]
    case 'app_dev':
      return [
        ...createComputerTools({ workspaceDir, access }),
        createReadAppsTool(appOptions),
        ...createAppDevAppTools(appOptions)
      ]
  }
}

export function toolNamesForRole(role: AgentRole): string[] {
  switch (role) {
    case 'main':
      return [
        ...COMPUTER_TOOL_NAMES,
        ...ORGANIZATION_TOOL_NAMES,
        ...MAIN_APP_TOOL_NAMES,
        ...MODEL_TOOL_NAMES
      ]
    case 'chief':
      return [...COMPUTER_TOOL_NAMES, ...taskToolNamesForRole('chief')]
    case 'worker':
      return [...COMPUTER_TOOL_NAMES, ...taskToolNamesForRole('worker')]
    case 'app_dev':
      return [...COMPUTER_TOOL_NAMES, ...APP_DEV_APP_TOOL_NAMES]
  }
}
