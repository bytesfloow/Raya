/**
 * 角色模板（Prompt Profile）的共享数据模型。
 *
 * 内置的平台 / 角色提示词由代码管理；这里只描述「可复用、可配置」的岗位模板。
 * 模板字段是结构化的，最终由运行时按固定顺序渲染成系统提示词的一个 section，
 * 不允许模板直接覆盖平台安全规则或工具权限。
 */

export type PromptProfileRole = 'chief' | 'worker' | 'any'

export interface PromptProfileRecord {
  id: string
  /** 模板名称，全局唯一。 */
  name: string
  /** 一句话说明这个模板适合什么岗位。 */
  description: string
  /** 适用角色；any 表示 Chief 与成员都可以使用。 */
  appliesTo: PromptProfileRole
  /** 这个角色为什么存在。 */
  mission: string
  /** 职责清单。 */
  responsibilities: string[]
  /** 工作方式、检查步骤、常见流程。 */
  methods: string[]
  /** 交付物格式与验收标准。 */
  outputContract: string
  /** 不做什么、何时交回派发者。 */
  boundaries: string[]
  /** 语言与表达偏好。 */
  style: string
  createdAt: string
  updatedAt: string
}

export interface CreatePromptProfileInput {
  name: string
  description?: string
  appliesTo?: PromptProfileRole
  mission?: string
  responsibilities?: string[]
  methods?: string[]
  outputContract?: string
  boundaries?: string[]
  style?: string
}

export interface UpdatePromptProfileInput {
  profileId: string
  name?: string
  description?: string
  appliesTo?: PromptProfileRole
  mission?: string
  responsibilities?: string[]
  methods?: string[]
  outputContract?: string
  boundaries?: string[]
  style?: string
}

export interface DeletePromptProfileInput {
  profileId: string
}

/** 角色模板的渲染结果；调试快照会保留来源与字数，便于定位提示词问题。 */
export interface RenderedPromptProfile {
  profileId: string
  name: string
  text: string
}