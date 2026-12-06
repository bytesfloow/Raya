import { dirname, join, resolve } from 'node:path'
import { stat } from 'node:fs/promises'
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron'
import type { OpenDialogOptions } from 'electron'
import type { AppInfo } from '../shared/ipc'
import type { SystemAction } from '../shared/organization'
import type { ListWorkspaceInput, ReadWorkspaceFileInput } from '../shared/workspace'
import { IPC_CHANNELS } from '../shared/ipc'
import { parseSkillId } from '../shared/skills'
import { VAULT_FILE_NAME } from '../shared/vault'
import {
  requireAppBotIds,
  requireAppId,
  requireModelOperation,
  requireProviderKeyCancelInput,
  requireProviderKeySubmitInput,
  requireSkillBotIds,
  requireSkillId,
  requireSkillUploadPath,
  requireVaultCreateInput,
  requireVaultId,
  requireVaultRequestCancelInput,
  requireVaultRequestSubmitInput,
  requireVaultUpdateInput
} from './ipc-validation'
import { RuntimeSupervisor } from './runtime-supervisor'
import { installStdioGuard } from './stdio-guard'
import { VaultService } from './vault-service'

// 必须在任何日志之前：调试时 stdout/stderr 可能是已断开的管道（EPIPE）。
installStdioGuard()

app.setName('Raya')
app.setAppUserModelId('com.raya.desktop')

interface AppPaths {
  workspaceDir: string
  appsDir: string
  builtinAppsDir: string
  appBinDir: string
  databasePath: string
  skillsDir: string
  builtinSkillsDir: string
  vaultPath: string
}

let runtimeSupervisor: RuntimeSupervisor | null = null
let vaultService: VaultService | null = null
/** app ready 后解析一次；技能页的「打开目录」需要用户技能根路径。 */
let appPaths: AppPaths | null = null

/**
 * 路径必须在 app ready 之后再解析：早于 ready 时 `--user-data-dir` 还没生效，
 * 多开测试台会共用默认的 userData 目录（工具包命令入口会互相覆盖）。
 */
function resolveAppPaths(): AppPaths {
  const userDataDir = app.getPath('userData')
  const rawDatabasePath = process.env.RAYA_DB_PATH?.trim()
  const databasePath = resolve(rawDatabasePath ?? join(userDataDir, 'raya.db'))
  // `:memory:` 只是测试开关，不能让 dirname(':memory:') 把保险库落到仓库目录。
  // 刻意不用 RAYA_VAULT_ 前缀：那个命名空间保留给注入给 shell 的密钥变量。
  const vaultPath = process.env.RAYA_APP_VAULT_PATH
    ? resolve(process.env.RAYA_APP_VAULT_PATH)
    : rawDatabasePath === ':memory:'
      ? join(userDataDir, VAULT_FILE_NAME)
      : join(dirname(databasePath), VAULT_FILE_NAME)
  return {
    workspaceDir: resolve(process.env.RAYA_WORKSPACE_DIR ?? join(userDataDir, 'workspaces')),
    appsDir: resolve(process.env.RAYA_APPS_DIR ?? join(userDataDir, 'apps')),
    builtinAppsDir: resolve(
      process.env.RAYA_BUILTIN_APPS_DIR ??
        join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'apps', 'builtin')
    ),
    appBinDir: resolve(process.env.RAYA_APP_BIN_DIR ?? join(userDataDir, 'bin')),
    databasePath,
    skillsDir: resolve(process.env.RAYA_SKILLS_DIR ?? join(userDataDir, 'skills')),
    builtinSkillsDir: resolve(
      process.env.RAYA_BUILTIN_SKILLS_DIR ??
        join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'skills', 'builtin')
    ),
    vaultPath
  }
}

function requireSupervisor(): RuntimeSupervisor {
  if (!runtimeSupervisor) throw new Error('运行时监督器尚未启动。')
  return runtimeSupervisor
}

