/**
 * 通用设置：与供应商 / 模型无关、对所有会话生效的基础偏好。
 * 单独成类型，避免把调试开关与工作目录塞进 ModelSettingsView。
 */
export interface GeneralSettingsView {
  /** 开启后，有调试快照的 Agent 会话窗口会显示调试按钮。 */
  debugMode: boolean
  /**
   * 所有智能体共用的工作目录：shell 以它为执行目录，相对路径以它为基准。
   * 默认是用户目录下的专用文件夹 Raya；智能体仍可用绝对路径访问整台电脑。
   */
  workingDirectory: string
}
