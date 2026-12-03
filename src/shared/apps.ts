/**
 * 「应用」与按 bot 注册关系的共享数据模型。
 *
 * - 应用就是普通 CLI 程序：一个目录加一份 app.json，命令名全局唯一；
 * - 应用目录里出现合法清单即自动登记，没有单独的「绑定」步骤；
 * - 内置应用随安装包提供，占用 raya 命令名，不可删除；
 * - 注册关系按 bot 授予，只决定系统提示词里能看到哪些应用，不做调用层隔离。
 */

/** 系统命令保留名：raya 与 raya-* 只留给内置应用。 */
export const RESERVED_COMMAND_PREFIX = 'raya'

export function isReservedCommand(command: string): boolean {
  const text = command.trim()
  return text === RESERVED_COMMAND_PREFIX || text.startsWith(`${RESERVED_COMMAND_PREFIX}-`)
}

/** 内置应用在 apps 表里的入口标识前缀；真实入口在清单里。 */
export const BUILTIN_APP_ENTRY_PREFIX = 'builtin:'

/* ------------------------------- 系统内置「应用开发」 ------------------------------- */

/** 稳定的系统 bot id：不属于任何团队，不能复制、移动或删除。 */
export const APP_DEV_BOT_ID = 'bot-app-dev'
export const APP_DEV_BOT_NAME = '应用开发'
export const APP_DEV_BOT_TITLE = '应用开发'
export const APP_DEV_BOT_INITIALS = '开'
export const APP_DEV_BOT_RESPONSIBILITIES =
  '在受控应用目录中编写、调试自定义 CLI 应用，改完即可用命令调用；不管理团队、模型、其他 bot 的应用开通，也不删除应用。'
/** 与 Main bot 一样，是用户直接进入的常驻系统会话，而不是成员草稿会话。 */
export const APP_DEV_CONVERSATION_ID = 'app-dev'

/** 自定义应用的固定清单文件名。 */
export const CUSTOM_APP_MANIFEST_FILE = 'app.json'
/** 自定义应用在 apps 表中的入口标识前缀；真实入口是清单内相对路径。 */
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
  /** 应用目录内的相对入口文件，例如 index.js。 */
  entry: string
  version: string
  /** 可选：一句话用法，注入系统提示词，例如 `web_search "<query>"`。 */
  usage?: string
  /** 可选：最近一次更新时间，展示用途。 */
  updatedAt?: string
}

/** 删除确认里展示的当前开通对象（只读，不含任何密钥）。 */
export interface AppGrantView {
  botId: string
  botName: string
  organizationId: string | null
  organizationName: string | null
}

/** 设置页应用列表的后端视图。 */
export interface AppAdminView extends AppRecord {
  isSystem: boolean
  canDelete: boolean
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
  /** 应用目录是否已移入受控目录下的回收位置。 */
  filesMoved: boolean
}

/** 内置应用不可删除、不可编辑。 */
export function isSystemApp(kind: AppKind): boolean {
  return kind === 'builtin'
}

export function canDeleteApp(kind: AppKind): boolean {
  return kind !== 'builtin'
}

/** 应用命令名：2–32 位小写字母、数字、下划线或短横线，且以字母开头。 */
export const APP_COMMAND_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/

export type AppKind = 'builtin' | 'custom'
export type AppStatus = 'active' | 'disabled'
export type AppRegistrationStatus = 'active' | 'revoked'

export interface AppRecord {
  id: string
  /** 模型调用时使用的命令名，例如 raya-org 或 my-app。 */
  command: string
  name: string
  /** 一句话用途，用于系统提示词里的短目录。 */
  description: string
  kind: AppKind
  status: AppStatus
  /**
   * 应用入口标识。内置应用固定为 builtin:{appId}，
   * 自定义应用固定为 custom:{appId}，真实入口在清单里。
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

/** 注入系统提示词的最小应用条目。 */
export interface AppCatalogEntry {
  id: string
  command: string
  name: string
  description: string
  usage?: string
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
