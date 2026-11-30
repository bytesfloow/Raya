/** 常驻工具集合：五个电脑操作工具 + 一个受约束 CLI 执行器。 */
import { createComputerTools, COMPUTER_TOOL_NAMES } from './tools'
import { createRunRayaCliTool, RUN_RAYA_CLI_TOOL_NAME } from '../apps/tool'
import type { RayaCliIdentity, RayaCliServices } from '../apps/types'

export const RESIDENT_TOOL_NAMES = [...COMPUTER_TOOL_NAMES, RUN_RAYA_CLI_TOOL_NAME]

export interface ResidentToolOptions {
  workspaceDir: string
  access: 'readwrite' | 'readonly'
  cliServices: RayaCliServices
  identity: RayaCliIdentity
}

export function createResidentTools(options: ResidentToolOptions): unknown[] {
  return [
    ...createComputerTools({
      workspaceDir: options.workspaceDir,
      access: options.access
    }),
    createRunRayaCliTool(options.cliServices, options.identity, {
      workspaceDir: options.workspaceDir
    })
  ]
}