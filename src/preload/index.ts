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
    send: (conversationId, text) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatSend, conversationId, text) as Promise<ChatSessionState>,
    cancel: (conversationId) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatCancel, conversationId) as Promise<ChatSessionState>,
    newConversation: (conversationId) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatNew, conversationId) as Promise<ChatSessionState>,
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
    confirmProposal: (proposalId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.orgConfirmProposal,
        proposalId
      ) as Promise<OrganizationSnapshot>,
    rejectProposal: (proposalId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.orgRejectProposal,
        proposalId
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
  app: {
    getInfo: () => ipcRenderer.invoke(IPC_CHANNELS.appGetInfo) as Promise<AppInfo>
  }
}

contextBridge.exposeInMainWorld('raya', api)
