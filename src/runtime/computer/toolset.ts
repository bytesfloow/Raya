/**
 * 按角色装配常驻工具：电脑工具 + 角色专属工具 + 当前 bot 已开通的每个自定义应用生成的直连工具。
 *
 * 职责边界（本批已拆干净）：
 * - 系统首席只协调与派发，不再挂应用 / 模型 / 组织工具；
 * - 供应商管理员持有 read_models + manage_model，仍拿不到任何写密钥的入口；
 * - 工具管理员持有 read_apps / manage_app / manage_app_access / test_app；
 * - 组织管理员持有组织工具；
 * - 三位管理员都是系统团队成员，因此都带 report_task / read_tasks（由 createTaskTools 供给）。
 */
import { createComputerTools } from './tools'
import { createOrganizationTools } from '../agent-tools/organization'
import {
  createAppDevAppTools,
  createManageAppAccessTool,
  createManageAppTool,
  createReadAppsTool,
  createTestAppTool
} from '../agent-tools/apps'
import { createManageModelTool } from '../agent-tools/model-admin'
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
  const modelOptions = {
    repo: services.repo,
    proposals: services.proposals,
    conversationId: identity.conversationId,
    modelSettings: services.modelSettings
  }
  const computerTools = createComputerTools({ workspaceDir, access })
  // 工具列表是会话创建时的一次性快照：开通关系变化后由会话重建拿到新列表。
  const customAppTools = await createCustomAppTools({
    botId: identity.botId,
    repo: services.repo,
    customApps: services.customApps
  })
  switch (role) {
    case 'chief':
      return [
        ...computerTools,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...customAppTools
      ]
    case 'provider_admin':
      return [
        ...computerTools,
        createReadModelsTool(modelOptions),
        createManageModelTool(modelOptions),
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...customAppTools
      ]
    case 'tool_admin':
      return [
        ...computerTools,
        createReadAppsTool(appOptions),
        createManageAppTool(appOptions),
        createManageAppAccessTool(appOptions),
        createTestAppTool(appOptions),
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...customAppTools
      ]
    case 'org_admin':
      return [
        ...computerTools,
        ...createOrganizationTools({
          repo: services.repo,
          proposals: services.proposals,
          conversationId: identity.conversationId
        }),
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...customAppTools
      ]
    case 'worker':
      return [
        ...computerTools,
        ...createTaskTools({ identity, gateway: requireTaskGateway(services) }),
        ...customAppTools
      ]
    case 'app_dev':
      return [
        ...computerTools,
        createReadAppsTool(appOptions),
        ...createAppDevAppTools(appOptions),
        ...customAppTools
      ]
  }
}