function requireVault(): VaultService {
  if (!vaultService) throw new Error('保险库服务尚未启动。')
  return vaultService
}

/**
 * 同一 user-data-dir 只允许一个实例：两个写者各自缓存会话状态，会把同一轮对话的
 * 消息顺序写成交错的。锁文件跟着 user-data-dir 走，所以不同 --user-data-dir
 * （例如多开测试台）仍然可以并行启动。
 */
const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  console.log('[raya:main] another instance owns this user-data-dir, quitting')
  app.quit()
} else {
  app.on('second-instance', () => {
    const [existing] = BrowserWindow.getAllWindows()
    if (!existing) return
    if (existing.isMinimized()) existing.restore()
    if (!existing.isVisible()) existing.show()
    existing.focus()
    console.log('[raya:main] second instance rejected; focused the existing window')
  })
}

let quitting = false

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 720,
    title: 'Raya',
    backgroundColor: '#F4F2EE',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // 固定窗口标题，避免页面 title 或脚手架默认值覆盖。
  window.on('page-title-updated', (event) => {
    event.preventDefault()
    window.setTitle('Raya')
  })

  window.once('ready-to-show', () => {
    window.show()
    window.focus()
    console.log(`[raya:main] window shown title="${window.getTitle()}"`)
  })

  window.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url).catch(() => undefined)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (isSameDocumentNavigation(window, url)) return
    event.preventDefault()
    void openExternalUrl(url).catch(() => undefined)
  })

  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (devServerUrl) {
    console.log(`[raya:main] loading renderer from ${devServerUrl}`)
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return window
}

function isSafeExternalUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

function isSameDocumentNavigation(window: BrowserWindow, url: string): boolean {
  const current = window.webContents.getURL()
  if (!current || url === current) return true
  try {
    return new URL(url).origin === new URL(current).origin
  } catch {
    return false
  }
}

async function openExternalUrl(value: string): Promise<void> {
  if (!isSafeExternalUrl(value)) {
    throw new Error('只能打开 http 或 https 链接。')
  }
  await shell.openExternal(value)
}

/** 技能上传：只让用户选一个目录；复制与校验由 runtime 负责。 */
async function pickSkillSourceDirectory(): Promise<string | null> {
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const options: OpenDialogOptions = {
    title: '选择技能文件夹',
    properties: ['openDirectory']
  }
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
}

/** 「打开目录」只对用户技能开放；内置技能不提供入口。 */
async function openUserSkillDirectory(skillIdValue: unknown): Promise<void> {
  const skillId = requireSkillId(skillIdValue)
  const parsed = parseSkillId(skillId)
  if (!parsed || parsed.source !== 'user') {
    throw new Error('内置技能不提供打开目录。')
  }
  if (!appPaths) throw new Error('Raya 路径尚未初始化。')
  const target = join(appPaths.skillsDir, parsed.dirName)
  const info = await stat(target).catch(() => null)
  if (!info?.isDirectory()) throw new Error('技能目录不存在或已被移除。')
  const failure = await shell.openPath(target)
  if (failure) throw new Error(`无法打开技能目录：${failure}`)
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name}无效：需要一个非空字符串。`)
  }
  return value
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${name}无效：需要一个布尔值。`)
  return value
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function requireListWorkspaceInput(value: unknown): ListWorkspaceInput {
  if (!value || typeof value !== 'object') {
    throw new Error('工作区参数无效。')
  }
  const input = value as Record<string, unknown>
  return {
    organizationId: requireString(input.organizationId, '团队标识'),
    taskId: requireString(input.taskId, '任务标识'),
    path: typeof input.path === 'string' ? input.path : undefined
  }
}

