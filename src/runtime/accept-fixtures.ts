/**
 * 仅用于界面验收：在 RAYA_ACCEPT_FIXTURES=1 时，监听数据库旁的
 * accept-propose.json，把其中的系统变更直接交给正在运行的 SystemActionService。
 * 默认产品路径不会启用。
 */
import { readFile, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { SystemActionService, SystemAction } from './organization/actions'

export function startAcceptFixtures(service: SystemActionService): void {
  if (process.env.RAYA_ACCEPT_FIXTURES !== '1') return
  const databasePath = process.env.RAYA_DB_PATH
  if (!databasePath) {
    console.warn('[raya:runtime] accept fixtures skipped: missing RAYA_DB_PATH')
    return
  }
  const watchPath = resolve(
    process.env.RAYA_ACCEPT_PROPOSE_PATH ?? resolve(dirname(databasePath), 'accept-propose.json')
  )
  console.log(`[raya:runtime] accept fixtures watching ${watchPath}`)

  let busy = false
  const tick = async (): Promise<void> => {
    if (busy) return
    busy = true
    try {
      const raw = await readFile(watchPath, 'utf8')
      await unlink(watchPath).catch(() => undefined)
      const { conversationId, ...action } = JSON.parse(raw) as SystemAction & {
        conversationId?: string
      }
      console.log(
        `[raya:runtime] accept fixture action kind=${action.kind} conversation=${conversationId ?? 'main'}`
      )
      void service.execute(action as SystemAction).catch((error: unknown) => {
        console.error('[raya:runtime] accept fixture action failed', error)
      })
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        console.error('[raya:runtime] accept fixture error', error)
      }
    } finally {
      busy = false
    }
  }

  setInterval(() => {
    void tick()
  }, 400)
}
