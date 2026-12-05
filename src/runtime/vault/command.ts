/**
 * shell 命令里的保险库引用解析。
 *
 * 两种写法：
 * - `{{vault:NAME}}`（用户 / 模型都可能写）在写临时脚本前归一化为
 *   `$env:RAYA_VAULT_NAME`；脚本里永远只有变量名，没有明文。
 * - `$env:RAYA_VAULT_NAME` 直接使用。
 *
 * 这里只收集名称，不解密、不注入；真正的值由主进程按身份校验后返回。
 */
import { VAULT_NAME_PATTERN } from '../../shared/vault'

const PLACEHOLDER = /\{\{\s*vault\s*:\s*([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}/gi
const REMAINING_PLACEHOLDER = /\{\{\s*vault\b/i
const ENV_REFERENCE = /RAYA_VAULT_([A-Za-z0-9_]+)/gi
const SINGLE_QUOTED_REFERENCE =
  /'[^'\n]*(?:\{\{\s*vault\s*:|RAYA_VAULT_)[^'\n]*'/i
const SINGLE_QUOTED_HERE_STRING = /@'[\s\S]*?(?:\{\{\s*vault\s*:|RAYA_VAULT_)[\s\S]*?'@/i
const MAX_REFERENCES = 50

export class VaultCommandError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VaultCommandError'
  }
}

export interface PreparedVaultCommand {
  /** 归一化后的命令：占位符已换成 `$env:RAYA_VAULT_NAME`。 */
  command: string
  /** 本次命令明确引用到的条目名（大写，去重）。 */
  names: string[]
}

/**
 * 只做词法层面的归一化与名称收集。任何格式错误都直接失败，避免命令带着
 * 字面量占位符去请求外部服务。
 */
export function prepareVaultCommand(raw: string): PreparedVaultCommand {
  const command = raw
  if (
    SINGLE_QUOTED_REFERENCE.test(command) ||
    SINGLE_QUOTED_HERE_STRING.test(command)
  ) {
    throw new VaultCommandError(
      '保险库引用在 PowerShell 单引号里不会展开。请把 {{vault:NAME}} 或 $env:RAYA_VAULT_NAME 放在双引号里，或直接作为不带引号的表达式使用。'
    )
  }

  const normalized = command.replace(PLACEHOLDER, (_match, rawName: string) => {
    const name = rawName.toUpperCase()
    if (!VAULT_NAME_PATTERN.test(name)) {
      throw new VaultCommandError(`保险库引用名无效：${rawName}`)
    }
    return `$env:RAYA_VAULT_${name}`
  })

  if (REMAINING_PLACEHOLDER.test(normalized)) {
    throw new VaultCommandError(
      '保险库引用格式不正确。请使用 {{vault:NAME}}，NAME 只能包含大写字母、数字和下划线，并以字母开头。'
    )
  }

  const names: string[] = []
  const seen = new Set<string>()
  for (const match of normalized.matchAll(ENV_REFERENCE)) {
    const name = match[1].toUpperCase()
    if (!VAULT_NAME_PATTERN.test(name)) {
      throw new VaultCommandError(`保险库变量名无效：RAYA_VAULT_${match[1]}`)
    }
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }

  if (names.length > MAX_REFERENCES) {
    throw new VaultCommandError(`一条命令最多引用 ${MAX_REFERENCES} 个保险库条目。`)
  }

  return { command: normalized, names }
}
