/**
 * 通用设置服务。
 *
 * 与模型设置分开：调试模式与工作目录都不依赖 PI 模型目录，模型读取失败时也应该能开关。
 * 非密钥偏好复用 SQLite app_state，跟随 Raya 数据一起持久化。
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { OrganizationRepository } from '../../persistence'
import type { GeneralSettingsView } from '../../shared/general-settings'

export const GENERAL_SETTINGS_STATE_KEY = 'raya.general_settings.v1'

interface StoredGeneralSettings {
  debugMode: boolean
  /** 缺省表示还没设置过，按默认工作目录处理。 */
  workingDirectory?: string
}

/** 所有智能体共用的工作目录的默认位置：用户目录下的专用文件夹。 */
export function defaultWorkingDirectory(): string {
  return join(homedir(), 'Raya')
}

function parse(raw: string | null): StoredGeneralSettings {
  if (!raw) return { debugMode: false }
  try {
    const value = JSON.parse(raw) as { debugMode?: unknown; workingDirectory?: unknown }
    return {
      debugMode: value.debugMode === true,
      workingDirectory:
        typeof value.workingDirectory === 'string' && value.workingDirectory.trim()
          ? value.workingDirectory
          : undefined
    }
  } catch {
    // 坏数据按默认值处理；下次保存会覆盖成合法 JSON。
    return { debugMode: false }
  }
}

function toView(stored: StoredGeneralSettings): GeneralSettingsView {
  return {
    debugMode: stored.debugMode,
    workingDirectory: stored.workingDirectory ?? defaultWorkingDirectory()
  }
}

export function readGeneralSettings(
  repo: Pick<OrganizationRepository, 'getAppStateValue'>
): GeneralSettingsView {
  return toView(parse(repo.getAppStateValue(GENERAL_SETTINGS_STATE_KEY)))
}

export function writeDebugMode(
  repo: Pick<OrganizationRepository, 'getAppStateValue' | 'setAppStateValue'>,
  debugMode: boolean
): GeneralSettingsView {
  const next: StoredGeneralSettings = { ...parse(repo.getAppStateValue(GENERAL_SETTINGS_STATE_KEY)), debugMode }
  repo.setAppStateValue(GENERAL_SETTINGS_STATE_KEY, JSON.stringify(next))
  return toView(next)
}

/** 改全局工作目录；调用方负责创建目录。 */
export function writeWorkingDirectory(
  repo: Pick<OrganizationRepository, 'getAppStateValue' | 'setAppStateValue'>,
  path: string
): GeneralSettingsView {
  const text = (path ?? '').trim()
  if (!text) throw new Error('工作目录不能为空。')
  const next: StoredGeneralSettings = {
    ...parse(repo.getAppStateValue(GENERAL_SETTINGS_STATE_KEY)),
    workingDirectory: resolve(text)
  }
  repo.setAppStateValue(GENERAL_SETTINGS_STATE_KEY, JSON.stringify(next))
  return toView(next)
}
