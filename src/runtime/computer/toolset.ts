/**
 * 按角色装配常驻工具：电脑操作工具 + 组织管理工具（main）+ 应用 / 模型工具 + 任务工具（chief / worker）。
 *
 * 没有任何角色再暴露命令行执行器；应用与模型能力全部由各自角色的工具承担。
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
import type { RayaBotRole, RayaCliIdentity, RayaCliServices, RayaTaskGateway } from '../apps/types'

export interface RayaToolsetOptions {
  role: RayaBotRole
  workspaceDir: string
  access: 'readwrite' | 'readonly'
  cliServices: RayaCliServices
  identity: RayaCliIdentity
}

function requireTaskGateway(services: RayaCliServices): RayaTaskGateway {
  if (!services.tasks) {
    throw new Error('装配任务工具需要 cliServices.tasks；当前运行时没有注入任务服务。')
  }
  return services.tasks
}

export function createToolsForRole(options: RayaToolsetOptions): unknown[] {
  const { role, workspaceDir, access, cliServices, identity } = options
  const appOptions = {
    repo: cliServices.repo,
    proposals: cliServices.proposals,
    conversationId: identity.conversationId,
    customApps: cliServices.customApps
  }

  switch (role) {
    case 'main':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createOrganizationTools({ repo: cliServices.repo, proposals: cliServices.proposals }),
        createReadAppsTool(appOptions),
        createManageAppAccessTool(appOptions),
        createReadModelsTool({ modelSettings: cliServices.modelSettings })
      ]
    case 'chief':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createTaskTools({ identity, gateway: requireTaskGateway(cliServices) })
      ]
    case 'worker':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createTaskTools({ identity, gateway: requireTaskGateway(cliServices) })
      ]
    case 'app_dev':
      return [
        ...createComputerTools({ workspaceDir, access }),
        createReadAppsTool(appOptions),
        ...createAppDevAppTools(appOptions)
      ]
  }
}

export function toolNamesForRole(role: RayaBotRole): string[] {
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