function requireReadWorkspaceInput(value: unknown): ReadWorkspaceFileInput {
  if (!value || typeof value !== 'object') {
    throw new Error('工作区参数无效。')
  }
  const input = value as Record<string, unknown>
  return {
    organizationId: requireString(input.organizationId, '团队标识'),
    taskId: requireString(input.taskId, '任务标识'),
    path: requireString(input.path, '文件路径'),
    offset: optionalNumber(input.offset),
    limit: optionalNumber(input.limit)
  }
}

const SYSTEM_ACTION_KINDS = new Set([
  'create_bot',
  'update_bot',
  'delete_bot',
  'create_organization',
  'update_organization',
  'move_member',
  'copy_member',
  'delete_member',
  'copy_organization',
  'delete_organization',
  'model_settings',
  'grant_app',
  'revoke_app'
])

function requireSystemAction(value: unknown): SystemAction {
  if (!value || typeof value !== 'object') throw new Error('变更参数无效。')
  const action = value as Record<string, unknown>
  if (typeof action.kind !== 'string' || !SYSTEM_ACTION_KINDS.has(action.kind)) {
    throw new Error('不支持的变更类型。')
  }
  if (!action.input || typeof action.input !== 'object') throw new Error('变更参数无效。')
  return value as SystemAction
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.runtimeGetHealth, () => requireSupervisor().getHealth())
  ipcMain.handle(IPC_CHANNELS.runtimeCheckHealth, () => requireSupervisor().checkHealth())
  ipcMain.handle(IPC_CHANNELS.settingsGetGeneral, () =>
    requireSupervisor().getGeneralSettings()
  )
  ipcMain.handle(IPC_CHANNELS.settingsSetDebugMode, (_event, enabled: unknown) =>
    requireSupervisor().setDebugMode(requireBoolean(enabled, '调试模式开关'))
  )
  ipcMain.handle(IPC_CHANNELS.settingsGetCatalog, () => requireSupervisor().getModelCatalog())
  ipcMain.handle(IPC_CHANNELS.settingsGetModel, () => requireSupervisor().getModelSettings())
  ipcMain.handle(IPC_CHANNELS.settingsApplyOperation, (_event, operation: unknown) =>
    requireSupervisor().applyModelOperation(requireModelOperation(operation))
  )
  ipcMain.handle(IPC_CHANNELS.settingsCheckBlock,
    (_event, kind: unknown, providerId: unknown, modelId: unknown) => {
      if (kind !== 'uncheck' && kind !== 'remove') throw new Error('检查类型无效。')
      return requireSupervisor().checkModelBlock(
        kind,
        requireString(providerId, '供应商标识'),
        typeof modelId === 'string' && modelId ? modelId : undefined
      )
    }
  )
  ipcMain.handle(IPC_CHANNELS.appsList, () => requireSupervisor().listApps())
  ipcMain.handle(IPC_CHANNELS.appsDelete, (_event, appId: unknown) =>
    requireSupervisor().deleteApp(requireString(appId, '工具包标识'))
  )
  ipcMain.handle(IPC_CHANNELS.appsSetGrants, (_event, appId: unknown, botIds: unknown) =>
    requireSupervisor().setAppGrants(requireAppId(appId), requireAppBotIds(botIds))
  )
  ipcMain.handle(IPC_CHANNELS.skillsList, () => requireSupervisor().listSkills())
  ipcMain.handle(IPC_CHANNELS.skillsDetail, (_event, skillId: unknown) =>
    requireSupervisor().getSkillDetail(requireSkillId(skillId))
  )
  ipcMain.handle(IPC_CHANNELS.skillsPickUpload, () => pickSkillSourceDirectory())
  ipcMain.handle(IPC_CHANNELS.skillsInspectUpload, (_event, sourceDir: unknown) =>
    requireSupervisor().inspectSkillUpload(requireSkillUploadPath(sourceDir))
  )
  ipcMain.handle(
    IPC_CHANNELS.skillsUpload,
    (_event, sourceDir: unknown, overwrite: unknown) =>
      requireSupervisor().uploadSkill(
        requireSkillUploadPath(sourceDir),
        requireBoolean(overwrite, '覆盖开关')
      )
  )
  ipcMain.handle(IPC_CHANNELS.skillsRefresh, () => requireSupervisor().refreshSkills())
  ipcMain.handle(
    IPC_CHANNELS.skillsSetVisibility,
    (_event, skillId: unknown, botIds: unknown) =>
      requireSupervisor().setSkillVisibility(requireSkillId(skillId), requireSkillBotIds(botIds))
  )
  ipcMain.handle(IPC_CHANNELS.skillsDelete, (_event, skillId: unknown) =>
    requireSupervisor().deleteSkill(requireSkillId(skillId))
  )
  ipcMain.handle(IPC_CHANNELS.skillsOpenDirectory, (_event, skillId: unknown) =>
    openUserSkillDirectory(skillId)
  )
  ipcMain.handle(IPC_CHANNELS.vaultList, () => requireVault().listView())
  ipcMain.handle(IPC_CHANNELS.vaultCreate, (_event, input: unknown) =>
    requireVault().create(requireVaultCreateInput(input))
  )
  ipcMain.handle(IPC_CHANNELS.vaultUpdate, (_event, input: unknown) =>
    requireVault().update(requireVaultUpdateInput(input))
  )
  ipcMain.handle(IPC_CHANNELS.vaultDelete, (_event, id: unknown) =>
    requireVault().remove(requireVaultId(id))
  )
  ipcMain.handle(
    IPC_CHANNELS.vaultSetEnabled,
    (_event, id: unknown, enabled: unknown) =>
      requireVault().setEnabled(requireVaultId(id), requireBoolean(enabled, '启用开关'))
  )
  ipcMain.handle(IPC_CHANNELS.vaultReset, () => requireVault().reset())
  ipcMain.handle(IPC_CHANNELS.vaultRequestSubmit, (_event, input: unknown) =>
    requireSupervisor().submitVaultRequest(requireVaultRequestSubmitInput(input))
  )
  ipcMain.handle(IPC_CHANNELS.vaultRequestCancel, (_event, input: unknown) =>
    requireSupervisor().cancelVaultRequest(requireVaultRequestCancelInput(input))
  )
  ipcMain.handle(IPC_CHANNELS.providerKeySubmit, (_event, input: unknown) =>
    requireSupervisor().submitProviderKey(requireProviderKeySubmitInput(input))
  )
  ipcMain.handle(IPC_CHANNELS.providerKeyCancel, (_event, input: unknown) =>
    requireSupervisor().cancelProviderKey(requireProviderKeyCancelInput(input))
  )
  ipcMain.handle(IPC_CHANNELS.appGetInfo, (): AppInfo => {
    return {
      name: 'Raya',
      version: app.getVersion(),
      electronVersion: process.versions.electron,
      platform: process.platform
    }
  })
  ipcMain.handle(IPC_CHANNELS.appOpenExternal, (_event, url: unknown) =>
    openExternalUrl(requireString(url, '链接'))
  )

  ipcMain.handle(IPC_CHANNELS.chatGetState, (_event, conversationId: unknown) =>
    requireSupervisor().getChatState(requireString(conversationId, '会话标识'))
  )
  ipcMain.handle(IPC_CHANNELS.chatGetPreviews, (_event, conversationIds: unknown) => {
    if (!Array.isArray(conversationIds)) return []
    return requireSupervisor().getChatPreviews(
      conversationIds
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .slice(0, 200)
    )
  })
  ipcMain.handle(IPC_CHANNELS.chatSetActive, (_event, conversationId: unknown) => {
    requireSupervisor().markActiveConversation(requireString(conversationId, '会话标识'))
  })
  ipcMain.handle(
    IPC_CHANNELS.chatSend,
    (_event, conversationId: unknown, text: unknown) =>
      requireSupervisor().sendChatMessage(
        requireString(conversationId, '会话标识'),
        requireString(text, '消息内容')
      )
  )
  ipcMain.handle(IPC_CHANNELS.chatCancel, (_event, conversationId: unknown) =>
    requireSupervisor().cancelChat(requireString(conversationId, '会话标识'))
  )
  ipcMain.handle(IPC_CHANNELS.chatNew, (_event, conversationId: unknown) =>
    requireSupervisor().newChatConversation(requireString(conversationId, '会话标识'))
  )
  ipcMain.handle(IPC_CHANNELS.chatGetDebugSnapshot, (_event, conversationId: unknown) =>
    requireSupervisor().getDebugSnapshot(requireString(conversationId, '会话标识'))
  )

  ipcMain.handle(IPC_CHANNELS.orgGetSnapshot, () => requireSupervisor().getOrganizationSnapshot())
  ipcMain.handle(IPC_CHANNELS.orgSetCurrent, (_event, organizationId: unknown) =>
    requireSupervisor().setCurrentOrganization(requireString(organizationId, '团队标识'))
  )
  ipcMain.handle(IPC_CHANNELS.orgApply, (_event, action: unknown) =>
    requireSupervisor().applySystemAction(requireSystemAction(action))
  )

  ipcMain.handle(IPC_CHANNELS.taskGetArchive, (_event, archiveId: unknown) =>
    requireSupervisor().getArchive(requireString(archiveId, '归档标识'))
  )
  ipcMain.handle(IPC_CHANNELS.taskListWorkspace, (_event, input: unknown) =>
    requireSupervisor().listWorkspace(requireListWorkspaceInput(input))
  )
  ipcMain.handle(IPC_CHANNELS.taskReadWorkspaceFile, (_event, input: unknown) =>
    requireSupervisor().readWorkspaceFile(requireReadWorkspaceInput(input))
  )
  ipcMain.handle(
    IPC_CHANNELS.taskGetConversation,
    (_event, organizationId: unknown, taskId: unknown) =>
      requireSupervisor().getTaskConversation(
        requireString(organizationId, '团队标识'),
        requireString(taskId, '任务标识')
      )
  )
}

