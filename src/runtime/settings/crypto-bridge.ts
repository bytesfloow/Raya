/**
 * 密钥加解密桥接：utilityProcess 里没有 Electron safeStorage，
 * 由主进程代为加解密，密钥明文只在进程间内存中短暂流转，不写日志。
 */
import type {
  MainToRuntimeMessage,
  RuntimeToMainMessage
} from '../../shared/runtime-protocol'

interface RuntimePortLike {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

type RuntimeScope = NodeJS.Process & { parentPort?: RuntimePortLike }
const port = (process as RuntimeScope).parentPort

const pending = new Map<string, { resolve: (value: string) => void; reject: (error: Error) => void }>()

if (port) {
  port.on('message', (event) => {
    const message = event.data as MainToRuntimeMessage
    if (!message || message.type !== 'settings-crypto-ack') return
    const entry = pending.get(message.requestId)
    if (!entry) return
    pending.delete(message.requestId)
    if (!message.ok || message.value === undefined) {
      entry.reject(new Error(message.error ?? '密钥加解密失败。'))
      return
    }
    entry.resolve(message.value)
  })
}

function request(message: RuntimeToMainMessage & { requestId: string }): Promise<string> {
  if (!port) return Promise.reject(new Error('运行时消息通道不可用，无法处理密钥。'))
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(message.requestId)
      reject(new Error('密钥加解密请求超时。'))
    }, 5000)
    pending.set(message.requestId, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      }
    })
    port.postMessage(message)
  })
}

export const modelCrypto = {
  encrypt(text: string): Promise<string> {
    return request({ type: 'settings-encrypt', requestId: cryptoId(), text })
  },
  decrypt(payload: string): Promise<string> {
    return request({ type: 'settings-decrypt', requestId: cryptoId(), payload })
  }
}

function cryptoId(): string {
  return `crypto-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}
