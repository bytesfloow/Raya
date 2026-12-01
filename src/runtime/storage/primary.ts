/**
 * 主数据库的打开策略。
 *
 * 打不开就如实报错，不再悄悄换成内存库：内存库会让界面看起来一切正常，
 * 用户以为数据还在，其实上一轮会话已经丢了。只有显式内存模式（:memory: /
 * RAYA_DB_MEMORY=1，测试用）才允许用内存库。
 */
import { createOrganizationRepository, type OrganizationRepository } from '../../persistence'

export interface OpenPrimaryStorageOptions {
  /** 显式内存模式：用于测试与临时验证，数据本来就不落盘。 */
  memory: boolean
}

export interface OpenPrimaryStorageResult {
  repo: OrganizationRepository | null
  status: 'ready' | 'error'
  message: string
}

/** 打不开数据库时的统一说明：可读原因 + 数据库路径 + 不要删库的恢复建议。 */
export function describeStorageFailure(databasePath: string, detail: string): string {
  return [
    `数据库打不开：${detail}`,
    `数据库路径：${databasePath}`,
    '为避免覆盖数据，Raya 不会改用临时内存库，也不会写入或覆盖这个文件。',
    '恢复建议：先把 raya.db 复制一份备份（请不要直接删除），确认磁盘空间与文件读写权限后，' +
      '或从最近的备份还原成 raya.db，再重启 Raya。'
  ].join('\n')
}

export async function openPrimaryStorage(
  databasePath: string,
  options: OpenPrimaryStorageOptions
): Promise<OpenPrimaryStorageResult> {
  if (options.memory) {
    const memory = createOrganizationRepository(':memory:')
    const health = await memory.open()
    return {
      repo: memory,
      status: 'ready',
      message: `当前是显式内存模式（${health.databasePath}），数据不会写入磁盘。`
    }
  }

  const primary = createOrganizationRepository(databasePath)
  try {
    const health = await primary.open()
    return { repo: primary, status: 'ready', message: health.message }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      repo: null,
      status: 'error',
      message: describeStorageFailure(databasePath, detail)
    }
  }
}