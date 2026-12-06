/**
 * 「工具包」与按 bot 注册关系的共享数据模型。
 *
 * - 工具包就是普通 CLI 程序：一个目录加一份 app.json，命令名全局唯一；
 * - 工具包目录里出现合法清单即自动登记，没有单独的「绑定」步骤；
 * - 内置工具包随安装包提供，占用 raya 命令名，不可删除；
 * - 注册关系按 bot 授予：设置页可勾选授权对象，只决定系统提示词里能看到哪些
 *   工具包，不做调用层隔离。
 */

/** 系统命令保留名：raya 与 raya-* 只留给内置工具包。 */
export const RESERVED_COMMAND_PREFIX = 'raya'

export function isReservedCommand(command: string): boolean {
  const text = command.trim()
  return text === RESERVED_COMMAND_PREFIX || text.startsWith(`${RESERVED_COMMAND_PREFIX}-`)
}

/** 内置工具包在 apps 表里的入口标识前缀；真实入口在清单里。 */
export const BUILTIN_APP_ENTRY_PREFIX = 'builtin:'

/** 自定义工具包的固定清单文件名。 */
export const CUSTOM_APP_MANIFEST_FILE = 'app.json'
/** 自定义工具包在 apps 表中的入口标识前缀；真实入口是清单内相对路径。 */
export const CUSTOM_APP_ENTRY_PREFIX = 'custom:'

/** 启动入口的解释器：node 用内置的 Electron 运行时，exe 直接执行。 */
export type CustomAppRuntime = 'node' | 'python' | 'exe'

export const CUSTOM_APP_RUNTIMES: readonly CustomAppRuntime[] = ['node', 'python', 'exe']

export interface CustomAppManifest {
  /** 必须与受控目录名一致。 */
  id: string
  name: string
  /** 全局唯一的命令名，agent 直接按这个名字在 shell 里调用。 */
  command: string
  description: string
  /** 入口文件怎么跑；缺省按 node。 */
  runtime: CustomAppRuntime
  /** 工具包目录内的相对入口文件，例如 index.js。 */
  entry: string
  version: string
  /** 可选：一句话用法，注入系统提示词，例如 `web_search "<query>"`。 */
  usage?: string
  /**
   * 可选：工具包目录内的相对路径，指向一份 Markdown 使用指南（入口文档）。
   * 指南不属于技能系统，只随工具包授权进入提示词；可链接同目录其他文档。
   */
  guide?: string
  /** 可选：最近一次更新时间，展示用途。 */
  updatedAt?: string
}

/** 工具包管理视图里展示的当前开通对象（只读，不含任何密钥）。 */
export interface AppGrantView {
  botId: string
  botName: string
  organizationId: string | null
  organizationName: string | null
}

/** 设置页工具包列表的后端视图。 */
export interface AppAdminView extends AppRecord {
  isSystem: boolean
  canDelete: boolean
  /** 是否允许在设置页修改授权对象；`raya` 为 false，`vault` 为 true。 */
  canEditGrants: boolean
  activeGrantCount: number
  revocationCount: number
  /** 当前仍有效的开通对象，按团队名 / bot 名稳定排序。 */
  activeGrants: AppGrantView[]
}

export interface DeleteAppResult {
  appId: string
  name: string
  /** 被一并清除的注册关系数量（含已撤销的历史行）。 */
  removedRegistrations: number
  /** 工具包目录是否已移入受控目录下的回收位置。 */
  filesMoved: boolean
}

/** 设置页一次性替换工具包授权对象后的结果。 */
export interface AppGrantsResult {
  /** 更新后的工具包管理视图，避免界面再拉一次列表。 */
  apps: AppAdminView[]
  /** 本次实际新增 / 移除授权的 bot；无变化时为空，不触发会话重建。 */
  affectedBotIds: string[]
}

/** 内置工具包不可删除、不可编辑。 */
export function isSystemApp(kind: AppKind): boolean {
  return kind === 'builtin'
}

export function canDeleteApp(kind: AppKind): boolean {
  return kind !== 'builtin'
}

/**
 * 允许按 bot 配置授权对象的内置工具包。
 *
 * `raya` 是系统命令，固定只给系统管家；`vault` 是面向所有角色的保险库入口，
 * 默认开通给系统管家，但允许用户把发现范围扩到指定 Chief / worker。
 */
export const GRANTABLE_BUILTIN_APP_IDS = new Set(['vault'])

export function isBuiltinAppGrantable(appId: string): boolean {
  return GRANTABLE_BUILTIN_APP_IDS.has(appId)
}

export function canEditAppGrants(appId: string, kind: AppKind): boolean {
  return kind !== 'builtin' || isBuiltinAppGrantable(appId)
}

/** 工具包命令名：2–32 位小写字母、数字、下划线或短横线，且以字母开头。 */
export const APP_COMMAND_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/

export type AppKind = 'builtin' | 'custom'
export type AppStatus = 'active' | 'disabled'
export type AppRegistrationStatus = 'active' | 'revoked'

export interface AppRecord {
  id: string
  /** 模型调用时使用的命令名，例如 raya 或 my-app。 */
  command: string
  name: string
  /** 一句话用途，用于系统提示词里的短目录。 */
  description: string
  kind: AppKind
  status: AppStatus
  /**
   * 工具包入口标识。内置工具包固定为 builtin:{appId}，
   * 自定义工具包固定为 custom:{appId}，真实入口在清单里。
   */
  entry: string
  version: string
  createdAt: string
  updatedAt: string
}

export interface AppRegistrationRecord {
  appId: string
  botId: string
  status: AppRegistrationStatus
  grantedAt: string
  grantedBy: string
  revokedAt: string | null
  revokedBy: string | null
}

/** 注入系统提示词的最小工具包条目。 */
export interface AppCatalogEntry {
  id: string
  command: string
  name: string
  description: string
  usage?: string
  /** 已解析的使用指南入口文档绝对路径；没有声明或文件无效时为空。 */
  guideFile?: string
  kind: AppKind
}

export interface CreateAppInput {
  id?: string
  command: string
  name: string
  description: string
  kind?: AppKind
  entry: string
  version?: string
}

export interface GrantAppInput {
  appId: string
  botId: string
  /** 仅记录审计来源，不参与权限判断。 */
  grantedBy?: string
}

export interface RevokeAppInput {
  appId: string
  botId: string
  /** 仅记录审计来源，不参与权限判断。 */
  revokedBy?: string
}
