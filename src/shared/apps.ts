/**
 * 「应用」与按 bot 注册关系的共享数据模型。
 *
 * - 官方 raya 是内置系统应用，不可删除；
 * - 自定义应用也遵循「先有应用，再注册给具体 bot」；
 * - 注册关系按 bot 授予，不按角色类别自动共享；
 * - 取消注册后，该 bot 的执行器立即拒绝调用该应用。
 */

export const OFFICIAL_RAYA_APP_ID = 'app-raya-official'
export const OFFICIAL_RAYA_COMMAND = 'raya'
export const OFFICIAL_RAYA_ENTRY = 'builtin:raya'
export const OFFICIAL_RAYA_NAME = 'Raya 官方应用'
export const OFFICIAL_RAYA_DESCRIPTION = 'Raya 的团队协作、任务与系统管理能力。'

/* ------------------------------- 系统内置「应用开发」 ------------------------------- */

/** 稳定的系统 bot id：不属于任何团队，不能复制、移动或删除。 */
export const APP_DEV_BOT_ID = 'bot-app-dev'
export const APP_DEV_BOT_NAME = '应用开发'
export const APP_DEV_BOT_TITLE = '应用开发'
export const APP_DEV_BOT_INITIALS = '开'
export const APP_DEV_BOT_RESPONSIBILITIES =
  '在受控应用目录中编写、调试自定义应用，并通过确认卡片提交应用绑定或更新；不管理团队、模型、其他 bot 的应用开通，也不删除应用。'
/** 与 Main bot 一样，是用户直接进入的常驻系统会话，而不是成员草稿会话。 */
export const APP_DEV_CONVERSATION_ID = 'app-dev'

/** 自定义应用的固定清单文件名。 */
export const CUSTOM_APP_MANIFEST_FILE = 'app.json'
/** 自定义应用在 apps 表中的入口标识前缀；真实入口是清单内相对路径。 */
export const CUSTOM_APP_ENTRY_PREFIX = 'custom:'

/** 一个自定义应用最多声明多少个参数。 */
export const CUSTOM_APP_MAX_PARAMETERS = 12
/** 单个参数 description 的字符上限。 */
export const CUSTOM_APP_PARAMETER_DESCRIPTION_LIMIT = 100

export interface CustomAppParameterProperty {
  type: 'string' | 'number' | 'boolean' | 'array'
  description: string
  /** 仅 string 类型可用：允许的取值集合。 */
  enum?: string[]
  /** 仅 array 类型可用且必填：元素统一是字符串。 */
  items?: { type: 'string' }
  default?: string | number | boolean
}

/** 清单里可选的参数声明；下一批据此生成调用工具的 schema。 */
export interface CustomAppParameters {
  properties: Record<string, CustomAppParameterProperty>
  required?: string[]
}

export interface CustomAppManifest {
  /** 必须与受控目录名一致。 */
  id: string
  name: string
  command: string
  description: string
  /** 应用目录内的相对入口脚本，例如 index.js。 */
  entry: string
  version: string
  /** 可选：最近一次更新时间，展示用途。 */
  updatedAt?: string
  /** 可选：模型可以传给入口脚本的参数声明。 */
  parameters?: CustomAppParameters
}

/** 提交 create_app / update_app 确认卡片时冻结的清单快照。 */
export interface AppBindingInput {
  appId: string
  manifest: CustomAppManifest
  /** 清单规范化 JSON 的 sha256；确认时若目录已变化则拒绝生效。 */
  manifestHash: string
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

/** 官方 raya 是唯一的系统应用：不可删除、不可编辑。 */
export function isSystemApp(kind: AppKind): boolean {
  return kind === 'official'
}

export function canDeleteApp(kind: AppKind): boolean {
  return kind !== 'official'
}

/** 应用命令名：官方固定为 raya；自定义应用使用自己的稳定命令名。 */
export const APP_COMMAND_PATTERN = /^[a-z][a-z0-9-]{1,31}$/

export type AppKind = 'official' | 'custom'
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
   * 应用入口标识。官方 raya 固定为 builtin:raya；
   * 自定义应用只能登记到运行时已注册的入口，绝不是任意文件路径。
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