function broadcastHealth(): void {
  requireSupervisor().onHealthChanged((health) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.runtimeHealthChanged, health)
      }
    }
  })
}

function broadcastChat(): void {
  requireSupervisor().onChatEvent((event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.chatEvent, event)
      }
    }
  })
}

function broadcastOrganization(): void {
  requireSupervisor().onOrgSnapshot((snapshot) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.orgSnapshot, snapshot)
      }
    }
  })
}

void app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) {
    // 已经有一个实例在跑：本实例不建窗口、不拉 runtime，直接退出。
    console.log('[raya:main] skipping startup without the single-instance lock')
    app.quit()
    return
  }
  const paths = resolveAppPaths()
  appPaths = paths
  const vault = await VaultService.open(paths.vaultPath)
  vaultService = vault
  runtimeSupervisor = new RuntimeSupervisor(
    join(__dirname, 'runtime.js'),
    paths.workspaceDir,
    paths.appsDir,
    paths.builtinAppsDir,
    paths.appBinDir,
    paths.databasePath,
    paths.skillsDir,
    paths.builtinSkillsDir,
    vault
  )
  console.log(
    `[raya:main] app ready name=${app.getName()} version=${app.getVersion()} db=${paths.databasePath} workspaces=${paths.workspaceDir}`
  )
  Menu.setApplicationMenu(null)

  registerIpcHandlers()
  broadcastHealth()
  broadcastChat()
  broadcastOrganization()
  requireSupervisor().start()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', (event) => {
  if (quitting) return
  // 先让 runtime 释放会话和 SQLite，再终止 utilityProcess；保险库的合并写也在这里收口。
  event.preventDefault()
  quitting = true
  void Promise.all([
    vaultService?.flush() ?? Promise.resolve(),
    requireSupervisor().shutdown()
  ]).finally(() => {
    app.quit()
  })
})
