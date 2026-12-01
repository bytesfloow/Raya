/**
 * 按角色装配常驻工具：电脑操作工具 + 组织管理工具（仅 main）+ 受约束 CLI 执行器。
 */
import { COMPUTER_TOOL_NAMES, createComputerTools } from './tools'
import { RUN_RAYA_CLI_TOOL_NAME, createRunRayaCliTool } from '../apps/tool'
import {
  ORGANIZATION_TOOL_NAMES,
  createOrganizationTools
} from '../agent-tools/organization'
import type { RayaBotRole, RayaCliIdentity, RayaCliServices } from '../apps/types'

export interface RayaToolsetOptions {
  role: RayaBotRole
  workspaceDir: string
  access: 'readwrite' | 'readonly'
  cliServices: RayaCliServices
  identity: RayaCliIdentity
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
        createRunRayaCliTool(cliServices, identity, { workspaceDir })
      ]
    case 'worker':
      return [
        ...createComputerTools({ workspaceDir, access }),
        createRunRayaCliTool(cliServices, identity, { workspaceDir })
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
      return [...COMPUTER_TOOL_NAMES, RUN_RAYA_CLI_TOOL_NAME]
    case 'worker':
      return [...COMPUTER_TOOL_NAMES, RUN_RAYA_CLI_TOOL_NAME]
    case 'app_dev':
      return [...COMPUTER_TOOL_NAMES, RUN_RAYA_CLI_TOOL_NAME]
  }
}