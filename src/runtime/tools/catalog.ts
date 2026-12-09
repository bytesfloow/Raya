/**
 * 内置工具目录与默认授权策略。
 *
 * 新增内置工具时必须同时做两件事：
 * 1. 在对应角色的装配路径里创建它；
 * 2. 在这里登记 defaultRoles（默认授权给哪些角色，空数组 = 默认不授权）
 *    和 allowedRoles（哪些角色可以使用 / 被手动授权）。
 *
 * 装配层只注册「角色允许且最终授权」的工具；没有登记的工具会被拒绝装配，
 * 避免新工具忘记声明权限后意外对所有 bot 开放。只登记但没装配的工具
 * 不会出现，即使手动授权也不会生效。
 */
import type { ToolCatalogEntry, ToolRole } from '../../shared/tools'

const ALL_ROLES: ToolRole[] = ['system', 'chief', 'worker']
const SYSTEM_ONLY: ToolRole[] = ['system']
const CHIEF_ONLY: ToolRole[] = ['chief']
const CHIEF_AND_WORKER: ToolRole[] = ['chief', 'worker']
const WORKER_ONLY: ToolRole[] = ['worker']
const SYSTEM_AND_CHIEF: ToolRole[] = ['system', 'chief']

/** 顺序同时决定设置页里的展示顺序。 */
export const TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  /* ------------------------------- 常用工具 ------------------------------- */
  {
    id: 'read_file',
    label: '读取文件',
    summary: '读取工作区或绝对路径的文本文件。',
    category: 'common',
    exposure: 'direct',
    defaultRoles: ALL_ROLES,
    allowedRoles: ALL_ROLES
  },
  {
    id: 'write_file',
    label: '写入文件',
    summary: '写入文本文件；父目录不存在时自动创建。',
    category: 'common',
    exposure: 'direct',
    defaultRoles: ALL_ROLES,
    allowedRoles: ALL_ROLES
  },
  {
    id: 'edit_file',
    label: '编辑文件',
    summary: '对文本文件做精确文本替换。',
    category: 'common',
    exposure: 'direct',
    defaultRoles: ALL_ROLES,
    allowedRoles: ALL_ROLES
  },
  {
    id: 'find_files',
    label: '搜索文件',
    summary: '按 glob 模式搜索文件。',
    category: 'common',
    exposure: 'direct',
    defaultRoles: ALL_ROLES,
    allowedRoles: ALL_ROLES
  },
  {
    id: 'read_image',
    label: '读取图片',
    summary: '读取 png / jpeg / gif / webp 图片并返回给模型。',
    category: 'common',
    exposure: 'direct',
    defaultRoles: ALL_ROLES,
    allowedRoles: ALL_ROLES
  },
  {
    id: 'shell',
    label: '执行命令',
    summary: '在当前工作区执行一条 PowerShell 命令。',
    category: 'common',
    exposure: 'direct',
    defaultRoles: ALL_ROLES,
    allowedRoles: ALL_ROLES
  },
  {
    id: 'vault_list',
    label: '列出可用密钥',
    summary: '只读列出当前 bot 有权使用的保险库条目名称与用途。',
    category: 'common',
    exposure: 'direct',
    defaultRoles: ALL_ROLES,
    allowedRoles: ALL_ROLES
  },

  /* ------------------------------- 角色工具 ------------------------------- */
  {
    id: 'dispatch_task',
    label: '派发任务',
    summary: '向本团队其他成员派发任务。仅 Chief 可用。',
    category: 'role',
    exposure: 'direct',
    defaultRoles: CHIEF_ONLY,
    allowedRoles: CHIEF_ONLY
  },
  {
    id: 'read_tasks',
    label: '查看任务与汇报',
    summary: '查看自己派发或执行的任务与最新汇报。',
    category: 'role',
    exposure: 'direct',
    defaultRoles: CHIEF_AND_WORKER,
    allowedRoles: CHIEF_AND_WORKER
  },
  {
    id: 'archive_task',
    label: '归档任务',
    summary: '归档由自己派发的任务。仅 Chief 可用。',
    category: 'role',
    exposure: 'direct',
    defaultRoles: CHIEF_ONLY,
    allowedRoles: CHIEF_ONLY
  },
  {
    id: 'read_archives',
    label: '查看任务归档',
    summary: '列出或读取任务归档正文。仅 Chief 可用。',
    category: 'role',
    exposure: 'direct',
    defaultRoles: CHIEF_ONLY,
    allowedRoles: CHIEF_ONLY
  },
  {
    id: 'read_task_workspace',
    label: '查看任务工作区',
    summary: '跨任务只读查看执行者的工作区。仅 Chief 可用。',
    category: 'role',
    exposure: 'direct',
    defaultRoles: CHIEF_ONLY,
    allowedRoles: CHIEF_ONLY
  },
  {
    id: 'report_task',
    label: '汇报任务',
    summary: '向派发者汇报当前任务。仅团队成员可用。',
    category: 'role',
    exposure: 'direct',
    defaultRoles: WORKER_ONLY,
    allowedRoles: WORKER_ONLY
  },
  {
    id: 'vault_request',
    label: '请求填写密钥',
    summary: '弹卡片请求用户填写保险库密钥并授权给当前 bot。',
    category: 'role',
    exposure: 'deferred',
    defaultRoles: SYSTEM_AND_CHIEF,
    allowedRoles: SYSTEM_AND_CHIEF
  },

  /* ------------------------------- 系统设置 ------------------------------- */
  {
    id: 'read_organization',
    label: '查看团队与成员',
    summary: '查看团队、成员、角色模板、工具与技能配置。仅系统管家可用。',
    category: 'system',
    exposure: 'direct',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'manage_team',
    label: '管理团队',
    summary: '创建或编辑团队、Chief 与成员归属；不包含删除。仅系统管家可用。',
    category: 'system',
    exposure: 'direct',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'manage_member',
    label: '管理成员',
    summary: '创建或编辑团队成员，可设置角色模板、补充指令、工具与技能；不包含删除。仅系统管家可用。',
    category: 'system',
    exposure: 'direct',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'manage_prompt_profile',
    label: '管理角色模板',
    summary: '创建、编辑或删除结构化角色模板；不删除内置平台规则。仅系统管家可用。',
    category: 'system',
    exposure: 'direct',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_list',
    label: '列出模型提供商',
    summary: '列出供应商绑定、密钥状态、预选模型、默认模型与 bot 覆盖。',
    category: 'system',
    exposure: 'direct',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_show',
    label: '查看供应商详情',
    summary: '查看一家供应商的绑定、密钥来源、预选模型与引用。',
    category: 'system',
    exposure: 'direct',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_models',
    label: '列出供应商模型',
    summary: '列出供应商模型，并标记候选、默认与 bot 覆盖。',
    category: 'system',
    exposure: 'direct',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_bind',
    label: '绑定供应商',
    summary: '绑定供应商并设置预选模型；缺密钥时弹填写卡片。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_unbind',
    label: '解除供应商绑定',
    summary: '解除绑定并删除 Raya 保存的密钥。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_select',
    label: '调整预选模型',
    summary: '整表替换一家已绑定供应商的预选模型。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_key_set',
    label: '填写供应商密钥',
    summary: '在对话里弹卡片填写供应商密钥。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_provider_key_remove',
    label: '移除供应商密钥',
    summary: '移除 Raya 保存的供应商密钥。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_model_default_set',
    label: '设置默认模型',
    summary: '把全局默认模型设为某家已绑定供应商的预选模型。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_model_override_set',
    label: '设置 bot 模型覆盖',
    summary: '给单个 bot 指定模型。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  },
  {
    id: 'raya_model_override_clear',
    label: '清除 bot 模型覆盖',
    summary: '清除单个 bot 的模型覆盖，回到系统默认。',
    category: 'system',
    exposure: 'deferred',
    defaultRoles: SYSTEM_ONLY,
    allowedRoles: SYSTEM_ONLY
  }
]

const BY_ID = new Map(TOOL_CATALOG.map((tool) => [tool.id, tool]))

if (BY_ID.size !== TOOL_CATALOG.length) {
  throw new Error('工具目录存在重复 id。')
}

export function toolPolicy(toolId: string): ToolCatalogEntry | undefined {
  return BY_ID.get(toolId)
}

export function defaultGranted(tool: ToolCatalogEntry, role: ToolRole): boolean {
  return tool.defaultRoles.includes(role)
}

export function allowedForRole(tool: ToolCatalogEntry, role: ToolRole): boolean {
  return tool.allowedRoles.includes(role)
}

/** 当前目录里的全部工具 id；用于清理已删除工具的旧授权行。 */
export function catalogToolIds(): string[] {
  return TOOL_CATALOG.map((tool) => tool.id)
}

/** 从工具定义里取 name；不是对象或不带字符串 name 时返回 null。 */
export function toolNameOf(tool: unknown): string | null {
  if (typeof tool !== 'object' || tool === null) return null
  const name = (tool as { name?: unknown }).name
  return typeof name === 'string' && name.length > 0 ? name : null
}