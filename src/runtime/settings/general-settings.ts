/**
 * 通用设置服务。
 *
 * 与模型设置分开：调试模式不依赖 PI 模型目录，模型读取失败时也应该能开关。
 * 非密钥偏好复用 SQLite app_state，跟随 Raya 数据一起持久化。
 */
import type { OrganizationRepository } from '../../persistence'
import type { GeneralSettingsView } from '../../shared/general-settings'

export const GENERAL_SETTINGS_STATE_KEY = 'raya.general_settings.v1'

interface StoredGeneralSettings {
  debugMode: boolean
}

function parse(raw: string | null): StoredGeneralSettings {
  if (!raw) return { debugMode: false }
  try {
    const value = JSON.parse(raw) as { debugMode?: unknown }
    return { debugMode: value.debugMode === true }
  } catch {
    // 坏数据按默认值处理；下次保存会覆盖成合法 JSON。
    return { debugMode: false }
  }
}

export function readGeneralSettings(
  repo: Pick<OrganizationRepository, 'getAppStateValue'>
): GeneralSettingsView {
  return parse(repo.getAppStateValue(GENERAL_SETTINGS_STATE_KEY))
}

export function writeDebugMode(
  repo: Pick<OrganizationRepository, 'getAppStateValue' | 'setAppStateValue'>,
  debugMode: boolean
): GeneralSettingsView {
  const next: StoredGeneralSettings = { debugMode }
  repo.setAppStateValue(GENERAL_SETTINGS_STATE_KEY, JSON.stringify(next))
  return next
}
