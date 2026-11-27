import { join, resolve } from 'node:path'
import { app, BrowserWindow, ipcMain, Menu } from 'electron'
import type { AppInfo } from '../shared/ipc'
import { IPC_CHANNELS } from '../shared/ipc'
import { RuntimeSupervisor } from './runtime-supervisor'

app.setName('Raya')
app.setAppUserModelId('com.raya.desktop')

const userDataDir = app.getPath('userData')
const workspaceDir = resolve(process.env.RAYA_WORKSPACE_DIR ?? join(userDataDir, 'workspaces'))
const databasePath = resolve(process.env.RAYA_DB_PATH ?? join(userDataDir, 'raya.db'))

const runtimeSupervisor = new RuntimeSupervisor(
  join(__dirname, 'runtime.js'),
  workspaceDir,
  databasePath
)

let quitting = false

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 720,
    title: 'Raya',
    backgroundColor: '#0b0e16',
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

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (devServerUrl) {
    console.log(`[raya:main] loading renderer from ${devServerUrl}`)
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return window
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name}无效：需要一个非空字符串。`)
  }
  return value
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.runtimeGetHealth, () => runtimeSupervisor.getHealth())
  ipcMain.handle(IPC_CHANNELS.runtimeCheckHealth, () => runtimeSupervisor.checkHealth())
  ipcMain.handle(IPC_CHANNELS.appGetInfo, (): AppInfo => {
    return {
      name: 'Raya',
      version: app.getVersion(),
      electronVersion: process.versions.electron,
      platform: process.platform
    }
  })

  ipcMain.handle(IPC_CHANNELS.chatGetState, (_event, conversationId: unknown) =>
    runtimeSupervisor.getChatState(requireString(conversationId, '会话标识'))
  )
  ipcMain.handle(
    IPC_CHANNELS.chatSend,
    (_event, conversationId: unknown, text: unknown) =>
      runtimeSupervisor.sendChatMessage(
        requireString(conversationId, '会话标识'),
        requireString(text, '消息内容')
      )
  )
  ipcMain.handle(IPC_CHANNELS.chatCancel, (_event, conversationId: unknown) =>
    runtimeSupervisor.cancelChat(requireString(conversationId, '会话标识'))
  )
  ipcMain.handle(IPC_CHANNELS.chatNew, (_event, conversationId: unknown) =>
    runtimeSupervisor.newChatConversation(requireString(conversationId, '会话标识'))
  )

  ipcMain.handle(IPC_CHANNELS.orgGetSnapshot, () => runtimeSupervisor.getOrganizationSnapshot())
  ipcMain.handle(IPC_CHANNELS.orgSetCurrent, (_event, organizationId: unknown) =>
    runtimeSupervisor.setCurrentOrganization(requireString(organizationId, '组织标识'))
  )
  ipcMain.handle(IPC_CHANNELS.orgConfirmProposal, (_event, proposalId: unknown) =>
    runtimeSupervisor.confirmProposal(requireString(proposalId, '变更标识'))
  )
  ipcMain.handle(IPC_CHANNELS.orgRejectProposal, (_event, proposalId: unknown) =>
    runtimeSupervisor.rejectProposal(requireString(proposalId, '变更标识'))
  )
}

function broadcastHealth(): void {
  runtimeSupervisor.onHealthChanged((health) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.runtimeHealthChanged, health)
      }
    }
  })
}

function broadcastChat(): void {
  runtimeSupervisor.onChatEvent((event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.chatEvent, event)
      }
    }
  })
}

function broadcastOrganization(): void {
  runtimeSupervisor.onOrgSnapshot((snapshot) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.orgSnapshot, snapshot)
      }
    }
  })
}

void app.whenReady().then(() => {
  console.log(
    `[raya:main] app ready name=${app.getName()} version=${app.getVersion()} db=${databasePath} workspaces=${workspaceDir}`
  )
  Menu.setApplicationMenu(null)

  registerIpcHandlers()
  broadcastHealth()
  broadcastChat()
  broadcastOrganization()
  runtimeSupervisor.start()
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
  // 先让 runtime 释放会话和 SQLite，再终止 utilityProcess。
  event.preventDefault()
  quitting = true
  void runtimeSupervisor.shutdown().finally(() => {
    app.quit()
  })
})
