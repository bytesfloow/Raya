import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ChatEvent, ChatSessionState } from '../shared/chat'
import type { OrganizationSnapshot } from '../shared/organization'
import {
  IPC_CHANNELS,
  type AppInfo,
  type RayaApi,
  type RuntimeHealth
} from '../shared/ipc'

/**
 * 界面层唯一可用的后台入口。
 * renderer 不直接接触 Node / Electron API，只能通过这里的受控方法通信。
 */
const api: RayaApi = {
  runtime: {
    getHealth: () => ipcRenderer.invoke(IPC_CHANNELS.runtimeGetHealth) as Promise<RuntimeHealth>,
    checkHealth: () => ipcRenderer.invoke(IPC_CHANNELS.runtimeCheckHealth) as Promise<RuntimeHealth>,
    onHealthChanged: (listener) => {
      const handler = (_event: IpcRendererEvent, health: RuntimeHealth): void => {
        listener(health)
      }
      ipcRenderer.on(IPC_CHANNELS.runtimeHealthChanged, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.runtimeHealthChanged, handler)
      }
    }
  },
  chat: {
    getState: (conversationId) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatGetState, conversationId) as Promise<ChatSessionState>,
    getPreviews: (conversationIds) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatGetPreviews, conversationIds) as Promise<
        import('../shared/chat').ChatSessionPreview[]
      >,
    setActive: async (conversationId) => {
      await ipcRenderer.invoke(IPC_CHANNELS.chatSetActive, conversationId)
    },
    send: (conversationId, text) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatSend, conversationId, text) as Promise<ChatSessionState>,
    cancel: (conversationId) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatCancel, conversationId) as Promise<ChatSessionState>,
    newConversation: (conversationId) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatNew, conversationId) as Promise<ChatSessionState>,
    getDebugSnapshot: (conversationId) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatGetDebugSnapshot, conversationId) as Promise<
        import('../shared/debug').ChatDebugSnapshot | null
      >,
    onEvent: (listener) => {
      const handler = (_event: IpcRendererEvent, event: ChatEvent): void => {
        listener(event)
      }
      ipcRenderer.on(IPC_CHANNELS.chatEvent, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.chatEvent, handler)
      }
    }
  },
  org: {
    getSnapshot: () =>
      ipcRenderer.invoke(IPC_CHANNELS.orgGetSnapshot) as Promise<OrganizationSnapshot>,
    setCurrentOrganization: (organizationId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.orgSetCurrent,
        organizationId
      ) as Promise<OrganizationSnapshot>,
    apply: (action) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.orgApply,
        action
      ) as Promise<OrganizationSnapshot>,
    onSnapshot: (listener) => {
      const handler = (_event: IpcRendererEvent, snapshot: OrganizationSnapshot): void => {
        listener(snapshot)
      }
      ipcRenderer.on(IPC_CHANNELS.orgSnapshot, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.orgSnapshot, handler)
      }
    }
  },
  tasks: {
    getArchive: (archiveId) =>
      ipcRenderer.invoke(IPC_CHANNELS.taskGetArchive, archiveId) as Promise<
        import('../shared/organization').ArchiveDetail
      >,
    listWorkspace: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.taskListWorkspace, input) as Promise<
        import('../shared/workspace').WorkspaceListResult
      >,
    readWorkspaceFile: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.taskReadWorkspaceFile, input) as Promise<
        import('../shared/workspace').WorkspaceFileResult
      >,
    getConversation: (organizationId, taskId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.taskGetConversation,
        organizationId,
        taskId
      ) as Promise<import('../shared/chat').TaskConversationView>
  },
  settings: {
    getGeneral: () =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsGetGeneral) as Promise<
        import('../shared/general-settings').GeneralSettingsView
      >,
    setDebugMode: (enabled) =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsSetDebugMode, enabled) as Promise<
        import('../shared/general-settings').GeneralSettingsView
      >,
    getCatalog: () =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsGetCatalog) as Promise<
        import('../shared/model-settings').ModelCatalogView
      >,
    getModel: () =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsGetModel) as Promise<
        import('../shared/model-settings').ModelSettingsView
      >,
    applyOperation: (operation) =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsApplyOperation, operation) as Promise<
        import('../shared/model-settings').ModelSettingsView
      >,
    checkBlock: (kind, providerId, modelId) =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsCheckBlock, kind, providerId, modelId) as Promise<
        import('../shared/model-settings').ModelBlockInfo | null
      >
  },
  apps: {
    list: () =>
      ipcRenderer.invoke(IPC_CHANNELS.appsList) as Promise<
        import('../shared/apps').AppAdminView[]
      >,
    delete: (appId) =>
      ipcRenderer.invoke(IPC_CHANNELS.appsDelete, appId) as Promise<
        import('../shared/apps').AppAdminView[]
      >,
    setGrants: (appId, botIds) =>
      ipcRenderer.invoke(IPC_CHANNELS.appsSetGrants, appId, botIds) as Promise<
        import('../shared/apps').AppGrantsResult
      >
  },
  skills: {
    list: () =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsList) as Promise<
        import('../shared/skills').SkillListResult
      >,
    detail: (skillId) =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsDetail, skillId) as Promise<
        import('../shared/skills').SkillDetail
      >,
    pickUpload: () =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsPickUpload) as Promise<string | null>,
    inspectUpload: (sourceDir) =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsInspectUpload, sourceDir) as Promise<
        import('../shared/skills').SkillUploadPreview
      >,
    upload: (sourceDir, overwrite) =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsUpload, sourceDir, overwrite) as Promise<
        import('../shared/skills').SkillUploadResult
      >,
    refresh: () =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsRefresh) as Promise<
        import('../shared/skills').SkillRefreshResult
      >,
    setVisibility: (skillId, botIds) =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsSetVisibility, skillId, botIds) as Promise<
        import('../shared/skills').SkillVisibilityResult
      >,
    remove: (skillId) =>
      ipcRenderer.invoke(IPC_CHANNELS.skillsDelete, skillId) as Promise<
        import('../shared/skills').SkillVisibilityResult
      >,
    openDirectory: async (skillId) => {
      await ipcRenderer.invoke(IPC_CHANNELS.skillsOpenDirectory, skillId)
    }
  },
  vault: {
    list: () =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultList) as Promise<
        import('../shared/vault').VaultView
      >,
    create: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultCreate, input) as Promise<
        import('../shared/vault').VaultView
      >,
    update: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultUpdate, input) as Promise<
        import('../shared/vault').VaultView
      >,
    remove: (id) =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultDelete, id) as Promise<
        import('../shared/vault').VaultView
      >,
    setEnabled: (id, enabled) =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultSetEnabled, id, enabled) as Promise<
        import('../shared/vault').VaultView
      >,
    reset: () =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultReset) as Promise<
        import('../shared/vault').VaultView
      >,
    submitRequest: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultRequestSubmit, input) as Promise<
        import('../shared/vault').VaultRequestSubmitResult
      >,
    cancelRequest: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.vaultRequestCancel, input) as Promise<
        import('../shared/vault').VaultRequestCancelResult
      >
  },
  providerKey: {
    submitRequest: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.providerKeySubmit, input) as Promise<
        import('../shared/provider-key').ProviderKeySubmitResult
      >,
    cancelRequest: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.providerKeyCancel, input) as Promise<
        import('../shared/provider-key').ProviderKeyCancelResult
      >
  },
  app: {
    getInfo: () => ipcRenderer.invoke(IPC_CHANNELS.appGetInfo) as Promise<AppInfo>,
    openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.appOpenExternal, url) as Promise<void>
  }
}

contextBridge.exposeInMainWorld('raya', api)
