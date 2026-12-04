/**
 * 通用设置：与供应商 / 模型无关、对所有会话生效的基础偏好。
 * 当前只有调试模式；单独成类型，避免把调试开关塞进 ModelSettingsView。
 */
export interface GeneralSettingsView {
  /** 开启后，有调试快照的 Agent 会话窗口会显示调试按钮。 */
  debugMode: boolean
}
