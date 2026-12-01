/**
 * 按角色装配常驻工具：电脑操作工具 + 组织管理工具（仅 main）+ 任务工具（chief / worker）+ CLI 执行器（main / app_dev）。
 */
import { COMPUTER_TOOL_NAMES, createComputerTools } from './tools'
import { RUN_RAYA_CLI_TOOL_NAME, createRunRayaCliTool } from '../apps/tool'
import {
  ORGANIZATION_TOOL_NAMES,
  createOrganizationTools
} from '../agent-tools/organization'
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

  switch (role) {
    case 'main':
      return [
        ...createComputerTools({ workspaceDir, access }),
        ...createOrganizationTools({ repo: cliServices.repo, proposals: cliServices.proposals }),
        createRunRayaCliTool(cliServices, identity, { workspaceDir })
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
        createRunRayaCliTool(cliServices, identity, { workspaceDir })
      ]
  }
}

export function toolNamesForRole(role: RayaBotRole): string[] {
  switch (role) {
    case 'main':
      return [...COMPUTER_TOOL_NAMES, ...ORGANIZATION_TOOL_NAMES, RUN_RAYA_CLI_TOOL_NAME]
    case 'chief':
      return [...COMPUTER_TOOL_NAMES, ...taskToolNamesForRole('chief')]
    case 'worker':
      return [...COMPUTER_TOOL_NAMES, ...taskToolNamesForRole('worker')]
    case 'app_dev':
      return [...COMPUTER_TOOL_NAMES, RUN_RAYA_CLI_TOOL_NAME]
  }
}