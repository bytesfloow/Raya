/// <reference types="vite/client" />

import type { RayaApi } from '@shared/ipc'

declare global {
  interface Window {
    /** 由 preload 通过 contextBridge 注入，renderer 只能访问这里列出的能力。 */
    raya: RayaApi
  }
}

export {}
